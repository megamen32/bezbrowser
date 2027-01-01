//! Read installed extensions through the live bridge, never the native worker.
use crate::extension_worker::Profile;
use serde_json::{json, Value};

pub fn plan(profiles: &[Profile], request: &Value) -> Option<Result<Value, Value>> {
    if request["jsonrpc"] != "2.0"
        || request["method"] != "tools/call"
        || request["params"]["name"] != "browser_extensions"
    {
        return None;
    }
    let args = &request["params"]["arguments"];
    let operation = match args["action"].as_str()? {
        "list" => "extensions.list",
        "get" => "extensions.get",
        _ => return None,
    };
    Some(command(profiles, args, operation))
}

fn error(code: &str, message: &str) -> Value {
    json!({"code":code,"message":message,"details":{"dispatched":false}})
}

fn selector<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>, Value> {
    args.get(key)
        .map(|value| {
            value
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| {
                    error(
                        "INVALID_ARGUMENT",
                        &format!("{key} must be a nonempty string."),
                    )
                })
        })
        .transpose()
}

fn command(profiles: &[Profile], args: &Value, operation: &str) -> Result<Value, Value> {
    if args.get("profile").is_some() || args.get("profileIds").is_some() {
        return Err(error(
            "INVALID_ARGUMENT",
            "Use an exact profileId or browserId to read a live browser profile.",
        ));
    }
    let browser = selector(args, "browserId")?;
    let profile = selector(args, "profileId")?;
    let target = match profile {
        None => browser,
        Some(id) => {
            let profile = profiles.iter().find(|p| p.id == id).ok_or_else(|| {
                let mut missing = error("NATIVE_PROFILE_REQUIRED", "Choose a configured profile.");
                missing["details"]["profileIds"] =
                    json!(profiles.iter().map(|p| &p.id).collect::<Vec<_>>());
                missing
            })?;
            let binding = profile.browser_id.as_deref();
            if browser.is_some() && browser != binding {
                return Err(error(
                    "PROFILE_IDENTITY_MISMATCH",
                    "browserId and profileId identify different profiles.",
                ));
            }
            Some(binding.ok_or_else(|| {
                error(
                    "BROWSER_NOT_BOUND",
                    "This native profile has no browserId binding.",
                )
            })?)
        }
    };
    let mut command = json!({"operation": operation, "args": {}});
    if let Some(target) = target {
        command["browserId"] = json!(target);
    }
    match selector(args, "extensionId")? {
        Some(id) => command["args"]["extensionId"] = json!(id),
        None if operation == "extensions.get" => {
            return Err(error(
                "EXTENSION_REQUIRED",
                "An explicit extensionId is required.",
            ));
        }
        None => {}
    }
    if let Some(timeout) = args.get("timeoutMs") {
        let ms = timeout
            .as_u64()
            .filter(|n| (1..=9_007_199_254_740_991).contains(n))
            .ok_or_else(|| error("INVALID_TIMEOUT", "timeoutMs must be a positive integer."))?;
        command["timeoutMs"] = json!(ms);
    }
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_commands_only() {
        for (method, name, action) in [
            ("tools/list", "browser_extensions", "list"),
            ("tools/call", "browser_profiles", "list"),
            ("tools/call", "browser_extensions", "enable"),
            ("tools/call", "browser_extensions", "disable"),
            ("tools/call", "browser_extensions", "uninstall"),
            ("tools/call", "browser_extensions", "install"),
            ("tools/call", "browser_extensions", "update"),
            ("tools/call", "browser_extensions", "reload"),
            ("tools/call", "browser_extensions", "status"),
        ] {
            let request = json!({"jsonrpc":"2.0","method":method,"params":{"name":name,"arguments":{"action":action}}});
            assert!(plan(&[], &request).is_none(), "{request}");
        }
        for (args, expected) in [
            (
                json!({"action":"list"}),
                json!({"operation":"extensions.list","args":{}}),
            ),
            (
                json!({"action":"list","profileId":"fixture","browserId":"bound"}),
                json!({"operation":"extensions.list","browserId":"bound","args":{}}),
            ),
            (
                json!({"action":"get","profileId":"fixture","extensionId":"example","timeoutMs":25}),
                json!({"operation":"extensions.get","browserId":"bound","args":{"extensionId":"example"},"timeoutMs":25}),
            ),
            (
                json!({"action":"get","browserId":"remote","extensionId":"example"}),
                json!({"operation":"extensions.get","browserId":"remote","args":{"extensionId":"example"}}),
            ),
        ] {
            let request = json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":"browser_extensions","arguments":args}});
            assert_eq!(plan(&profiles(), &request).unwrap(), Ok(expected));
        }
    }

    #[test]
    fn invalid_reads_do_not_fall_back_to_another_browser() {
        for (args, code) in [
            (
                json!({"action":"list","browserId":null}),
                "INVALID_ARGUMENT",
            ),
            (json!({"action":"list","profileId":""}), "INVALID_ARGUMENT"),
            (json!({"action":"list","profile":"*"}), "INVALID_ARGUMENT"),
            (
                json!({"action":"list","profileId":"missing"}),
                "NATIVE_PROFILE_REQUIRED",
            ),
            (
                json!({"action":"list","profileId":"fixture","browserId":"remote"}),
                "PROFILE_IDENTITY_MISMATCH",
            ),
            (
                json!({"action":"list","profileId":"unbound"}),
                "BROWSER_NOT_BOUND",
            ),
            (json!({"action":"get"}), "EXTENSION_REQUIRED"),
            (json!({"action":"list","timeoutMs":0}), "INVALID_TIMEOUT"),
        ] {
            let request = json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":"browser_extensions","arguments":args}});
            let detail = plan(&profiles(), &request).unwrap().unwrap_err();
            assert_eq!(detail["code"], code, "{request}");
            assert_eq!(detail["details"]["dispatched"], false);
        }
    }

    fn profiles() -> Vec<Profile> {
        serde_json::from_value(json!([
            {"id":"fixture","browserId":"bound","executor":{"command":"/fixture","args":[]}},
            {"id":"unbound","executor":{"command":"/fixture","args":[]}},
        ]))
        .unwrap()
    }
}
