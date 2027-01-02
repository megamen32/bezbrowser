//! Modern per-request SSE. Durable task snapshots are read only for the
//! authenticated principal and selected IDs. Wake-ups carry no private data.
use crate::{App, catalog, protocol, task_policy, task_runtime};
use axum::{
    Json,
    http::{HeaderMap, StatusCode, header},
    response::{
        IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
};
use futures_util::stream;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    convert::Infallible,
    sync::Arc,
    time::Duration,
};
use tokio::sync::{OwnedSemaphorePermit, broadcast, watch};

pub(crate) const MAX_OPEN: usize = 1024;
const MAX_EVENT_BYTES: usize = 128 * 1024;
const LISTEN: &str = "subscriptions/listen";
const SUBSCRIPTION: &str = "io.modelcontextprotocol/subscriptionId";
const SERVER_INFO: &str = "io.modelcontextprotocol/serverInfo";

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Selection {
    task_ids: Vec<String>,
    tools: bool,
}

type Failure = (StatusCode, Value);

pub(crate) fn plan(
    request: &Value,
    headers: &HeaderMap,
    modern: bool,
) -> Option<Result<Selection, Failure>> {
    if !modern || request["method"] != LISTEN || request["jsonrpc"] != "2.0" {
        return None;
    }
    let header = |name| headers.get(name).and_then(|value| value.to_str().ok());
    let bad = |code, message| (StatusCode::BAD_REQUEST, task_policy::error(code, message));
    let params = &request["params"];
    Some((|| {
        let id = &request["id"];
        if !id.is_string()
            && !id
                .as_i64()
                .is_some_and(|id| id.unsigned_abs() <= 9_007_199_254_740_991)
        {
            return Err(bad(-32600, "Invalid Request ID"));
        }
        let revision = header("mcp-protocol-version");
        let body_revision = params["_meta"]["io.modelcontextprotocol/protocolVersion"].as_str();
        if let Some(requested) = revision
            .into_iter()
            .chain(body_revision)
            .find(|version| *version != task_policy::REVISION)
        {
            let (status, mut error) = bad(-32022, "Unsupported protocol version");
            error["data"] = json!({"supported":[task_policy::REVISION],"requested":requested});
            return Err((status, error));
        }
        if revision.is_none() || header("mcp-method").is_none() {
            return Err(bad(
                -32020,
                "MCP-Protocol-Version and Mcp-Method headers are required",
            ));
        }
        if header("mcp-method") != Some(LISTEN) {
            return Err(bad(-32600, "Mcp-Method does not match request"));
        }
        if !header(header::ACCEPT.as_str())
            .is_some_and(|accept| accept.contains("text/event-stream"))
        {
            return Err((
                StatusCode::NOT_ACCEPTABLE,
                task_policy::error(-32600, "Subscriptions require Accept: text/event-stream"),
            ));
        }
        selection(params).map_err(|error| (StatusCode::OK, error))
    })())
}

fn selection(params: &Value) -> Result<Selection, Value> {
    let invalid = || task_policy::error(-32602, "Invalid subscription notifications");
    let requested = params["notifications"].as_object().ok_or_else(invalid)?;
    for flag in [
        "toolsListChanged",
        "promptsListChanged",
        "resourcesListChanged",
    ] {
        if requested.get(flag).is_some_and(|flag| !flag.is_boolean()) {
            return Err(invalid());
        }
    }
    // Resource/prompt services aren't advertised by Rust preview. Validate the
    // filter, then omit unsupported kinds from the acknowledgment.
    if let Some(uris) = requested.get("resourceSubscriptions") {
        let uris = uris.as_array().ok_or_else(invalid)?;
        if uris.len() > 256
            || uris.iter().any(|u| {
                u.as_str()
                    .is_none_or(|u| u.is_empty() || u.encode_utf16().count() > 256)
            })
        {
            return Err(invalid());
        }
    }
    let mut task_ids = Vec::new();
    if let Some(ids) = requested.get("taskIds") {
        let ids = ids.as_array().ok_or_else(invalid)?;
        if ids.len() > 1000 {
            return Err(invalid());
        }
        let mut seen = HashSet::new();
        for id in ids {
            let id = id
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(invalid)?;
            if seen.insert(id) {
                task_ids.push(id.to_owned());
            }
        }
        if !task_ids.is_empty() {
            task_policy::require_capability(params)?;
        }
    }
    Ok(Selection {
        task_ids,
        tools: requested.get("toolsListChanged") == Some(&Value::Bool(true)),
    })
}

