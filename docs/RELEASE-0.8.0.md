# Bezbrowser 0.8.0

This release lets the extension use several bridge servers. Bridge addresses
are tried in order, so a backup server takes over when the primary is down.

## Several bridge addresses

serverUrls is an ordered list of bridge addresses. The first entry is the
primary. The extension keeps exactly one active connection. When it fails, the
next address whose backoff has expired is used, and each address backs off on
its own. serverUrl remains and equals the first entry, so older configs keep
working.

The options page takes one address per line in the field "Адреса bridge".
Invalid lines are reported under the field, and the valid addresses are still
saved. The side panel and the options page show the active address when more
than one address is configured.

Managed policy and bootstrap.json accept serverUrls as well as serverUrl.
