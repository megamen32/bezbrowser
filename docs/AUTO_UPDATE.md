# Automatic releases and executing extension proof

Automatic updates are explicit opt-in. The installed updater is a one-shot Node
program invoked by a user systemd timer or a LaunchAgent with `StartInterval`.
It uses the existing installer, service activation compare-and-swap, native
extension worker, and durable profile gates. It does not run another MCP server.

## Local installations (0.4.5 and later)

For a managed daemon on the same machine, keep the protected `server.json`
and add `"autoUpdate": {"enabled": true, "role": "local", "profileIds": ["chrome-default"]}`
using the actual configured profile IDs. Use `[]` for a daemon-only installation.
The installer defaults to `127.0.0.1:17865`. The local updater requires a matching
loopback host, port, installed bridge URL and key, and a managed systemd or
launchd service. Conflicting explicit endpoints, separate authentication files
and `service: "none"` are rejected. It never retires the local service. GPTAdmin
can supervise the stdio client; the OS service owns the persistent bridge.
Options saved in the extension from 0.4.5 onward take precedence over bootstrap.
Older profiles do not record manual provenance; verify their binding before opting in.

For versions without local scheduling, download and verify the stable archive
as described in PUBLIC_RELEASES.md. Run its `scripts/auto-update.mjs check`
with the existing managed `--prefix` after configuring the local role. Once
the upgrade is verified, use `schedule` from `current` as shown below. Merely
publishing a release does not install a timer or update an unmanaged unpacked copy.

## Central and client roles (optional remote topology)

The central host serves the WSS bridge and MCP at
`https://bezbrowser.bezrabotnyi.com`. A client host retains the installed native
worker and updater, with `service: "none"`; its Chrome extension connects to the
central WSS bridge. The client's protected MCP `serverUrl` is
`https://bezbrowser.bezrabotnyi.com/mcp` and `publicUrl` is the central origin.
Its installed receipt and packaged bootstrap must both name
`wss://bezbrowser.bezrabotnyi.com/bridge`, with the same protected device key.
An optional `authConfigPath` supplies central MCP authentication only. It never
changes the packaged extension's bootstrap.

Initial migration precedes scheduling. Preserve each browser ID, update its
bootstrap through the supported installer/native bootstrap operation, and prove
that the actual profile is connected centrally. A disconnected profile is not
activated by an automatic files update. Existing Automation or native ownership
gates still apply; the updater does not restart Chrome or control user tabs.

For a host that previously ran a local daemon, persistently retire its exact
owned service before activating the client release with `service: "none"`.
Activating `none` alone does not stop or disable an existing service. The
updater checks that the old managed service definition is absent and that the
service is neither running nor enabled. A retirement receipt, when configured,
must prove the completed retirement under this installation's `retirements/`
directory. Preserve the receipt and its rollback before-image.

Central profile IDs must be globally unique. An optional owner-configured
`nativeId` retains the physical host's original profile identity:

```json
{
  "id": "m1-chrome-default",
  "nativeId": "chrome-default",
  "browserId": "existing-browser-id"
}
```

The other existing profile fields still pin host, OS user, user-data directory,
native state directory, and literal executor arguments. `id` routes central
calls; the worker receives `nativeId` as its physical profile ID. This preserves
native install provenance and journal paths. Reconcile pre-existing uncertain
operations using their original identity before migrating them.

## Enable scheduling

Add the following section to the installation's existing private `server.json`.
Use the central profile IDs for this exact host and OS user. Include every local
profile sharing an installed extension directory in the same list.

```json
{
  "autoUpdate": {
    "enabled": true,
    "role": "client",
    "channel": "https://github.com/megamen32/bezbrowser/releases/latest/download/stable.json",
    "profileIds": ["m1-chrome-default", "m1-chrome-profile1"],
    "intervalSeconds": 900,
    "retirementReceipt": "/absolute/install-prefix/retirements/request-hash/receipt.json"
  }
}
```

On the central host use `role: "central"`; an empty `profileIds` list is allowed
when it hosts no Chrome profiles. The central role activates its existing
managed daemon. The client role only activates installer/worker files and
requires the prior daemon retirement. Both roles verify the central MCP's
executing runtime before extension updates.

