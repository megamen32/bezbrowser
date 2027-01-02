//! Single-profile, no-restart native extension operations. The existing worker
//! owns the idempotency record and the lock across executors and daemon restarts.
use crate::extension_worker::{self as worker, Observation, Probe, Profile, fail};
use axum::http::HeaderMap;
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    Install,
    Update,
    Uninstall,
    Status,
}

#[derive(Debug)]
pub(crate) struct Call<'a> {
    action: Action,
    profile: &'a Profile,
    request_id: &'a str,
    worker_id: String,
    invocation: Probe<'a>,
    extension_id: Option<&'a str>,
    verification_timeout_ms: u64,
}

fn action(profiles: &[Profile], request: &Value) -> Option<Action> {
    let params = &request["params"];
    if request["jsonrpc"] != "2.0"
        || request["method"] != "tools/call"
        || params["name"] != "browser_extensions"
    {
        return None;
    }
    let args = &params["arguments"];
    match args["action"].as_str()? {
        "install" => Some(Action::Install),
        "update" => Some(Action::Update),
        "status" => Some(Action::Status),
        "uninstall"
            if ["profile", "profileIds", "profileId"]
                .iter()
                .any(|k| args.get(k).is_some())
                || args["browserId"]
                    .as_str()
                    .is_some_and(|id| profiles.iter().any(|p| p.browser_id() == Some(id))) =>
        {
            Some(Action::Uninstall)
        }
        // Never infer a native target for an uninstall addressed to the bridge.
        _ => None,
    }
}

fn principal(headers: &HeaderMap) -> Result<String, Value> {
    let mut ids = headers.get_all("x-bezbrowser-client-id").iter();
    match ids.next() {
        None => Ok("owner".into()),
        Some(id) => id
            .to_str()
            .ok()
            .filter(|id| worker::valid_id(id) && ids.next().is_none())
            .map(|id| format!("owner/client:{id}"))
            .ok_or_else(|| fail("INVALID_CLIENT_ID", "Invalid X-Bezbrowser-Client-Id.")),
    }
}

fn namespace(principal: &str, request_id: &str) -> String {
    // Match the Node manager's worker journal namespace. This client label
    // separates requests under one bearer; it is not an authentication boundary.
    let key = format!("{principal}\0{request_id}");
    ring::digest::digest(&ring::digest::SHA256, key.as_bytes())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn payload(action: Action, args: &Value, worker_id: &str) -> Result<Value, Value> {
    let extra: &[&str] = match action {
        Action::Install => &["extensionId", "source", "lifecycle"],
        Action::Update => &[
            "extensionId",
            "source",
            "lifecycle",
            "updateMode",
            "verificationTimeoutMs",
        ],
        Action::Uninstall => &["extensionId", "lifecycle"],
        Action::Status => &["verificationTimeoutMs"],
    };
    let allowed = ["action", "profileId", "browserId", "requestId", "timeoutMs"];
    if args.as_object().is_none_or(|fields| {
        fields.keys().any(|k| {
            let k = k.as_str();
            !allowed.contains(&k) && !extra.contains(&k)
        })
    }) {
        return Err(fail(
            "INVALID_ARGUMENT",
            "Only single-profile native operations and read-only status are supported here.",
        ));
    }
    if args.get("lifecycle").is_some_and(|v| v != "ui") {
        return Err(fail(
            "RESTART_UNSUPPORTED",
            "This Rust preview does not restart the browser for native extension operations.",
        ));
    }

    let mut input = json!({
        "action": match action {
            Action::Install => "install",
            Action::Update => "update_files",
            Action::Uninstall => "uninstall",
            Action::Status => "status",
        },
        "requestId": worker_id
    });
    if action == Action::Install {
        input["source"] = args
            .get("source")
            .filter(|source| {
                let text = source.as_str().or_else(|| {
                    source
                        .as_object()
                        .filter(|object| object.len() == 1)?
                        .get("query")?
                        .as_str()
                });
                text.is_some_and(|s| !s.trim().is_empty() && !s.contains('\0'))
            })
            .cloned()
            .ok_or_else(|| fail("SOURCE_REQUIRED", "Supply an extension source for install."))?;
    }
    if action == Action::Update {
        input["source"] = crate::native_update::file_source(args)?;
    }
    if matches!(action, Action::Uninstall | Action::Update) || args.get("extensionId").is_some() {
        let id = args["extensionId"]
            .as_str()
            .filter(|id| id.len() == 32 && id.bytes().all(|c| (b'a'..=b'p').contains(&c)))
            .ok_or_else(|| {
                fail(
                    "INVALID_EXTENSION_ID",
                    "extensionId must contain 32 letters a-p.",
                )
            })?;
        input["extensionId"] = json!(id);
    }
    if let Some(lifecycle) = args.get("lifecycle") {
        input["lifecycle"] = lifecycle.clone();
    }
    Ok(input)
}

pub(crate) fn plan<'a>(
    profiles: &'a [Profile],
    request: &'a Value,
    headers: &HeaderMap,
) -> Option<Result<Call<'a>, Value>> {
    let action = action(profiles, request)?;
    Some((|| {
        if action != Action::Status {
            let id = &request["id"];
            if !id.is_string() && !id.is_number() {
                return Err(fail(
                    "INVALID_REQUEST",
                    "A native mutation must have a JSON-RPC request id.",
                ));
            }
            if request["params"].get("task").is_some() {
                return Err(fail(
                    "TASK_UNSUPPORTED",
                    "Native extension mutations are not task-enabled in this preview.",
                ));
            }
        }
        let args = &request["params"]["arguments"];
        let request_id = args["requestId"]
            .as_str()
            .filter(|id| !id.is_empty() && id.encode_utf16().count() <= 256)
            .ok_or_else(|| {
                fail(
                    "REQUEST_ID_REQUIRED",
                    "Supply a stable, nonempty requestId of at most 256 characters.",
                )
            })?;
        let worker_id = namespace(&principal(headers)?, request_id);
        let input = payload(action, args, &worker_id)?;
        let profile = worker::select_profile(profiles, args)?;
        let verification_timeout_ms = crate::native_update::verification_timeout(args)?;
        let invocation = worker::invocation(profile, args, input)?;
        Ok(Call {
            action,
            profile,
            request_id,
            worker_id,
            invocation,
            extension_id: args["extensionId"].as_str(),
            verification_timeout_ms,
        })
    })())
}

