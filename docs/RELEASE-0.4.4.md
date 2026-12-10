# Bezbrowser 0.4.4

This release combines durable tab ownership with public release downloads,
scheduled updates, and verification that the new extension code is actually
running. Existing saved page scripts and their event delivery remain part of
the release.

## Durable tab ownership

Tab leases default to six hours. The server config's `leaseTtlMs` takes
precedence over `BEZBROWSER_LEASE_TTL_MS`; an explicit per-claim `ttlMs` takes
precedence over both. The minimum accepted value is one second.

Disconnecting the extension or restarting the server preserves unexpired
leases. On reconnect, the server reads the live tab list and revokes leases
for missing tabs or changed known origins. Legacy leases without an origin
remain valid. A failed or invalid reconciliation revokes only that browser's
leases. The SQLite origin migration preserves existing lease rows and command
receipts; an already dispatched command still becomes unknown after a server
restart and is never automatically replayed.

The same authenticated principal can renew an unexpired lease with its exact
lease ID. It can also reclaim an unexpired lease by its same non-empty owner
label; reclamation issues a new token and fences older commands. Tab listings
include `leased` and `owner` for each tab.

Scheduled updates still wait while affected tab leases or profile gates are
active. A durable lease can therefore defer an update while its owner is idle;
owners should release leases they no longer need.

The extension does not expose a Chrome-lifetime identity. A restarted Chrome
that reuses a tab ID at the same origin can therefore still match a previous
lease. Reconciliation does not prove that the physical tab survived a Chrome
restart.

## Automatic updates

The public GitHub release includes a source ZIP, SHA-256 checksums, and a
`stable.json` manifest. Clients download these files without a GitHub token.
The updater checks the package identity, version, byte count, archive digest,
and source digest before using the existing installation and activation flow.

Updates are explicitly enabled per installation. A user systemd timer on Linux
or a LaunchAgent on macOS invokes the installed updater. The job follows the
installation's `current` release, so future accepted versions also update the
updater itself. Configuration and MCP credentials remain in private local
files. See [AUTO_UPDATE.md](AUTO_UPDATE.md) for the configuration and commands,
and [PUBLIC_RELEASES.md](PUBLIC_RELEASES.md) for the publishing contract.

## Central server and client installations

A central installation serves the MCP endpoint and browser WebSocket bridge.
Client installations keep their native worker and scheduled updater. Globally
unique central profile IDs can retain the original native profile identity,
browser ID, installation provenance, and journal location through `nativeId`.

A manually installed copy of the same Bezbrowser extension can be explicitly
adopted before its first managed update. The native worker pins the existing
profile, registered path, version, and public file digest, then records that
origin without changing Chrome or the extension files. This is a separate
initial operation; ordinary updates continue to require managed provenance.
See [EXTENSIONS.md](EXTENSIONS.md) for the probe and adoption commands.

Remote native workers can use the existing GPTAdmin connection through one
restricted stdio tool. It accepts file staging, runtime confirmation, and
original-receipt reads for locally configured Bezbrowser profiles. The central
executor preserves the original request and uncertainty across lost replies.
See [native-extension-mcp.md](native-extension-mcp.md) and
[GPTADMIN_NATIVE_EXECUTOR.md](GPTADMIN_NATIVE_EXECUTOR.md) for setup. This path
requires its own scoped service connection on the central host.

Initial migration requires a working central HTTPS/WSS address, matching
protected bootstrap configuration, and a confirmed connection from every
affected profile. The scheduled updater does not activate a disconnected
browser or restart Chrome. Hosts whose profiles share an extension directory
must submit those profiles together.

The `service.mjs retire` command can stop and persistently disable the exact
old managed daemon after central connections are confirmed. It checks the
expected current release, saves private rollback before-images, and records
the result before client activation with `service=none`. An incomplete
retirement requires reconciliation of its original receipt.

## Executing extension verification

An extension update is complete only after the current connection reports the
expected extension identity, a literal version from the executing code, a
fresh worker boot, and a valid semantic inbox response. Changing the manifest
alone cannot satisfy verification.

The own-extension update stages verified files while preserving the installed
bootstrap and native lock. It reloads through one inactive, owned options tab
and records the dispatch durably. A lost response keeps the original receipt
and operation gate until readback settles the result. It does not create a new
reload request. Cleanup checks the exact options-tab marker and a fresh lease.

## Upgrade acceptance

Publication and deployment are separate steps. Before enabling a host's
schedule, verify its central connection, its actual executing extension
version, and retirement of any old local daemon. Native ownership, unmanaged
installation, and operating-system Automation checks remain enforced.

The source includes regression tests for lease persistence and reconciliation,
owner fencing, stale executing code, reload and confirmation recovery,
overlapping updater runs, shared extension directories, public download
validation, and exact managed-service retirement. Real profile acceptance is
recorded in the deployment report for each host.
