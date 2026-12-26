# bezbrowser 0.8.7

`browser_login` and `browser_type` accept `expectedHosts`: the sites a value belongs to.

- **Typed only on its site.** The tab must show one of the hosts or a subdomain of it. Otherwise the call
  fails with `SITE_MISMATCH`, names the site the tab shows, and nothing is typed. The value itself is
  never part of an answer or an error.
- **Bound to the checked page.** The page reports its host in the same step that marks the field with a
  random tag, and the value is typed by that tag. A tab that moved to another site in between has no such
  field, so typing fails.
- `browser_type` with `expectedHosts` needs `selector`, and refuses `confirmationSelector`, which would
  send the text to the next page.
- Meant for a hub that fills in a saved password: it knows the sites, the agent never sees the value.
  Calls without `expectedHosts` behave as before.
- The Rust preview server and the page (WebMCP) runtime cannot make this check: they refuse `expectedHosts`.

Known limit: a page that navigates by itself between focusing the field and inserting the text (a few
milliseconds inside the extension) is not covered by the tag.