fn mutation_result(profile: &Profile, request_id: &str, native: Value) -> Value {
    worker::tag_profile(
        profile,
        json!({
            "requestId": request_id, "native": native,
            "verification": {
                "nativeReceipt": true,
                "live": if profile.browser_id().is_some() { "pending" } else { "unbound" }
            }
        }),
    )
}

fn status_result(
    profile: &Profile,
    request_id: &str,
    worker_id: &str,
    mut value: Value,
) -> Result<Value, Value> {
    if value["requestId"] != worker_id || !value["status"].is_string() {
        return Err(fail(
            "EXECUTOR_RESPONSE_INVALID",
            "Expected a status receipt for this native request.",
        ));
    }
    value["requestId"] = json!(request_id);
    if value["result"].is_object() {
        let native = value["result"].take();
        value["result"] = mutation_result(profile, request_id, native);
    }
    Ok(worker::tag_profile(profile, value))
}

fn mutation_receipt(
    profile: &Profile,
    request_id: &str,
    worker_id: &str,
    observed: Observation,
) -> Result<Value, Value> {
    let unknown = || {
        json!({
            "code": "OUTCOME_UNKNOWN",
            "message": "No terminal executor response. Read browser_extensions status with this requestId and the same profile before attempting another operation.",
            "details": {"requestId": request_id, "outcomeUnknown": true, "actionMayHaveOccurred": true}
        })
    };
    match observed {
        Observation::SpawnFailed => Err(fail(
            "EXECUTOR_UNAVAILABLE",
            "Could not start the native executor.",
        )),
        Observation::Exited { success, output } => match worker::decode_receipt(success, &output) {
            Some(Ok(native)) if native["requestId"] == worker_id => {
                Ok(mutation_result(profile, request_id, native))
            }
            Some(Err(error)) => Err(error),
            _ => Err(unknown()),
        },
        _ => Err(unknown()),
    }
}

