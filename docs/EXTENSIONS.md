# Extension management through the standalone MCP

One bezbrowser extension connects directly to one standalone bezbrowser-server-mcp over outbound WSS. That MCP may run on another computer. Browser control, tab leases, MCP Tasks and extension management belong to this server. GPTAdmin Node can expose the MCP as a child without implementing browser behavior.

The extension does not require a local bezbrowser server or a second extension. The optional native executor is a short-lived process on the browser's computer. It is used for installing or removing packages and for browser/profile lifecycle operations. It exposes no listening port.

## Quick reference: which call works where

`browser_extensions` is the tool. Every mutating call takes a stable `requestId`, and `profileId` comes
from `browser_profiles` `action:"list"`. "Restart" means the worker closes and reopens the whole Chrome
of that user-data directory; "no restart" leaves Chrome, its windows and its tabs as they are.

| Goal | Linux X11 | macOS | Source |
| --- | --- | --- | --- |
| Install into one profile, several or all (`profile:"*"`) without a restart | `install` | `install` | unpacked directory, CRX or ZIP file |
| Install a Chrome Web Store extension without a restart | `lifecycle:"restart"` only | `install` | store ID or link |
| Update bezbrowser itself in a registered profile without a restart | `update` | `update` | unpacked directory, ZIP or CRX |
| Update another unpacked extension without a restart | `updateMode:"restart"` | `update` | unpacked directory, ZIP or CRX |
| Install into a profile that is configured but was never connected | the install opens the profile | the install opens the profile | any |
| Move an unpacked extension to another folder, with its data | `install` from the new folder | `install` from the new folder | unpacked directory with a `key` in its manifest; without one Chrome derives the ID from the folder and installs a second extension |
| Remove an extension | without a restart | without a restart | any |

On Linux X11 only the unpacked directory was verified live; a CRX or ZIP takes the same path from its
extracted directory.

Install an unpacked directory into a running Chrome:

~~~json
{"action":"install","profileId":"chrome-carevio","source":"/opt/packages/my-extension","requestId":"install-my-extension-001"}
~~~

