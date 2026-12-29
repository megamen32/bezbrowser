# 0.8.13

- `browser_extensions action:"install"` loads an unpacked folder, ZIP or CRX through the open Chrome on macOS and Linux
  X11. Chrome is not closed and tabs stay. `profile:"*"` takes every configured profile in one call. Before, the default
  was to restart the browser, and Chrome 159 erases an extension registered that way in its default data directory.
- The macOS permission no longer comes and goes. The native step was started as `/usr/bin/swift`, one of dozens of hard
  links to the same Xcode shim, and macOS compared the permission with whichever name it picked. It now runs as a child
  of the worker, so one program is checked: the Node binary BezBrowser runs on.
- A missing permission fails with `MACOS_PERMISSION_REQUIRED` before anything is changed and names the program and the
  switch. No message tells a person to load folders by hand any more.
- The folder is set in the panel itself and keys go to the Chrome process by key code, so a Russian keyboard layout or
  another active window does not matter. The panel is found by AppKit identifiers, not by its language.
- On macOS success is reported only after the profile holds the extension, enabled, from exactly that folder.
- An unpacked extension registered from another folder moves to the new one and keeps its data.
- Tab leases of other agents do not block an install that does not restart the browser.
- Removed: the agent-desktop fallback. It took whichever Chrome window had the focus and could not tell profiles apart.

A restart happens only with an explicit `lifecycle:"restart"`. Not supported yet: Web Store installs on Linux without a
restart, and any native install on Windows.

Reliability: CI installs an extension in a real Chrome with a throwaway profile, on macOS in English and Russian and on
Linux X11, and checks that the other tabs are still open.

Roll back by installing 0.8.12. Extensions installed by 0.8.13 stay installed.
