# 0.8.15

- `browser_extensions action:"uninstall"` works on macOS. Chrome refuses a removal that one extension asks for another
  ("requires a user gesture"), so nothing was removed, and the refusal ended the BezBrowser server, which launchd then
  started again. The extension is now removed on its own page of the open Chrome, with Chrome's own dialog confirmed.
  Chrome and its tabs stay open, `profile:"*"` works, and a profile without the BezBrowser extension works too.
- A removal is reported as done only after the profile no longer holds the extension.
- A removal never restarts the browser unless it is asked to. Where the open browser cannot be used, as on Linux and
  Windows, the answer is `UNINSTALL_NEEDS_RESTART` and nothing is removed.
- On a Mac with many Chrome windows the native step waits up to 30 s for Chrome to describe the page for the first time.
  It gave up after 8 s, and an update of one profile failed that way.
- An unpacked copy first installed before 0.6.0 is updated in place, this time and every next one, and keeps its
  extension ID and settings.
- BezBrowser opens at most 20 tabs of its own per profile. The answer lists them, so they can be reused or closed.
- The ChatGPT reading recipe gives a growing pause (`waitMs`, up to 60 s) after each 429 in a row.
