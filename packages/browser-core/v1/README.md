# BezBrowser Embedded v1

Ship `bezbrowser.js` with the host application. It is a classic script with no network, extension, model or server dependency. Rebuild in the BezBrowser repository with `node scripts/browser-core.mjs`; `node --test test/embedded-v1.test.mjs` checks byte equality. Version the artifact with the Git revision. Existing `BezBrowserWebMCP.snapshot(document)`, `localAction(document, operation, args)` and `register(context, driver)` are compatibility interfaces for trusted drivers. Use the following scoped API for agent commands:

```js
const api = globalThis.BezBrowserWebMCP;
const page = api.connect({version:1, document, sessionId:'task-42', tabId:1});
const s = page.snapshot({query:'Name'});
const [field] = s.nodes;
if (s.totalNodes === 1 && field.actions.includes('type')) {
  const {tabId,documentId,revision} = s;
  const answer = await page.execute({operationId:crypto.randomUUID(),tabId,documentId,revision,
    name:'browser_type',args:{ref:field.ref,text:'Ada'}});
  console.log(answer.status);
}
```

`sessionId` is a stable opaque task string, `tabId` a host-assigned string or integer. Neither grants authority. Bind to the active document only; dispose of the connection on navigation. Mark the widget host `data-bezbrowser-ignore` or pass `exclude:hostElement`. Check `api.version` and `page.capabilities` before use. Do not expose legacy selector or script execution to model output.

`snapshot({query?,offset?,limit?,since?})` returns `{version:1,documentId,tabId,revision,url,title,viewport:{width,height},nodes,totalNodes,nextOffset,truncated,delta?}`. Default 200, maximum 500 per page. Pass the preceding revision for `delta:{added,removed}` ref arrays; otherwise use a full snapshot. Revisions track control identity, labels, flags and navigation, not private input values. Nodes: `{ref,role,name,container,flags,actions}`. Use ref; unique `{name,container?}` also works. Re-read after a stale result. The URL omits query, hash and credentials. Host policies still apply to all visible labels and paths.

`execute` accepts `browser_click`, `browser_type` (4096 Unicode code points; `text` required, `''` clears, `clear:false` inserts, `submit:true` is explicit; single select by value or unique label), `browser_key` (`key`), `browser_scroll` (bring target into view). Synthetic input cannot grant a user gesture. Navigation and tab control require the host's own driver. Only accessible same-origin frames are inspected. Cross-origin content, closed components, system UI and trusted input require human action.

`{status,operationId?,reason?,replayed?}`: `verified` means immediate local readback matched, `applied` means dispatched only. Neither implies a saved server record. `stale`, `blocked`, `unsupported`, `needs_user` require a new observation or human decision. For `unknown` or `failed`, reconcile with the site; never resend a write with a new ID on timeout. Keep operation IDs unique and immutable per task. Before dispatch the adapter journals `unknown` in tab sessionStorage, then the outcome, never the text. A host may supply a synchronous `storage` implementing `getItem/setItem`. When storage is unavailable only document-local memory survives; the host must fence cross-origin, browser restart and server retries.

The default cursor is inert. Override `onCursor({action,x,y,width,height,documentId,tabId,operationId,seq})` to project into another viewer. CSS pixels are relative to the observed viewport. Call `api.cursorPoint(event, destinationRect)` and `api.paintCursor(action,x,y)` once; `api.paintCursor('clear')` on ownership change. No text or key names are sent. Do not count the overlay as an interaction.