fn notice(method: &str, id: &Value, mut params: Value) -> Value {
    params["_meta"] = json!({SUBSCRIPTION:id});
    json!({"jsonrpc":"2.0","method":method,"params":params})
}

fn ack(id: &Value, selection: &Selection) -> Value {
    let mut honored = json!({});
    if !selection.task_ids.is_empty() {
        honored["taskIds"] = json!(selection.task_ids);
    }
    if selection.tools {
        honored["toolsListChanged"] = json!(true);
    }
    notice(
        "notifications/subscriptions/acknowledged",
        id,
        json!({"notifications":honored}),
    )
}

fn end(id: &Value, version: &Value) -> Value {
    json!({"jsonrpc":"2.0","id":id,"result":{"_meta":{
        SUBSCRIPTION:id, SERVER_INFO:{"name":protocol::NAME,"version":version}
    }}})
}

fn task_update(
    id: &Value,
    mut task: Value,
    previous: Option<&TaskStamp>,
) -> Option<(TaskStamp, Value)> {
    let fields = task.as_object_mut()?;
    let stamp = TaskStamp {
        status: fields.get("status")?.as_str()?.to_owned(),
        updated: fields.get("lastUpdatedAt")?.as_str()?.to_owned(),
    };
    if previous == Some(&stamp) {
        return None;
    }
    fields.remove("resultType");
    Some((stamp, notice("notifications/tasks", id, task)))
}

#[derive(Debug, PartialEq, Eq)]
struct TaskStamp {
    status: String,
    updated: String,
}

fn selects_task(owner: &str, selection: &Selection, event_owner: &str, task: &str) -> bool {
    owner == event_owner && selection.task_ids.iter().any(|id| id == task)
}

struct Listen {
    app: Arc<App>,
    selection: Selection,
    owner: String,
    id: Value,
    shutdown: watch::Receiver<bool>,
    tasks: broadcast::Receiver<(String, String)>,
    peers: watch::Receiver<()>,
    tool_snapshot: Value,
    task_stamps: HashMap<String, TaskStamp>,
    next_task: usize,
    acknowledged: bool,
    ended: bool,
    _permit: OwnedSemaphorePermit,
}

async fn tools(app: &App) -> Value {
    let (mut catalog, _) = catalog::for_peers(&app.catalog, app.bridge.list().await);
    catalog["tools"].take()
}

impl Listen {
    fn read_task(&mut self, id: &str) -> Option<Value> {
        let task = self.app.tasks.get_modern(id, &self.owner).ok()?;
        let (stamp, notification) = task_update(&self.id, task, self.task_stamps.get(id))?;
        self.task_stamps.insert(id.to_owned(), stamp);
        Some(notification)
    }

