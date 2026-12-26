# bezbrowser 0.8.9

Clicks and keys reach a background tab after a navigation.

- **What was broken.** Chrome drops presses and keys until a page has painted for the first time, and a tab in the
  background without simulated focus is never painted. `browser_click` answered `clicked: true` and the page got
  nothing. Seen on the second page of a sign-in, in a tab where 0.8.8 had met a password manager's suggestions.
- **What happens now.** Before a press or a key the server asks the page whether it is hidden and was never painted.
  If so, a one-pixel screenshot makes Chrome draw one frame. Other tabs pay one short check. A repeated request id
  still gets its recorded answer without any of this, and these checks leave no receipts.
- A press into a page without focus leaves the active field first. Otherwise the press gives that field the focus, the
  suggestions open, and Chrome cuts the call off with `OUTCOME_UNKNOWN`.
- `browser_login` and `browser_type` with `expectedHosts` wait 0.12 s after a field is filled, so suggestions that
  still open cut off an empty check and not the caller's next click.
- Headless Chrome calls every tab visible, so the new test runs a windowed Chrome under Xvfb, in CI too.
