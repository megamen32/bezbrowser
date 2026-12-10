# DOM automation

BezBrowser provides a document-scoped automation layer through four MCP tools:

| Tool | Purpose |
| --- | --- |
| `browser_dom_snapshot` | Compact page/region snapshots with actionable element refs and pagination |
| `browser_locator` | Semantic/CSS/ref lookup, element reads and prepared input |
| `browser_wait` | Element, URL, document load or observed network-quiet waits |
| `browser_frames` | Current frame tree, child debugger sessions and availability |

All four tools use the existing tab lease, command deadline, cancellation and durable command receipt path. The original `browser_snapshot`, `browser_click`, `browser_type`, `browser_evaluate` and `browser_cdp` remain available under the configured policy. Arbitrary CDP and JavaScript are blocked when restrictive origin rules are configured.

## Read a page, then act on a ref

```json
{"name":"browser_dom_snapshot","arguments":{"tabId":123,"limit":100}}
```

The result contains `nodes`, `documents`, `snapshotId`, `capturedNodes` and `totalNodes`. A node includes `ref`, `frameId`, `documentId`, role/name/text, visible/enabled/editable state and a bounding box in its frame's CSS pixels. Password values are redacted.

```json
{"name":"browser_locator","arguments":{"tabId":123,"action":"click","locator":{"ref":"<exact ref from the snapshot>"}}}
```

Refs are associated with the actual DOM node in a CDP isolated world. They are scoped to the current document and lease; navigation, replacement of the document root, removal of the node, lease handoff or extension restart invalidates them. A stale ref fails explicitly rather than selecting a different element with the same CSS/label. Re-read the current page before choosing another target.

A snapshot page may include `nextCursor`. Pass that cursor to continue the **same frozen snapshot**:

```json
{"name":"browser_dom_snapshot","arguments":{"tabId":123,"cursor":"<nextCursor>","limit":100}}
```

Cursors expire after two minutes or when the captured documents change. At most 32 snapshots are retained in the extension. Pagination does not claim that labels, layout or control state remained unchanged; actions resolve and verify the live referenced node again.

Default capture budget is 3,000 nodes, with a maximum of 10,000. The default response page contains 120 nodes; a page can contain at most 1,000. `truncated` means the capture budget was reached, while `nextCursor` means more captured nodes remain. Increase `maxNodes` or narrow the scope to inspect content omitted by the budget.

## Semantic and composed locators

A locator is a CSS string or an object. Open shadow roots are included.

```json
{"role":"button","name":"Save","exact":true}
```

Other criteria are `css`, `text`, `label`, `placeholder` and `testId` (`data-testid` or `data-test-id`). Supplied criteria intersect. Text matching normalizes whitespace and, unless `exact:true`, uses a case-insensitive substring. The implementation supplies common HTML roles and accessible-name sources: ARIA labels/references, associated labels, image alternatives and control text. It is an original lightweight semantic engine, not a complete implementation of the accessibility specification or Playwright.

Use `chain` for descendant scopes:

```json
{
  "chain":[
    {"role":"region","name":"Billing","exact":true},
    {"role":"button","name":"Save","exact":true}
  ]
}
```

Use `filter` to constrain matches by descendant content or state:

```json
{"css":"article","filter":{"has":{"role":"link","name":"Example"},"visible":true},"nth":0}
```

`filter` also accepts `text`, `hasNot` and `enabled`. `and` intersects locator results, `or` unions them. `nth` is zero-based; negative indexes count from the end. Mutating actions require exactly one result. Multiple results raise `STRICT_MODE_VIOLATION` with bounded diagnostics. Use `count` or `read` with `all:true` to inspect a collection without selecting an arbitrary match.

```json
{"name":"browser_locator","arguments":{"tabId":123,"action":"read","locator":{"role":"link"},"all":true,"limit":50}}
```

Read output defaults to 240 characters per field; `maxText` accepts 20–65,536. A snapshot accepts up to 4,000. Nodes explicitly report `textTruncated`, `nameTruncated` and, when a value is returned, `valueTruncated`. Attribute reads use the same value limit. Text and names normalize whitespace; they are not byte-for-byte copies of page markup.

A locator read is also bounded to approximately 4 MiB of serialized UTF-8 output. It includes whole returned node records and reports `truncated:true` with `truncationReason:"response_budget"` or `"limit"` when matching nodes were omitted. Consumers requiring complete text must check both collection and field truncation flags, then narrow the query or increase `maxText` within the supported bound.

For a focused snapshot, provide `locator`. A scoped snapshot covers that element and its descendants in the selected frame. An unscoped snapshot includes visible descendant frames by default; `includeFrames:false` restricts it to the selected document. `interactiveOnly` and `maxText` provide additional output controls.

## Prepared actions

`browser_locator.action` supports:

- `click`, `dblclick`, `hover`, `drag`, `scroll`;
- `fill`, `type`, `press`, `pressSequentially`;
- `select`, `check`, `uncheck`, `setChecked`;
- `read`, `count`.

Before input, the executor resolves the current node, checks visibility/enabled/editable state as required, scrolls it into view, checks that its box has stopped moving and finds a point receiving pointer events. Ancestor iframe positions and occlusion are checked as well. Temporary absence, disabled controls or overlays can be retried within `timeoutMs` **before input is dispatched**. Ambiguous selectors, invalid CSS and stale refs do not silently retry.

