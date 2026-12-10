# Native extension child for a central Bezbrowser daemon

`scripts/native-extension-mcp.mjs` is an optional **stdio-only** MCP child on the physical browser host. It exposes one tool, `native_extension`, and delegates to the existing durable `extension-worker.mjs`. It does not expose a browser server, network listener, shell, arbitrary command, install, adoption, uninstall, browser restart or bootstrap operation.

Register it with the existing authenticated host supervisor, running as the same OS user who owns the physical Chrome profiles:

```text
ABSOLUTE_NODE ABSOLUTE_CANDIDATE/scripts/native-extension-mcp.mjs --config ABSOLUTE_PRIVATE_DIR/native-extension.json
```

Registration and the central service credential are separate deployment steps. This entry point creates neither accounts nor credentials, and its configuration contains no token. The central MCP client should be bound only to the exact registered child targets and `native_extension` actions `update_files`, `confirm_update_files`, `status`; it needs no shell or native task grant.

## Protected local configuration

The configuration must be a regular, non-symlink file owned by the browser user with mode `0600`, in an owner-only directory with mode `0700`. Existing native `stateDir` directories must also be private and owned by this user. Node, worker, managed source roots and physical profile paths must have trusted ownership and must not be writable by other users. The child checks the actual hostname and numeric UID before accepting work.

```json
{
  "version": 1,
  "expectedHost": "physical-host-name",
  "expectedUid": 501,
  "extensionId": "gobhoocjlpfamhhjpnckaclmedbidoha",
  "nodePath": "/Users/user/.local/share/bezbrowser/runtimes/node-v24.22.3-darwin-arm64/bin/node",
  "workerPath": "/Users/user/Library/Caches/bezbrowser-initial-stage/source/scripts/extension-worker.mjs",
  "sourceRoots": [
    "/Users/user/.local/share/bezbrowser/releases",
    "/Users/user/Library/Caches/bezbrowser-initial-stage/source"
  ],
  "profiles": [
    {
      "id": "chrome-default",
      "browserId": "exact-existing-browser-id",
      "browser": "chrome",
      "executable": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "userDataDir": "/Users/user/Library/Application Support/Google/Chrome",
      "directory": "Default",
      "stateDir": "/Users/user/.local/share/bezbrowser/state/extension-management"
    },
    {
      "id": "chrome-profile-4",
      "browserId": "another-exact-existing-browser-id",
      "browser": "chrome",
      "executable": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "userDataDir": "/Users/user/Library/Application Support/Google/Chrome",
      "directory": "Profile 4",
      "stateDir": "/Users/user/.local/share/bezbrowser/state/extension-management"
    }
  ]
}
```

These are example values, not an installed configuration. Each native profile and its existing browser ID must be verified before registration. A profile cannot alias another profile directory. A caller may select only configured sibling profiles in the same Chrome user-data root. The native worker refuses an actual shared registration outside the requested scope; an unconfigured profile is never silently included. Existing native receipts, adoption provenance, registrations and bootstrap files remain authoritative.

The worker receives an explicit, minimal environment and the fixed configured Node/worker argv. Remote arguments cannot supply profile paths, state directories, environment, executable, argv, lifecycle or extension ID. Sources are absolute unpacked directories within the configured managed release/staging roots, with a manifest that produces the own Bezbrowser extension ID. URL downloads, relative paths and archive sources are not admitted through this tool.

## Wire contract

Tool arguments are flat so the Hub can apply its action rule:

```json
{
  "action": "update_files",
  "profileId": "chrome-default",
  "requestId": "original-stable-native-request-id",
  "source": "/Users/user/.local/share/bezbrowser/releases/verified-release/extension",
  "fileScope": ["Default", "Profile 4"]
}
```

`fileScope` may be omitted to select only the requested physical profile. If supplied, it must contain that profile and only configured siblings; it is forwarded exactly, without widening. The existing native worker requires all profiles actually sharing the installed package path to be included before a file change. Thus an independent Profile 4 can update alone even with other configured Chrome profiles, while a shared package requires its full physical scope. `source` is required for `update_files` only. The child forces the existing worker's `bridgeReload: true` portable file stage; it never invokes a browser restart. The central caller must first hold its existing profile/command gates and verify that the bound own extension is connected. A successful file stage returns `requiresBridgeReload: true` until the central daemon obtains its existing same-connection runtime proof and confirms it.

