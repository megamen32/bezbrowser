//! Decisions for the 2025 MCP task wire format; no transport or storage.
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};

const DAY_MS: u64 = 86_400_000;
pub const RELATED: &str = "io.modelcontextprotocol/related-task";
pub const PAGE_SIZE: usize = 100;

#[derive(Debug, PartialEq)]
pub enum Command<'a> {
    Start(Option<u64>),
    Get(&'a str),
    Result(&'a str),
    List(String),
    Error(Value),
}

pub fn error(code: i32, message: impl Into<String>) -> Value {
    json!({"code":code,"message":message.into()})
}

pub fn modern(header: Option<&str>, request: &Value) -> bool {
    [
        header,
        request["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"].as_str(),
    ]
    .into_iter()
    .flatten()
    .any(|version| version.starts_with("2026-"))
}

pub fn plan<'a>(
    request: &'a Value,
    modern: bool,
    tools: &Value,
    peers: &[Value],
) -> Option<Command<'a>> {
    if request["jsonrpc"] != "2.0" {
        return None;
    }
    let params = &request["params"];
    let id = &request["id"];
    let command = match request["method"].as_str()? {
        "tools/call" if params.get("task").is_some() => {
            if modern {
                return Some(Command::Error(error(
                    -32602,
                    "Legacy task metadata is not supported on modern requests",
                )));
            }
            let name = params["name"].as_str().unwrap_or("");
            let Some(tool) = tools.as_array()?.iter().find(|t| t["name"] == name) else {
                return Some(Command::Error(error(
                    -32602,
                    format!("Unknown tool: {name}"),
                )));
            };
            let args = &params["arguments"];
            let Some(browser) = args["browserId"].as_str() else {
                return Some(if !supports(tool, peers, None) {
                    Command::Error(error(
                        -32601,
                        format!("{name} does not support task execution"),
                    ))
                } else {
                    Command::Error(error(-32602, "Specify browserId for task execution"))
                });
            };
            if !supports(tool, peers, Some(browser)) {
                return Some(Command::Error(error(
                    -32601,
                    format!("{name} does not support task execution for the target browser"),
                )));
            }
            match ttl(&params["task"]) {
                Ok(ttl) => Command::Start(ttl),
                Err(err) => Command::Error(err),
            }
        }
        "tasks/get" | "tasks/result" if !modern => {
            let Some(id) = params["taskId"].as_str().filter(|s| !s.is_empty()) else {
                return Some(Command::Error(error(-32602, "Missing taskId")));
            };
            if request["method"] == "tasks/get" {
                Command::Get(id)
            } else {
                Command::Result(id)
            }
        }
        "tasks/list" if !modern => match cursor(params.get("cursor")) {
            Some(after) => Command::List(after),
            None => Command::Error(error(-32602, "Invalid cursor")),
        },
        _ => return None,
    };
    Some(
        if id.is_string()
            || id
                .as_i64()
                .is_some_and(|id| (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&id))
        {
            command
        } else {
            Command::Error(error(-32600, "Invalid Request ID"))
        },
    )
}

pub fn supports(tool: &Value, peers: &[Value], browser: Option<&str>) -> bool {
    let Some(name) = tool["name"].as_str() else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    tool["annotations"]["readOnlyHint"] != true
        && !["lease", "tab_claim", "tab_release", "status", "health"]
            .iter()
            .any(|part| lower.contains(part))
        && !lower.split(['_', '.']).any(|part| part == "list")
        && (name == "browser_tabs"
            || peers.iter().any(|peer| {
                browser.is_none_or(|id| peer["browserId"] == id)
                    && peer["tabTools"]
                        .as_array()
                        .is_some_and(|tools| tools.iter().any(|tool| tool == name))
            }))
}

fn ttl(task: &Value) -> Result<Option<u64>, Value> {
    let Some(fields) = task.as_object() else {
        return Err(error(-32602, "Invalid task metadata"));
    };
    fields.get("ttl").map_or(Ok(Some(DAY_MS)), |v| {
        if v.is_null() {
            return Ok(None);
        }
        v.as_u64()
            .filter(|n| *n <= 9_007_199_254_740_991)
            .map(|n| Some(n.clamp(1_000, 30 * DAY_MS)))
            .ok_or_else(|| error(-32602, "Invalid task TTL"))
    })
}

