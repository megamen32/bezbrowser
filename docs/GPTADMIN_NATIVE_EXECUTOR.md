# Optional GPTAdmin native executor

`scripts/gptadmin-native-executor.mjs` adapts the existing one-request native-worker stdin/stdout protocol to a fixed GPTAdmin child tool. It is an optional central-side executable. Installing the script does not create credentials, register a child, enable an updater, change a browser profile, or dispatch a native operation.

The remote interface is the separately installed **`native_extension`** tool. Its only actions are `update_files`, `confirm_update_files`, and `status`. The physical host's child configuration supplies the OS identity, native worker, physical profile, state directory, own Bezbrowser extension ID, and permitted managed source roots. The central caller cannot supply shell commands, process arguments, environment variables, a foreign extension ID, or replacement physical profile paths.

## Access and prerequisites

Provision a dedicated daemon MCP identity through the supported GPTAdmin access-client flow. Its policy must enforce the selected child target, `native_extension`, and these three actions, including when invoked through `exec`. Validate that policy before enabling the executor. A `shell_exec` grant is general shell access on its selected host; wrapper configuration does not narrow such a grant. This adapter has no shell fallback and requires no shell permission.

Use only a credential issued for this daemon identity. Do not copy a ChatGPT session credential, node credential, or another MCP client's token. The adapter reads a single static bearer token from an ordinary owner-only file. It does not discover credentials, start OAuth, refresh a token, or accept credentials on stdin or command-line arguments. Token delivery and child registration are separate authorized installation steps.

The central host requires the packaged Node dependency `@modelcontextprotocol/client` and Node 22.13 or newer. The existing Bezbrowser package already supplies them. The native child must be installed and configured on the actual physical browser host before use. Its `status` action can check a selected existing operation without starting a browser.

## Central private configuration

Create an ordinary mode-0600 configuration file owned by the central service user. The auth file must also be an ordinary mode-0600 file owned by that user. Both paths must be canonical, without symlink aliases. Keep the durable journal directory stable and outside the checkout; the executor creates it privately with mode 0700.

```json
{
  "schemaVersion": 1,
  "endpoint": "https://gptadmin.example.invalid/mcp",
  "authFile": "/home/service/.config/bezbrowser/native-client-token",
  "journalDir": "/home/service/.local/state/bezbrowser/gptadmin-native/physical-host",
  "target": "mcp:shell:physical-host:bezbrowser-native-extension",
  "timeoutMs": 60000,
  "profiles": [
    {
      "profile": {
        "id": "chrome-default",
        "browserId": "existing-browser-id",
        "expectedHost": "physical-host",
        "expectedUid": 501,
        "userDataDir": "/Users/browser/Library/Application Support/Google/Chrome",
        "directory": "Default",
        "executable": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      },
      "stateDir": "/Users/browser/.local/state/bezbrowser-native"
    }
  ]
}
```

The endpoint above is illustrative. Use the authorized HTTPS MCP endpoint, without credentials, query parameters, or fragments in its URL. The target must be the fixed registered child. HTTP redirects and transport reconnection retries are disabled; static-token authentication has no refresh/retry handler.

Each `profile` must exactly equal the native profile emitted by the central extension manager, including any configured optional fields. That manager removes `executor` and `stateDir` and maps a configured central `nativeId` into the native `id`. Preserve the existing native ID and native state directory; do not rename a physical identity during central routing migration. A global central profile ID may differ from its retained native ID.

For example, the central entry may use `id:"m1-chrome-profile-4"` and `nativeId:"chrome-profile-4"`; this wrapper and the child both pin `profile.id:"chrome-profile-4"`. Use one configuration and one stable journal directory per fixed child target. This keeps hosts with the same retained native profile IDs separate without renaming their native receipts.

Configure the existing `extensionProfiles.executor` entry without changing its command/args contract:

```json
{
  "command": "/usr/bin/node",
  "args": [
    "/opt/bezbrowser/current/scripts/gptadmin-native-executor.mjs",
    "--config",
    "/home/service/.config/bezbrowser/gptadmin-native.json"
  ],
  "timeoutMs": 70000
}
```

Use the actual supported Node and installed package paths. The wrapper's RPC deadline defaults to 60 seconds and accepts 1–120 seconds. Set the outer executor deadline slightly longer so the wrapper can checkpoint and return Unknown. A timeout does not cancel or repeat an accepted native mutation.

## Wire contract

