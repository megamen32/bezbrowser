//! Transport for the configured one-shot native worker. Read-only calls may be
//! cancelled; mutations use the worker's durable journal and physical-profile lock.
use anyhow::{ensure, Result};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

const MAX_REQUEST: usize = 1024 * 1024;
const MAX_OUTPUT: usize = 8 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub(crate) id: String,
    native_id: Option<String>,
    pub(crate) browser_id: Option<String>,
    state_dir: Option<String>,
    executor: Executor,
    // These are protected config values, interpreted by the unchanged worker.
    #[serde(flatten)]
    binding: Map<String, Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Executor {
    command: String,
    args: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    timeout_ms: Option<u64>,
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() <= 128
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
}

fn absolute(path: &str) -> bool {
    !path.contains('\0') && Path::new(path).is_absolute()
}

pub fn validate_profiles(profiles: &[Profile]) -> Result<()> {
    let (mut ids, mut browsers) = (HashSet::new(), HashSet::new());
    for profile in profiles {
        ensure!(
            valid_id(&profile.id) && ids.insert(&profile.id),
            "invalid or duplicate native profile ID"
        );
        ensure!(
            profile.native_id.as_deref().is_none_or(valid_id),
            "invalid native binding ID"
        );
        if let Some(browser) = &profile.browser_id {
            ensure!(
                valid_id(browser) && browsers.insert(browser),
                "invalid or duplicate native browser ID"
            );
        }
        let binding = &profile.binding;
        ensure!(
            binding
                .get("expectedHost")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty() && !s.contains('\0'))
                && binding
                    .get("expectedUid")
                    .and_then(Value::as_u64)
                    .is_some_and(|uid| uid <= MAX_SAFE_INTEGER),
            "native profile requires expectedHost and expectedUid"
        );
        ensure!(
            binding
                .get("userDataDir")
                .and_then(Value::as_str)
                .is_some_and(absolute)
                && binding
                    .get("directory")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty()
                        && s != "."
                        && s != ".."
                        && !s.contains(['/', '\\', '\0']))
                && profile.state_dir.as_deref().is_none_or(absolute),
            "invalid native profile path"
        );
        let exe = &profile.executor;
        ensure!(
            absolute(&exe.command)
                && exe.args.iter().all(|s| !s.contains('\0'))
                && exe.env.iter().all(|(k, v)| {
                    k.as_bytes()
                        .first()
                        .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
                        && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                        && !v.contains('\0')
                })
                && exe
                    .timeout_ms
                    .is_none_or(|ms| (1000..=MAX_SAFE_INTEGER).contains(&ms)),
            "invalid native executor configuration"
        );
    }
    Ok(())
}

#[derive(Debug)]
pub struct Probe<'a> {
    profile: &'a Profile,
    input: Vec<u8>,
    deadline: Duration,
}

const MAX_LOCAL_STATE: u64 = 8 * 1024 * 1024;

pub fn lists_profiles(request: &Value) -> bool {
    let params = &request["params"];
    request["jsonrpc"] == "2.0"
        && request["method"] == "tools/call"
        && params["name"] == "browser_profiles"
        && params.get("arguments").is_none_or(|args| {
            args.is_object() && args.get("action").is_none_or(|action| action == "list")
        })
}

fn local_state_roots(profiles: &[Profile]) -> Vec<&str> {
    let mut seen = HashSet::new();
    profiles
        .iter()
        .filter_map(|profile| profile.binding["userDataDir"].as_str())
        .filter(|root| seen.insert(*root))
        .collect()
}