Confirmation uses **the same native request ID** as file staging:

```json
{
  "action": "confirm_update_files",
  "profileId": "chrome-default",
  "requestId": "original-stable-native-request-id",
  "runtimeProof": {
    "live": "verified",
    "extension": {"id": "gobhoocjlpfamhhjpnckaclmedbidoha"},
    "browserId": "exact-existing-browser-id",
    "runtimeCodeVersion": "0.4.4",
    "previousBootId": "previous-worker-boot",
    "bootId": "verified-new-worker-boot",
    "epoch": "verified-current-epoch",
    "chatInbox": {"schemaVersion": 1, "queueId": "existing-queue", "revision": 0, "pending": 0}
  }
}
```

Project exactly these proof fields from the central verifier; additional extension metadata is unnecessary and refused. The existing worker validates the proof against the staged version, file fingerprints, registration, native operation and physical lock, then releases the lock and marks that same journal completed.

For recovery, call only `{ "action": "status", "profileId": "chrome-default", "requestId": "original-stable-native-request-id" }`. The native worker's `awaiting_reload`, `completed`, `failed`, `running` and `unknown` meanings are preserved. A missing receipt is `unknown`, never permission to send another mutation. Status is limited to this own-extension update lane; it does not expose receipts from other native actions.

The MCP result is a standard `CallToolResult`: `structuredContent` is exactly the native `{ok:true,result}` or `{ok:false,error}` envelope and `content[0].text` is its JSON representation. Every handled native outcome is transport-success data with `isError:false`, including a definite refusal or `OUTCOME_UNKNOWN`. The caller must inspect the native `ok` and `error.details.outcomeUnknown`; transport success does not mean that the native action succeeded. This preserves a received refusal through the Hub's completed-call boundary instead of losing it as a failed nested tool invocation. Protocol errors, unknown tools and unexpected uncaught server failures remain MCP/JSON-RPC failures. There is no MCP task dependency. Callers may unwrap this documented boundary or a documented Hub-unwrapped envelope; they must not search arbitrary nested objects for an apparent success.

## Cancellation, admission and changing releases

Accepted native subprocesses are detached from the MCP process group. RPC cancellation, stdin closure and a child shutdown request stop admission but do not signal the native worker. The child awaits its normal finish where possible. If the transport loses the reply, the original native journal remains authoritative. No mutation is retried by this entry point. Invalid, excessive or diagnostic-contaminated output becomes `OUTCOME_UNKNOWN` (or `NATIVE_STATUS_UNAVAILABLE` for a status read); raw stderr and generic worker exceptions are never forwarded.

Initial migration must point `workerPath` at the staged verified release that implements portable confirmation, while the old local daemon and `PREFIX/current` remain unchanged. The child checks the worker package name, own manifest identity and a minimum stable package version of `0.4.3`, refusing the old `0.4.2` worker before invocation. After the central runtime proof, local-daemon retirement and client activation succeed, the deployment controller can atomically replace this protected configuration, subject to its normal lock and preimage/CAS check, changing only `workerPath` to `PREFIX/current/scripts/extension-worker.mjs` and retaining the recorded rollback copy. This tool cannot rewrite its own configuration.

The same protected file is reread for every call. Node and worker symlinks are resolved before that invocation, so later managed `current` advances are picked up automatically. An already accepted worker retains its immutable resolved path and finishes its existing receipt. Configuration replacement affects the next call and does not restart Chrome or either daemon. Keep an initial staged child implementation available until the current release contains this entry point; a normal child-supervisor restart may then move the child script itself to `PREFIX/current/scripts/native-extension-mcp.mjs`.

The code tests use temporary profiles and real native worker processes: they verify source/profile/proof refusals, exact physical binding, original-journal stage/confirmation, no browser signaling, and a lost stdio reply after native admission recovered using only the original status. They perform no live browser operations or credential provisioning.