The wrapper calls the public GPTAdmin `exec` tool with the structured `call` form. Its nested target and tool are fixed by configuration and code. No JavaScript shell construction is used.

| Existing worker request | Narrow child arguments |
|---|---|
| `update_files` | `action`, retained native `profileId`, original `requestId`, absolute unpacked `source`, explicit `fileScope` |
| `confirm_update_files` | `action`, retained native `profileId`, original `requestId`, projected `runtimeProof` |
| `status` | `action`, retained native `profileId`, original `requestId` |

Before projection, the wrapper validates the full native profile/state-directory binding and own extension ID. A file stage must already carry `bridgeReload:true` and `browserConnected:true` from the central manager. These flags are not sent as caller overrides to the child. Sources must be absolute local unpacked directory paths; the child performs the authoritative managed-root and physical filesystem checks.

`fileScope` is preserved as the explicitly selected sibling directory set, sorted without adding profiles. It must include the selected profile and contain only configured sibling physical directories. The native worker remains responsible for refusing shared extension directories whose required profiles are missing from that scope.

The proof projection contains only `live`, `extension:{id}`, `browserId`, `runtimeCodeVersion`, `previousBootId`, `bootId`, `epoch`, and `chatInbox:{schemaVersion,queueId,revision,pending}`. It accepts actual manager proofs containing full extension metadata and `nativeReceipt:true`, validates relevant contradictory fields, and omits the extra metadata before the strict child schema.

The child returns the existing `{ok:true,result}` or `{ok:false,error}` envelope as MCP `structuredContent`. Every handled native outcome is transport-success data with `isError:false`, including a definite refusal and an uncertain native outcome. The native envelope's `ok` and `error.details.outcomeUnknown` remain authoritative. GPTAdmin marks a failed nested MCP tool invocation as a failed `exec`; therefore a handled native refusal must not also be flagged as an MCP transport/tool failure.

The wrapper accepts that documented MCP boundary or the facade's directly unwrapped envelope. A known native refusal is returned and cached as a definite failure, without another dispatch. A permission, protocol, or SDK failure lacking a validated native envelope remains Unknown. The adapter does not search arbitrary nested objects or parse diagnostic text as a native result. Incomplete facade output, truncated content handles, missing fields, wrong profile/host/UID/request, and malformed receipts remain Unknown.

## Durable recovery

The local journal records a fixed binding fingerprint, the native request ID, and separate `update_files` and `confirm_update_files` stages. A stage stores its operation fingerprint and a durable `dispatching` checkpoint before the RPC. It never stores the bearer token, endpoint, auth-file path, raw stdin, or raw transport errors. Successful bounded native receipts and the original confirmation proof are retained privately.

After any uncertain dispatch, later invocations read only the original native worker's `status`. They never resend the original mutation. A missing native receipt can mean the first call is still queued; it cannot authorize another send. A status-only ID first seen by this adapter is reserved for recovery and likewise cannot become a fresh mutation. Keep the journal when restarting or upgrading the central service.

A file stage with `status:"awaiting_reload"` is accepted but not a completed reload. It cannot settle an uncertain confirmation. Confirmation recovery requires a completed native receipt with `requiresBridgeReload:false`, the own-extension runtime-proof method, matching code version, original boot/connection identity, and valid same-connection inbox evidence. A newer observation's inbox revision does not prevent recovering the already completed original confirmation; the original persisted native receipt remains authoritative.

If the final receipt checkpoint fails, the response remains `OUTCOME_UNKNOWN` even if writing the secondary Unknown marker also fails. The earlier dispatch checkpoint is retained. An owner-fingerprint SQLite CAS prevents concurrent copies from dispatching the same stage and supports recovery after the previous process exits.

The wrapper does not implement native `probe`, `resolve`, `bootstrap`, adoption, installation, browser restart, or `recoverStale`. Initial migration and supported adoption remain separate installation operations. It does not release the central manager's browser/profile gates; the existing native ownership, source, file-scope, promotion, and runtime-confirmation checks still apply.

## Verification

Focused tests cover accepted-then-lost replies, queued/missing native receipts, durable status recovery, changed bindings, concurrent copies, distinct stage/confirm phases, persistent checkpoint failure, malformed output, secret redaction, and actual manager-proof projection. Installed SDK fixtures exercise the structured MCP boundary and verify one authenticated POST without redirect or authentication retry. These isolated fixtures do not establish live GPTAdmin authorization, child registration, or fleet acceptance.
