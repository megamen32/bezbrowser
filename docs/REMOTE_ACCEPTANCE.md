# Direct remote WSS and optional native executor: acceptance

Run date: 2026-11-14 UTC. Case: **a3ebafcdff**.

**The real browser and MCP ran on different hosts. All ten integrated steps passed:** permanent Web Store installation, a browser cold restart, update, reload, enable/disable and unattended uninstall. A separate server restart preserved completed Tasks and confirmed that an old installation request did not install the subsequently removed fixture again.

## Actual arrangement

| Part | Observed runtime |
| --- | --- |
| Browser | Google Chrome 152.0.7977.64, headed on an owned Xvfb display |
| Browser host | roomhacker-server-100, UID 1000, Linux x64 |
| MCP host | server-44, UID 1000, standalone bezbrowser-server-mcp 0.2.0 |
| Extension | Existing bezbrowser 0.1.0, permanent native registration |
| Bridge | Extension outbound WSS through an owned temporary bezhook route to the server on 44 |
| TLS | TLS 1.3 with normal certificate verification |
| Native executor | One-shot Node 22.22.2 on host 100, invoked from MCP 44 over SSH |
| Protocol | 2026-07-28, stateless HTTP requests and modern MCP Tasks |

The fixture used a fresh owned user-data directory. Its ordinary launch had neither a remote-debugging flag nor a load-extension flag. Browser identity remained **f907310b-83b2-4bfd-a2e8-b841158e9dda** across restarts.

The acceptance started with an MCP configuration containing no native profiles. Browser commands and management reads already worked through direct WSS. A native executor was subsequently configured for profile operations and exits after each operation.

Existing production services were left running during this acceptance. The proof is scoped to the isolated profile: its bootstrap pointed to the remote bridge and its network trace contained zero loopback browser requests or connections in the captured events. No local bezbrowser server was started for the fixture.

## Transport evidence

Hostnames, UIDs, process identities and distinct machine-ID hashes were read from the two actual hosts. Chrome NetLog recorded REQUEST_ALIVE, URL_REQUEST_START_JOB and HTTP_STREAM_JOB_CONTROLLER for the remote WSS bridge. A separate TLS connection verified the public certificate normally.

The trace contains 3,936 complete events. Chrome left a missing JSON footer when the owned service stopped. The raw trace was preserved, and only complete recorded events were parsed. This detail is recorded in the transport proof.

## Integrated results

The complete run finished at 13:03:12 UTC in 47.3 seconds.

| Check | Actual outcome |
| --- | --- |
| Distinct hosts and WSS | Browser on 100, MCP on 44, verified TLS |
| Two independent agents | Two inactive owned tabs, independent typing/clicking, foreign and stale lease rejection, valid background screenshots |
| Protocol Tasks | Browser Task completed; native install/update/reload/uninstall returned modern Tasks |
| Profile binding | Executor verified host 100, UID 1000, exact profile and browser executable |
| Web Store URL installation | JSON Formatter, ID bcjindcccaagfpapjjmafapmmgkkhgoa, version 0.10.2, enabled and verified live |
| Same request ID | Existing command returned, browser boot unchanged |
| Browser cold restart | Main PID changed from 1329086 to 1331772; ID/version remained enabled |
| Update and reload | Both completed and verified against the live browser |
| Installed-extension controls | Disable and enable observed in the live profile |
| Unattended removal | Same MCP invoked the optional executor; Chrome restarted and live management reported the target absent |

The source was [JSON Formatter in Chrome Web Store](https://chromewebstore.google.com/detail/json-formatter/bcjindcccaagfpapjjmafapmmgkkhgoa). Update resolved the latest published version, still 0.10.2 during this run. This case does not claim a published-version increment.

The other extension, bezbrowser, retained its ID, enabled state, version and a deliberately written chrome.storage.local sentinel across removal and subsequent reconnects.

## Server restart and replay proof

After the fixture was removed, only the remote MCP was restarted. Its PID changed from 3300156 to 3325441. The extension reconnected with a new server epoch and the same browser boot ID.

Completed Task **d651f377-9ed1-44bf-8f80-1627d0e2c320** still returned command **44969a05-6e02-4b17-be80-6633a0cf4418**. Submitting the original installation request with its original principal and request ID returned the same durable receipt. The fixture remained absent and Chrome did not restart.

An old successful installation receipt is historical. A new intended installation uses a new request ID.

## Why unattended removal uses the optional executor

Chrome rejected the direct background management.uninstall call because it lacked a user gesture. Calling it from bezbrowser's own page with CDP userGesture enabled reached Chrome's native confirmation dialog and did not complete autonomously. Both owned helper tabs were closed.

The [official UninstallOptions contract](https://developer.chrome.com/docs/extensions/reference/api/management#type-UninstallOptions) confirms that Chrome always shows that dialog when one extension removes another. Disabling showConfirmDialog applies to self-removal.

The shipped route uses the optional native executor through the existing browser_extensions tool. The extension and ordinary browser operations remain independent of that executor. There is one MCP API and one browser extension.

The primitive removes only the selected extension's registration and native authenticator entries while the exact profile is closed. It preserves other preferences, developer-mode settings and authenticator values. It does not calculate replacement MACs. Isolated per-extension profile directories are quarantined with receipts and backups on the same filesystem. Shared databases and unpacked source directories remain intact.

Seven targeted tests cover selective removal, live-profile rejection, CAS races, partial rollback, preservation of newer data during rollback, symlink/path boundaries and receipt collisions. Those tests are separate from the real Chrome acceptance above.

## Reproduce against an owned fixture

Prepare distinct browser and MCP hosts, capture their actual transport/host proof, and configure the native profile with its verified host/UID and a working absolute Node executable. The tested browser host used /usr/local/bin/node; /usr/bin/node was an older installation.

~~~sh
node scripts/accept-remote-extension.mjs \
  --config /private/remote-server.json \
  --browser-id BROWSER_UUID \
  --transport-proof /private/transport-proof.json \
  --receipt /private/acceptance.json \
  --profile-id OWNED_PROFILE_ID \
  --source https://chromewebstore.google.com/detail/json-formatter/bcjindcccaagfpapjjmafapmmgkkhgoa \
  --extension-id bcjindcccaagfpapjjmafapmmgkkhgoa \
  --restart-command /private/restart-command.json
~~~

The restart-command file describes an explicitly owned cold-restart hook as {command, args, env?}. Its JSON output must contain profileRoot, stoppedPid and startedPid; the runner also verifies that the extension's boot ID changes. The runner first checks that the fixture is absent and later uninstalls only that fixture.

Omit the native-profile/source/extension/restart arguments to run remote browser acceptance alone. The nested tab runner creates and closes only its own tabs.

## Receipts and cleanup

Private evidence is retained on host 100 under:

    /home/roomhacker/bezbrowser/.tmp/remote-wss-a3ebafcdff/

Primary files:

- transport-proof.json and remote-initial-netlog.json
- acceptance-initial.json and acceptance-remote-cold.json
- acceptance-native-integrated-v4.json
- native-uninstall-first.json
- server-restart-no-replay-proof.json
- evidence/native-state/, containing 14 native receipts
- evidence/remote-mcp-state.tar
- cleanup.json

Cleanup completed at 13:07:58 UTC. The owned Chrome process, Xvfb, temporary MCP and temporary tunnel were stopped. The test profile, copied extension, native work/cache data, factory files and deployed artifact on 44 were removed. Receipts and transport evidence remain.

This report covers real Linux Chrome on the two named hosts. Live Task cancellation and protected-profile behavior on other operating systems are separate acceptance cases.