fn inventory(profiles: &[Profile], peers: &[Value], local_state: &[(&str, &[u8])]) -> Value {
    let mapped: HashSet<_> = profiles
        .iter()
        .filter_map(|p| p.browser_id.as_deref())
        .collect();
    let connected: HashSet<_> = peers
        .iter()
        .filter_map(|p| p["browserId"].as_str())
        .collect();
    let configured: HashSet<_> = profiles
        .iter()
        .filter_map(|p| {
            Some((
                p.binding["userDataDir"].as_str()?,
                p.binding["directory"].as_str()?,
            ))
        })
        .collect();
    let mut rows: Vec<_> = profiles.iter().map(|p| {
        let config = &p.binding;
        let mut row = json!({
            "profileId":p.id, "host":config["expectedHost"], "uid":config["expectedUid"],
            "browser":config.get("browser").and_then(Value::as_str).unwrap_or("chrome"),
            "userDataDir":config["userDataDir"], "directory":config["directory"],
            "nativeExecutorConfigured":true,
            "browserConnected":p.browser_id.as_deref().is_some_and(|id| connected.contains(id)),
            "restartScope":"browser", "fileUpdateScope":"extension",
            "lifecycle":config.get("lifecycle").and_then(|v| v["mode"].as_str()).unwrap_or("ordinary")
        });
        if let Some(id) = &p.browser_id { row["browserId"] = json!(id); }
        if let Some(id) = &p.native_id { row["nativeId"] = json!(id); }
        row
    }).collect();
    for &(root, bytes) in local_state {
        let Ok(state) = serde_json::from_slice::<Value>(bytes) else {
            continue;
        };
        let Some(entries) = state["profile"]["info_cache"].as_object() else {
            continue;
        };
        for (dir, descriptor) in entries {
            if configured.contains(&(root, dir.as_str())) {
                continue;
            }
            let mut row = json!({
                "profileId":dir, "directory":dir, "userDataDir":root, "browserConnected":false,
                "nativeExecutorConfigured":false, "restartScope":"browser",
                "fileUpdateScope":"extension", "discovered":true
            });
            if let Some(name) = descriptor["name"].as_str().filter(|name| !name.is_empty()) {
                row["name"] = json!(name);
            }
            rows.push(row);
        }
    }
    let unmapped: Vec<_> = peers
        .iter()
        .filter(|p| {
            p["browserId"]
                .as_str()
                .is_some_and(|id| !mapped.contains(id))
        })
        .map(|p| {
            json!({"browserId":p["browserId"], "browserLabel":p["browserLabel"],
            "nativeExecutorConfigured":false})
        })
        .collect();
    json!({"profiles":rows, "browsersWithoutNativeExecutor":unmapped, "localServerRequired":false})
}

fn read_local_state(root: &str) -> std::io::Result<Vec<u8>> {
    let path = PathBuf::from(root).join("Local State");
    if !path.metadata()?.is_file() {
        return Ok(Vec::new());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(MAX_LOCAL_STATE + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_LOCAL_STATE {
        bytes.clear();
    }
    Ok(bytes)
}

pub async fn list_profiles(profiles: &[Profile], peers: &[Value]) -> Value {
    let roots: Vec<_> = local_state_roots(profiles)
        .into_iter()
        .map(str::to_owned)
        .collect();
    let observations = tokio::task::spawn_blocking(move || {
        roots
            .into_iter()
            .map(|root| {
                let bytes = read_local_state(&root).unwrap_or_default();
                (root, bytes)
            })
            .collect::<Vec<_>>()
    })
    .await
    .unwrap_or_default();
    let borrowed: Vec<_> = observations
        .iter()
        .map(|(root, bytes)| (root.as_str(), bytes.as_slice()))
        .collect();
    inventory(profiles, peers, &borrowed)
}

pub(crate) fn fail(code: &str, message: &str) -> Value {
    json!({"code":code,"message":message,"details":{"dispatched":false}})
}

/// Only the MCP probe action can dispatch here. The executable, args, env and
/// profile binding come exclusively from the private server config.
pub fn plan<'a>(profiles: &'a [Profile], request: &Value) -> Option<Result<Probe<'a>, Value>> {
    let args = &request["params"]["arguments"];
    (request["jsonrpc"] == "2.0"
        && request["method"] == "tools/call"
        && request["params"]["name"] == "browser_profiles"
        && args["action"] == "probe")
        .then(|| build_probe(profiles, args))
}

