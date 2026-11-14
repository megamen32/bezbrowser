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
Implementation and isolated acceptance completed; publication and production rollout are pending. Baseline main: 3ea564588ae82c8ad1ffd2afb915c06afd005634.

Evidence: full core suite 140 passed, five optional platform/browser gates skipped; focused integration 26 passed; remote two-host direct-WSS lifecycle 10/10 and two-agent browser acceptance 7/7; actual Linux native worker 9/9, Intel and M1 native lifecycle each 8 passed plus one Linux-only skip. The isolated remote acceptance also proved cold-restart persistence, MCP restart recovery and no replay of an old installation after uninstall.

The extension remains version 0.1.0 and unchanged. MCP version is 0.2.0. Six-host inventory binds 21 profiles to their exact physical host, user and browser directory. Existing installed extension paths and private bootstrap configuration are preserved. Airlock VPS is excluded.
