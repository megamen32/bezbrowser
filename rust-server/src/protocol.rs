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
                    json!({"content":[{"type":"text","text":value.to_string()}],"structuredContent":value,"resultType":"complete","_meta":meta})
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

#[cfg(test)]
mod tests {
    use super::*;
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
