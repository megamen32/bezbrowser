//! Pure decisions for the newline-delimited MCP client.

use anyhow::{Result, bail, ensure};
use reqwest::{Url, header::HeaderMap};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{ffi::OsStr, path::PathBuf};

pub const MAX_INPUT: usize = 4 * 1024 * 1024;
pub const MAX_FRAME: usize = 64 * 1024 * 1024;
pub const MAX_PENDING: usize = 1024;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Args<'a> {
    pub config: Option<&'a str>,
    pub url: Option<&'a str>,
    pub client_id: Option<&'a str>,
}

pub fn args(argv: &[String]) -> Result<Args<'_>> {
    let mut args = Args::default();
    let mut parts = argv.iter().map(String::as_str).peekable();
    if parts.peek() == Some(&"stdio") {
        parts.next();
    }
    while let Some(arg) = parts.next() {
        let (key, inline) = arg
            .split_once('=')
            .map_or((arg, None), |(key, val)| (key, Some(val)));
        let dest = match key {
            "--config" => &mut args.config,
            "--url" => &mut args.url,
            "--client-id" => &mut args.client_id,
            _ => bail!("expected stdio [--config PATH] [--url URL] [--client-id ID]"),
        };
        ensure!(dest.is_none(), "duplicate stdio option: {key}");
        let val = inline.or_else(|| parts.next_if(|s| !s.starts_with("--")));
        let Some(val) = val.filter(|s| !s.is_empty()) else {
            bail!("missing value for {key}")
        };
        *dest = Some(val);
    }
    ensure!(
        args.client_id.is_none_or(valid_client_id),
        "Invalid --client-id"
    );
    Ok(args)
}

pub fn config_path(
    option: Option<&str>,
    configured: Option<&OsStr>,
    xdg: Option<&OsStr>,
    home: Option<&OsStr>,
) -> Option<PathBuf> {
    option
        .map(PathBuf::from)
        .or_else(|| configured.map(PathBuf::from))
        .or_else(|| {
            xdg.map(PathBuf::from)
                .or_else(|| home.map(|path| PathBuf::from(path).join(".config")))
                .map(|config| config.join("bezbrowser/config.json"))
        })
}

fn valid_client_id(id: &str) -> bool {
    id.len() <= 128
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub bearer_token: String,
    host: Option<String>,
    port: Option<u16>,
    server_url: Option<String>,
    mcp_path: Option<String>,
}

impl Config {
    pub fn endpoint(&self, override_url: Option<&str>) -> Result<Url> {
        ensure!(
            self.bearer_token.len() >= 32 && !self.bearer_token.contains(char::is_whitespace),
            "invalid bearer token"
        );
        let url = if let Some(remote) = override_url.or(self.server_url.as_deref()) {
            Url::parse(remote).map_err(|_| anyhow::anyhow!("invalid MCP URL"))?
        } else {
            let host = match self.host.as_deref().unwrap_or("127.0.0.1") {
                "0.0.0.0" | "::" | "[::]" => "127.0.0.1",
                host => host,
            };
            let host = if host.contains(':') && !host.starts_with('[') {
                format!("[{host}]")
            } else {
                host.to_owned()
            };
            let mut url = Url::parse("http://127.0.0.1").unwrap();
            url.set_host(Some(&host))
                .map_err(|_| anyhow::anyhow!("invalid MCP host"))?;
            url.set_port(Some(self.port.unwrap_or(17865)))
                .map_err(|_| anyhow::anyhow!("invalid MCP port"))?;
            url.set_path(self.mcp_path.as_deref().unwrap_or("/mcp"));
            url
        };
        ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.has_host()
                && url.username().is_empty()
                && url.password().is_none()
                && url.fragment().is_none(),
            "MCP URL must be HTTP(S), without user information or a fragment"
        );
        Ok(url)
    }
}

pub enum Input {
    Ignore,
    Reject(Value),
    Cancel(String),
    Forward(Call),
}

pub struct Call {
    pub message: Value,
    pub key: Option<String>,
    pub serial: bool,
    pub shared: Option<bool>,
}

fn request_key(id: &Value) -> Option<String> {
    (id.is_null() || id.is_string() || id.is_number()).then(|| id.to_string())
}

pub fn error(id: &Value, code: i32, message: impl Into<String>) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message.into()}})
}

