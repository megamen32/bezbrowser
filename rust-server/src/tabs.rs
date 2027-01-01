use crate::{App, catalog::Route, protocol::NAME};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    time::{SystemTime, UNIX_EPOCH},
};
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
    if let Some(released) = old.filter(|l| {
        !claim
            && l.epoch == epoch
            && l.wire["expiresAt"] == 0
            && l.client == client
            && args["leaseId"] == l.wire["leaseId"]
    }) {
        return Ok(released.clone());
    }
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

pub async fn execute(
    app: &App,
    client: &str,
    params: &Value,
    browsers: Vec<Value>,
) -> Option<Result<Value, Value>> {
    let name = params["name"].as_str()?;
    let args = &params["arguments"];
    let extension_tool = match Route::select(name, args["browserId"].as_str(), &browsers) {
        Route::Control => false,
        Route::Extension => true,
        Route::NoTarget => {
            return Some(Err(
                json!({"code":"BROWSER_REQUIRED","message":"Specify browserId"}),
            ));
        }
        Route::NotOffered => {
            return Some(Err(
                json!({"code":"TOOL_NOT_AVAILABLE","message":"The selected browser does not declare this tool","details":{"dispatched":false}}),
            ));
        }
        Route::Other => return None,
    };
    Some(dispatch(app, client, name, args, browsers, extension_tool).await)
}

async fn dispatch(
    app: &App,
    client: &str,
    name: &str,
    args: &Value,
    browsers: Vec<Value>,
    extension_tool: bool,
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
    if extension_tool {
        let tab = args["tabId"]
            .as_u64()
            .ok_or_else(|| json!({"code":"INVALID_TAB","message":"Invalid tab"}))?;
        let at = now();
        let fresh = Uuid::new_v4().to_string();
        let command = app.leases.update(browser, tab, |old| {
            let lease = for_action(old, client, epoch, args, at, fresh)?;
            let command = tool_call(name, args, tab, &lease, epoch);
            Ok((lease, command))
        })?;
        return app.receipts.run(&app.bridge, client, command).await;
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

fn tool_call(name: &str, args: &Value, tab: u64, lease: &Lease, epoch: &str) -> Value {
    json!({
        "browserId":args["browserId"], "expectedEpoch":epoch, "operation":"tool.call",
        "args":{"name":name,"tabId":tab,"arguments":args}, "lease":lease.wire
    })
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
            let command = tool_call("browser_click", &args, 7, &next, epoch);
            assert_eq!(command["lease"]["leaseId"] == "token", ok);
            assert_eq!(command["expectedEpoch"], epoch);
            assert_eq!(command["operation"], "tool.call");
            assert_eq!(
                command["args"],
                json!({"name":"browser_click","tabId":7,"arguments":args})
            );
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
    fn pending_release_retry_republishes_same_fence_until_superseded() {
        let args = json!({"browserId":"browser","tabId":7,"ttlMs":1000});
        let claimed = transition(None, "alice", "epoch", &args, true, 0, "token".into()).unwrap();
        let released = transition(
            Some(&claimed),
            "alice",
            "epoch",
            &json!({"leaseId":"token"}),
            false,
            1,
            "unused".into(),
        )
        .unwrap();
        let retry = transition(
            Some(&released),
            "alice",
            "epoch",
            &json!({"leaseId":"token"}),
            false,
            2,
            "unused-again".into(),
        )
        .unwrap();
        assert_eq!(retry.wire["fence"], released.wire["fence"]);
        assert_eq!(retry.wire["leaseId"], released.wire["leaseId"]);
        for (client, epoch, token) in [
            ("bob", "epoch", "token"),
            ("alice", "different-epoch", "token"),
            ("alice", "epoch", "different-token"),
        ] {
            let error = transition(
                Some(&released),
                client,
                epoch,
                &json!({"leaseId":token}),
                false,
                2,
                "unused".into(),
            )
            .err()
            .expect("a different release must not replay");
            assert_eq!(error["code"], "LEASE_REQUIRED");
        }
        let next = transition(
            Some(&released),
            "alice",
            "epoch",
            &json!({"ttlMs":1000}),
            true,
            3,
            "new-token".into(),
        )
        .unwrap();
        assert!(
            transition(
                Some(&next),
                "alice",
                "epoch",
                &json!({"leaseId":"token"}),
                false,
                4,
                "ignored".into(),
            )
            .is_err()
        );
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
