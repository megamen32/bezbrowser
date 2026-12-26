# bezbrowser 0.8.8

Sign-in pages work next to the extension of a password manager.

- **What was broken.** iCloud Passwords, and other extensions like it, put a frame with their suggestions into
  the page as soon as a login field has the focus. Chrome lets no other extension debug a page that holds such
  a frame, so `browser_login` ended with `Detached while handling command.` and every later call on that tab with
  `Cannot access a chrome-extension:// URL of different extension`.
- **What happens now.** The first time Chrome refuses, the suggestion frames are taken out of that page once, and the
  tab is not told that it has the focus while it stays on that site. The other extension then shows nothing there.
  It is not changed or disabled, and other tabs are not touched.
- Looking at the login form and replacing a field's whole text are repeated when Chrome cut them off. Clicks,
  keys, submitting and typing without `clear` are never repeated.
- In such a background tab a mouse move is sent without waiting for its answer, which Chrome gives only with the
  next drawn frame: a click there took 5 seconds.
- `submit` leaves the field before it presses the button, as a person's click does.