After the candidate and initial migration are accepted, run the installed Node
executable with the installed updater:

```sh
/absolute/node /absolute/install-prefix/current/scripts/auto-update.mjs schedule --prefix /absolute/install-prefix
/absolute/node /absolute/install-prefix/current/scripts/auto-update.mjs check --prefix /absolute/install-prefix
```

`schedule` installs only its own timer or LaunchAgent, with literal arguments
and no credentials in service files. It preserves foreign service files. The
job always resolves `PREFIX/current/scripts/auto-update.mjs`, so a later accepted
release also updates the updater. Set `autoUpdate.enabled` to `false` to stop
future checks from performing an update; an already accepted native operation
still retains its durable outcome and profile gate.

## Release contract

The updater reads the public GitHub release manifest and ZIP without an
Authorization header or GitHub token. The channel manifest is:

```json
{
  "schemaVersion": 1,
  "version": "0.4.4",
  "sourceDigest": "64-lowercase-hex-characters",
  "artifact": {
    "url": "https://github.com/megamen32/bezbrowser/releases/download/v0.4.4/bezbrowser-0.4.4-source12.zip",
    "sha256": "64-lowercase-hex-characters",
    "bytes": 123456
  }
}
```

The real filename contains the first 12 hexadecimal characters of
`sourceDigest`. Redirects are restricted to GitHub release asset hosts. Archive
bytes, source digest, package version, manifest version, and the stable extension
ID are checked before activation. Downgrades and reusing a version with different
source bytes are rejected. Bump `package.json`, the lockfile, extension manifest,
and the literal `RUNTIME_CODE_VERSION` together; the executor test checks their
version agreement independently of Chrome's cached manifest.

The per-host updater passes its own staged `release/extension` path to the
central manager. The manager forwards this path unchanged to the configured
native worker on that same host. It does not resolve a Mac path on the central
Linux filesystem. The updater verifies host/user/profile bindings and sends
the complete local profile group in one fleet request so the existing shared
directory scope proof remains effective.

## File update and runtime confirmation

For the bound own extension, the native worker atomically exchanges verified
package directories and preserves the existing bootstrap. It retains the old
directory and the physical profile lock in `awaiting_reload`. Other extensions
keep their existing supported native reload path.

The central manager records every own-extension reload checkpoint durably. It
creates one inactive options tab with a unique marker, acquires its exact lease,
waits for that exact extension page, and records `dispatching` before calling
`chrome.runtime.reload()`. A pre-dispatch `opening` or `created` checkpoint may
be resumed by the original update request after exact-tab readback. A recorded
dispatch is never repeated, including after a lost response or server restart.

Completion requires all of the following from the same current connection:

- The expected extension ID, enabled state, and manifest version.
- A literal code version reported by the executing executor, with the matching
  connection epoch and protocol.
- A valid semantic `chat.inbox` result; only its bounded schema, queue ID,
  revision, and pending count are retained.
- A fresh worker boot ID for the accepted reload.

The native confirmation rechecks the promoted file fingerprint and exact native
registration before releasing its physical lock. Its durable owner-fingerprint
CAS permits recovery from a dead confirmer and rejects an active confirmer.
The manager cleans up only its exact options tab with a fresh lease, or records
that the tab is absent or no longer owned. User tabs are not selected or closed.

## Recovery

`PREFIX/updates/active.json` records the release, pinned profile bindings,
activation state, original fleet/child keys, and bounded verification receipts.
Files and journals are private to the OS user. Authentication headers and inbox
message bodies are not recorded.

Offline profiles remain pending until they reconnect. After a lost fleet reply,
the updater first reads the original child receipts. It can re-enter the same
durable fleet key for a missing or known pre-dispatch continuation; it creates no
new retry key after uncertainty. An existing uncertain reload remains a status
read until runtime proof settles it. Uncertain service activation is not
automatically dispatched again: inspect the original activation lock, current
symlink, and service state. A blocked native ownership, Automation, or unmanaged
directory condition requires the supported initial migration or repair.
