use crate::{
    App, protocol, tabs,
    task_policy::{self as policy, Command},
};
use axum::http::HeaderMap;
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

type Outcome = Result<Value, Value>;

pub async fn handle(
    command: Command<'_>,
    app: Arc<App>,
    headers: &HeaderMap,
    request: &Value,
    catalog: Value,
    peers: Vec<Value>,
) -> Value {
    let identity = identity(headers);
    let outcome = match identity {
        Ok((client, owner)) => execute(command, app, client, owner, request, catalog, peers).await,
        Err(err) => Err(err),
    };
    match outcome {
        Ok(result) => json!({"jsonrpc":"2.0","id":request["id"],"result":result}),
        Err(error) => json!({"jsonrpc":"2.0","id":request["id"],"error":error}),
    }
}

fn identity(headers: &HeaderMap) -> Result<(&str, String), Value> {
    let mut ids = headers.get_all("x-bezbrowser-client-id").iter();
    let client = ids
        .next()
        .map(|value| value.to_str())
        .transpose()
        .map_err(|_| policy::error(-32602, "Invalid X-Bezbrowser-Client-Id"))?;
    if ids.next().is_some() {
        return Err(policy::error(-32602, "Invalid X-Bezbrowser-Client-Id"));
    }
    Ok((client.unwrap_or("default"), policy::owner(client)?))
}

async fn execute(
    command: Command<'_>,
    app: Arc<App>,
    client: &str,
    owner: String,
    request: &Value,
    catalog: Value,
    peers: Vec<Value>,
) -> Outcome {
    match command {
        Command::Start(ttl) => {
            let id = Uuid::new_v4().to_string();
            let task = app.tasks.create(&id, &owner, ttl)?;
            let client = client.to_owned();
            let params = request["params"].clone();
            // The browser generation is the one observed while accepting the
            // request. Neither HTTP cancellation nor a new peer retries it.
            tokio::spawn(async move {
                if app.tasks.dispatch(&id, &owner) != Ok(true) {
                    return;
                }
                let outcome = match tabs::execute(&app, &client, &params, &catalog, peers).await {
                    Some(Ok(value)) => Ok(protocol::tool_result(value, json!({}))),
                    Some(Err(detail)) => Err(policy::tool_failure(detail)),
                    None => Err(policy::error(
                        -32601,
                        "Tool execution not implemented in this preview",
                    )),
                };
                let _ = app.tasks.finish(&id, &owner, outcome);
            });
            Ok(policy::created(task))
        }
        Command::Get(id) => app.tasks.get(id, &owner),
        Command::Result(id) => app.tasks.wait(id, &owner).await,
        Command::List(after) => app.tasks.list(&owner, &after),
        Command::Error(err) => Err(err),
    }
}

pub fn advertise(catalog: &mut Value, peers: &[Value]) {
    if let Some(tools) = catalog["tools"].as_array_mut() {
        for tool in tools {
            let support = if policy::supports(tool, peers, None) {
                "optional"
            } else {
                "forbidden"
            };
            tool["execution"] = json!({"taskSupport":support});
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn client_names_require_one_valid_header() {
        for (values, want) in [
            (vec![], Some(("default", "owner"))),
            (vec!["alice"], Some(("alice", "owner/client:alice"))),
            (vec!["alice", "bob"], None),
            (vec!["two ids"], None),
        ] {
            let mut headers = HeaderMap::new();
            for value in values {
                headers.append("x-bezbrowser-client-id", value.parse().unwrap());
            }
            let got = identity(&headers).ok();
            assert_eq!(
                got.as_ref()
                    .map(|(client, owner)| (*client, owner.as_str())),
                want
            );
        }
    }

    #[test]
    fn advertised_legacy_support_is_scoped_to_available_actions() {
        let mut catalog = json!({"tools":[{"name":"browser_new"},{"name":"browser_status"}]});
        advertise(
            &mut catalog,
            &[json!({"browserId":"a","tabTools":["browser_new"]})],
        );
        assert_eq!(catalog["tools"][0]["execution"]["taskSupport"], "optional");
        assert_eq!(catalog["tools"][1]["execution"]["taskSupport"], "forbidden");
    }
}