    async fn next(&mut self) -> Option<Value> {
        if !self.acknowledged {
            self.acknowledged = true;
            return Some(ack(&self.id, &self.selection));
        }
        while !self.ended {
            if *self.shutdown.borrow()
                || (self.selection.task_ids.is_empty() && !self.selection.tools)
            {
                self.ended = true;
                return Some(end(&self.id, &self.app.catalog["version"]));
            }
            if let Some(id) = self.selection.task_ids.get(self.next_task).cloned() {
                self.next_task += 1;
                if let Some(notification) = self.read_task(&id) {
                    return Some(notification);
                }
                continue;
            }
            tokio::select! {
                _ = async { let _ = self.shutdown.wait_for(|closing| *closing).await; } => {}
                result = self.tasks.recv(), if !self.selection.task_ids.is_empty() => {
                    match result {
                        Ok((owner, task)) => {
                            if selects_task(&self.owner, &self.selection, &owner, &task) {
                                if let Some(notification) = self.read_task(&task) {
                                    return Some(notification);
                                }
                            }
                        }
                        // A slow reader reconciles selected IDs; no unbounded
                        // history and no queries for other clients' tasks.
                        Err(broadcast::error::RecvError::Lagged(_)) => self.next_task = 0,
                        Err(broadcast::error::RecvError::Closed) => return None,
                    }
                }
                result = self.peers.changed(), if self.selection.tools => {
                    result.ok()?;
                    let snapshot = tools(&self.app).await;
                    if snapshot != self.tool_snapshot {
                        self.tool_snapshot = snapshot;
                        return Some(notice("notifications/tools/list_changed", &self.id, json!({})));
                    }
                }
            }
        }
        None
    }
}

pub(crate) async fn serve(
    app: Arc<App>,
    headers: &HeaderMap,
    request: &Value,
    plan: Result<Selection, Failure>,
) -> Response {
    match subscribe(app, headers, request, plan).await {
        Ok(listener) => {
            let events = stream::unfold(listener, |mut listener| async {
                let frame = listener.next().await?.to_string();
                // No producer queue: only pull and encode an event when HTTP
                // is ready. Close rather than sending an oversized snapshot.
                (frame.len() <= MAX_EVENT_BYTES)
                    .then(|| (Ok::<_, Infallible>(Event::default().data(frame)), listener))
            });
            Sse::new(events)
                .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
                .into_response()
        }
        Err((status, error)) => (
            status,
            Json(json!({"jsonrpc":"2.0","id":request["id"],"error":error})),
        )
            .into_response(),
    }
}

