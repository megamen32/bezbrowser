use crate::{App, protocol::NAME};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub type Leases = HashMap<(String, u64), Lease>;
#[derive(Clone)]
pub struct Lease {
    client: String,
    epoch: String,
    wire: Value,
}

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
    let same = active.filter(|l| l.client == client && args["leaseId"] == l.wire["leaseId"]);
    if !claim && same.is_none() {
        return Err(
            json!({"code":"LEASE_REQUIRED","message":"The current leaseId is required to release a tab."}),
        );
    }
    if claim && active.is_some() && same.is_none() {
        return Err(json!({"code":"TAB_LEASED","message":"This tab has an active lease."}));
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
        client: client.into(),
        epoch: epoch.into(),
        wire: json!({"browserId":args["browserId"],"tabId":args["tabId"],"leaseId":token,"fence":fence,"expiresAt":expiry,"ttlMs":ttl,"owner":args["owner"].as_str().unwrap_or(client)}),
    })
}

pub async fn execute(app: &App, client: &str, params: &Value) -> Option<Result<Value, Value>> {
    let name = params["name"].as_str()?;
    if !matches!(
        name,
        "browser_status"
            | "browser_tabs"
            | "browser_tab_claim"
            | "browser_tab_release"
            | "browser_click"
            | "browser_webmcp"
    ) {
        return None;
    }
    Some(dispatch(app, client, name, &params["arguments"]).await)
}

async fn dispatch(app: &App, client: &str, name: &str, args: &Value) -> Result<Value, Value> {
    let browsers = app.bridge.list().await;
    let now = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    };
    if name == "browser_status" {
        let leases: Vec<_> = app
            .leases
            .lock()
            .unwrap()
            .values()
            .filter(|l| {
                l.client == client
                    && l.wire["expiresAt"].as_u64().unwrap() > now()
                    && browsers.iter().any(|b| b["epoch"] == l.epoch)
            })
            .map(|l| {
                let mut v = l.wire.clone();
                v.as_object_mut().unwrap().remove("leaseId");
                v
            })
            .collect();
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
        return Err(
            json!({"code":"UNSUPPORTED_OPERATION","message":"Only list is available in preview"}),
        );
    }
    if matches!(name, "browser_click" | "browser_webmcp") {
        let tab = args["tabId"]
            .as_u64()
            .ok_or_else(|| json!({"code":"INVALID_TAB","message":"Invalid tab"}))?;
        let lease = app
            .leases
            .lock()
            .unwrap()
            .get(&(browser.to_string(), tab))
            .cloned();
        let command = action(name, args, lease.as_ref(), client, epoch, now())?;
        return app.bridge.command(command).await;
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
    let key = (browser.to_string(), tab);
    let mut leases = app.leases.lock().unwrap();
    let claim = name == "browser_tab_claim";
    let next = transition(
        leases.get(&key),
        client,
        epoch,
        args,
        claim,
        now(),
        Uuid::new_v4().to_string(),
    )?;
    app.bridge.set_lease(browser, epoch, next.wire.clone())?;
    let output = if claim {
        next.wire.clone()
    } else {
        json!({"released":true,"browserId":browser,"tabId":tab,"fence":next.wire["fence"]})
    };
    leases.insert(key, next);
    Ok(output)
}

fn action(
    name: &str,
    args: &Value,
    lease: Option<&Lease>,
    client: &str,
    epoch: &str,
    now: u64,
) -> Result<Value, Value> {
    let lease=lease.filter(|l|l.client==client && l.epoch==epoch && l.wire["leaseId"]==args["leaseId"]).ok_or_else(||json!({"code":"LEASE_REQUIRED","message":"Claim this exact tab and supply its leaseId."}))?;
    if lease.wire["expiresAt"].as_u64().unwrap_or(0) <= now {
        return Err(json!({"code":"LEASE_EXPIRED","message":"The tab lease has expired."}));
    }
    let op = match (name, args["action"].as_str()) {
        ("browser_click", None) => "click",
        ("browser_webmcp", Some("discover")) => "webmcp.discover",
        ("browser_webmcp", Some("invoke")) => "webmcp.invoke",
        _ => return Err(json!({"code":"INVALID_ARGUMENT","message":"Unknown action"})),
    };
    let mut forwarded = args.clone();
    for key in ["browserId", "leaseId", "requestId", "timeoutMs"] {
        forwarded.as_object_mut().unwrap().remove(key);
    }
    Ok(
        json!({"browserId":args["browserId"],"operation":op,"expectedEpoch":epoch,"args":forwarded,"lease":lease.wire}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_live_owner_can_act() {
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
            ("bob", "first", 1, false),
            ("alice", "second", 1, false),
        ] {
            let result = action(
                "browser_click",
                &json!({"leaseId":"token"}),
                Some(&l),
                client,
                epoch,
                now,
            );
            assert_eq!(result.is_ok(), ok);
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
    }
}
