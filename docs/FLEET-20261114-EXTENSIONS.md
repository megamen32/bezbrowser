# Extension management deployment, 2026-11-14

bezbrowser-server-mcp 0.2.0 is active on all six maintained hosts. The existing bezbrowser extension remains 0.1.0, with its installed files and profile identities preserved.

Published executable source: `7107c6e6331f813fc29206c19f08bdaaa0bb019f`.

Deployment run: `20261114-134530-7107c6e6331f`.

Source SHA-256: `71294c979d75bf515c85aeec50d92ed9b661d7551103e9bd4a3cf5b152114c33`.

## Deployed scope

| Host | MCP version | Configured profiles | Connected during acceptance |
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

## Generic GPTAdmin route

The real cloud -> GPTAdmin Node -> bezbrowser check passed on server100: profile list and both executor probes. The other five Node routes returned HTTP 503, enrolled writer bearer admission unavailable, before bezbrowser dispatch. Their 19 cloud-route probes remain blocked. All 21 local MCP probes and instruction delivery above are complete.

The independent diagnosis found a writer configuration limit: the sanitized authorization bundle is 291,748 bytes, while server100 uses the default 262,144-byte budget. All five readers already use 1,048,576 bytes. Writer identity, generation and saved digest match the readers. The prepared repair adds GPTADMIN_AUTH_SNAPSHOT_MAX_BYTES=1048576 to the primary writer environment and restarts the same build 1144, revision 5f4a6368c2d948b26ecbfb80dd2cc59facac8ad4, after native drain. It includes exact configuration/revision comparisons, durable receipts and rollback.

The repair has not run. GPTAdmin AGENTS.md and docs/GPTADMIN_SELF_MAINTENANCE.md require a project release lease for maintenance of the executing Node. The current GPTAdmin child allowlist explicitly rejects HerderFleet/project_release_lease. The historical LHC 1.11.0 git-ref fallback applies to a silent Herder outage, not this explicit denial, and is not used. No ACL, credential, authorization store or writer runtime was changed.

Completion requires an authorized maintenance route, then the five remaining ordinary cloud profile lists and 19 executor probes. A local MCP success is not reported as cloud-route success. The blocked task and original failed receipt remain available for resumption.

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

Exact configuration and launcher backups remain on each host. Prior releases are retained, including Intel Default's installed extension directory. Airlock VPS was excluded.
