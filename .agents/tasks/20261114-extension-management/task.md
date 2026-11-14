# Unified extension management
Date: 2026-11-14. Owner: chatgpt-cddb19afcfb6-bezbrowser-install-mcp-20261114.

## Accepted result
One standalone bezbrowser MCP and one extension. The extension connects directly by outbound WSS to a remote server with no local bezbrowser daemon or GPTAdmin Node required for browser commands or installed-extension management. Add install/update/reload and unattended native uninstall to that same MCP. Only native profile-file and browser-process operations use an optional executor on the physical browser host.

## Delivery plan
1. Implement and verify package resolution for unpacked folders, CRX/ZIP URLs/files and Chrome Web Store links/IDs; name search returns verified candidates instead of guessing identities.
2. Add an on-demand native worker invoking the existing persistent installer. Profile/executor bindings are explicit and verified; a remote server must never assume the profile is local. Support existing supervised lifecycle and ordinary browser launch flags.
3. Integrate typed MCP profile discovery and extension install/update/reload with existing Tasks, profile coordination, durable request receipts and postcondition checks. Keep existing tools compatible and Node generic.
4. Run real isolated browser acceptance: direct remote WSS without a local daemon, source resolution, install, restart persistence, update, reload, management, two agents and failure/cancellation behavior. Preserve user profiles and clean only owned fixtures.
5. Publish reviewed owned source, deploy exact source to six maintained hosts, configure verified maintained profile bindings, verify fresh generic-child discovery and real operations.
6. Update the canonical docs and all relevant GPTAdmin/harness instructions with the implemented route, record evidence and release ownership.

## Status
Implementation, publication, six-host rollout and instruction delivery completed. Final generic GPTAdmin route restoration is blocked: an existing writer auth snapshot budget rejects five remote Node routes, and the required project release lease is denied by the current child tool allowlist. Baseline main: 3ea564588ae82c8ad1ffd2afb915c06afd005634.

Evidence: full core suite 140 passed, five optional platform/browser gates skipped; focused integration 26 passed; remote two-host direct-WSS lifecycle 10/10 and two-agent browser acceptance 7/7; actual Linux native worker 9/9, Intel and M1 native lifecycle each 8 passed plus one Linux-only skip. The isolated remote acceptance also proved cold-restart persistence, MCP restart recovery and no replay of an old installation after uninstall.

The extension remains version 0.1.0 and unchanged. MCP version is 0.2.0. Six-host inventory binds 21 profiles to their exact physical host, user and browser directory. Existing installed extension paths and private bootstrap configuration are preserved. Airlock VPS is excluded.

Published source: 7107c6e6331f813fc29206c19f08bdaaa0bb019f. Final suite: 151 pass, zero failures, six optional skips. All six hosts active at 0.2.0, 23 tools each, 21 native/MCP profile probes passed, 12 previous connections preserved. Native instructions 24/24 and Hub sets 3/3 verified. See docs/FLEET-20261114-EXTENSIONS.md.

## Remaining external admission repair

The real cloud route passed server100 list and two probes; the other five lists return HTTP 503 before child dispatch, so 19 remote probes are not claimed. The writer bundle is 291748 bytes, above its default 262144-byte budget; every reader already allows 1048576 bytes.

Prepared, not applied: server100 /home/roomhacker/gptadmin/.tmp/bezbrowser-admission-20261114/primary_budget_maintenance.py and plan.json. The one-key change is GPTADMIN_AUTH_SNAPSHOT_MAX_BYTES=1048576 in /etc/gptadmin/nodes/primary.env, with native idle drain, same-binary restart, CAS checks and rollback. Current build is 1144, revision 5f4a6368c2d948b26ecbfb80dd2cc59facac8ad4.

Existing GPTAdmin AGENTS.md and docs/GPTADMIN_SELF_MAINTENANCE.md require a project release lease. HerderFleet/project_release_lease received an explicit tool_allowlist denial (receipt bb4e329590c2595a43e9e19d3b496825). The LHC1.11.0 silent-outage fallback does not apply. Writer configuration, service, credentials and ACL remain unchanged.

Resume with authorized maintenance admission. Re-read the exact plan/runtime, acquire and check the real lease or record an explicit owner-approved workflow exception, run the controller in a separate systemd unit, verify its durable outcome, then repeat the remaining five lists and 19 probes through the normal GPTAdmin route. Preserve the initial failed cloud receipt and publish the verified final result. Do not supply an invented lease reference to the prepared controller.
