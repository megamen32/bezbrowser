# Unified extension management

Started: 2026-11-14. Final integration verification: 2026-11-15.
Owner: chatgpt-cddb19afcfb6-bezbrowser-install-mcp-20261114.

## Accepted result

One standalone bezbrowser MCP and one browser extension. The extension connects directly by outbound WSS to a local or remote MCP server. Browser commands and installed-extension management do not require a local bezbrowser daemon or GPTAdmin Node. Installation, update, reload and unattended native uninstall use an optional on-demand executor on the physical browser host. GPTAdmin Node remains a generic child router.

## Delivered

- Package resolution accepts unpacked directories, CRX/ZIP files and URLs, and Chrome Web Store IDs or links. Name search returns identified candidates.
- The same MCP exposes extension management, profile discovery, task/status receipts and tab leases. Explicit physical host, UID and browser-directory bindings prevent a remote server from treating another machine's profile as local.
- Native lifecycle uses the existing installer and browser supervision. Durable receipts prevent blind replay after interruption. Profile barriers and browser-wide lifecycle coordination survive MCP restart.
- Reviewed source 7107c6e6331f813fc29206c19f08bdaaa0bb019f is installed on six maintained hosts. MCP is 0.2.0 with 23 tools; the existing extension remains 0.1.0.
- All 21 configured profiles retain their installed extension paths, private bootstrap configuration and persistent registration.
- The browser policy is delivered to 24 native instruction files and 18 GPTAdmin instruction-set copies across six instances. The existing 54 logical access profiles and their bindings are unchanged.
- Server Administration AGENTS.md now matches that delivered browser policy; its stale statement that install/update/reload were unavailable was removed and published in a7729a81fa1463a17d39606b40a1000aa0b8e0cb.

Airlock VPS was excluded.

## Verification

| Check | Final result |
| --- | --- |
| Product test suite | 151 passed, 0 failed, 6 optional skips |
| Ordinary GPTAdmin cloud profile lists | 6 of 6 hosts |
| Ordinary GPTAdmin cloud native profile probes | 21 of 21 profiles |
| Ordinary GPTAdmin cloud browser status | 6 of 6 hosts |
| Live extension-management read through GPTAdmin | Passed on server44 |
| Real native Linux lifecycle | 9 of 9 |
| Real native Intel and M1 lifecycle | Each 8 passed and 1 Linux-only skip |
| Remote two-host direct-WSS lifecycle | 10 of 10 |
| Two-agent browser acceptance | 7 of 7 |
| Instruction sets and fresh startup instructions | Passed on all six GPTAdmin instances |

The isolated lifecycle acceptance also proved cold-start persistence, MCP restart recovery and no replay of an old installation after uninstall. Configured profiles are distinct from currently running browsers. The twelve connections recorded during deployment on 14 November are a historical snapshot.

## Resolved integration issues

### GPTAdmin writer budget

The initial cloud acceptance on 14 November found five remote routes returning HTTP 503 before child dispatch. The writer authorization snapshot exceeded its default 262,144-byte budget; readers already allowed 1,048,576 bytes.

The owner authorized the explicitly requested one-off maintenance workflow exception with “а сейчас? добивай тогда”. This was recorded as an exception, without inventing a project release lease or changing Herder access. The original 14 November controller and failed receipt remain unchanged.

A new plan pinned the actual GPTAdmin build 1147, revision cd746317757a7bd0351615174388e056c5d189ba. The first attempt aborted before any configuration change while another accepted command was running. After that command finished naturally, the second separate systemd unit reached native idle, appended only GPTADMIN_AUTH_SNAPSHOT_MAX_BYTES=1048576, restarted the same binary and released drain. The successful receipt completed at 2026-11-15T01:33:42Z. Independent verification passed all eleven checks.

### Intel and Mini parent registration

The existing canonical parent records for Intel and Mini were restored through ordinary heartbeat and approve_pending_server APIs after their physical identities, public keys, fingerprints and enrolled membership were matched. Legacy aliases referred to different identities and were preserved. Both readers received authorization generation 2079, and their ordinary cloud calls passed. No credentials, profile ACLs or tool grants were changed.

### Node instruction defaults

Named instruction sets replicate through the control snapshot, while each Node retains its local default. The five reader defaults were therefore updated through the official GET/PUT API with exact If-Match, preserving each original host prefix. Named replicas were not manually overwritten. All 18 set copies, profile bindings, fresh initialize responses and startup resources were verified.

### Chrome supervisor binding

Focused recovery identified the existing user unit chatgpt-chrome.service with Restart=always and the actual Chrome MainPID, despite Chrome moving into an application cgroup. The chrome-chatgpt native binding and current deployment plan now use this exact supervisor through systemctl --user stop/start. The immutable original inventory and rollout payload remain historical evidence.

