# 0.8.12

- An update of an unpacked extension first looks whether Developer mode is on in the Chrome profile. Chrome disables an
  unpacked extension that reloads while it is off, and the profile then disappears from BezBrowser.
- In Google Chrome on macOS BezBrowser turns Developer mode on by itself, with the switch on `chrome://extensions`. Writing
  the profile file does not work: Chrome signs the value and drops a foreign one.
- Where it cannot be turned on, the update stops with `DEVELOPER_MODE_OFF` before any file is changed and says what to do.
- The native step that presses Chrome's own buttons on macOS did not compile, so reload, install and uninstall from the
  extensions page ended there in `OUTCOME_UNKNOWN` after 45 seconds. It compiles again, types the real folder in the Open
  panel, and CI now compiles and starts it on macOS.
- A profile whose files do not name the setting is updated as before.

Reliability: the check and the stop are tested with real files. The macOS switch is covered by unit tests with a stand-in
for Chrome; it has not been pressed in a live Chrome yet.

Roll back by installing 0.8.11; nothing stored changes.