pub(crate) async fn run(
    call: Call<'_>,
    bridge: &bezbrowser_bridge::Bridge,
    catalog: &Value,
) -> Result<Value, Value> {
    let Call {
        action,
        profile,
        request_id,
        worker_id,
        invocation,
        extension_id,
        verification_timeout_ms,
    } = call;
    match action {
        Action::Status => {
            let result = worker::run_probe(invocation).await?;
            let mut status = status_result(profile, request_id, &worker_id, result)?;
            if status["result"]["native"]["action"] == "update_files" {
                let result = status["result"].take();
                status["result"] = crate::native_update::verify(
                    bridge,
                    catalog,
                    result,
                    None,
                    verification_timeout_ms,
                )
                .await?;
            }
            Ok(status)
        }
        Action::Update => {
            let id = extension_id.expect("validated update extension id");
            crate::native_update::ordinary_extension(catalog, id)?;
            let observed = worker::observe_mutation(invocation).await;
            let result = mutation_receipt(profile, request_id, &worker_id, observed)?;
            crate::native_update::verify(bridge, catalog, result, Some(id), verification_timeout_ms)
                .await
        }
        Action::Install | Action::Uninstall => {
            let observed = worker::observe_mutation(invocation).await;
            mutation_receipt(profile, request_id, &worker_id, observed)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile() -> Profile {
        serde_json::from_value(json!({
            "id":"fixture","browserId":"browser","executor":{"command":"/worker","args":[]}
        }))
        .unwrap()
    }

    fn request(args: Value) -> Value {
        json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_extensions","arguments":args}})
    }

    #[test]
    fn native_routes_do_not_capture_bridge_reads_or_guess_an_uninstall_target() {
        let profiles = [profile()];
        for (arguments, expected) in [
            (json!({"action":"list","profileId":"fixture"}), None),
            (json!({"action":"uninstall","browserId":"remote"}), None),
            (json!({"action":"uninstall"}), None),
            (
                json!({"action":"uninstall","browserId":"browser"}),
                Some(Action::Uninstall),
            ),
            (
                json!({"action":"uninstall","profileId":"missing"}),
                Some(Action::Uninstall),
            ),
            (json!({"action":"install"}), Some(Action::Install)),
            (json!({"action":"status"}), Some(Action::Status)),
        ] {
            assert_eq!(action(&profiles, &request(arguments)), expected);
        }
    }

    #[test]
    fn plans_require_stable_ids_and_only_forward_supported_worker_arguments() {
        let profiles = [profile()];
        let headers = HeaderMap::new();
        for (arguments, error) in [
            (
                json!({"action":"install","source":"/package"}),
                "REQUEST_ID_REQUIRED",
            ),
            (
                json!({"action":"install","requestId":"one","source":"/package","lifecycle":"restart"}),
                "RESTART_UNSUPPORTED",
            ),
            (
                json!({"action":"install","requestId":"one","source":"/package","executor":"/other"}),
                "INVALID_ARGUMENT",
            ),
            (
                json!({"action":"install","requestId":"one","source":{"query":"ok","extra":true}}),
                "SOURCE_REQUIRED",
            ),
            (
                json!({"action":"uninstall","profileId":"fixture","requestId":"one","extensionId":"bad"}),
                "INVALID_EXTENSION_ID",
            ),
            (
                json!({"action":"status","requestId":"one","recoverStale":true}),
                "INVALID_ARGUMENT",
            ),
        ] {
            assert_eq!(
                plan(&profiles, &request(arguments), &headers)
                    .unwrap()
                    .unwrap_err()["code"],
                error
            );
        }
        let args = json!({"action":"install","requestId":"one","profileId":"fixture","source":{"query":"sample"},"timeoutMs":5});
        assert_eq!(
            payload(Action::Install, &args, "hash").unwrap(),
            json!({"action":"install","requestId":"hash","source":{"query":"sample"}})
        );
        let call = request(args);
        assert!(plan(&profiles, &call, &headers).unwrap().is_ok());
        let mut notification = call.clone();
        notification.as_object_mut().unwrap().remove("id");
        assert_eq!(
            plan(&profiles, &notification, &headers)
                .unwrap()
                .unwrap_err()["code"],
            "INVALID_REQUEST"
        );
        let mut legacy_task = call;
        legacy_task["params"]["task"] = json!({});
        assert_eq!(
            plan(&profiles, &legacy_task, &headers)
                .unwrap()
                .unwrap_err()["code"],
            "TASK_UNSUPPORTED"
        );
    }

    #[test]
    fn client_namespaces_match_node_and_reject_invalid_labels() {
        let mut headers = HeaderMap::new();
        assert_eq!(principal(&headers).unwrap(), "owner");
        headers.insert("x-bezbrowser-client-id", "contract".parse().unwrap());
        let client = principal(&headers).unwrap();
        assert_eq!(client, "owner/client:contract");
        assert_eq!(
            namespace(&client, "node-receipt"),
            "803c40e0e5b141e3619a1b940cdd4f050140f623cee871be3ee83c9a909675ea"
        );
        assert_ne!(
            namespace("owner", "node-receipt"),
            namespace(&client, "node-receipt")
        );
        headers.append("x-bezbrowser-client-id", "other".parse().unwrap());
        assert_eq!(
            principal(&headers).unwrap_err()["code"],
            "INVALID_CLIENT_ID"
        );
    }

    #[test]
    fn transport_loss_is_distinct_from_a_worker_failure_or_receipt() {
        let profile = profile();
        for (observed, code) in [
            (Observation::SpawnFailed, "EXECUTOR_UNAVAILABLE"),
            (Observation::TimedOut, "OUTCOME_UNKNOWN"),
            (
                Observation::Exited {
                    success: true,
                    output: br#"{"ok":true,"result":{"requestId":"other"}}"#.to_vec(),
                },
                "OUTCOME_UNKNOWN",
            ),
            (
                Observation::Exited {
                    success: true,
                    output:
                        br#"{"ok":false,"error":{"code":"HOST_MISMATCH","message":"wrong host"}}"#
                            .to_vec(),
                },
                "HOST_MISMATCH",
            ),
        ] {
            assert_eq!(
                mutation_receipt(&profile, "public", "private", observed).unwrap_err()["code"],
                code
            );
        }
        let native = json!({"requestId":"private","uninstalled":true});
        let reply = mutation_receipt(
            &profile,
            "public",
            "private",
            Observation::Exited {
                success: true,
                output: serde_json::to_vec(&json!({"ok":true,"result":native})).unwrap(),
            },
        )
        .unwrap();
        assert_eq!(reply, mutation_result(&profile, "public", native.clone()));
        assert_eq!(reply["verification"]["live"], "pending");
        let observed = json!({"requestId":"private","status":"completed","result":native});
        let status = status_result(&profile, "public", "private", observed.clone()).unwrap();
        assert_eq!(status["result"], reply);
        assert_eq!(status["requestId"], "public");
        assert!(status_result(&profile, "public", "other", observed).is_err());
    }
}
