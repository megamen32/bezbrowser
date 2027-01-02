mod catalog;
mod lease_store;
mod protocol;
mod receipts;
mod stdio;
mod stdio_wire;
mod subscriptions;
mod tabs;
mod task_policy;
mod task_runtime;
mod task_store;

mod extension_reads;
mod extension_worker;
mod native_extensions;
mod native_update;
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{fs, os::unix::fs::PermissionsExt, sync::Arc};
use subtle::ConstantTimeEq;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    host: String,
    port: u16,
    bearer_token: String,
    device_key: String,
    state_dir: String,
    version: Option<u8>,
    #[serde(default)]
    extension_profiles: Vec<extension_worker::Profile>,
}
impl Config {
    fn validate(&self) -> Result<()> {
        ensure!(
            self.host == "127.0.0.1" && self.version.unwrap_or(1) == 1,
            "prototype supports local v1 configurations only"
        );
        ensure!(
            self.bearer_token.len() >= 32 && !self.bearer_token.contains(char::is_whitespace),
            "invalid bearer token"
        );
        ensure!(
            self.device_key.len() == 64 && self.device_key.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid device key"
        );
        ensure!(!self.state_dir.is_empty(), "missing state directory");
        extension_worker::validate_profiles(&self.extension_profiles)
    }
}
struct App {
    extension_profiles: Vec<extension_worker::Profile>,
    receipts: receipts::Store,
    tasks: task_store::Store,
    subscription_slots: Arc<tokio::sync::Semaphore>,
    bridge: bezbrowser_bridge::Bridge,
    leases: lease_store::Store,
    port: u16,
    auth: String,
    catalog: Value,
}

fn boundary(headers: &HeaderMap, port: u16) -> bool {
    let allowed = [
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
    ];
    headers.get_all(header::HOST).iter().count() == 1
        && allowed.iter().any(|h| headers[header::HOST] == h.as_str())
        && headers
            .get_all(header::ORIGIN)
            .iter()
            .all(|v| allowed.iter().any(|h| v == format!("http://{h}").as_str()))
}
async fn guard(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    let h = req.headers();
    if !boundary(h, app.port) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error":"Host or Origin not allowed"})),
        )
            .into_response();
    }
    if req.uri().path() != "/mcp" {
        return next.run(req).await;
    }
    let mut auth = h.get_all(header::AUTHORIZATION).iter();
    if !auth
        .next()
        .is_some_and(|v| bool::from(v.as_bytes().ct_eq(app.auth.as_bytes())))
        || auth.next().is_some()
    {
        return (
            StatusCode::UNAUTHORIZED,
            [
                (header::WWW_AUTHENTICATE, "Bearer realm=\"bezbrowser\""),
                (header::CACHE_CONTROL, "no-store"),
            ],
            Json(json!({"error":"Valid bearer token required"})),
        )
            .into_response();
    }
    let mut response = next.run(req).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
}
async fn health(State(app): State<Arc<App>>) -> Json<Value> {
    Json(json!({"ok":true,"service":protocol::NAME,"version":app.catalog["version"]}))
}
async fn rpc(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    let modern = task_policy::modern(
        headers
            .get("mcp-protocol-version")
            .and_then(|v| v.to_str().ok()),
        &request,
    );
    if let Some(plan) = subscriptions::plan(&request, &headers, modern) {
        return subscriptions::serve(app, &headers, &request, plan).await;
    }
    let (mut catalog, peers) = catalog::for_peers(&app.catalog, app.bridge.list().await);
    if let Some(command) = task_policy::plan(&request, modern, &catalog["tools"], &peers) {
        return Json(task_runtime::handle(command, app, &headers, &request, catalog, peers).await)
            .into_response();
    }
    if let Some(probe) = extension_worker::plan(&app.extension_profiles, &request) {
        let outcome = match probe {
            Ok(probe) => extension_worker::run_probe(probe).await,
            Err(error) => Err(error),
        };
        return rpc_response(&request, &app.catalog, Some(outcome));
    }
    if extension_worker::lists_profiles(&request) {
        let peers = app.bridge.list().await;
        let outcome = extension_worker::list_profiles(&app.extension_profiles, &peers).await;
        return rpc_response(&request, &app.catalog, Some(Ok(outcome)));
    }
    if let Some(call) = native_extensions::plan(&app.extension_profiles, &request, &headers) {
        let outcome = match call {
            Ok(call) => native_extensions::run(call, &app.bridge, &app.catalog).await,
            Err(error) => Err(error),
        };
        return rpc_response(&request, &app.catalog, Some(outcome));
    }
    if let Some(read) = extension_reads::plan(&app.extension_profiles, &request) {
        let outcome = match read {
            Ok(command) => app.bridge.command(command).await,
            Err(error) => Err(error),
        };
        return rpc_response(&request, &app.catalog, Some(outcome));
    }
    let client = headers
        .get("x-bezbrowser-client-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("default");
    if !modern && request["method"] == "tools/list" {
        task_runtime::advertise(&mut catalog, &peers);
    }
    let browser_result = if request["jsonrpc"] == "2.0" && request["method"] == "tools/call" {
        tabs::execute(&app, client, &request["params"], peers).await
    } else {
        None
    };
    rpc_response(&request, &catalog, browser_result)
}

fn rpc_response(
    request: &Value,
    catalog: &Value,
    result: Option<Result<Value, Value>>,
) -> Response {
    match protocol::reply(request, catalog, result) {
        Some(v) => Json(v).into_response(),
        None => Response::builder().status(202).body(Body::empty()).unwrap(),
    }
}
fn open_config(path: &std::path::Path) -> Result<fs::File> {
    let file = fs::File::open(path)?;
    ensure!(
        file.metadata()?.permissions().mode() & 0o077 == 0,
        "config must be private"
    );
    Ok(file)
}

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    use std::{env, path::Path};
    let args: Vec<_> = env::args().skip(1).collect();
    if args.first().is_some_and(|command| command == "serve") {
        ensure!(
            args.len() == 3 && args[1] == "--config",
            "expected serve --config PATH"
        );
        return serve(Path::new(&args[2])).await;
    }

    let args = stdio_wire::args(&args)?;
    let path = stdio_wire::config_path(
        args.config,
        env::var_os("BEZBROWSER_CONFIG").as_deref(),
        env::var_os("XDG_CONFIG_HOME").as_deref(),
        env::var_os("HOME").as_deref(),
    )
    .context("no configuration path; set --config")?;
    let config: stdio_wire::Config =
        serde_json::from_reader(open_config(&path)?).context("invalid config")?;
    let endpoint = config.endpoint(args.url)?;
    let client = args
        .client_id
        .map(str::to_owned)
        .unwrap_or_else(new_client_id);
    let session = env::var("CODEX_THREAD_ID")
        .ok()
        .filter(|id| !id.is_empty())
        .unwrap_or_else(new_client_id);
    stdio::run(endpoint, config.bearer_token, client, session).await
}