fn build_probe<'a>(profiles: &'a [Profile], args: &Value) -> Result<Probe<'a>, Value> {
    for key in args
        .as_object()
        .into_iter()
        .flatten()
        .map(|(key, _)| key.as_str())
    {
        if !matches!(key, "action" | "profileId" | "browserId" | "timeoutMs") {
            return Err(fail(
                "INVALID_ARGUMENT",
                "Unexpected native probe argument.",
            ));
        }
    }
    let profile = select_profile(profiles, args)?;
    invocation(profile, args, json!({"action":"probe"}))
}

pub(crate) fn select_profile<'a>(
    profiles: &'a [Profile],
    args: &Value,
) -> Result<&'a Profile, Value> {
    let missing = || {
        let mut error = fail(
            "NATIVE_PROFILE_REQUIRED",
            "Choose a configured profile by its exact profileId or browserId.",
        );
        error["details"]["profileIds"] = json!(profiles.iter().map(|p| &p.id).collect::<Vec<_>>());
        error
    };
    let profile = if let Some(id) = args.get("profileId") {
        profiles.iter().find(|p| id == p.id.as_str())
    } else if let Some(id) = args.get("browserId") {
        profiles
            .iter()
            .find(|p| p.browser_id.as_deref().is_some_and(|browser| id == browser))
    } else {
        match profiles {
            [one] => Some(one),
            [] => {
                return Err(fail(
                    "NATIVE_EXECUTOR_UNAVAILABLE",
                    "No native executor is configured.",
                ));
            }
            _ => None,
        }
    }
    .ok_or_else(missing)?;
    if args
        .get("browserId")
        .is_some_and(|id| id.as_str().is_none() || id.as_str() != profile.browser_id.as_deref())
    {
        return Err(fail(
            "PROFILE_IDENTITY_MISMATCH",
            "browserId and profileId identify different profiles.",
        ));
    }
    Ok(profile)
}

pub(crate) fn invocation<'a>(
    profile: &'a Profile,
    args: &Value,
    mut request: Value,
) -> Result<Probe<'a>, Value> {
    let ms = match args.get("timeoutMs") {
        None => profile.executor.timeout_ms.unwrap_or(60_000),
        Some(ms) => ms
            .as_u64()
            .filter(|ms| (1..=MAX_SAFE_INTEGER).contains(ms))
            .ok_or_else(|| fail("INVALID_TIMEOUT", "timeoutMs must be a positive integer."))?,
    };
    let mut binding = profile.binding.clone();
    binding.insert(
        "id".into(),
        json!(profile.native_id.as_ref().unwrap_or(&profile.id)),
    );
    if let Some(browser) = &profile.browser_id {
        binding.insert("browserId".into(), json!(browser));
    }
    request["version"] = json!(1);
    request["profile"] = json!(binding);
    if let Some(state) = &profile.state_dir {
        request["stateDir"] = json!(state);
    }
    let input = serde_json::to_vec(&request).expect("JSON value serializes");
    if input.len() > MAX_REQUEST {
        return Err(fail(
            "REQUEST_TOO_LARGE",
            "The worker request exceeds one MiB.",
        ));
    }
    Ok(Probe {
        profile,
        input,
        deadline: Duration::from_millis(ms),
    })
}

impl Profile {
    pub(crate) fn browser_id(&self) -> Option<&str> {
        self.browser_id.as_deref()
    }
}

#[derive(Debug)]
pub(crate) enum Observation {
    SpawnFailed,
    IoFailed,
    TimedOut,
    OutputLimit,
    Exited { success: bool, output: Vec<u8> },
}

