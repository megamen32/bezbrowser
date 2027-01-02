//! No-restart update verification. A worker file receipt is not a live receipt.
use crate::extension_worker::fail;
use bezbrowser_bridge::Bridge;
use serde_json::{Value, json};
use std::{path::Path, time::Duration};
use tokio::time::{Instant, sleep, timeout_at};

pub(crate) fn file_source(args: &Value) -> Result<Value, Value> {
    if args.get("updateMode").is_some_and(|mode| mode != "files") {
        return Err(fail(
            "RESTART_UNSUPPORTED",
            "Only a local file update is supported.",
        ));
    }
    let source = args["source"]
        .as_str()
        .filter(|s| !s.contains('\0') && Path::new(s).is_absolute())
        .ok_or_else(|| {
            fail(
                "LOCAL_SOURCE_REQUIRED",
                "Supply an absolute local package path for an extension-only update.",
            )
        })?;
    Ok(json!(source))
}

pub(crate) fn verification_timeout(args: &Value) -> Result<u64, Value> {
    match args.get("verificationTimeoutMs") {
        None => Ok(30_000),
        Some(ms) => ms
            .as_u64()
            .filter(|n| (1..=30_000).contains(n))
            .ok_or_else(|| {
                fail(
                    "INVALID_TIMEOUT",
                    "Verification timeout must be 1..30000 milliseconds.",
                )
            }),
    }
}

// These IDs come from the shared manifest-derived catalog, not request data.
pub(crate) fn ordinary_extension(catalog: &Value, id: &str) -> Result<(), Value> {
    if !catalog["ownExtensionIds"].as_array().is_some_and(|ids| {
        !ids.is_empty() && ids.iter().all(Value::is_string) && !ids.iter().any(|own| own == id)
    }) {
        return Err(fail(
            "OWN_UPDATE_UNSUPPORTED",
            "An update of the bridge itself requires new executing-runtime proof.",
        ));
    }
    Ok(())
}

fn uncertain(reason: &str) -> Value {
    json!({"code":"OUTCOME_UNKNOWN","message":reason,
        "details":{"outcomeUnknown":true,"actionMayHaveOccurred":true}})
}

fn file_receipt(native: &Value, expected: Option<&str>) -> Result<(), Value> {
    let valid_id = native["extensionId"].as_str().is_some_and(|id| {
        id.len() == 32
            && id.bytes().all(|c| (b'a'..=b'p').contains(&c))
            && expected.is_none_or(|expected| id == expected)
    });
    let fingerprint = native["afterFingerprint"].as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    });
    if native["action"] != "update_files"
        || !valid_id
        || !fingerprint
        || native["reloadScope"] != "extension"
        || !native["reloadEvidence"].is_object()
        || !native["version"].is_string()
        || !native["enabled"].is_boolean()
    {
        return Err(uncertain(
            "The native executor did not confirm an extension-only update.",
        ));
    }
    Ok(())
}

fn metadata(native: &Value, raw: Value) -> Result<Value, Value> {
    let actual = raw.get("extension").unwrap_or(&raw);
    if actual["id"] != native["extensionId"]
        || actual["version"] != native["version"]
        || actual["enabled"] != native["enabled"]
    {
        return Err(json!({"code":"EXTENSION_VERIFY_MISMATCH",
            "message":"The connected profile reports a different extension ID, version or enabled state.",
            "details":{"actionMayHaveOccurred":true}}));
    }
    Ok(actual.clone())
}

fn epoch(peers: &[Value], browser_id: &str) -> Option<String> {
    peers.iter().find(|peer| peer["browserId"] == browser_id)?["epoch"]
        .as_str()
        .map(str::to_owned)
}

fn observed_metadata(
    native: &Value,
    queried_generation: &str,
    current_generation: Option<&str>,
    read: Result<Value, Value>,
) -> Result<Option<Value>, Value> {
    if current_generation != Some(queried_generation) {
        return Ok(None);
    }
    read.ok().map(|raw| metadata(native, raw)).transpose()
}

