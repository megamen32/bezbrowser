# Saved page scripts

Saved page scripts run JavaScript automatically on matching pages in selected bezbrowser profiles. The server stores the source and synchronizes it to the built-in bezbrowser extension; no second extension is needed.

## Enable once in Chrome

Open `chrome://extensions`, select **bezbrowser → Details**, and turn on **Allow User Scripts**. `browser_status` reports `userScripts: "available"` when Chrome has enabled the API. Without it, bezbrowser uses a limited CDP fallback only in already-owned tabs whose debugger is attached.

## Save and read events

Call `browser_script_save` with a lowercase name, JavaScript source, and one or more [Chrome match patterns](https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns). `profiles` accepts browser IDs, profile labels, or `"*"`.

Inside the script:

```js
bezbrowser.emit('answer-ready', { conversation: location.pathname });
```

Read emitted values with `browser_script_events`. Keep its returned `next` cursor and pass it as `since`; `waitMs` enables long-polling. A saved HTTPS (or loopback HTTP) `webhook` receives the same event JSON without delaying the browser connection.

Use `browser_script_list`, `browser_script_get`, and `browser_script_delete` to manage saved scripts. `browser_script_run` runs a saved script or inline code once in an owned tab.

## World: `USER_SCRIPT` or `MAIN`

`world` defaults to `USER_SCRIPT`, Chrome's isolated user-script world: the script sees the page's DOM but not its JavaScript objects. Pass `world: "MAIN"` to run in the page's own realm, where the script can wrap `window.fetch`, `XMLHttpRequest` or `WebSocket` and observe the requests the page itself makes. In `MAIN`, `bezbrowser.emit()` still works: through `chrome.userScripts` a paired relay in the user-script world forwards it over a private channel; on the CDP path it is a CDP binding. Events carry `world` (`MAIN` when either the emitting runtime or the saved script says so) so a reader knows that page code could have influenced them.

## Bind a script to one tab or lease

`scope: { leaseId }` binds the script to the tab that lease covers; `scope: { tabId }` binds it to a tab of `browserId`. A scoped script:

- runs only in that tab, through the tab's debugger session (`Page.addScriptToEvaluateOnNewDocument`), whether or not **Allow User Scripts** is on, so it starts before page code on every later navigation and reload;
- keeps its `world`: `MAIN` runs in the page realm, `USER_SCRIPT` in a CDP isolated world `bezbrowser-scripts` that sees the DOM but not page globals;
- ignores `profiles`; its events from any other tab are dropped, and `browser_script_events` accepts `tabId` to read one tab;
- with `leaseId`, stops when that lease ends or the tab passes to another lease, and is installed in the tab during the save: the reply has `armed: true`, or `armed: false` with `armError` when the extension did not confirm in time (the script then applies on the next action in that tab). Saving with a `leaseId` you do not hold fails with `LEASE_REQUIRED`. When the lease ends, the script is not installed into later documents and its events are dropped, but code already running in the open document (for example a wrapped `fetch`) keeps running until that tab navigates; reload the tab when the next owner must not be observed.

A script armed into an already loaded page runs at once, so it only sees requests made after that moment through the global it wrapped. When the page may have kept its own reference to `fetch`, save before navigating or reload the tab once.

## Recipe: ChatGPT chat id and end of answer without extra requests

[`recipes/chatgpt-network.js`](recipes/chatgpt-network.js) wraps the page's `fetch` and `WebSocket`, watches its own `POST /backend-api/conversation` (and `/backend-api/f/conversation`) and reads a clone of the SSE response, so it sends nothing of its own and the page still reads the whole body. It emits `conversation {conversationId, startedAt}` as soon as the stream names the chat (about a second after the send on live ChatGPT), one `done {conversationId, reason, ...}` per answer, and `error {status}` for a failed request. A 429 comes as `error {status: 429, attempt, waitMs}`: wait `waitMs` before the next read attempt — it doubles from 2 s per consecutive 429 and stops growing at 60 s, and any other watched response resets it. Live ChatGPT (checked on 19.12.2026) aborts its own SSE body before the answer ends and announces the end as `conversation-turn-complete` on the user WebSocket it opens at page load; the recipe then emits `stream_end {reason:"aborted"}` and later `done {reason:"turn_complete"}`, accepting turn-complete only for chats this tab started (the socket carries every tab of the account). Other `done` reasons: `done` for `[DONE]`, `message_stream_complete`, `stream_end` for a normal close. If an aborted stream gets no socket message within 15 s, `done` still fires with `reason:"aborted", uncertain:true`. `runAt:"document_start"` matters: a socket opened before the script is not seen, so after saving the script reload the tab once (or save it before opening the chat).

```json
{"name":"chatgpt-network","world":"MAIN","runAt":"document_start",
 "matches":["https://chatgpt.com/*"],"scope":{"leaseId":"<lease of the chat tab>"},
 "code":"<contents of docs/recipes/chatgpt-network.js>"}
```

Then long-poll `browser_script_events` with `script:"chatgpt-network"`, `tabId` and the `next` cursor.