fn receipt(profile: &Profile, observed: Observation) -> Result<Value, Value> {
    let (success, output) = match observed {
        Observation::SpawnFailed => {
            return Err(fail(
                "EXECUTOR_UNAVAILABLE",
                "Could not start the native executor.",
            ));
        }
        Observation::IoFailed => {
            return Err(fail(
                "EXECUTOR_UNAVAILABLE",
                "Could not communicate with the native executor.",
            ));
        }
        Observation::TimedOut => {
            return Err(fail(
                "EXECUTOR_TIMEOUT",
                "Native execution did not finish before its deadline.",
            ));
        }
        Observation::OutputLimit => {
            return Err(fail(
                "EXECUTOR_OUTPUT_LIMIT",
                "Native response exceeded the output budget.",
            ));
        }
        Observation::Exited { success, output } => (success, output),
    };
    let invalid = || {
        fail(
            "EXECUTOR_RESPONSE_INVALID",
            "Expected one complete native probe receipt.",
        )
    };
    decode_receipt(success, &output)
        .ok_or_else(invalid)?
        .map(|result| tag_profile(profile, result))
}

pub(crate) fn decode_receipt(success: bool, output: &[u8]) -> Option<Result<Value, Value>> {
    let body: Value = serde_json::from_slice(output).ok()?;
    match body["ok"].as_bool() {
        Some(false)
            if body["error"]["code"].is_string() && body["error"]["message"].is_string() =>
        {
            Some(Err(body["error"].clone()))
        }
        Some(true) if success && body["result"].is_object() => Some(Ok(body["result"].clone())),
        _ => None,
    }
}

pub(crate) fn tag_profile(profile: &Profile, mut result: Value) -> Value {
    result["profileId"] = json!(profile.id);
    if let Some(browser) = &profile.browser_id {
        result["browserId"] = json!(browser);
    }
    result
}

pub async fn run_probe(probe: Probe<'_>) -> Result<Value, Value> {
    receipt(probe.profile, observe_probe(&probe).await)
}

