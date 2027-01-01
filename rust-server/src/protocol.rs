use serde_json::{Value, json};
pub const NAME: &str = "bezbrowser-server-mcp";

pub fn reply(
    req: &Value,
    catalog: &Value,
    browser_result: Option<Result<Value, Value>>,
) -> Option<Value> {
    let id = &req["id"];
    let error = |code: i32, message: &str| {
        Some(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}))
    };
    if req["jsonrpc"] != "2.0" || !req["method"].is_string() {
        return error(-32600, "Invalid Request");
    }
    let info = json!({"name":NAME,"version":catalog["version"]});
    let meta = json!({"io.modelcontextprotocol/serverInfo":info});
    let params = &req["params"];
    let result = match req["method"].as_str()? {
        "notifications/initialized" if id.is_null() => return None,
        "initialize" => {
            json!({"protocolVersion":"2025-11-25","capabilities":{"tools":{"listChanged":true},"resources":{},"tasks":{"list":{},"requests":{"tools":{"call":{}}}}},"serverInfo":info,"instructions":catalog["instructions"]})
        }
        "ping" => json!({}),
        "tools/list" => {
            json!({"tools":catalog["tools"],"resultType":"complete","ttlMs":0,"cacheScope":"private","_meta":meta})
        }
        "tools/call" => {
            let Some(name) = params["name"].as_str() else {
                return error(-32602, "Missing tool name");
            };
            if !catalog["tools"]
                .as_array()?
                .iter()
                .any(|t| t["name"] == name)
            {
                return error(-32602, &format!("Unknown tool: {name}"));
            }
            if name == "browser_status" && params.get("arguments").is_some_and(|a| a != &json!({}))
            {
                return error(-32602, "Invalid arguments");
            }
            match browser_result {
                Some(Ok(value)) => {
                    tool_result(value, json!({"resultType":"complete","_meta":meta}))
                }
                Some(Err(detail)) => {
                    json!({"content":[{"type":"text","text":detail.to_string()}],"isError":true,"structuredContent":{"error":detail},"resultType":"complete","_meta":meta})
                }
                None => return error(-32601, "Tool execution not implemented in this preview"),
            }
        }
        _ => return error(-32601, "Method not found"),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

pub(crate) fn discover(catalog: &Value) -> Value {
    use crate::task_policy::{EXTENSION, REVISION};
    json!({
        "supportedVersions":[REVISION],
        "capabilities":{"tools":{"listChanged":true},"extensions":{EXTENSION:{}}},
        "instructions":catalog["instructions"],
        "resultType":"complete", "ttlMs":0, "cacheScope":"private",
        "_meta":{"io.modelcontextprotocol/serverInfo":{"name":NAME,"version":catalog["version"]}}
    })
}

pub fn tool_result(mut value: Value, prefix: Value) -> Value {
    let mut content = vec![];
    if value["image"]["data"].is_string() && value["image"]["mimeType"].is_string() {
        let image = value.as_object_mut().unwrap().remove("image").unwrap();
        content.push(json!({"type":"image","data":image["data"],"mimeType":image["mimeType"]}));
    }
    let mut out = prefix;
    if content.is_empty() || value != json!({}) {
        content.push(json!({"type":"text","text":value.to_string()}));
        out["structuredContent"] = if value.is_object() {
            value
        } else {
            json!({"value":value})
        };
    }
    out["content"] = Value::Array(content);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn discovery_only_advertises_the_supported_modern_revision_and_capabilities() {
        for (version, instructions) in [("0.8.0", "try"), ("0.8.1", "update")] {
            let reply = discover(&json!({"version":version,"instructions":instructions}));
            assert_eq!(reply["supportedVersions"], json!(["2026-07-28"]));
            assert_eq!(
                reply["capabilities"],
                json!({"tools":{"listChanged":true},"extensions":{"io.modelcontextprotocol/tasks":{}}})
            );
            assert_eq!(
                reply["_meta"]["io.modelcontextprotocol/serverInfo"]["version"],
                version
            );
            assert_eq!(reply["instructions"], instructions);
        }
    }
    #[test]
    fn tool_results_keep_images_and_structured_content() {
        for (value, wanted) in [
            (
                json!({"n":1}),
                json!({"content":[{"type":"text","text":"{\"n\":1}"}],"structuredContent":{"n":1}}),
            ),
            (
                json!({"image":{"data":"cHJvb2Y=","mimeType":"image/png"}}),
                json!({"content":[{"type":"image","data":"cHJvb2Y=","mimeType":"image/png"}]}),
            ),
            (
                json!(42),
                json!({"content":[{"type":"text","text":"42"}],"structuredContent":{"value":42}}),
            ),
        ] {
            assert_eq!(tool_result(value, json!({})), wanted);
        }
    }

    #[test]
    fn invalid_requests_are_not_executed() {
        let catalog = json!({"tools":[{"name":"browser_status"}]});
        for (req, code) in [
            (json!({}), -32600),
            (json!({"jsonrpc":"2.0","method":"unknown"}), -32601),
            (
                json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":"browser_status","arguments":{"browserId":"foreign"}}}),
                -32602,
            ),
        ] {
            assert_eq!(reply(&req, &catalog, None).unwrap()["error"]["code"], code)
        }
    }
}
