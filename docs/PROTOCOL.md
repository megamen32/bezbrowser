# bezbrowser transport v1

This is an internal executor transport. The public API is MCP. The standalone server owns all durable state, leases, Tasks and authentication. GPTAdmin has no browser-specific responsibilities.

MCP 2026-07-28 advertises `extensions: {"io.modelcontextprotocol/tasks": {}}`, supports `tasks/get`, `tasks/update`, cooperative `tasks/cancel`, and task subscriptions through `subscriptions/listen`.
Legacy MCP advertises `tasks: {list: {}, requests: {tools: {call: {}}}}` with create/get/list/result support. Legacy cancellation is not advertised or accepted because it requires immediate terminal cancellation; tool error results are projected to legacy `failed` status while retaining the original result.

## Connection

Extension connects to configured ws:// loopback or wss:// server path `/bridge`.
Server sends `{type:'challenge', protocol:1, nonce}` (32 random bytes as base64url).
Extension sends `{type:'hello', protocol:1, browserId, browserLabel, bootId, extensionVersion, proof}`.
`proof` is HMAC-SHA256 with configured device key, encoded hex, over UTF-8 `bezbrowser:v1:<nonce>:<browserId>:<bootId>`.
Server replies `{type:'welcome', epoch, protocol:1, proof}`. The server proof is HMAC-SHA256 with the device key as literal UTF-8 bytes, hex encoded, over `bezbrowser:v1:welcome:<nonce>:<browserId>:<bootId>:<epoch>`. The extension verifies it before accepting the epoch. Nothing executes before welcome.
`browserId` is a profile-local persistent UUID, `bootId` is a fresh service-worker UUID. The server mints a new connection epoch per accepted socket. Server and extension exchange `{type:'ping', id}` / `{type:'pong', id}` every 20 seconds.

## RPC

Command: `{type:'command', id, epoch, operation, args, lease?, deadline?}`.
Result: `{type:'result', id, epoch, result}` or `{type:'result', id, epoch, error:{code,message,details?}}`.
Cancel: `{type:'cancel', id, epoch}`. Cancellation is cooperative.
Event: `{type:'event', epoch, event, data}`. Debugger events use event=`cdp`, data includes tabId, method, params. Detach and tab closure are explicit events.
After `welcome`, the server sends `{type:'scripts',epoch,revision,scripts:[...]}` with the enabled saved scripts selected for that browser profile. The extension caches the frame, replaces its `bz-*` `chrome.userScripts` registrations, then replies with event=`scripts.synced`, data=`{revision,userScripts}`. A page script emits event=`script`, data=`{script,name,data,url,tabId?,frameId?,ts}`; payloads larger than 64 KB are discarded by the extension. Each script carries `world` (`USER_SCRIPT`|`MAIN`) and, when bound, `scope:{browserId,tabId,leaseId?}`. The extension registers unscoped scripts with `chrome.userScripts` (a `MAIN` script gets a paired `USER_SCRIPT` relay with id `bz-~relay-<name>`); scoped scripts always use the per-tab CDP path, only in that tab and only while its lease matches `scope.leaseId`.
Never replay a command automatically after connection loss. An in-flight disconnect has unknown outcome. Replies use only their original socket and epoch.

Lease fields: `{tabId, leaseId, fence, expiresAt}`. Extension keeps current highest fence per tab within the epoch. A control message `{type:'lease',epoch,lease,sessionGroup?}` updates it before sending commands. The initial claim includes its session group. Renewals may omit it and keep the original group. A revoked lease uses same fields with `expiresAt:0`. A command must match current leaseId/fence and unexpired lease at actual execution. Server validates durable lease before dispatch. Profile operations are server serialized.

Operations:
- `status`: runtime/version diagnostics, no page data.
- `tabs.list`: chrome.tabs.query. Result array with tabId, windowId, title, url, active, incognito.
- `tabs.create`: chrome.tabs.create(args), defaults active:false. Returns tab metadata.
- `tabs.update`: args={tabId, update}; needs lease.
- `tabs.close`: args={tabId}; needs lease.
- `cdp`: args={tabId,method,params?,sessionId?}; needs lease, lazily chrome.debugger.attach(tabId,'1.3'), sendCommand. Optional sessionId addresses a flat child session of that tab; CDP events include data.sessionId when present. No arbitrary method restrictions beyond Chrome itself.
- `snapshot`: args={tabId}; needs lease; AX tree and document context, bounded result.
- `screenshot`: args={tabId,format?,quality?,fullPage?}; needs lease; Page.captureScreenshot via debugger.
- `evaluate`: args={tabId,expression,awaitPromise?}; needs lease; Runtime.evaluate with returnByValue.
- `navigate`: args={tabId,url}; needs lease; Page.navigate.
- `click`: args={tabId,selector?,x?,y?,button?}; needs lease; DOM lookup/evaluation for selector and CDP input.
- `type`: args={tabId,text,selector?,clear?}; needs lease; CDP Input.insertText, no shared clipboard.
- `key`: args={tabId,key,code?,modifiers?}; needs lease; Input.dispatchKeyEvent.
- `extensions.list`: chrome.management.getAll.
- `extensions.get`: args={extensionId}; chrome.management.get.
- `extensions.enable`: args={extensionId,enabled}; chrome.management.setEnabled.
- `extensions.uninstall`: args={extensionId}; chrome.management.uninstall. Chrome may require its own confirmation, no extra custom prompt.

The hello/status metadata includes `userScripts: "available"|"disabled"`. `disabled` means Chrome's **Allow User Scripts** extension toggle is off (or the API is unavailable). In that case saved scripts fall back only on tabs whose debugger bezbrowser has already attached for a lease; the fallback never attaches another tab.

The extension options UI stores `serverUrl`, `deviceKey`, `browserLabel` in storage.local. Optional packaged bootstrap config may initialize these on first install; no private material is committed. A persistent native host can additionally supply config; it is not part of the working RPC data path.

## Agent tab groups

A `tabs.create` command can carry an optional top-level `sessionGroup: {id, label?}`.
Only the extension interprets it. Older releases can still pass `args` directly to Chrome.
A group is local to a Chrome window. New and claimed tabs join the session group while the lease is active. Release, expiry or disconnect restores prior grouping when the tab still belongs to the managed group.
`browser_tab_claim`, `browser_tabs` create and `new_page` return a reusable `sessionId`. Pass it to `browser_tabs` list for only that session’s current leases and tabs. A tab moved manually still belongs to the lease until release or expiry.

A dedicated stdio client supplies a session identity automatically. The shared GPTAdmin stdio child keeps its credential namespace and starts a fresh visual session for each first acquisition. For HTTP, pass a stable
`X-Bezbrowser-Session-Id` header or `_meta["com.bezrabotnyi/sessionId"]`.
The native GPTAdmin session header, MCP session header, or existing per-client ID can also identify the caller's session when forwarded.
A shared stateless gateway can pass the first creation's returned `sessionId` on later creates.
Separate conversations behind one shared credential otherwise have no common identity and start fresh groups.
The optional `owner` field names the group. The opaque group key is scoped to the authenticated caller.

## Simultaneous bridge leases

The extension is the lease judge because it is the only component that sees every
configured server. Each server asks by sending its lease; the extension accepts
one active holder per tab and refuses another with the holder and purpose. The
current force and same-owner reclaim rules remain the decision rules. A server
being disconnected removes only that server's leases, so the remaining bridge
continues and a returning bridge can claim again. This replaces single-active
failover; `serverUrl` remains accepted as the one-address configuration.
