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

The running server100 chrome-chatgpt profile is undergoing a focused recovery of its stalled browser network context. Extension reload, a reversible loopback trial and a NetworkService restart did not restore connectivity; the original public WSS configuration was restored exactly. Native reload stopped with BROWSER_EXIT_INCOMPLETE before profile writes. After the browser had closed its renderers and DevTools but remained stuck during shutdown, its exact process was terminated. The existing supervisor restarted it, restoring the sole page URL and the same browserId, device key and WSS settings.

The original failed operation remains a terminal receipt and was not repeated. The remaining failure is specific to this production profile: a temporary clean profile of the same Chrome, UID and display reached loopback HTTP in 9 ms and public HTTPS in 29 ms with the ordinary network service and the existing password backend. No NetworkServiceInProcess override was applied. All temporary browser processes and profile data were removed.

The production Cookies database passes quick_check and has 69 encrypted rows, with no observed database lock. NetworkService has not opened this database while CookieManager and network requests wait. Local State records an earlier successful OSCrypt portal initialization. The existing login keyring is locked. The previously named SSS secret is currently pending, so no password was delivered and the unlock consumer never ran. Unlocking the existing keyring is the next bounded recovery step; a causal fix is not claimed before that step and its readback. Mini Chrome is closed, so its disconnected state is expected.

## Evidence

See docs/FLEET-20261114-EXTENSIONS.md for the deployment and operational record. Private receipts on server100:

- bezbrowser/.tmp/extension-management-final-test-receipt.json
- bezbrowser/.tmp/extension-management-cloud-route-verification-20261114.json, original failed check
- bezbrowser/.tmp/extension-management-cloud-route-verification-20261115.json, successful six-host check
- bezbrowser/.tmp/transport-recovery-100-20261115.json
- bezbrowser/.tmp/supervisor-repair-100-20261115/
- gptadmin/.tmp/bezbrowser-admission-20261115/apply-attempt2.json
- gptadmin/.tmp/bezbrowser-admission-20261115/restore-parent-postapproval-final.json
- ServersAdministartion/.tmp/bezbrowser-node-instructions-20261115/final-verification.json

## Remaining closure and resume

Implementation, publication, rollout, ordinary six-node routing, instruction delivery and the supervisor binding repair are verified. Full runtime closure remains open only for chrome-chatgpt on server100.

1. Use the existing SSS handoff for the previously provided secret name. The last metadata response was pending. Do not infer that a password reached the consumer.
2. Once ready, run the canonical sss-run CLI as roomhacker, passing the secret only to stdin of the existing gnome-keyring-daemon --unlock --control-directory=/run/user/1000/keyring. Preserve the existing user bus, control socket, password backend and keyring.
3. Verify Locked=false and the existing Secret Service process, then make one causal CookieManager/network check. Confirm browserId 726c3938-5af6-4b18-9b46-c610b6b72545 connects through its original public WSS and returns a real browser_extensions list through GPTAdmin.
4. Record that result and update this narrow runtime status. The completed fleet acceptance, source tests and instruction rollout do not need to be repeated.

If unlock succeeds but the profile still fails, preserve that outcome and diagnose the existing OSCrypt portal request. An unavailable credential is not evidence that the encryption backend or cookie data should be replaced.
