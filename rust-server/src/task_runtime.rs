use crate::{
    App, protocol, tabs,
    task_policy::{self as policy, Command},
};
use axum::http::HeaderMap;
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use uuid::Uuid;

type Outcome = Result<Value, Value>;

/// A single operation at the storage boundary. The closure contains only a
/// SQLite transition; the browser call is deliberately outside this loop.
async fn persist<T>(
    tasks: &crate::task_store::Store,
    mut write: impl FnMut() -> Result<T, Value>,
) -> Result<(T, bool), Value> {
    let started = Instant::now();
    let mut failures = 0;
    loop {
        match write() {
            Ok(value) => return Ok((value, failures != 0)),
            Err(error) => {
                failures += 1;
                let elapsed = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
                if !policy::retry_storage(failures, elapsed, tasks.is_closing()) {
                    return Err(error);
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
                if tasks.is_closing() {
                    return Err(error);
                }
            }
        }
    }
}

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

pub(crate) fn identity(headers: &HeaderMap) -> Result<(&str, String), Value> {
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
        Command::Start(_) | Command::StartModern(_) => {
            let ttl = match command {
                Command::Start(ttl) => ttl,
                Command::StartModern(ttl) => Some(ttl),
                _ => unreachable!(),
            };
            let id = Uuid::new_v4().to_string();
            let task = app.tasks.create(&id, &owner, ttl)?;
            let client = client.to_owned();
            let params = request["params"].clone();
            // The browser generation is the one observed while accepting the
            // request. Neither HTTP cancellation nor a new peer retries it.
            tokio::spawn(async move {
                match persist(&app.tasks, || app.tasks.dispatch(&id, &owner)).await {
                    Ok((true, _)) if !app.tasks.is_closing() => {}
                    Ok((false, false)) => return,
                    _ => {
                        app.tasks.record_storage_failure(&id, &owner, ttl, false);
                        return;
                    }
                }
                let outcome = match tabs::execute(&app, &client, &params, peers).await {
                    Some(Ok(value)) => Ok(protocol::tool_result(value, json!({}))),
                    Some(Err(detail)) => Err(policy::tool_failure(detail)),
                    None => Err(policy::error(
                        -32601,
                        "Tool execution not implemented in this preview",
                    )),
                };
                if persist(&app.tasks, || {
                    app.tasks.finish(&id, &owner, outcome.clone())
                })
                .await
                .is_err()
                {
                    app.tasks.record_storage_failure(&id, &owner, ttl, true);
                }
            });
            Ok(match command {
                Command::StartModern(_) => policy::modern_view(task, &Value::Null, "task"),
                _ => policy::created(task),
            })
        }
        Command::Discover => Ok(protocol::discover(&catalog)),
        Command::Get(id) => app.tasks.get(id, &owner),
        Command::GetModern(id) => app.tasks.get_modern(id, &owner),
        Command::Cancel(id) => {
            app.tasks.cancel(id, &owner)?;
            Ok(json!({"resultType":"complete"}))
        }
        Command::Update(id) => {
            // These tasks have no input requests; an authorized update is a no-op.
            app.tasks.get(id, &owner)?;
            Ok(json!({"resultType":"complete"}))
        }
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