fn new_client_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

async fn serve(config_path: &std::path::Path) -> Result<()> {
    let config: Config =
        serde_json::from_reader(open_config(config_path)?).context("invalid config")?;
    config.validate()?;
    let socket = tokio::net::TcpListener::bind((config.host.as_str(), config.port)).await?;
    let port = socket.local_addr()?.port();
    let app = Arc::new(App {
        extension_profiles: config.extension_profiles,
        receipts: receipts::Store::open(&config.state_dir)?,
        tasks: task_store::Store::open(&config.state_dir)?,
        subscription_slots: Arc::new(tokio::sync::Semaphore::new(subscriptions::MAX_OPEN)),
        bridge: bezbrowser_bridge::Bridge::new(config.device_key),
        leases: lease_store::Store::open(std::path::Path::new(&config.state_dir))?,
        port,
        auth: format!("Bearer {}", config.bearer_token),
        catalog: serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/catalog.json")))?,
    });
    let router = Router::new()
        .route("/health", get(health))
        .route("/mcp", post(rpc))
        .layer(middleware::from_fn_with_state(app.clone(), guard))
        .with_state(app.clone())
        .merge(app.bridge.clone().router());
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    eprintln!("[bezbrowser] Listening on 127.0.0.1:{port}; MCP /mcp");
    axum::serve(socket, router)
        .with_graceful_shutdown(async move {
            tokio::select! {_=term.recv()=>(),_=tokio::signal::ctrl_c()=>()}
            app.tasks.close_waiters();
        })
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_local_requests() {
        for (host, origin, ok) in [
            ("localhost:9", "http://127.0.0.1:9", true),
            ("localhost:8", "http://localhost:9", false),
            ("localhost:9", "https://foreign.invalid", false),
        ] {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, host.parse().unwrap());
            h.insert(header::ORIGIN, origin.parse().unwrap());
            assert_eq!(boundary(&h, 9), ok)
        }
    }
    #[test]
    fn local_config_only() {
        let mut c = Config {
            host: "127.0.0.1".into(),
            port: 0,
            bearer_token: "x".repeat(32),
            device_key: "a".repeat(64),
            state_dir: "state".into(),
            version: None,
            extension_profiles: vec![],
        };
        assert!(c.validate().is_ok());
        c.host = "0.0.0.0".into();
        assert!(c.validate().is_err());
    }
}
