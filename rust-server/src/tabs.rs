use crate::{App, protocol::NAME};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub struct Lease {
    client: String,
    epoch: String,
    wire: Value,
    // Taken by a tab action without a claim: short, and an explicit claim with an owner takes it over.
    implicit: bool,
}
const IMPLICIT_TTL_MS: u64 = 300_000;

fn transition(
    old: Option<&Lease>,
    client: &str,
    epoch: &str,
    args: &Value,
    claim: bool,
    now: u64,
    fresh: String,
) -> Result<Lease, Value> {
    let active =
        old.filter(|l| l.epoch == epoch && l.wire["expiresAt"].as_u64().unwrap_or(0) > now);
    let same =
        active.filter(|l| l.client == client && (claim || args["leaseId"] == l.wire["leaseId"]));
    let takeover = |l: &&Lease| l.implicit && args["owner"].is_string();
    if let Some(l) =
        active.filter(|l| claim && same.is_none() && args["force"] != json!(true) && !takeover(l))
    {
        let mut details = l.wire.clone();
        details.as_object_mut().unwrap().remove("leaseId");
        details["holder"] = json!(format!("owner/client:{}", l.client));
        return Err(
            json!({"code":"TAB_LEASED","message":"This tab has an active lease held by another owner. Use its leaseId, wait for expiry, or explicitly request force:true.","details":details}),
        );
    }
    if !claim && same.is_none() {
        return Err(
            json!({"code":"LEASE_REQUIRED","message":"The current leaseId is required to release a tab."}),
        );
    }
    let ttl = args
        .get("ttlMs")
        .map_or(Some(21600000), Value::as_u64)
        .filter(|v| (1000..=9007199254740991).contains(v))
        .ok_or_else(|| json!({"code":"INVALID_TTL","message":"Invalid lease lifetime"}))?;
    let fence =
        old.map_or(0, |l| l.wire["fence"].as_u64().unwrap()) + u64::from(!claim || same.is_none());
    let token = same.map_or(Value::String(fresh), |l| l.wire["leaseId"].clone());
    let expiry = if claim { now + ttl } else { 0 };
    Ok(Lease {
        implicit: false,
        client: client.into(),
        epoch: epoch.into(),
        wire: json!({"browserId":args["browserId"],"tabId":args["tabId"],"leaseId":token,"fence":fence,"expiresAt":expiry,"ttlMs":ttl,"owner":args["owner"].as_str().unwrap_or(client)}),
    })
}