fn cursor(value: Option<&Value>) -> Option<String> {
    let Some(value) = value else {
        return Some(String::new());
    };
    let id = String::from_utf8(URL_SAFE_NO_PAD.decode(value.as_str()?).ok()?).ok()?;
    uuid::Uuid::parse_str(&id)
        .ok()
        .filter(|_| id.len() == 36)
        .map(|_| id)
}

pub fn page(mut tasks: Vec<Value>) -> Value {
    let more = tasks.len() > PAGE_SIZE;
    tasks.truncate(PAGE_SIZE);
    let next = tasks.last().and_then(|task| task["taskId"].as_str());
    match next.filter(|_| more) {
        Some(id) => json!({"tasks":tasks,"nextCursor":URL_SAFE_NO_PAD.encode(id)}),
        None => json!({"tasks":tasks}),
    }
}

// This namespace is scoped to the already verified owner credential. The
// client ID distinguishes cooperative clients; it is not another credential.
pub fn owner(client: Option<&str>) -> Result<String, Value> {
    match client {
        None => Ok("owner".into()),
        Some(id)
            if id.len() <= 128
                && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c)) =>
        {
            Ok(format!("owner/client:{id}"))
        }
        Some(_) => Err(error(-32602, "Invalid X-Bezbrowser-Client-Id")),
    }
}

/// Retry only an unsuccessful persistence operation, never an external action.
pub fn retry_storage(failures: u32, elapsed_ms: u64, closing: bool) -> bool {
    failures < 20 && elapsed_ms < 10_000 && !closing
}

pub fn storage_interrupted(dispatched: bool) -> Value {
    let (message, code) = if dispatched {
        (
            "Task receipt could not be persisted; the browser action may have occurred. Inspect state before retrying.",
            "OUTCOME_UNKNOWN",
        )
    } else {
        (
            "Task state could not be persisted before browser execution.",
            "TASK_STATE_UNAVAILABLE",
        )
    };
    json!({"code":-32603,"message":message,"data":{"code":code,"actionMayHaveOccurred":dispatched}})
}

#[test]
fn storage_retry_is_bounded_and_stops_at_shutdown() {
    for (failures, elapsed, closing, expected) in [
        (1, 0, false, true),
        (19, 9_999, false, true),
        (20, 0, false, false),
        (1, 10_000, false, false),
        (1, 0, true, false),
    ] {
        assert_eq!(retry_storage(failures, elapsed, closing), expected);
    }
    assert_eq!(
        storage_interrupted(false)["data"]["actionMayHaveOccurred"],
        false
    );
    assert_eq!(storage_interrupted(true)["data"]["code"], "OUTCOME_UNKNOWN");
}

pub fn interrupted(dispatched: bool) -> Value {
    let (message, code) = if dispatched {
        (
            "Server restarted during execution; the browser action outcome may be unknown. Inspect state before retrying.",
            "OUTCOME_UNKNOWN",
        )
    } else {
        (
            "Server restarted before this task was dispatched.",
            "SERVER_RESTARTED",
        )
    };
    json!({"code":-32603,"message":message,"data":{"code":code,"actionMayHaveOccurred":dispatched}})
}

pub fn tool_failure(detail: Value) -> Value {
    let mut data = detail["details"].as_object().cloned().unwrap_or_default();
    if let Some(code) = detail["code"].as_str() {
        data.insert("code".into(), json!(code));
    }
    let mut failure = error(
        -32603,
        detail["message"].as_str().unwrap_or("Browser task failed"),
    );
    if !data.is_empty() {
        failure["data"] = json!(data);
    }
    failure
}

pub fn created(task: Value) -> Value {
    let related = json!({"taskId":task["taskId"]});
    json!({"task":task,"_meta":{RELATED:related}})
}