pub fn parse(input: Result<Vec<u8>, ()>) -> Input {
    let Ok(bytes) = input else {
        return Input::Reject(error(&Value::Null, -32600, "MCP request exceeds 4 MiB"));
    };
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Input::Ignore;
    }
    let Ok(message) = serde_json::from_slice::<Value>(&bytes) else {
        return Input::Reject(error(&Value::Null, -32700, "Invalid JSON"));
    };
    let id = message.get("id");
    let key = id.and_then(request_key);
    let Some(method) = message["method"]
        .as_str()
        .filter(|_| message["jsonrpc"] == "2.0" && (id.is_none() || key.is_some()))
    else {
        let id = id.filter(|_| key.is_some()).unwrap_or(&Value::Null);
        return Input::Reject(error(
            id,
            -32600,
            "Expected a JSON-RPC request or notification",
        ));
    };
    let params = &message["params"];
    if method == "notifications/cancelled" {
        return params
            .get("requestId")
            .and_then(request_key)
            .map_or(Input::Ignore, Input::Cancel);
    }
    let serial = method == "tools/call"
        && !(params["name"] == "browser_chat" && params["arguments"]["action"] == "wait");
    let shared = matches!(method, "initialize" | "server/discover").then(|| {
        let info = params
            .get("clientInfo")
            .filter(|value| !value.is_null())
            .unwrap_or(&params["_meta"]["io.modelcontextprotocol/clientInfo"]);
        info["name"] == "shellmcp-go"
    });
    Input::Forward(Call {
        message,
        key,
        serial,
        shared,
    })
}

pub fn request_headers(
    message: &Value,
    legacy: Option<&str>,
    shared: bool,
    client: &str,
    session: &str,
) -> Result<HeaderMap> {
    let method = message["method"].as_str().unwrap_or_default();
    let params = &message["params"];
    let version = params["_meta"]["io.modelcontextprotocol/protocolVersion"].as_str();
    let mut headers = HeaderMap::new();
    headers.insert("content-type", "application/json".parse()?);
    headers.insert("accept", "application/json, text/event-stream".parse()?);
    headers.insert("x-bezbrowser-client-id", client.parse()?);
    if shared {
        headers.insert("x-bezbrowser-session-mode", "shared".parse()?);
    } else {
        headers.insert("x-bezbrowser-session-id", session.parse()?);
    }
    if let Some(version) = version.or(legacy) {
        headers.insert("mcp-protocol-version", version.parse()?);
    }
    if version.is_some_and(|version| version >= "2026-07-28") || method == "server/discover" {
        headers.insert("mcp-method", method.parse()?);
        let name = match method {
            m if m.starts_with("tasks/") => &params["taskId"],
            "resources/read" => &params["uri"],
            _ => &params["name"],
        };
        if let Some(name) = name.as_str() {
            headers.insert("mcp-name", name.parse()?);
        }
    }
    Ok(headers)
}

#[derive(Debug, PartialEq, Eq)]
pub enum Dispatch {
    Duplicate,
    Full,
    Queue,
    Start,
}