On Linux X11 the profile `env` needs `DISPLAY` (and `XAUTHORITY` where the X server requires it) and the
host needs `xdotool` and `xprop`; a Latin keyboard layout must be active. See
[Linux X11 install and uninstall without restart](#linux-x11-install-and-uninstall-without-restart) below. On macOS the session must
be unlocked.

Move a registered bezbrowser to another release without a restart (the profile keeps its `bootstrap.json`
and browser ID):

~~~json
{"action":"update","profileId":"chrome-carevio","extensionId":"mhomnhlegnokooemahgpeambkjdcjcni","source":"/opt/bezbrowser/current/extension","requestId":"bezbrowser-0.4.5-001"}
~~~

A directory that was loaded by hand is not managed yet. Read its pins with the worker's `adoption_probe`
and admit it with `adopt_existing` once, as described under
[Initial adoption of an existing Bezbrowser directory](#initial-adoption-of-an-existing-bezbrowser-directory).

The folder itself is registered, not a copy, so later changes of its files belong to the installed
extension. The install uses one temporary tab of its own. Other tabs stay open, and tab leases of other
agents do not block it. On macOS the native receipt is successful only after the profile holds the
extension, enabled, from exactly that folder (`ui.nativeRegistration:"observed"`).

On macOS the program that BezBrowser runs on, its Node binary, needs Accessibility and Automation. If
one is missing, the call fails with `MACOS_PERMISSION_REQUIRED`, changes no extension in that profile, and `details` names the
program and the switch. Asking a person to drag folders into Chrome is never the next step.

`lifecycle:"restart"` closes and reopens the whole browser, and needs `confirmRestart:true` when that would close
other profiles of the same user-data directory. Chrome 159 and later refuses an extension
registered that way in its default user-data directory, so there the call fails before the browser is
closed. Windows has no native install yet.

Read `verification.live` in the receipt: only
`"verified"` was confirmed by the connected profile; `"pending"` waits for the bridge and is read again
with `status` and the same `requestId`.

## Tools

| Tool/action | Runs through | Purpose |
| --- | --- | --- |
| browser_profiles list | MCP configuration and live connections | Discover exact profile IDs, physical hosts and executor availability |
| browser_profiles probe | Optional native executor | Verify host, user, browser executable and profile directory |
| browser_extension_search | MCP server | Search Chrome Web Store names and return candidate IDs/URLs |
| browser_extensions list/get | Extension over WSS | Inspect installed extensions |
| browser_extensions enable/disable | Extension over WSS | Use the browser's native management API |
| browser_extensions uninstall | Native executor | Remove the extension through Chrome's own page and dialog on macOS and Linux X11; elsewhere with `lifecycle:"restart"` |
| browser_extensions install/update | Optional native executor | Install a package or update an existing unpacked extension from a local source |
| browser_extensions enable/disable | Browser extension plus optional native executor | Manage the extension in a connected profile, opening an offline configured profile first |
| browser_extensions connect | Optional native executor | Open one configured profile window without stopping its shared browser and verify the live extension |
| browser_extensions bootstrap | Optional native executor | Atomically refresh the packaged bootstrap in an already registered extension without restarting Chrome |
| browser_extensions fleet_update | Optional native executor | Sequentially update every configured profile with durable per-profile request IDs and safe recovery of pre-dispatch failures |
| browser_extensions reload | Optional native executor | Restart the browser while preserving extension registrations |
| browser_extensions status | MCP ledger and optional worker journal | Recover the outcome of the original requestId |
| browser_command_status | MCP ledger | Inspect a receipt by commandId |

All operations are in the same MCP. Normal browser tools and extension list/get/enable/disable continue to work when no native executor is configured. Chrome refuses a removal that one extension asks for another without a click, so on macOS and Linux X11 the native executor presses Remove on the extension's own page and confirms Chrome's dialog, with the browser left open and in profiles without the BezBrowser extension too. The machine that runs the browser decides: elsewhere such a request answers `UNINSTALL_NEEDS_RESTART` and removes nothing.

## Agent workflow

1. Read browser_status and browser_profiles. Select the exact profileId or browserId.
2. For a name, call browser_extension_search and choose the intended verified candidate. A unique exact name may resolve automatically; ambiguous names return candidates.
3. For install/update/reload/uninstall, use a stable requestId. These actions can run as normal MCP calls or MCP Tasks.
4. Read the resulting native receipt and live verification. On a timeout or reconnect, read status with the original requestId. An uncertain operation is not replayed automatically.

### Updating from files

With the macOS session unlocked and ordinary Google Chrome running, pass the browser host's unpacked directory, ZIP or CRX to `update`. This selects an extension-only reload. Chrome must expose its developer Reload control and macOS must allow the native helper to operate it. The manager verifies the physical profile, registered directory and extension ID before applying the update. A directory already registered with Chrome can be edited in place and passed as the source. Copying files from a different directory requires a manager-owned destination. Local bootstrap settings stay with the profile.

~~~json
{"action":"update","profileId":"mac-main","extensionId":"mhomnhlegnokooemahgpeambkjdcjcni","source":"/Users/me/Downloads/bezbrowser.zip","requestId":"file-rollout-001"}
~~~

`native.changed` compares package contents even when the manifest version stays the same. The receipt includes SHA-256 fingerprints and Chrome's reload confirmation. When updating bezbrowser itself, live verification also checks the authenticated background worker's boot ID. `verification.live="pending"` means this last check has yet to succeed. Read `status` with the original child request ID after it reconnects to verify without reapplying files. The file path never falls back to restarting Chrome. To choose the previous browser-wide method explicitly, pass `"updateMode":"restart"`. Updates from the Web Store and HTTPS sources keep the previous lifecycle.

For a shared physical directory, include all profiles using it in `fleet_update`. The manager copies changed files once and reloads the selected extension in each profile. Each profile gets its own receipt. With `autoConnect:false`, profiles without a live bridge are reported as pending and their windows stay closed. A locked Mac returns `MACOS_SESSION_LOCKED`. Remaining profiles in the same group are skipped for that call. Unlock the Mac and use a fresh request ID to retry.

### Initial adoption of an existing Bezbrowser directory

An existing manual unpacked installation of Bezbrowser can be admitted for future
file updates through the one-shot native worker. This is an explicit initial
operation, available only for Bezbrowser's stable extension ID. The normal MCP
file update never adopts an unmanaged directory automatically.

Run the worker on the physical browser host as its configured OS user. Copy the
exact configured native `profile` and its existing `stateDir`; preserve the
configured browser ID. First send a read-only `adoption_probe` on stdin:

~~~sh
node /absolute/release/scripts/extension-worker.mjs < adoption-probe.json
~~~

~~~json
{
  "version": 1,
  "action": "adoption_probe",
  "extensionId": "mhomnhlegnokooemahgpeambkjdcjcni",
  "stateDir": "/Users/me/.local/share/bezbrowser/state/extension-management",
  "expectedPath": "/Users/me/Downloads/bezbrowser-0.4.0/extension",
  "profile": {
    "id": "mac-profile-4",
    "browserId": "existing-browser-id-from-config",
    "expectedHost": "Mac.local",
    "expectedUid": 501,
    "browser": "chrome",
    "executable": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "userDataDir": "/Users/me/Library/Application Support/Google/Chrome",
    "directory": "Profile 4"
  }
}
~~~

Use the returned canonical `path`, installed `version`, and `fingerprint` as the
caller pins. Submit the same JSON with `action:"adopt_existing"`, a new stable
`requestId`, `expectedVersion`, and `expectedFingerprint` added. The fingerprint
is SHA-256 over sorted public package file digests, using the same rules as bridge
file updates; it excludes `bootstrap.json` and generated metadata. It pins the
observed bytes and does not attest their publisher. Bootstrap contents are not
read or hashed by adoption.

The worker requires the exact host, UID and physical profile, an enabled,
persistent native unpacked registration at the pinned canonical path, a manifest
with the stable Bezbrowser ID, and files controlled by that OS user without
symlinks, hard links, or group/other write permission. It refuses Git checkouts
and any existing provenance entry, including an entry for another path. Native
registration and public bytes are checked again immediately before the registry
write under the ordinary native operation lock.

The result and durable journal say `adopted-existing`; they do not claim a new
installation or a browser reload. Adoption writes only the native manager's own
registry and journal. It does not execute Chrome, use the macOS GUI trampoline,
or change extension files, Preferences, tabs, storage, bootstrap or credentials.
Only a completed matching adoption receipt admits subsequent ordinary file
updates; the existing identity, Git, ownership and shared-profile scope checks
still apply. File updates preserve the original adoption evidence separately
from the new package provenance.

Reusing the same request ID reads the original result without another registry
write. Changed pins cannot reuse that ID. An interrupted metadata write remains
unknown and holds the native gate; inspect its original journal rather than
deleting the gate or issuing a replacement request. Adoption does not reconnect
an offline bridge or replace the separate live runtime verification.

Install, enable, disable and uninstall also accept `profile` as one selector or an array. A selector matches a configured native profile ID, browser ID, physical directory, configured name or label. `"*"` selects every configured profile. On macOS, local installs open `chrome://extensions`, enable Developer mode when required, press Load unpacked through Accessibility, set the prepared directory in the folder panel and verify the resulting registration in the profile. The path is written into the panel directly, and the two keys it still needs go by key code and only after a check that this Chrome is in front with its panel open, so the keyboard layout does not matter. Web Store installs open the store page, activate Add to Chrome and confirm Chrome's native dialog. The worker reports installation only once the extension is registered in the selected profile.

### Linux X11 install and uninstall without restart

On Linux with Google Chrome running in an X11 session, `install` loads an unpacked directory
the way a user does, without closing Chrome or any of its other windows. The profile `env` must carry
`DISPLAY` (and `XAUTHORITY` when the X server requires it), and `xdotool` and `xprop` must be installed
on the browser host. The worker opens one temporary window in the exact profile, navigates it to
`chrome://extensions`, uses the keyboard focus order of Chrome 152 (search field, Developer mode, Load
unpacked), types the directory into the folder dialog and waits until the profile preferences hold the
new registration. Each key is sent only after the window was rechecked as both active and focused, and
the temporary window is closed at the end. A Web Search title, a window titled for another profile,
another dialog or a missing registration stops the install with a definite error. Chrome Web Store
installs through the UI remain macOS-only. Verified on 2026-12-14 with Google Chrome 152.0.7977.64 and
xdg-desktop-portal-gtk on an isolated Xvfb display: a fresh profile and a profile with Developer mode
already enabled were both installed with `attempts:1` and `nativeRegistration:"observed"`.

Uninstall opens the named extension's details page in a temporary window and confirms Chrome's
Remove dialog through the session's AT-SPI accessibility bus. On Debian/Ubuntu the host needs
`at-spi2-core`, `python3-gi` and `gir1.2-atspi-2.0` for this path. The worker must share Chrome's
graphical session and D-Bus session, and Chrome must expose itself on that session's accessibility
bus. On a minimal X11 desktop without accessibility enabled, start Chrome with
`ACCESSIBILITY_ENABLED=1` in its environment. UI removal supports English and Russian Chrome; if
the details page does not show a supported Remove extension label, the worker stops before opening
the confirmation. Uninstall does not restart Chrome and reports removal only once the profile
registration is gone, including if someone manually confirms the prompt before the worker does.

For a controlled rollout across the configured fleet, pass `action:"fleet_update"`,
the extension ID and the unpacked source directory. The server fans this request out
sequentially and returns one receipt per profile. Reusing the same fleet request ID
reconciles the existing child receipts instead of starting another native mutation.
Known failures that report `dispatched:false` are retried under a deterministic child
request ID. A timeout or any other unknown outcome is returned as `unknown` and is
never replayed automatically. The response separates `connected`, `pending`,
`failed`, `unknown` and `retryable` profile IDs so a caller can inspect the exact
remaining work without repeating successful profiles.
Use `profileIds` when only a selected subset should be updated.

With the browser-restart update mode, `fleet_update` is semi-automatic by default. When a native update completes but its
profile is still offline, the server issues a separate durable `connect` operation for
that exact profile, opens its existing browser window and waits for the extension's
outbound WSS connection. Set `autoConnect:false` to collect native receipts without
opening offline profiles. The response keeps the original update result and adds a
`reconnect` result, so a pending or failed reconnect remains visible instead of being
reported as a live success.

On macOS, `connect` selects the exact profile through Chrome's `Profiles` menu when a
shared Chrome process is already running. Passing `--profile-directory` to an existing
process does not prove which profile received the new window. The native receipt records
`profileSelection.method="macOS-profile-menu"`; missing Accessibility permission or an
ambiguous profile menu fails the operation before it can claim a connection.

When a fleet reconnect is attempted with a packaged source, the server first performs
an atomic `bootstrap` sync for the registered extension path. This refreshes the
endpoint, device key and bootstrap revision without changing Chrome preferences or
restarting the shared browser. The sync has its own durable request ID and receipt.

Examples of tool arguments:

~~~json
{"action":"install","profileId":"mac-main","source":"https://chromewebstore.google.com/detail/json-formatter/bcjindcccaagfpapjjmafapmmgkkhgoa","requestId":"install-json-formatter-001"}
~~~

~~~json
{"action":"update","profileId":"mac-main","extensionId":"bcjindcccaagfpapjjmafapmmgkkhgoa","requestId":"update-json-formatter-001"}
~~~

~~~json
{"action":"reload","profileId":"mac-main","extensionId":"bcjindcccaagfpapjjmafapmmgkkhgoa","requestId":"reload-json-formatter-001"}
~~~

~~~json
{"action":"status","profileId":"mac-main","requestId":"install-json-formatter-001"}
~~~

Source strings may be unpacked directories, local CRX/ZIP files, HTTPS package URLs, Web Store IDs or links, or names. Local paths always refer to the browser host. Signed CRX files are verified and retain their extension ID. See [source-resolver.md](source-resolver.md) for package validation and path-bound IDs.

## Optional executor configuration

Add extensionProfiles to the existing protected server configuration. Omitting this field keeps the direct WSS browser mode fully usable.

~~~json
{
  "extensionProfiles": [
    {
      "id": "mac-main",
      "browserId": "browser-uuid-from-browser_status",
      "expectedHost": "Mac.local",
      "expectedUid": 501,
      "browser": "chrome",
      "executable": "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "userDataDir": "/Users/me/Library/Application Support/Google/Chrome",
      "directory": "Default",
      "lifecycle": {"mode": "ordinary"},
      "executor": {
        "command": "/usr/bin/ssh",
        "args": [
          "-o", "BatchMode=yes",
          "me@my-mac",
          "/absolute/node /absolute/bezbrowser/current/scripts/extension-worker.mjs"
        ]
      }
    }
  ]
}
~~~

The executor is a trusted command with literal argv from server configuration. It receives one JSON request over stdin and returns one JSON receipt. Tool callers cannot submit shell commands. For SSH, the final remote command must use proper shell quoting when its executable or script path contains spaces. Configure the normal SSH identity and host verification once.

For an executor on the same computer, use its absolute Node executable as command and the absolute extension-worker.mjs path as the first argument. This does not require another daemon.

On macOS, mutations run as a transient launchd job in the browser user's existing GUI session. This gives Chrome its normal Keychain context even when the MCP invokes the worker through SSH. The worker creates no persistent LaunchAgent and does not change Keychain permissions. The native Chrome step runs as a child of that worker, so macOS checks the permission of one program, the Node binary of BezBrowser. It is not started by launchd as `/usr/bin/swift`: that file is one of dozens of hard links to the same Xcode shim, macOS picks any of their names, and a granted permission then came and went between calls. An accepted job can finish after the SSH caller disconnects; status recovers its durable result and cleans up the transient job.

Probe checks the actual hostname, UID, profile ownership and canonical paths. Mutation requests require the configured expectedHost and expectedUid to match. Each profile has its own binding. Profiles sharing one Chrome user-data directory share a restart boundary.

The optional profile env object supplies browser environment such as DISPLAY. A supervised browser uses lifecycle.mode="supervised" with explicit stop and start objects, each containing command and args. The worker uses those existing supervisors instead of competing with their restart policy.

## Lifecycle, concurrency and outcomes

Ordinary update from the Web Store or HTTPS uses the native browser restart lifecycle. Local file updates retain extension-only reload. Install, enable and disable, and uninstall on macOS and Linux X11, keep the existing Chrome process and user tabs open unless `lifecycle:"restart"` is given. `reload` restarts the browser and reports reloadScope:"browser"; to reload one unpacked extension, use `update` with its folder.

Before a native restart, the MCP waits for in-flight tab actions and coordinates all configured sibling profiles. Other agents' active leases produce PROFILE_IN_USE. The explicit force:true argument permits a requested restart despite those leases. Reconnection fences old tab leases, so agents must inspect and claim their tabs again.

The native worker verifies a package and creates a browser-generated registration before shutting down the target. The importer preserves unrelated profile preferences, uses atomic writes and retains rollback material. Existing native Chrome policy and confirmation behavior are returned as platform outcomes.

A request aborted before dispatch does not mutate the profile. Cancellation after native dispatch does not terminate a partially completed installation. The worker records durable phases and a terminal receipt, and the MCP can reconcile an uncertain transport result from that receipt. A waiting deadline does not release the profile barrier while the accepted native operation is still running. Late terminal receipts or status recovery release it; the MCP restores outstanding native barriers from SQLite when it starts. A process or machine crash can still leave an unknown outcome; status reports it without guessing or repeating the action.

A successful native receipt and a live WSS check are reported separately. verification.live="verified" means the connected profile reported the expected ID, version and enabled state, or confirmed absence after uninstall. "pending" means the native operation finished but the browser has not yet confirmed through WSS. An unbound offline profile can be managed natively and reports "unbound". A result recovered from a durable receipt reports "not_rechecked" until a fresh browser read verifies the current state; the historical receipt does not assert that the extension is still installed now.

If a host process died before native mutation dispatch, read `status` with
`recoverStale:true`. The worker only recovers an owner-dead receipt in a
pre-mutation phase and removes its lock after a final durable failure receipt.
Operations that reached browser shutdown, launch, registration or bootstrap
write remain unknown and require their original receipt for reconciliation.

Use `action:"connect"` with an exact native `profileId` and `extensionId` to open a
profile window without closing a shared Chrome user-data directory. The worker
records a durable receipt before launching the window, preserves the browser
identity, and the MCP waits for the selected browserId to report the same extension.
It does not transfer leases or silently choose a different profile. The guard
allows `connect` even when the target or another profile has a foreign lease;
operations that may restart Chrome still check leases across the affected group.
The group operation gate remains in effect, and opening a window may change focus.
Chrome may
route a launch request into an already running singleton without activating the
requested profile. In that case the receipt remains successful for the launch,
while `verification.live` stays `pending` and the caller must inspect the exact
profile before deciding whether a supervised reload is acceptable.

## Installation type and updates

The native package workflow installs unpacked code using Chrome-generated registration metadata. Downloading a package from Chrome Web Store does not make this a Store-managed installation. The verified ID is preserved, but Store automatic updates are not promised. Use browser_extensions update for these managed packages.

Updating a pre-existing Store-managed extension through this route may change its install type. The native receipt reports previousInstallType, installType and installationModeChanged. Enable/disable state is preserved during update and reload.

The bundled extension is version 0.2.0. Its service worker compares the protected `bootstrapRevision` with the revision stored in Chrome local storage on startup and on its periodic reconnect alarm. A changed revision moves the connection to the endpoint packaged with the new release while retaining the profile's stable browser ID. This also repairs a worker that survived a native browser reload with an old stored endpoint.

Chrome version, signed extension identity, host/user ownership and real browser startup results are checked rather than inferred from a Preferences file edit alone. Extension-specific compatibility and Chrome's own API decisions remain visible in errors and receipts.


## Verified native platforms, 2026-11-14

| Platform | Actual browser | Native lifecycle result |
| --- | --- | --- |
| Linux x64 | Google Chrome 152.0.7977.64 | Nine tests passed, including Chrome launcher normalization |
| macOS Intel x64 | Google Chrome 157.0.8103.51 | Eight tests passed; Linux-only launcher case skipped |
| macOS M1 arm64 | Google Chrome 157.0.8103.51 | Eight tests passed; Linux-only launcher case skipped |

All three actual-browser runs exercised install, disabled-state update, stable extension ID and local storage, browser restart/reload, unattended removal and unsigned ZIP update at its existing physical path. Intel and M1 used the ordinary SSH JSON worker interface with automatic one-shot GUI dispatch.

A separate M1 case killed the SSH-side caller after native dispatch. The GUI operation finished, status progressed from running to completed, the live browser reported the installed extension, and terminal recovery removed the transient launchd job, input and plist. Process fingerprints use a fixed locale and timezone so SSH and GUI sessions identify the same running worker.

Private acceptance receipts and exact source hashes are retained on server100 at .tmp/native-worker-acceptance-20261114/acceptance.json. Direct two-host WSS and MCP Task acceptance are documented in [REMOTE_ACCEPTANCE.md](REMOTE_ACCEPTANCE.md).
