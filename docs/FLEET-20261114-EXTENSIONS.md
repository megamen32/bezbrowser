# Extension management deployment, 2026-11-14

bezbrowser-server-mcp 0.2.0 is active on all six maintained hosts. The existing bezbrowser extension remains 0.1.0, with its installed files and profile identities preserved.

Published executable source: `7107c6e6331f813fc29206c19f08bdaaa0bb019f`.

Deployment run: `20261114-134530-7107c6e6331f`.

Source SHA-256: `71294c979d75bf515c85aeec50d92ed9b661d7551103e9bd4a3cf5b152114c33`.

## Deployed scope

| Host | MCP version | Configured profiles | Connected during deployment on 2026-11-14 |
| --- | --- | --- | --- |
| server100 | 0.2.0 | 2 | 2 |
| server44 | 0.2.0 | 1 | 1 |
| server88 | 0.2.0 | 3 | 3 |
| Mac Intel | 0.2.0 | 5 | 2 |
| Mac M1 | 0.2.0 | 8 | 3 |
| Mac Mini | 0.2.0 | 2 | 1 |
| Total | | 21 | 12 |

Every real initialize response reported 0.2.0 and tools/list returned 23 tools. All 21 bindings passed native worker probes and real MCP browser_profiles probe calls. All existing extension paths and all 12 previously connected browser IDs were preserved. Browser processes were not restarted for this MCP deployment.

Chrome, Brave and Edge bindings identify the exact hostname, UID, executable, user-data directory and profile directory. Connection counts are a point-in-time observation; disconnected profiles remain configured.

## Architecture and behavior

One standalone MCP owns browser connections, tab leases, profile coordination, Tasks and extension lifecycle. The extension connects directly over outbound WSS, including to a remote MCP. Browser control does not require a local bezbrowser daemon.

The optional native executor performs install/update/reload and unattended uninstall on the browser host. It opens no listening port. macOS uses a transient GUI job for the normal user Keychain context. GPTAdmin Node remains a generic child-MCP router.

browser_extensions supports list, get, enable, disable, install, update, reload, uninstall and status. Sources include Web Store IDs/links, name search, HTTPS packages, local CRX/ZIP and unpacked directories. Late receipts and native status recover an accepted operation without replay. Outstanding profile barriers are restored from SQLite after an MCP restart.

Native lifecycle operations can restart the whole browser for a shared user-data directory. Packages installed through this native route use unpacked registrations. Explicit update is supported; Store automatic updates are not promised. See [EXTENSIONS.md](EXTENSIONS.md).

## Actual acceptance

The final source suite passed 151 tests, with zero failures and six optional cases skipped in that invocation. Separate actual-browser runs passed on Linux x64, macOS Intel and macOS M1, covering install, disabled-state update, stable ID/storage, restart/reload, unattended removal and stable-path ZIP updates.

The real two-host WSS acceptance passed ten lifecycle checks and the nested seven-check two-agent browser scenario. The browser ran on 100 and MCP on 44, with no local MCP for that fixture. Completed Tasks survived a server restart, and an old installation request did not reinstall a subsequently removed extension. See [REMOTE_ACCEPTANCE.md](REMOTE_ACCEPTANCE.md).

A separate M1 test killed the SSH caller after dispatch. The GUI job completed; status recovered the live installed extension and cleaned up the transient job and private input files.

## Instruction delivery

Policy source `ea73009a2cbf634340fcacf48d52497715b5ba61` in megamen32/ServersAdministartion was published before delivery.

All 24 existing native instruction files were updated. The 22 MCP configuration surfaces and all existing Node/browser/transport bindings stayed byte-for-byte unchanged.

All three GPTAdmin instruction sets were updated with exact If-Match and readback. They cover the existing 54 access profiles: 52 default and one in each named QA set. ACLs and profile bindings were preserved.

Fresh public initialize and gptadmin://startup-instructions returned identical effective instructions, 14,418 UTF-8 bytes, SHA-256 `6d778c3cabd3b8e815584446dfdf2e5741492854c0e484e66cd05f39eb6fcfa7`.