pub fn relate(mut result: Value, id: &str) -> Value {
    result["_meta"][RELATED] = json!({"taskId":id});
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_admission() {
        let tools = json!([{"name":"browser_evaluate"},{"name":"browser_status"}]);
        let peers = [json!({"browserId":"a","tabTools":["browser_evaluate"]})];
        for (name, browser, modern, want) in [
            ("browser_evaluate", "a", false, Ok(Some(1000))),
            ("browser_evaluate", "a", true, Err(-32602)),
            ("browser_evaluate", "b", false, Err(-32601)),
            ("browser_status", "a", false, Err(-32601)),
            ("unknown", "a", false, Err(-32602)),
        ] {
            let req = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"task":{"ttl":1},"arguments":{"browserId":browser}}});
            let actual = match plan(&req, modern, &tools, &peers) {
                Some(Command::Start(ms)) => Ok(ms),
                Some(Command::Error(err)) => Err(err["code"].as_i64().unwrap()),
                other => panic!("unexpected plan {other:?}"),
            };
            assert_eq!(actual, want);
        }
        let req = json!({"jsonrpc":"2.0","id":1,"method":"tasks/get","params":{"taskId":"sample"}});
        assert_eq!(
            plan(&req, false, &tools, &peers),
            Some(Command::Get("sample"))
        );
        assert_eq!(plan(&req, true, &tools, &peers), None);
    }

    #[test]
    fn era_uses_headers_or_request_metadata() {
        for (header, meta, want) in [
            (None, json!(null), false),
            (Some("2025-11-25"), json!(null), false),
            (Some("2026-07-28"), json!(null), true),
            (None, json!("2026-07-28"), true),
        ] {
            let req = json!({"params":{"_meta":{"io.modelcontextprotocol/protocolVersion":meta}}});
            assert_eq!(modern(header, &req), want);
        }
    }

    #[test]
    fn task_support_uses_live_tools_but_not_read_only_actions() {
        let peers =
            [json!({"browserId":"one","tabTools":["browser_new","browser_list","browser_read"]})];
        for (tool, browser, want) in [
            (json!({"name":"browser_new"}), Some("one"), true),
            (json!({"name":"browser_new"}), Some("other"), false),
            (json!({"name":"browser_new"}), None, true),
            (json!({"name":"browser_list"}), None, false),
            (
                json!({"name":"browser_read","annotations":{"readOnlyHint":true}}),
                None,
                false,
            ),
            (json!({"name":"browser_tabs"}), None, true),
        ] {
            assert_eq!(supports(&tool, &peers, browser), want);
        }
    }

    #[test]
    fn retention_bounds() {
        for (input, expected) in [
            (json!({}), Some(Some(DAY_MS))),
            (json!({"ttl":0}), Some(Some(1_000))),
            (json!({"ttl":31*DAY_MS}), Some(Some(30 * DAY_MS))),
            (json!({"ttl":-1}), None),
            (json!(null), None),
            (json!({"ttl":null}), Some(None)),
        ] {
            assert_eq!(ttl(&input).ok(), expected);
        }
    }

    #[test]
    fn cursors_round_trip_and_reject_malformed_values() {
        let id = "39b51d21-839d-4c8c-9746-9f4f540c35bf";
        for count in [0, PAGE_SIZE, PAGE_SIZE + 1] {
            let reply = page(vec![json!({"taskId":id}); count]);
            assert_eq!(
                reply["tasks"].as_array().unwrap().len(),
                count.min(PAGE_SIZE)
            );
            assert_eq!(
                cursor(reply.get("nextCursor")),
                Some(if count > PAGE_SIZE { id } else { "" }.into())
            );
        }
        for invalid in [
            json!(123),
            json!("!"),
            json!(""),
            json!(URL_SAFE_NO_PAD.encode("not-a-task-id")),
        ] {
            assert_eq!(cursor(Some(&invalid)), None);
        }
    }

    #[test]
    fn owner_names_and_error_outcomes() {
        for (input, expected) in [
            (None, Some("owner")),
            (Some("alice"), Some("owner/client:alice")),
            (Some("default"), Some("owner/client:default")),
            (Some(""), None),
            (Some("bad/id"), None),
        ] {
            assert_eq!(owner(input).ok().as_deref(), expected);
        }
        for (dispatched, code) in [(false, "SERVER_RESTARTED"), (true, "OUTCOME_UNKNOWN")] {
            assert_eq!(
                interrupted(dispatched)["data"],
                json!({"actionMayHaveOccurred":dispatched,"code":code})
            );
        }
        assert_eq!(
            tool_failure(
                json!({"code":"BROWSER_BUSY","message":"Busy","details":{"dispatched":false}})
            ),
            json!({"code":-32603,"message":"Busy","data":{"code":"BROWSER_BUSY","dispatched":false}})
        );
        assert_eq!(
            error(-32602, "Task not found"),
            json!({"code":-32602,"message":"Task not found"})
        );
    }

    #[test]
    fn task_links_preserve_tool_metadata() {
        let task = json!({"taskId":"id","status":"working"});
        assert_eq!(
            created(task.clone()),
            json!({"task":task,"_meta":{RELATED:{"taskId":"id"}}})
        );
        assert_eq!(
            relate(json!({"_meta":{"kept":true},"content":[]}), "id"),
            json!({"_meta":{"kept":true,RELATED:{"taskId":"id"}},"content":[]})
        );
    }
}
