# bezbrowser 0.8.7

`browser_login` and `browser_type` accept `expectedHosts`: the sites a value belongs to.

- **Typed only on its site.** The tab must show one of the hosts or a subdomain of it. Otherwise the call
  fails with `SITE_MISMATCH`, names the site the tab shows, and nothing is typed. The value itself is
  never part of an answer or an error.
- **Bound to the checked page.** The field is held as an object of its document. The host is read from
  that document and the value is handed to that same field in one call, instead of focusing it and typing
  into whatever has the focus. A tab that navigates at any moment destroys the object, so the value
  cannot reach the next page. Checked in a real Chromium with a next page that waits with a focused field.
- The answer to a guarded call does not tell the length of the text.
- `browser_type` with `expectedHosts` needs `selector`, and refuses `confirmationSelector`, which would
  send the text to the next page.
- Meant for a hub that fills in a saved password: it knows the sites, the agent never sees the value.
  Calls without `expectedHosts` behave as before.
- The Rust preview server and the page (WebMCP) runtime cannot make this check: they refuse `expectedHosts`.
