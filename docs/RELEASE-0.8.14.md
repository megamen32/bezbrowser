# 0.8.14

- `browser_extensions action:"install"` loads an unpacked folder, ZIP or CRX through the open Chrome on macOS and Linux
  X11. Chrome is not closed and tabs stay. `profile:"*"` takes every configured profile in one call. Before, the default
  was to restart the browser, and Chrome 159 erases an extension registered that way in its default data directory.
- The macOS permission no longer comes and goes. The native step was started as `/usr/bin/swift`, one of dozens of hard
  links to the same Xcode shim, and macOS compared the permission with whichever name it picked. It now runs as a child
  of the worker, so one program is checked: the Node binary BezBrowser runs on.
- A missing permission fails with `MACOS_PERMISSION_REQUIRED` before an extension of that profile is changed and names the program and the
  switch. No message tells a person to load folders by hand any more.
- The folder is set in the panel itself, so a Russian keyboard layout does not matter. The two keys it still needs are sent
  only right after a check that this Chrome and its panel are in front. The panel is found by AppKit identifiers, not by its language, and the folder it shows is compared
  with the wanted one before it is confirmed.
- On Linux a Chrome started from its launcher is recognised as running. The launcher starts Chrome under its own name, so
  installs and updates took such a Chrome for a stopped one.
- On macOS a load is reported as done only after the profile holds the extension, enabled, from exactly that folder.
- Updating an unpacked extension on macOS finds its Reload button. It was looked for in the wrong part of the page.
- An unpacked extension with a `key` in its manifest moves to a new folder and keeps its data. Without one Chrome takes
  the ID from the folder, so the new folder is a second extension. BezBrowser's own extension is not moved by an install, only by `action:"update"`.
- Tab leases of other agents do not block an install that does not restart the browser.
- Installing the version that is already there loads nothing and says so (`idempotentNoop`), for a folder, a ZIP or a CRX.
  Files that changed without a new version need `action:"update"`. When Chrome is known to have loaded another version
  from the same folder, the install is refused with the same advice. `loadedVersion` is null when Chrome keeps no record,
  as for an extension without a service worker.
- Removed: the agent-desktop fallback. It took whichever Chrome window had the focus and could not tell profiles apart.
- `browser_profiles action:"list"` shows Chrome profiles created after BezBrowser was set up.
- The extension keeps every configured bridge address connected at once instead of switching between them, and decides
  itself which one holds a tab. A setup with one address works as before.
- Errors about lost tabs and leases name the next call to make.

An install restarts Chrome only with an explicit `lifecycle:"restart"` or `updateMode:"restart"`. A restart that would also close other profiles of
the same user-data directory is refused with `RESTART_CONFIRMATION_REQUIRED` unless `confirmRestart:true` is given.

Not supported yet: Web Store installs on Linux without a restart, and any native install on Windows.

Reliability: CI installs an extension in a real Chrome with a throwaway profile, on macOS in English and Russian and on
Linux X11. On macOS it checks that the other tabs are still open, on Linux that Chrome keeps running.

Roll back by installing 0.8.13. Extensions installed by 0.8.14 stay installed.