pub fn dispatch(call: &Call, duplicate: bool, count: usize, tool_running: bool) -> Dispatch {
    if duplicate {
        Dispatch::Duplicate
    } else if count >= MAX_PENDING {
        Dispatch::Full
    } else if call.serial && tool_running {
        Dispatch::Queue
    } else {
        Dispatch::Start
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum BodyKind {
    Empty,
    Json,
    Events,
}

pub fn body_kind(status: u16, content_type: &str) -> BodyKind {
    if matches!(status, 202 | 204) {
        BodyKind::Empty
    } else if content_type
        .split(';')
        .next()
        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/event-stream"))
    {
        BodyKind::Events
    } else {
        BodyKind::Json
    }
}

pub fn daemon_error(status: u16) -> String {
    if status == 401 {
        "bezbrowser daemon rejected the configured bearer token".into()
    } else {
        format!("bezbrowser daemon returned HTTP {status}")
    }
}

pub fn response(bytes: &[u8]) -> Option<Value> {
    serde_json::from_slice::<Value>(bytes)
        .ok()
        .filter(|v| v["jsonrpc"] == "2.0")
}

/// Split arbitrarily chunked LF frames, without retaining an oversized line.
/// An oversized line produces exactly one error, at its end, then resynchronizes.
pub struct Lines {
    pending: Vec<u8>,
    oversized: bool,
    limit: usize,
}

impl Lines {
    pub fn new(limit: usize) -> Self {
        Self {
            pending: Vec::new(),
            oversized: false,
            limit,
        }
    }

    pub fn push(&mut self, input: &[u8]) -> (usize, Option<Result<Vec<u8>, ()>>) {
        let end = input.iter().position(|byte| *byte == b'\n');
        let data = &input[..end.unwrap_or(input.len())];
        if data.len() > self.limit - self.pending.len() {
            self.oversized = true;
            self.pending.clear();
        }
        if !self.oversized {
            self.pending.extend_from_slice(data);
        }
        if let Some(end) = end {
            (end + 1, Some(self.finish()))
        } else {
            (input.len(), None)
        }
    }

    pub fn eof(&mut self) -> Option<Result<Vec<u8>, ()>> {
        (self.oversized || !self.pending.is_empty()).then(|| self.finish())
    }

    fn finish(&mut self) -> Result<Vec<u8>, ()> {
        if std::mem::take(&mut self.oversized) {
            Err(())
        } else {
            let mut line = std::mem::take(&mut self.pending);
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            Ok(line)
        }
    }
}

#[derive(Default)]
pub struct Event {
    data: Vec<u8>,
    has_data: bool,
}

impl Event {
    pub fn line(&mut self, line: &[u8], limit: usize) -> Result<Option<Vec<u8>>> {
        if line.is_empty() {
            self.has_data = false;
            return Ok((!self.data.is_empty()).then(|| std::mem::take(&mut self.data)));
        }
        let Some(data) = line.strip_prefix(b"data:") else {
            return Ok(None);
        };
        let data = data.strip_prefix(b" ").unwrap_or(data);
        ensure!(
            data.len() + self.data.len() + usize::from(self.has_data) <= limit,
            "MCP response frame exceeds 64 MiB"
        );
        if self.has_data {
            self.data.push(b'\n');
        }
        self.has_data = true;
        self.data.extend_from_slice(data);
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_path_uses_cli_then_config_env_then_user_directory() {
        for (cli, env, xdg, home, expected) in [
            (
                Some("cli"),
                Some("env"),
                Some("xdg"),
                Some("home"),
                Some("cli"),
            ),
            (None, Some("env"), Some("xdg"), Some("home"), Some("env")),
            (
                None,
                None,
                Some("xdg"),
                Some("home"),
                Some("xdg/bezbrowser/config.json"),
            ),
            (
                None,
                None,
                None,
                Some("home"),
                Some("home/.config/bezbrowser/config.json"),
            ),
            (None, None, None, None, None),
        ] {
            assert_eq!(
                config_path(
                    cli,
                    env.map(OsStr::new),
                    xdg.map(OsStr::new),
                    home.map(OsStr::new)
                ),
                expected.map(PathBuf::from)
            );
        }
    }

    #[test]
    fn cli_and_endpoint() {
        for (input, config, id, valid) in [
            (vec![], None, None, true),
            (
                vec!["stdio", "--client-id", "agent:1", "--config=test"],
                Some("test"),
                Some("agent:1"),
                true,
            ),
            (vec!["--config", "--url=x"], None, None, false),
            (vec!["--client-id=-agent"], None, None, false),
            (vec!["--config=a", "--config=b"], None, None, false),
        ] {
            let input: Vec<_> = input.into_iter().map(str::to_owned).collect();
            let got = args(&input);
            assert_eq!(got.is_ok(), valid);
            if let Ok(got) = got {
                assert_eq!((got.config, got.client_id), (config, id));
            }
        }
        for (host, configured, override_url, expected) in [
            ("::", None, None, Some("http://127.0.0.1:321/agent")),
            ("::1", None, None, Some("http://[::1]:321/agent")),
            (
                "127.0.0.1",
                Some("https://example.test/mcp"),
                None,
                Some("https://example.test/mcp"),
            ),
            (
                "127.0.0.1",
                Some("https://example.test/mcp"),
                Some("http://localhost:3000/mcp"),
                Some("http://localhost:3000/mcp"),
            ),
            ("127.0.0.1", None, Some("ftp://example.test/mcp"), None),
            (
                "127.0.0.1",
                None,
                Some("https://name:secret@example.test/mcp"),
                None,
            ),
        ] {
            let config = Config {
                bearer_token: "x".repeat(32),
                host: Some(host.into()),
                port: Some(321),
                server_url: configured.map(str::to_owned),
                mcp_path: Some("/agent".into()),
            };
            assert_eq!(
                config.endpoint(override_url).ok().as_ref().map(Url::as_str),
                expected
            );
        }
    }

    #[test]
    fn classify_inputs_and_dispatch() {
        for (input, expected) in [
            (" \r\t", ("ignored", None, None)),
            ("{", ("error", Some("-32700".into()), None)),
            (
                r#"{"jsonrpc":"2.0","id":[],"method":"ping"}"#,
                ("error", Some("-32600".into()), None),
            ),
            (
                r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"x"}}"#,
                ("cancel", Some(r#""x""#.into()), None),
            ),
            (
                r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_status"}}"#,
                ("serial", Some("1".into()), None),
            ),
            (
                r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_chat","arguments":{"action":"wait"}}}"#,
                ("parallel", Some("1".into()), None),
            ),
            (
                r#"{"jsonrpc":"2.0","method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/clientInfo":{"name":"shellmcp-go"}}}}"#,
                ("parallel", None, Some(true)),
            ),
        ] {
            let got = match parse(Ok(input.as_bytes().to_vec())) {
                Input::Ignore => ("ignored", None, None),
                Input::Reject(error) => ("error", Some(error["error"]["code"].to_string()), None),
                Input::Cancel(key) => ("cancel", Some(key), None),
                Input::Forward(call) => (
                    if call.serial { "serial" } else { "parallel" },
                    call.key,
                    call.shared,
                ),
            };
            assert_eq!(got, expected, "{input}");
        }
        assert!(matches!(parse(Err(())), Input::Reject(e) if e["error"]["code"] == -32600));
        for (serial, duplicate, count, running, expected) in [
            (true, false, 1, true, Dispatch::Queue),
            (true, true, 1, true, Dispatch::Duplicate),
            (true, false, MAX_PENDING, false, Dispatch::Full),
            (false, false, 1, true, Dispatch::Start),
            (true, false, 0, false, Dispatch::Start),
        ] {
            let call = Call {
                message: Value::Null,
                key: None,
                serial,
                shared: None,
            };
            assert_eq!(dispatch(&call, duplicate, count, running), expected);
        }
    }

    #[test]
    fn request_and_response_metadata() {
        for (method, version, legacy, name, shared) in [
            ("tools/call", None, Some("2025-11-25"), None, false),
            ("tools/call", Some("2026-07-28"), None, Some("tool"), false),
            ("tasks/get", Some("2026-07-28"), None, Some("task"), true),
            (
                "resources/read",
                Some("2026-07-28"),
                None,
                Some("uri"),
                false,
            ),
            ("server/discover", None, None, Some("tool"), true),
        ] {
            let req = json!({"method":method,"params":{"_meta":{"io.modelcontextprotocol/protocolVersion":version},"name":"tool","taskId":"task","uri":"uri"}});
            let h = request_headers(&req, legacy, shared, "client", "session").unwrap();
            let val = |key| h.get(key).map(|v| v.to_str().unwrap());
            assert_eq!(val("mcp-protocol-version"), version.or(legacy));
            assert_eq!(val("mcp-method"), name.map(|_| method));
            assert_eq!(val("mcp-name"), name);
            assert_eq!(val("x-bezbrowser-session-mode"), shared.then_some("shared"));
            assert_eq!(
                val("x-bezbrowser-session-id"),
                (!shared).then_some("session")
            );
            assert_eq!(val("x-bezbrowser-client-id"), Some("client"));
        }
        for (status, mime, expected) in [
            (204, "text/event-stream", BodyKind::Empty),
            (202, "", BodyKind::Empty),
            (200, "text/event-stream; charset=utf-8", BodyKind::Events),
            (401, "application/json", BodyKind::Json),
        ] {
            assert_eq!(body_kind(status, mime), expected);
        }
        assert!(daemon_error(401).contains("bearer token"));
        assert_eq!(daemon_error(502), "bezbrowser daemon returned HTTP 502");
        for (input, valid) in [
            (r#"{"jsonrpc":"2.0","id":1}"#, true),
            (r#"{"error":"unauthorized"}"#, false),
            ("{", false),
        ] {
            assert_eq!(response(input.as_bytes()).is_some(), valid);
        }
        assert_eq!(error(&json!(1), -32700, "message")["id"], 1);
    }

    #[test]
    fn lines_resynchronize_and_sse_joins_only_data_fields() {
        let mut lines = Lines::new(4);
        for (input, used, expected) in [
            (&b"a\r"[..], 2, None),
            (&b"\nxy\n"[..], 1, Some(Ok(b"a".to_vec()))),
            (&b"xy\n"[..], 3, Some(Ok(b"xy".to_vec()))),
            (&b"too long"[..], 8, None),
            (&b"tail\nz"[..], 5, Some(Err(()))),
            (&b"z"[..], 1, None),
        ] {
            assert_eq!(lines.push(input), (used, expected));
        }
        assert_eq!(lines.eof(), Some(Ok(b"z".to_vec())));
        assert_eq!(lines.eof(), None);

        let mut event = Event::default();
        for (input, expected) in [
            (&b": ping"[..], None),
            (&b"id: 1"[..], None),
            (&b"data: ab"[..], None),
            (&b"data:cd"[..], None),
            (&b""[..], Some(b"ab\ncd".to_vec())),
            (&b""[..], None),
        ] {
            assert_eq!(event.line(input, 5).unwrap(), expected);
        }
        assert!(event.line(b"data:abcdef", 5).is_err());
    }
}