Named QA sets were verified through API content and their existing bindings; expired QA credentials were not reactivated. Already open clients may retain an old instruction snapshot until normal reload or a fresh initialize.

## Generic GPTAdmin route: restored on 2026-11-15

The initial check on 2026-11-14 passed server100 but five remote Node routes returned HTTP 503 before child dispatch. The original failed receipt is preserved. The underlying GPTAdmin issues were repaired on 2026-11-15, then the normal cloud -> Node -> bezbrowser route was exercised again.

| Actual consumer check | Result |
| --- | --- |
| browser_profiles list | 6 of 6 hosts passed |
| browser_profiles probe | 21 of 21 configured profiles passed |
| browser_status | 6 of 6 hosts passed |
| browser_extensions list through a live extension on server44 | Passed |

All profile IDs, physical host identities, UIDs, user-data directories, executables and extension paths match the installed inventory. The configured managed88 executable resolves to the same previously recorded real executable. All 21 probes found bezbrowser enabled with its persistent registration. Large responses were read through their existing task receipts.

### Writer snapshot budget

The writer used a 262,144-byte authorization snapshot budget for a bundle already measured at 291,748 bytes. All readers allowed 1,048,576 bytes. By the time work resumed, GPTAdmin had been updated to build 1147, revision cd746317757a7bd0351615174388e056c5d189ba, so a new maintenance plan pinned that exact current binary.

The owner approved the previously requested one-off maintenance workflow exception. The operation recorded this authorization explicitly and did not invent a project release lease or change the Herder allowlist. The first attempt stopped before changing configuration because another accepted command was still running. That command reached its terminal state naturally. A second separate systemd unit reached native idle with all counters zero, appended only GPTADMIN_AUTH_SNAPSHOT_MAX_BYTES=1048576, restarted the same binary, checked health and released drain.

The successful receipt completed at 04:33:42 MSK on 15 November. Independent verification confirmed the single-line change, original configuration bytes and mode, unchanged binary, requested runtime budget and absence of leftover maintenance units or timers.

### Intel and Mini registration

Intel and Mini still lacked their canonical approved parent records in the writer registry. Their existing enrolled identities were ready, but catalog heartbeats failed before they could receive the new authorization snapshot. Legacy aliases referred to different native identities and were preserved.

The missing parents were restored through the ordinary heartbeat and pending-device approval APIs using the exact existing native IDs, public keys and fingerprints. Both readers then accepted the writer's generation 2079 and matching digest. Existing membership IDs, endpoints and credential bindings were preserved; no new credentials or profile ACL changes were made. Public discovery and the real browser MCP calls above confirmed recovery.

### Instructions on every Node

A fresh central initialize and startup-instructions resource retained the published policy. Inspection then found that Node control snapshots replicate named instruction sets, while default remains local on each reader. Updating only the central default had therefore left the five local defaults without the browser policy.

The existing local defaults on 44, 88, Intel, M1 and Mini were updated through GET/PUT with exact If-Match. Their full original prefixes were preserved. Named sets were allowed to replicate normally, with no local writes. Exact readback, unchanged profile/ACL bindings, a fresh initialize and a matching startup resource passed on all six instances.

This verifies 18 instruction-set copies, three on each instance, serving the same 54 logical access profiles. There are no additional users. The original 24 native instruction files remain the separate harness instruction layer.

Server Administration AGENTS.md was also aligned with this delivered policy in commit a7729a81fa1463a17d39606b40a1000aa0b8e0cb. Its obsolete statement that MCP lacked install/update/reload was removed. The preceding repository instructions were preserved; no host-specific default binding was copied into the repository policy.

### Chrome supervisor binding

The focused server100 recovery found that chrome-chatgpt is owned by the existing user unit chatgpt-chrome.service, with Restart=always. Chrome moves into an application cgroup, but the service continues to track its MainPID. Its native binding therefore now uses that supervisor's exact systemctl --user stop/start commands.