The candidate native probe and a fresh ordinary GPTAdmin probe passed with lifecycle=supervised. Only the bezbrowser MCP was restarted to read its configuration, after zero nonterminal tasks, outstanding native commands, sent commands, leases and pending commands were observed. Chrome and CI browser processes remained unchanged during this MCP restart. Credentials and all other bindings were preserved.

## Final browser transport check

The original recovery attempts did not restore the running server100 chrome-chatgpt profile: extension reload, a reversible loopback trial and a NetworkService restart all failed. The public WSS configuration was restored exactly. The failed native reload stopped with BROWSER_EXIT_INCOMPLETE before profile writes and remains a terminal receipt. The already existing supervisor recovered that earlier stuck browser process; no installation request was replayed.

The production Cookies database passed quick_check and contained 69 encrypted rows, with no observed database lock. A temporary clean profile using the same Chrome, UID, display and ordinary network service reached loopback HTTP in 9 ms and public HTTPS in 29 ms. The NetworkServiceInProcess override was not applied, and the temporary profile and processes were removed.

After the owner completed the SSS handoff, a fixed consumer unlocked the existing login keyring through its identity-pinned D-Bus owner. The secret travelled only through the existing SSS stdin pipe. Readback confirmed Locked=false on the same original process. That action alone did not recover the already running Chrome: CookieManager still timed out and WSS remained offline. The separate counterfactual receipt is preserved.

An initial CLI invocation had started a second GNOME keyring daemon and rebound the control, SSH and PKCS11 socket paths. That invocation is not a valid recovery recipe. At 03:41:11 UTC on 15 November, the bounded repair removed the duplicate, restored the native runtime through its existing D-Bus activation and unlocked the existing login collection. All three socket peers matched the single restored daemon, login retained 24 items, the session collection was empty and all four persistent backend files matched their private backup byte for byte. No persistent service or password backend was added or replaced.

With the keyring unlocked, one normal stop/start of chatgpt-chrome.service completed in about 3 seconds without forced termination. The physical profile, UID, executable, original command-line flags and sole previous page URL were preserved. Session files and a consistent 69-row SQLite Cookies backup were saved privately before this restart.

The original browserId connected automatically to its original public WSS at 03:47:48 UTC, before the verification opened an options page. No explicit reconnect was invoked. Ordinary GPTAdmin -> Node100 -> bezbrowser returned 103 extensions, including enabled bezbrowser 0.1.0. The URL-scoped CookieManager probe for the bridge HTTPS origin completed in 3 ms; its zero matching cookies is not a count of the whole cookie store. This check did not assert website authentication state.

The final verification completed at 03:52:35 UTC. Browser identity, device key, WSS configuration, prior page URL and the original enabled states of Vibe and Playwright were preserved. Own options targets and CDP connections were closed. Nonterminal Tasks, outstanding native commands, sent commands, leases and pending commands were all zero, with no native profile barrier. Mini Chrome was closed during the earlier fleet observation, so that disconnected state was expected.

The observed recovery followed keyring runtime repair plus a supervised Chrome restart. These results do not isolate a single underlying component as the sole cause.

## Evidence

See docs/FLEET-20261114-EXTENSIONS.md for the deployment and operational record. Private receipts on server100:

- bezbrowser/.tmp/extension-management-final-test-receipt.json
- bezbrowser/.tmp/extension-management-cloud-route-verification-20261114.json, original failed check
- bezbrowser/.tmp/extension-management-cloud-route-verification-20261115.json, successful six-host check
- bezbrowser/.tmp/transport-recovery-100-20261115.json
- bezbrowser/.tmp/transport-recovery-100-20261115-after-keyring.json, failed causal check after unlock alone
- bezbrowser/.tmp/keyring-unlock-100-20261115/control-repair-receipt.json
- bezbrowser/.tmp/transport-recovery-100-20261115-supervised-restart.json
- bezbrowser/.tmp/transport-recovery-100-20261115-final-verification.json, verified runtime closure
- bezbrowser/.tmp/supervisor-repair-100-20261115/
- gptadmin/.tmp/bezbrowser-admission-20261115/apply-attempt2.json
- gptadmin/.tmp/bezbrowser-admission-20261115/restore-parent-postapproval-final.json
- ServersAdministartion/.tmp/bezbrowser-node-instructions-20261115/final-verification.json

## Completion

The accepted work is complete: implementation, publication, six-host rollout, ordinary GPTAdmin routing, instruction delivery, supervisor binding and the remaining Chrome100 runtime recovery are verified. Completed fleet acceptance and source tests were reused; the final live check covered only the repaired browser.

The final runtime receipt SHA-256 is 4c01514d79caf2f98b60aa63308c04025749288327ab5afd651104fb81f8b0d6. Original failed, counterfactual and successful fleet receipts remain unchanged. Private recovery evidence stays outside the published source; no credential or cookie value is recorded here.