async fn subscribe(
    app: Arc<App>,
    headers: &HeaderMap,
    request: &Value,
    plan: Result<Selection, Failure>,
) -> Result<Listen, Failure> {
    let selection = plan?;
    let (_, owner) = task_runtime::identity(headers).map_err(|err| (StatusCode::OK, err))?;
    let permit = app
        .subscription_slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            (
                StatusCode::OK,
                task_policy::error(-32603, "Subscription limit reached"),
            )
        })?;
    // Register before validation and initial reads. If state changes between a
    // read and the ACK, the next reconciliation still observes the new state.
    let shutdown = app.tasks.changes();
    let tasks = app.tasks.updates();
    let peers = app.bridge.connections();
    for id in &selection.task_ids {
        app.tasks
            .get(id, &owner)
            .map_err(|err| (StatusCode::OK, err))?;
    }
    let tool_snapshot = if selection.tools {
        tools(&app).await
    } else {
        Value::Null
    };
    Ok(Listen {
        app,
        selection,
        owner,
        id: request["id"].clone(),
        shutdown,
        tasks,
        peers,
        tool_snapshot,
        task_stamps: HashMap::new(),
        next_task: 0,
        acknowledged: false,
        ended: false,
        _permit: permit,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_valid_modern_listens_with_sse_are_routed() {
        for (revision, method, accept, want) in [
            (
                Some(task_policy::REVISION),
                Some(LISTEN),
                "text/event-stream",
                None,
            ),
            (None, Some(LISTEN), "text/event-stream", Some(400)),
            (
                Some("2026-01-01"),
                Some(LISTEN),
                "text/event-stream",
                Some(400),
            ),
            (
                Some(task_policy::REVISION),
                None,
                "text/event-stream",
                Some(400),
            ),
            (
                Some(task_policy::REVISION),
                Some("tools/list"),
                "text/event-stream",
                Some(400),
            ),
            (
                Some(task_policy::REVISION),
                Some(LISTEN),
                "application/json",
                Some(406),
            ),
        ] {
            let mut headers = HeaderMap::new();
            if let Some(version) = revision {
                headers.insert("mcp-protocol-version", version.parse().unwrap());
            }
            if let Some(method) = method {
                headers.insert("mcp-method", method.parse().unwrap());
            }
            headers.insert(header::ACCEPT, accept.parse().unwrap());
            let request =
                json!({"jsonrpc":"2.0","id":1,"method":LISTEN,"params":{"notifications":{}}});
            assert!(plan(&request, &headers, false).is_none());
            assert_eq!(
                plan(&request, &headers, true)
                    .unwrap()
                    .err()
                    .map(|(s, _)| s.as_u16()),
                want
            );
        }
    }

    #[test]
    fn validates_filters_and_honors_only_available_kinds() {
        for (notifications, want) in [
            (
                json!({"taskIds":["a","a"],"toolsListChanged":true,"resourceSubscriptions":["fixture:x"]}),
                None,
            ),
            (json!({"taskIds":[""]}), Some(-32602)),
            (json!({"taskIds":[null]}), Some(-32602)),
            (json!({"taskIds":vec!["a";1001]}), Some(-32602)),
            (json!({"resourceSubscriptions":[false]}), Some(-32602)),
            (json!({"promptsListChanged":"true"}), Some(-32602)),
        ] {
            let params = json!({"notifications":notifications,"_meta":{
                "io.modelcontextprotocol/clientCapabilities":{"extensions":{(task_policy::EXTENSION):{}}}
            }});
            match (selection(&params), want) {
                (Err(err), Some(code)) => assert_eq!(err["code"], code),
                (Ok(selection), None) => assert_eq!(
                    ack(&json!("s"), &selection),
                    json!({"jsonrpc":"2.0","method":"notifications/subscriptions/acknowledged",
                        "params":{"notifications":{"taskIds":["a"],"toolsListChanged":true},"_meta":{SUBSCRIPTION:"s"}}})
                ),
                (got, want) => panic!("unexpected filter result {got:?}, expected error {want:?}"),
            }
        }
        assert_eq!(
            selection(&json!({"notifications":{"taskIds":["a"]}})).unwrap_err()["code"],
            -32021
        );
    }

    #[test]
    fn only_a_selected_task_of_the_same_principal_matches() {
        let selection = Selection {
            task_ids: vec!["a".into()],
            tools: false,
        };
        for (owner, id, matched) in [
            ("alice", "a", true),
            ("alice", "b", false),
            ("bob", "a", false),
        ] {
            assert_eq!(selects_task("alice", &selection, owner, id), matched);
        }
    }

    #[test]
    fn snapshots_deduplicate_but_a_new_status_in_the_same_millisecond_is_sent() {
        let previous = TaskStamp {
            status: "working".into(),
            updated: "time".into(),
        };
        for (status, updated, sent) in [
            ("working", "time", false),
            ("working", "later", true),
            ("completed", "time", true),
        ] {
            let state = json!({"taskId":"a","lastUpdatedAt":updated,"status":status,"resultType":"complete"});
            let notification = task_update(&json!(1), state, Some(&previous));
            assert_eq!(notification.is_some(), sent);
            if let Some((_, notice)) = notification {
                assert_eq!(notice["method"], "notifications/tasks");
                assert_eq!(notice["params"]["taskId"], "a");
                assert_eq!(notice["params"]["_meta"][SUBSCRIPTION], 1);
                assert!(notice["params"].get("resultType").is_none());
            }
        }
        assert_eq!(
            end(&json!(1), &json!("fixture"))["result"]["_meta"],
            json!({
                SUBSCRIPTION:1, SERVER_INFO:{"name":protocol::NAME,"version":"fixture"}
            })
        );
    }
}
