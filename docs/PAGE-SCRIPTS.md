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