fn start_worker(probe: &Probe<'_>, kill_on_drop: bool) -> std::io::Result<tokio::process::Child> {
    let executor = &probe.profile.executor;
    Command::new(&executor.command)
        .args(&executor.args)
        .envs(&executor.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(kill_on_drop)
        .spawn()
}

async fn exchange(child: &mut tokio::process::Child, payload: &[u8]) -> Observation {
    let mut input = child.stdin.take().expect("piped stdin");
    let mut output = child
        .stdout
        .take()
        .expect("piped stdout")
        .take(MAX_OUTPUT as u64 + 1);
    let response = tokio::try_join!(
        async move {
            let written = input.write_all(payload).await;
            // The worker waits for EOF before writing its receipt.
            drop(input);
            written.map_err(|_| Observation::IoFailed)
        },
        async move {
            let mut bytes = Vec::new();
            output
                .read_to_end(&mut bytes)
                .await
                .map_err(|_| Observation::IoFailed)?;
            if bytes.len() > MAX_OUTPUT {
                return Err(Observation::OutputLimit);
            }
            Ok(bytes)
        },
        async { child.wait().await.map_err(|_| Observation::IoFailed) },
    );
    match response {
        Ok(((), output, status)) => Observation::Exited {
            success: status.success(),
            output,
        },
        Err(failure) => failure,
    }
}

async fn observe_probe(probe: &Probe<'_>) -> Observation {
    let Ok(mut child) = start_worker(probe, true) else {
        return Observation::SpawnFailed;
    };
    match tokio::time::timeout(probe.deadline, exchange(&mut child, &probe.input)).await {
        Ok(exited @ Observation::Exited { .. }) => exited,
        Ok(failure) => {
            let _ = child.kill().await;
            failure
        }
        Err(_) => {
            let _ = child.kill().await;
            Observation::TimedOut
        }
    }
}

pub(crate) async fn observe_mutation(probe: Probe<'_>) -> Observation {
    let Ok(mut child) = start_worker(&probe, false) else {
        return Observation::SpawnFailed;
    };
    let Probe {
        input, deadline, ..
    } = probe;
    // Keep stdin, stdout and reaping independent of the RPC's lifetime.
    // Dropping a Tokio JoinHandle does not cancel the underlying task.
    let collector = tokio::spawn(async move {
        let observed = exchange(&mut child, &input).await;
        let _ = child.wait().await; // reap even if the exchange failed
        observed
    });
    match tokio::time::timeout(deadline, collector).await {
        Ok(Ok(observed)) => observed,
        Ok(Err(_)) => Observation::IoFailed,
        Err(_) => Observation::TimedOut,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile() -> Value {
        json!({"id":"fixture","nativeId":"physical","browserId":"browser","expectedHost":"fixture",
            "expectedUid":1000,"userDataDir":"/fixture","directory":"Default","stateDir":"/worker-state",
            "executor":{"command":"/executor","args":["worker.mjs"],"timeoutMs":2345}})
    }

    #[test]
    fn protected_configuration() {
        for (field, invalid) in [
            ("id", json!("..")),
            ("nativeId", json!("")),
            ("browserId", json!("has whitespace")),
            ("expectedHost", json!("")),
            ("expectedUid", json!(-1)),
            ("userDataDir", json!("relative")),
            ("directory", json!("../elsewhere")),
            ("stateDir", json!("relative")),
            ("executor", json!({"command":"node","args":[]})),
            (
                "executor",
                json!({"command":"/executor","args":[],"env":{"bad=key":"value"}}),
            ),
            (
                "executor",
                json!({"command":"/executor","args":[],"timeoutMs":999}),
            ),
        ] {
            let mut raw = profile();
            raw[field] = invalid;
            let profiles = serde_json::from_value::<Vec<Profile>>(json!([raw]));
            assert!(
                profiles.is_ok_and(|p| validate_profiles(&p).is_err()),
                "{field}"
            );
        }
        assert!(validate_profiles(&[serde_json::from_value(profile()).unwrap()]).is_ok());
        let duplicate: Vec<Profile> =
            serde_json::from_value(json!([profile(), profile()])).unwrap();
        assert!(validate_profiles(&duplicate).is_err());
    }

    #[test]
    fn only_an_inventory_call_requests_local_state() {
        for (name, args, expected) in [
            ("browser_profiles", json!({}), true),
            ("browser_profiles", json!({"action":"list"}), true),
            ("browser_profiles", json!({"action":"probe"}), false),
            ("browser_profiles", json!({"action":null}), false),
            ("browser_profiles", json!([]), false),
            ("browser_extensions", json!({"action":"list"}), false),
        ] {
            let request = json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":name,"arguments":args}});
            assert_eq!(lists_profiles(&request), expected, "{request}");
        }
    }

    #[test]
    fn inventory_merges_only_public_profile_and_browser_descriptors() {
        let p = profile();
        let mut second = p.clone();
        second["id"] = json!("sibling");
        second["directory"] = json!("Profile 1");
        second.as_object_mut().unwrap().remove("browserId");
        let profiles = [p, second].map(|p| serde_json::from_value(p).unwrap());
        assert_eq!(local_state_roots(&profiles), vec!["/fixture"]);
        let peers = [
            json!({"browserId":"browser","browserLabel":"Connected","epoch":"hidden"}),
            json!({"browserId":"extra","browserLabel":"Other","tabTools":[{}]}),
        ];
        for (bytes, count) in [
            (br#"{"profile":{"info_cache":{"Default":{"name":"Ignore"},"Profile 2":{"name":"New"}}}}"#.as_slice(), 3),
            (b"partial", 2),
            (br#"{"profile":{"info_cache":null}}"#, 2),
        ] {
            let result = inventory(&profiles, &peers, &[("/fixture", bytes)]);
            assert_eq!(result["profiles"].as_array().unwrap().len(), count);
            assert_eq!(result["profiles"][0]["browserConnected"], true);
            assert_eq!(result["profiles"][0]["nativeExecutorConfigured"], true);
            assert_eq!(result["profiles"][0]["nativeId"], "physical");
            assert!(result["profiles"][0].get("executor").is_none());
            assert!(result["profiles"][0].get("stateDir").is_none());
            assert!(result["profiles"][1].get("browserId").is_none());
            assert_eq!(result["profiles"][1]["browserConnected"], false);
            if count == 3 {
                assert_eq!(result["profiles"][2], json!({
                    "profileId":"Profile 2","directory":"Profile 2","name":"New","userDataDir":"/fixture",
                    "browserConnected":false,"nativeExecutorConfigured":false,"restartScope":"browser",
                    "fileUpdateScope":"extension","discovered":true
                }));
            }
            assert_eq!(result["browsersWithoutNativeExecutor"], json!([
                {"browserId":"extra","browserLabel":"Other","nativeExecutorConfigured":false}
            ]));
        }
    }

    #[test]
    fn only_a_probe_builds_a_worker_request_from_config() {
        let profiles = [serde_json::from_value(profile()).unwrap()];
        let rpc = |name, args| json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":name,"arguments":args}});
        for (name, args) in [
            ("browser_profiles", json!({"action":"list"})),
            ("browser_extensions", json!({"action":"install"})),
            ("browser_extensions", json!({"action":"probe"})),
        ] {
            assert!(plan(&profiles, &rpc(name, args)).is_none());
        }
        for (args, ms) in [
            (json!({"action":"probe"}), 2345),
            (json!({"action":"probe","browserId":"browser"}), 2345),
            (
                json!({"action":"probe","profileId":"fixture","timeoutMs":10}),
                10,
            ),
        ] {
            let probe = plan(&profiles, &rpc("browser_profiles", args))
                .unwrap()
                .unwrap();
            assert_eq!(probe.deadline, Duration::from_millis(ms));
            assert_eq!(
                serde_json::from_slice::<Value>(&probe.input).unwrap(),
                json!({"version":1,"action":"probe","stateDir":"/worker-state",
                    "profile":{"id":"physical","browserId":"browser","expectedHost":"fixture","expectedUid":1000,
                        "userDataDir":"/fixture","directory":"Default"}})
            );
        }
        for (configured, args, code) in [
            (
                profiles.as_slice(),
                json!({"action":"probe","profileId":"missing"}),
                "NATIVE_PROFILE_REQUIRED",
            ),
            (
                &[],
                json!({"action":"probe"}),
                "NATIVE_EXECUTOR_UNAVAILABLE",
            ),
            (
                &profiles,
                json!({"action":"probe","profileId":"fixture","browserId":"other"}),
                "PROFILE_IDENTITY_MISMATCH",
            ),
            (
                &profiles,
                json!({"action":"probe","executor":{"command":"/other"}}),
                "INVALID_ARGUMENT",
            ),
            (
                &profiles,
                json!({"action":"probe","timeoutMs":0}),
                "INVALID_TIMEOUT",
            ),
        ] {
            let outcome = plan(configured, &rpc("browser_profiles", args)).unwrap();
            assert_eq!(outcome.unwrap_err()["code"], code);
        }
    }

    #[test]
    fn only_complete_receipts_are_returned() {
        let profile = serde_json::from_value(profile()).unwrap();
        let exited = |success, output: &str| Observation::Exited {
            success,
            output: output.as_bytes().to_vec(),
        };
        for (observed, code) in [
            (Observation::SpawnFailed, "EXECUTOR_UNAVAILABLE"),
            (Observation::IoFailed, "EXECUTOR_UNAVAILABLE"),
            (Observation::TimedOut, "EXECUTOR_TIMEOUT"),
            (Observation::OutputLimit, "EXECUTOR_OUTPUT_LIMIT"),
            (exited(true, "log then JSON"), "EXECUTOR_RESPONSE_INVALID"),
            (exited(true, r#"{"ok":true}"#), "EXECUTOR_RESPONSE_INVALID"),
            (
                exited(false, r#"{"ok":true,"result":{}}"#),
                "EXECUTOR_RESPONSE_INVALID",
            ),
            (
                exited(
                    false,
                    r#"{"ok":false,"error":{"code":"HOST_MISMATCH","message":"wrong host"}}"#,
                ),
                "HOST_MISMATCH",
            ),
        ] {
            assert_eq!(receipt(&profile, observed).unwrap_err()["code"], code);
        }
        assert_eq!(
            receipt(
                &profile,
                exited(true, r#"{"ok":true,"result":{"closed":true}}"#)
            )
            .unwrap(),
            json!({"profileId":"fixture","browserId":"browser","closed":true})
        );
    }
}