pub fn catalog(base: &Value, peers: &mut [Value]) -> Value {
    let mut result = base.clone();
    let tools = result["tools"].as_array_mut().unwrap();
    let mut defaults: std::collections::HashSet<_> = base["tabNames"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    for peer in peers {
        let mut names = Vec::new();
        if let Some(schemas) = peer["tabTools"].as_array() {
            for schema in schemas {
                let Some(name) = schema["name"].as_str() else {
                    continue;
                };
                if !name.starts_with("browser_")
                    || name.len() > 128
                    || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    || schema["inputSchema"]["type"] != "object"
                    || !schema["inputSchema"]["required"]
                        .as_array()
                        .is_some_and(|r| r.iter().any(|k| k == "tabId"))
                {
                    continue;
                }
                if let Some(existing) = tools.iter_mut().find(|t| t["name"] == name) {
                    if defaults.remove(name) {
                        *existing = schema.clone();
                    } else if existing != schema
                        && !base["tabNames"]
                            .as_array()
                            .is_some_and(|items| items.iter().any(|n| n == name))
                    {
                        continue;
                    }
                } else {
                    tools.push(schema.clone())
                }
                names.push(name.to_owned());
            }
        }
        peer["tabTools"] = json!(names);
    }
    result
}

pub async fn execute(
    app: &App,
    client: &str,
    params: &Value,
    catalog: &Value,
    browsers: Vec<Value>,
) -> Option<Result<Value, Value>> {
    let name = params["name"].as_str()?;
    let args = &params["arguments"];
    let dynamic = browsers.iter().any(|b| {
        b["browserId"] == args["browserId"]
            && b["tabTools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(|n| n == name))
    });
    if !catalog["tools"]
        .as_array()?
        .iter()
        .any(|t| t["name"] == name)
    {
        return None;
    }
    if !dynamic
        && !matches!(
            name,
            "browser_status"
                | "browser_tabs"
                | "browser_tab_claim"
                | "browser_tab_release"
                | "browser_click"
                | "browser_webmcp"
                | "browser_snapshot"
                | "browser_screenshot"
                | "browser_navigate"
                | "browser_type"
                | "browser_key"
                | "browser_evaluate"
                | "browser_cdp"
        )
    {
        return None;
    }
    Some(dispatch(app, client, name, args, browsers, dynamic).await)
}

async fn dispatch(
    app: &App,
    client: &str,
    name: &str,
    args: &Value,
    browsers: Vec<Value>,
    dynamic: bool,
) -> Result<Value, Value> {
    let now = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    };
    refuse_guarded(args)?;
    if name == "browser_status" {
        let leases = visible_leases(app.leases.all()?, client, &browsers, now());
        return Ok(
            json!({"service":NAME,"protocol":1,"runtimeCodeVersion":app.catalog["version"],"runtimeVerification":1,"browsers":browsers,"leases":leases,"pendingCommands":0,"profileGates":[]}),
        );
    }
    let browser = args["browserId"]
        .as_str()
        .ok_or_else(|| json!({"code":"BROWSER_REQUIRED","message":"Specify browserId"}))?;
    let epoch = browsers
        .iter()
        .find(|b| b["browserId"] == browser)
        .and_then(|b| b["epoch"].as_str())
        .ok_or_else(|| json!({"code":"BROWSER_NOT_FOUND","message":"Browser not connected"}))?;
    if name == "browser_tabs" && args.get("action").is_some_and(|a| a != "list") {
        let mut command = tab_command(args, epoch)?;
        let create = command["operation"] == "tabs.create";
        if !create {
            let tab = args["tabId"].as_u64().unwrap();
            let at = now();
            let fresh = Uuid::new_v4().to_string();
            command["lease"] = app.leases.update(browser, tab, |old| {
                let lease = for_action(old, client, epoch, args, at, fresh)?;
                let wire = lease.wire.clone();
                Ok((lease, wire))
            })?;
        }
        let result = app
            .receipts
            .dispatch(&app.bridge, client, &json!(name), args, &command)
            .await?;
        if !create {
            return Ok(result);
        }
        let tab = result["tabId"]
            .as_u64()
            .ok_or_else(|| json!({"code":"OUTCOME_UNKNOWN","message":"Missing created tab ID"}))?;
        let at = now();
        let fresh = Uuid::new_v4().to_string();
        return app.leases.update(browser, tab, |old| {
            let lease = for_action(
                old,
                client,
                epoch,
                &json!({"browserId":browser,"tabId":tab}),
                at,
                fresh,
            )?;
            let output = json!({"browserId":browser,"tab":result,"lease":lease.wire});
            Ok((lease, output))
        });
    }
    if !matches!(
        name,
        "browser_tabs" | "browser_tab_claim" | "browser_tab_release"
    ) {
        let tab = args["tabId"]
            .as_u64()
            .ok_or_else(|| json!({"code":"INVALID_TAB","message":"Invalid tab"}))?;
        let at = now();
        let fresh = Uuid::new_v4().to_string();
        let mut command = app.leases.update(browser, tab, |old| {
            let lease = for_action(old, client, epoch, args, at, fresh)?;
            let command = if dynamic {
                json!({"browserId":browser,"expectedEpoch":epoch,"operation":"tool.call","args":{"name":name,"tabId":tab,"arguments":args},"lease":lease.wire})
            } else {
                action(name, args, &lease, epoch)?
            };
            Ok((lease, command))
        })?;
        if dynamic {
            return app.receipts.run(&app.bridge, client, command).await;
        }
        if let Some(focus) = focus_step(&mut command)? {
            app.bridge.command(focus).await?;
        }
        let result = app.bridge.command(command).await?;
        return normalize(name, args, result);
    }
    if name != "browser_tab_release" {
        let tabs=app.bridge.command(json!({"browserId":browser,"expectedEpoch":epoch,"operation":"tabs.list","args":{}})).await?;
        if name == "browser_tabs" {
            return Ok(json!({"browserId":browser,"tabs":tabs}));
        }
        if !tabs
            .as_array()
            .is_some_and(|rows| rows.iter().any(|t| t["tabId"] == args["tabId"]))
        {
            return Err(json!({"code":"TAB_NOT_FOUND","message":"Tab not found"}));
        }
    }
    let tab = args["tabId"]
        .as_u64()
        .ok_or_else(|| json!({"code":"INVALID_TAB","message":"Invalid tab"}))?;
    let claim = name == "browser_tab_claim";
    let at = now();
    let fresh = Uuid::new_v4().to_string();
    app.leases.update_then(
        browser,
        tab,
        |old| {
            let next = transition(old, client, epoch, args, claim, at, fresh)?;
            let wire = next.wire.clone();
            Ok((next, wire))
        },
        |wire| {
            app.bridge.set_lease(browser, epoch, wire.clone())?;
            Ok(lease_reply(claim, wire))
        },
    )
}

fn lease_reply(claim: bool, wire: Value) -> Value {
    if claim {
        wire
    } else {
        json!({"released":true,"browserId":wire["browserId"],"tabId":wire["tabId"],"fence":wire["fence"]})
    }
}

fn visible_leases(leases: Vec<Lease>, client: &str, browsers: &[Value], now: u64) -> Vec<Value> {
    leases
        .into_iter()
        .filter(|l| {
            l.client == client
                && l.wire["expiresAt"].as_u64().unwrap() > now
                && browsers.iter().any(|b| b["epoch"] == l.epoch)
        })
        .map(|mut l| {
            l.wire.as_object_mut().unwrap().remove("leaseId");
            l.wire
        })
        .collect()
}

// One authenticated credential in this preview. Keep the extension's current fence across agent changes.
fn for_action(
    old: Option<&Lease>,
    client: &str,
    epoch: &str,
    args: &Value,
    now: u64,
    fresh: String,
) -> Result<Lease, Value> {
    if let Some(l) =
        old.filter(|l| l.epoch == epoch && l.wire["expiresAt"].as_u64().unwrap_or(0) > now)
    {
        return Ok(l.clone());
    }
    transition(
        old,
        client,
        epoch,
        &json!({"browserId":args["browserId"],"tabId":args["tabId"],"ttlMs":IMPLICIT_TTL_MS}),
        true,
        now,
        fresh,
    )
    .map(|lease| Lease {
        implicit: true,
        ..lease
    })
}

fn tab_command(args: &Value, epoch: &str) -> Result<Value, Value> {
    let invalid = || json!({"code":"INVALID_ARGUMENT","message":"Invalid tab action or target"});
    let mut payload = json!({});
    let operation = match args["action"].as_str() {
        Some("create") => {
            payload = json!({"url":args["url"].as_str().unwrap_or("about:blank"),"active":args["active"].as_bool().unwrap_or(false)});
            if let Some(id) = args.get("windowId") {
                payload["windowId"] = json!(id.as_u64().ok_or_else(invalid)?);
            }
            "tabs.create"
        }
        Some(action @ ("update" | "close")) => {
            payload["tabId"] = json!(args["tabId"].as_u64().ok_or_else(invalid)?);
            if action == "close" {
                "tabs.close"
            } else {
                let mut update = args.get("update").cloned().unwrap_or_else(|| json!({}));
                if !update.is_object() {
                    return Err(invalid());
                }
                for field in ["url", "active"] {
                    if let Some(value) = args.get(field) {
                        update[field] = value.clone()
                    }
                }
                payload["update"] = update;
                "tabs.update"
            }
        }
        _ => return Err(invalid()),
    };
    Ok(
        json!({"browserId":args["browserId"],"expectedEpoch":epoch,"operation":operation,"args":payload}),
    )
}

/// This server cannot check the site before typing, so it must not type a guarded value at all.
fn refuse_guarded(args: &Value) -> Result<(), Value> {
    if args.get("expectedHosts").is_none() {
        return Ok(());
    }
    Err(
        json!({"code":"UNSUPPORTED_OPERATION","message":"This server cannot check expectedHosts; nothing was typed","details":{"dispatched":false}}),
    )
}

fn action(name: &str, args: &Value, lease: &Lease, epoch: &str) -> Result<Value, Value> {
    let op = match (name, args["action"].as_str()) {
        ("browser_click", None) => "click",
        ("browser_snapshot", None) => "snapshot",
        ("browser_screenshot", None) => "screenshot",
        ("browser_navigate", None) => "navigate",
        ("browser_evaluate", None) => "evaluate",
        ("browser_cdp", None) => "cdp",
        ("browser_key", None) => "key",
        ("browser_type", None) if args["submit"] == true => {
            let code = if args["requestId"]
                .as_str()
                .is_none_or(|id| id.trim().is_empty())
            {
                "REQUEST_ID_REQUIRED"
            } else {
                "UNSUPPORTED_OPERATION"
            };
            return Err(
                json!({"code":code,"message":"Submit requires durable request receipts","details":{"dispatched":false}}),
            );
        }
        ("browser_type", None) => "type",
        ("browser_webmcp", Some("discover")) => "webmcp.discover",
        ("browser_webmcp", Some("invoke")) => "webmcp.invoke",
        _ => return Err(json!({"code":"INVALID_ARGUMENT","message":"Unknown action"})),
    };
    let mut forwarded = args.clone();
    for key in ["browserId", "leaseId", "requestId", "timeoutMs", "submit"] {
        forwarded.as_object_mut().unwrap().remove(key);
    }
    Ok(
        json!({"browserId":args["browserId"],"operation":op,"expectedEpoch":epoch,"args":forwarded,"lease":lease.wire}),
    )
}

fn focus_step(command: &mut Value) -> Result<Option<Value>, Value> {
    if command["operation"] != "key" {
        return Ok(None);
    }
    let Some(selector) = command["args"].as_object_mut().unwrap().remove("selector") else {
        return Ok(None);
    };
    if !selector.is_string() {
        return Err(json!({"code":"INVALID_ARGUMENT","message":"Expected selector string"}));
    }
    let mut focus = command.clone();
    focus["operation"] = json!("evaluate");
    let expression = format!(
        "(() => {{const el=document.querySelector({selector}); if(!el) throw new Error('Selector did not match an element'); el.scrollIntoView({{block:'center',inline:'center',behavior:'instant'}}); el.focus(); return true;}})()"
    );
    focus["args"] =
        json!({"tabId":command["args"]["tabId"],"expression":expression,"awaitPromise":false});
    Ok(Some(focus))
}

fn normalize(name: &str, args: &Value, result: Value) -> Result<Value, Value> {
    if name != "browser_screenshot" || result["image"].is_object() {
        return Ok(result);
    }
    let data = result
        .as_str()
        .or_else(|| result["data"].as_str())
        .ok_or_else(|| json!({"code":"INVALID_IMAGE","message":"Missing screenshot data"}))?;
    let mime = match args["format"].as_str() {
        Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        _ => "image/png",
    };
    Ok(json!({"image":{"data":data,"mimeType":mime}}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_guarded_value_is_refused_because_the_site_cannot_be_checked_here() {
        assert!(refuse_guarded(&json!({"tabId":1,"text":"hi"})).is_ok());
        let refused = refuse_guarded(&json!({"tabId":1,"expectedHosts":["router.example"]}));
        assert_eq!(refused.unwrap_err()["code"], "UNSUPPORTED_OPERATION");
    }
    #[test]
    fn tab_targets() {
        for (args, want) in [
            (json!({"action":"close"}), None),
            (
                json!({"action":"create"}),
                Some(json!({"url":"about:blank","active":false})),
            ),
            (
                json!({"action":"update","active":true,"tabId":2}),
                Some(json!({"tabId":2,"update":{"active":true}})),
            ),
        ] {
            assert_eq!(
                tab_command(&args, "e").ok().map(|v| v["args"].clone()),
                want
            );
        }
    }
    #[test]
    fn only_declarations_for_tabs_are_registered() {
        let mut peers = [
            json!({"tabTools":[{"name":"browser_status","inputSchema":{"type":"object","required":["tabId"]}},{"name":"browser_bad"},{"name":"browser_new","inputSchema":{"type":"object","required":["tabId"]}}]}),
            json!({}),
        ];
        let result = catalog(&json!({"tools":[{"name":"browser_status"}]}), &mut peers);
        assert_eq!(result["tools"].as_array().unwrap().len(), 2);
        assert_eq!(peers[0]["tabTools"], json!(["browser_new"]));
        assert_eq!(peers[1]["tabTools"], json!([]));
    }
    #[test]
    fn key_and_image_shapes() {
        let mut cmd = json!({"operation":"key","args":{"tabId":7,"selector":"#q","key":"Enter"}});
        let focus = focus_step(&mut cmd).unwrap().unwrap();
        assert_eq!(focus["args"]["tabId"], 7);
        assert!(focus_step(&mut cmd).unwrap().is_none());
        for format in ["png", "jpeg", "webp"] {
            assert_eq!(
                normalize(
                    "browser_screenshot",
                    &json!({"format":format}),
                    json!({"data":"abc"})
                )
                .unwrap()["image"]["mimeType"],
                format!("image/{format}")
            );
        }
        assert!(normalize("browser_screenshot", &json!({}), Value::Null).is_err());
    }
    #[test]
    fn reuse_tab_despite_stale_agent_hint() {
        let l = transition(
            None,
            "alice",
            "first",
            &json!({"ttlMs":1000}),
            true,
            0,
            "token".into(),
        )
        .unwrap();
        for (client, epoch, now, ok) in [
            ("alice", "first", 999, true),
            ("alice", "first", 1000, false),
            ("bob", "first", 1, true),
            ("alice", "second", 1, false),
        ] {
            let args = json!({"leaseId":"stale","tabId":7});
            let next = for_action(Some(&l), client, epoch, &args, now, "new".into()).unwrap();
            let command = action("browser_click", &args, &next, epoch).unwrap();
            assert_eq!(command["lease"]["leaseId"] == "token", ok);
            assert_eq!(command["args"]["tabId"], 7);
        }
    }
    #[test]
    fn persisted_lease_visibility_is_bound_to_client_epoch_and_expiry() {
        let args = json!({"browserId":"browser","tabId":7,"ttlMs":1000});
        let lease = transition(None, "alice", "first", &args, true, 0, "token".into()).unwrap();
        let lease: Lease = serde_json::from_str(&serde_json::to_string(&lease).unwrap()).unwrap();
        for (client, peers, time, visible) in [
            ("alice", json!([{"epoch":"first"}]), 999, true),
            ("alice", json!([{"epoch":"next"}]), 999, false),
            ("bob", json!([{"epoch":"first"}]), 999, false),
            ("alice", json!([{"epoch":"first"}]), 1000, false),
            ("alice", json!([]), 999, false),
        ] {
            let leases =
                visible_leases(vec![lease.clone()], client, peers.as_array().unwrap(), time);
            assert_eq!(leases.len(), usize::from(visible));
            if visible {
                assert_eq!(leases[0]["fence"], 1);
                assert!(leases[0].get("leaseId").is_none());
            }
        }
    }

    #[test]
    fn claim_and_release_keep_their_public_shapes() {
        let wire = json!({"browserId":"browser","tabId":7,"fence":2,"leaseId":"token"});
        for (claim, expected) in [
            (true, wire.clone()),
            (
                false,
                json!({"released":true,"browserId":"browser","tabId":7,"fence":2}),
            ),
        ] {
            assert_eq!(lease_reply(claim, wire.clone()), expected);
        }
    }

    #[test]
    fn lease_fences() {
        let old = transition(
            None,
            "a",
            "first",
            &json!({"ttlMs":1000}),
            true,
            0,
            "old".into(),
        )
        .unwrap();
        for (client, epoch, time, claim, result) in [
            ("a", "first", 10, true, 1),
            ("b", "first", 10, true, 0),
            ("b", "first", 10, false, 0),
            ("a", "first", 1000, true, 2),
            ("a", "next", 10, true, 2),
            ("a", "next", 10, false, 0),
        ] {
            let r = transition(
                Some(&old),
                client,
                epoch,
                &json!({"leaseId":"old"}),
                claim,
                time,
                "new".into(),
            );
            assert_eq!(r.map_or(0, |l| l.wire["fence"].as_u64().unwrap()), result);
        }
        let Err(refused) = transition(Some(&old), "b", "first", &json!({}), true, 10, "new".into())
        else {
            panic!("claim of a live foreign lease must be refused")
        };
        assert_eq!(refused["code"], "TAB_LEASED");
        assert_eq!(refused["details"]["holder"], "owner/client:a");
        assert!(refused["details"].get("leaseId").is_none());
        let Ok(forced) = transition(
            Some(&old),
            "b",
            "first",
            &json!({"force":true}),
            true,
            10,
            "new".into(),
        ) else {
            panic!("force must transfer")
        };
        assert_eq!(forced.wire["fence"], 2);
        assert_eq!(forced.wire["leaseId"], "new");
    }
    #[test]
    fn implicit_lease_is_short_and_taken_over_by_an_explicit_claim() {
        let Ok(implicit) = for_action(None, "diag", "e", &json!({"tabId":1}), 0, "imp".into())
        else {
            panic!("implicit lease")
        };
        assert!(implicit.implicit);
        assert_eq!(implicit.wire["ttlMs"], IMPLICIT_TTL_MS);
        let Ok(claimed) = transition(
            Some(&implicit),
            "runner",
            "e",
            &json!({"owner":"runner"}),
            true,
            10,
            "new".into(),
        ) else {
            panic!("explicit claim must take an implicit lease over")
        };
        assert_eq!(claimed.wire["fence"], 2);
        assert!(!claimed.implicit);
        assert!(
            transition(
                Some(&implicit),
                "runner",
                "e",
                &json!({}),
                true,
                10,
                "x".into()
            )
            .is_err()
        );
        assert!(
            transition(
                Some(&claimed),
                "diag",
                "e",
                &json!({"owner":"diag"}),
                true,
                20,
                "y".into()
            )
            .is_err()
        );
    }
}