Only this lifecycle object changed in the runtime configuration and current deployment plan. The immutable original inventory and successful rollout payload were preserved. A candidate native probe and a fresh ordinary GPTAdmin probe both reported lifecycle=supervised. The MCP alone was restarted after the task, native command, lease and pending-command checks were idle; both browser processes and all credentials remained unchanged. Private evidence is in .tmp/supervisor-repair-100-20261115/.

### Browser connection observations

Configured profiles and successful native probes do not imply that a browser is running. During this acceptance, the status calls observed eight connected browsers across the fleet at different times. Mini's Chrome profiles were closed, with no matching processes. The earlier twelve-connection deployment snapshot remains a historical observation.

The server100 chrome-chatgpt runtime issue was closed on 15 November. The earlier failed native reload stopped before profile writes, and its terminal receipt was not replayed. The original public WSS, browser identity and profile configuration were retained throughout recovery.

Unlocking the original keyring alone did not release the already pending Chrome initialization. A separate counterfactual receipt records that result. A duplicate keyring daemon created by an initial recovery CLI invocation was then removed, and the existing native D-Bus activation restored consistent control, SSH and PKCS11 socket ownership. Login remained unlocked with 24 items; the empty session collection and all four persistent backend files were preserved. No new persistent service or password backend was introduced.

One normal supervised Chrome stop/start completed in about 3 seconds, without forced termination. It preserved the exact physical profile, executable, UID, command-line flags and sole previous page URL. Session files and a consistent 69-row Cookies backup were saved privately beforehand.

The same browserId automatically connected to its original public WSS at 06:47:48 MSK, before any options page was opened. No explicit reconnect was called. The actual GPTAdmin -> Node100 -> bezbrowser extension list returned 103 entries, including enabled bezbrowser 0.1.0. The URL-scoped CookieManager probe completed in 3 ms. It covered the bridge HTTPS origin, not the entire cookie store or an authenticated website session.

Final verification completed at 06:52:35 MSK. The original device key, WSS settings, page URL and legacy extension states were preserved. Own targets and CDP connections were closed. Tasks, native commands, sent commands, leases and pending commands were idle; no native profile barrier remained. The evidence supports recovery after keyring runtime repair and Chrome restart, without isolating one component as the sole cause.

Final private receipt: .tmp/transport-recovery-100-20261115-final-verification.json, SHA-256 4c01514d79caf2f98b60aa63308c04025749288327ab5afd651104fb81f8b0d6. The earlier failed and counterfactual receipts remain unchanged.

## Deployment recovery and receipts

The first server100 attempt automatically restored the previous MCP/config and launcher files because the deployment verifier expected id instead of profileId. The corrected deployment used a new immutable run for all six hosts; product source was unchanged.

The CI launcher and managed44 runner retain existing extension load paths, screenshot settings and process identity while removing only the extension allowlist. These launcher files take effect on the next normal supervised browser start.

Managed44 uses a root-owned public worker bundle as browser UID 995, without server configuration or bootstrap secrets, and the exact existing supervisor stop/start commands.

Private evidence on server100 includes:

- .tmp/extension-management-final-test-receipt.json
- .tmp/native-worker-acceptance-20261114/acceptance.json
- .tmp/remote-wss-a3ebafcdff/
- .tmp/extension-management-deploy/runs/20261114-134530-7107c6e6331f/fleet-verification.json
- .tmp/extension-management-cloud-route-verification-20261114.json
- .tmp/extension-management-cloud-route-verification-20261115.json
- .tmp/keyring-unlock-100-20261115/control-repair-receipt.json
- .tmp/transport-recovery-100-20261115-after-keyring.json
- .tmp/transport-recovery-100-20261115-supervised-restart.json
- .tmp/transport-recovery-100-20261115-final-verification.json

Exact configuration and launcher backups remain on each host. Prior releases are retained, including Intel Default's installed extension directory. Airlock VPS was excluded.

Additional private evidence on server100 is held under gptadmin/.tmp/bezbrowser-admission-20261115/ and ServersAdministartion/.tmp/bezbrowser-node-instructions-20261115/. The successful maintenance, pending-parent restoration, independent post-approval proof and six-instance instruction verification are separate receipts.