There is no automatic replay around input. Focus and pointer movement can themselves run site handlers, so an error after those operations includes `dispatched:true` and `retrySafe:false`. The existing command receipt remains the authority for an uncertain execution outcome. The code never responds to a lost click response by clicking again.

### Text and keyboard

```json
{"name":"browser_locator","arguments":{"tabId":123,"locator":{"label":"Email","exact":true},"action":"fill","text":"name@example.test"}}
```

`fill` selects and replaces the field content. `type` inserts at the caret. `press` accepts the existing keyboard syntax such as `Enter`, `Tab`, `Control+A`, `Meta+A`. `pressSequentially` dispatches character input in sequence and supports `delayMs`; Unicode characters without a single-key representation use text insertion. Focus is checked between input steps. Keyboard shortcuts follow the browser host platform; choose Control or Meta explicitly.

`durationMs` can hold a mouse press or a key press, up to 30 seconds. The command deadline must be long enough for the complete sequence. Held inputs are released through the executor cleanup path, without bypassing a transferred lease.

### Forms

```json
{"name":"browser_locator","arguments":{"tabId":123,"locator":{"label":"Country"},"action":"select","values":[{"label":"Germany"}]}}
```

`select` operates on a native `<select>`. Entries in `values` are strings (option values), or objects with `value`, `label` and/or `index`. Multiple entries require a multiple-select. The operation validates all selections before changing the control and sends one `input` and one `change` event.

`check`, `uncheck` and `setChecked` inspect the current checked state first. If it already matches, no click is sent. Otherwise one click is sent and the resulting native/ARIA checked state is observed; failure to reach the desired state does not cause another click. Arbitrary custom dropdowns should be handled through their visible buttons/options.

### Pointer and scrolling

`button` accepts `left`, `right` or `middle`. `modifiers` is the CDP mask: Alt=1, Control=2, Meta=4, Shift=8.

`scroll` without `dx`/`dy` brings the element into view. With deltas, it dispatches a wheel event over the prepared element. `drag` accepts either a destination locator (`to`, optional `toFrame`) or a `path` of points in **top-level viewport CSS pixels**. Source and destination need to remain visible and stable together; the executor does not invent an off-screen drag/autoscroll sequence.

```json
{"name":"browser_locator","arguments":{"tabId":123,"locator":{"css":"#card"},"action":"drag","to":{"css":"#column-done"}}}
```

## Frames and shadow DOM

`browser_frames` reports `frameId`, `parentId`, URL, name, optional child `sessionId`, and read availability. A frame can be selected by ID, an iframe CSS selector in the main document, or a nested path:

```json
{"name":"browser_locator","arguments":{"tabId":123,"frame":{"path":[{"css":"#checkout"},{"css":"iframe.payment"}]},"locator":{"role":"textbox","name":"Name"},"action":"fill","text":"Example"}}
```

Cross-origin out-of-process frames use related child CDP targets and isolated execution contexts. Their input coordinates are mapped through their iframe ancestry before trusted input is sent through the owned tab. Ordinary nested frames and axis-aligned CSS scaling are supported. If Chrome does not expose a child target, the tool reports an unavailable frame; it does not claim the operation succeeded.

The host checks the actual frame URL/security origin before document evaluation and frame geometry work, including same-process child frames that share the root CDP session. A denied frame is reported as unavailable; its automation does not silently fall back to the main document. Opaque frames without a verifiable origin are unavailable under a restrictive origin policy. These checks and leased-tab request rules are cooperative automation controls, not an adversarial page/JavaScript sandbox.

Closed shadow roots are not traversed. Rotated, skewed, mirrored and 3D iframe transforms are explicitly rejected for input because they cannot be safely handled by the implemented coordinate mapping. Raw CDP remains an option when the configured policy permits it.

## Waits

Element states: `attached`, `detached`, `visible`, `hidden`, `enabled`, `editable`.

```json
{"name":"browser_wait","arguments":{"tabId":123,"locator":{"role":"button","name":"Continue"},"state":"enabled","timeoutMs":10000}}
```

URL waits use `state:"url"`, `url` and `match:"exact"|"contains"|"glob"` (`*` wildcard). `load` and `domcontentloaded` inspect the document readiness. Use a fresh locator after navigation when an old element ref becomes stale.

`networkidle` observes network requests in the owned tab and attached frames after monitoring starts. It excludes persistent WebSocket/EventSource connections and data/blob URLs, and requires a quiet interval (`idleMs`, default 500). It cannot reconstruct requests that finished before monitoring and does not guarantee application readiness. Prefer a relevant element-state wait when the application exposes one.

## Verification

Run the schema/guard and real-browser tests with:

```sh
node --test test/dom-schema.test.mjs test/dom-browser.test.mjs
```

Set `BEZBROWSER_DOM_CHROME` to a Chrome/Chromium executable if it is not in a detected local location. The browser test uses only a local HTTP fixture and CDP. It exercises semantic and shadow-root queries, stale refs and cursors, output truncation and UTF-8 budgets, overlay/disabled waits, keyboard and form input, hover/drag/wheel, same-origin and out-of-process nested frames, per-frame policy refusals, scaled-frame coordinates and the no-replay rule after an accepted input receives an error response.