pub(crate) async fn verify(
    bridge: &Bridge,
    catalog: &Value,
    mut result: Value,
    expected: Option<&str>,
    timeout_ms: u64,
) -> Result<Value, Value> {
    let native = &result["native"];
    file_receipt(native, expected)?;
    let id = native["extensionId"]
        .as_str()
        .expect("checked extension id");
    ordinary_extension(catalog, id)
        .map_err(|_| uncertain("Bridge runtime proof is required for this receipt."))?;
    let Some(browser_id) = result["browserId"].as_str() else {
        return Ok(result);
    };
    let mut connections = bridge.connections();
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        if let Some(generation) = epoch(&bridge.list().await, browser_id) {
            let read_timeout = (remaining.as_millis() as u64).clamp(1, 10_000);
            let request = json!({"operation":"extensions.get","browserId":browser_id,
                "expectedEpoch":generation,"args":{"extensionId":id},"timeoutMs":read_timeout});
            if let Ok(read) = timeout_at(deadline, bridge.command(request)).await {
                let current = epoch(&bridge.list().await, browser_id);
                if let Some(actual) =
                    observed_metadata(native, &generation, current.as_deref(), read)?
                {
                    result["verification"] = json!({"nativeReceipt":true,"live":"verified",
                        "extension":actual,"browserId":browser_id});
                    break;
                }
            }
        }
        // Only the read is retryable. The physical update was already
        // accepted by the worker and is never dispatched again here.
        tokio::select! {
            _ = connections.changed() => {},
            _ = sleep(Duration::from_millis(100).min(deadline.saturating_duration_since(Instant::now()))) => {},
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_explicit_safe_file_updates_are_admitted() {
        for (args, ok) in [
            (json!({"source":"/local/package"}), true),
            (
                json!({"source":"/local/package","updateMode":"files"}),
                true,
            ),
            (json!({"source":"https://example.test/a.crx"}), false),
            (json!({"source":{"query":"extension"}}), false),
            (
                json!({"source":"/local/package","updateMode":"restart"}),
                false,
            ),
        ] {
            assert_eq!(file_source(&args).is_ok(), ok);
        }
        assert!(ordinary_extension(&json!({"ownExtensionIds":["own"]}), "other").is_ok());
        assert!(ordinary_extension(&json!({"ownExtensionIds":["own"]}), "own").is_err());
        assert!(ordinary_extension(&json!({}), "other").is_err());
    }
    #[test]
    fn live_observation_belongs_to_the_queried_generation() {
        let native = json!({"extensionId":"fixture","version":"2.0","enabled":true});
        let matching = json!({"id":"fixture","version":"2.0","enabled":true});
        for (current, read, verified) in [
            (Some("first"), Ok(matching.clone()), true),
            (Some("second"), Ok(matching.clone()), false),
            (None, Ok(matching), false),
            (Some("first"), Err(json!({"code":"BROWSER_OFFLINE"})), false),
        ] {
            assert_eq!(
                observed_metadata(&native, "first", current, read)
                    .unwrap()
                    .is_some(),
                verified
            );
        }
    }
    #[test]
    fn receipt_and_metadata_check_exact_identity_and_version() {
        let id = "a".repeat(32);
        let receipt = json!({"action":"update_files","extensionId":id,"reloadScope":"extension",
            "afterFingerprint":"0".repeat(64),"reloadEvidence":{},"version":"2.0","enabled":true});
        assert!(file_receipt(&receipt, Some(&id)).is_ok());
        assert!(file_receipt(&receipt, Some("other")).is_err());
        let mut bad = receipt.clone();
        bad["action"] = json!("update");
        assert!(file_receipt(&bad, None).is_err());
        for (actual, ok) in [
            (json!({"id":id,"version":"2.0","enabled":true}), true),
            (json!({"id":id,"version":"1.0","enabled":true}), false),
            (json!({"id":id,"version":"2.0","enabled":false}), false),
            (json!({"id":"other","version":"2.0","enabled":true}), false),
        ] {
            assert_eq!(metadata(&receipt, actual).is_ok(), ok);
        }
    }
}
