# Extension self-update through Chrome

Releases publish a signed `bezbrowser-<version>.crx` and an `updates.xml` next to `stable.json`.
`extension/manifest.json` declares

    "update_url": "https://github.com/megamen32/bezbrowser/releases/latest/download/updates.xml"

so Chrome itself checks GitHub for new versions (about every five hours) and installs them without the
server updater. The extension also checks `updates.xml` every hour (and a minute after start). When a
newer version is published but not yet installed, it shows an up-arrow badge and a tooltip on its toolbar
icon, asks Chrome to fetch it now (`chrome.runtime.requestUpdateCheck`), and reloads into the new version
about two seconds after Chrome reports it downloaded (`runtime.onUpdateAvailable`). Without that reload an
MV3 worker kept alive by the bridge socket would never apply the update. All of this fails open: a failed
check or request leaves only the badge, and Chrome's own five-hour schedule still applies.

Extension ID: `mhomnhlegnokooemahgpeambkjdcjcni` (derived from the `key` in the manifest; the matching
private key is the CI secret `BEZBROWSER_CRX_SIGNING_KEY`. Losing it changes the ID.)

Chrome only keeps a self-hosted extension updated when a policy installs it. Dragging a `.crx` into
`chrome://extensions` or loading an unpacked folder does not update itself. Install the policy once per machine,
then restart Chrome and confirm in `chrome://policy` that `ExtensionInstallForcelist` shows status OK.

The forcelist value is always `<id>;<update_url>`:

    mhomnhlegnokooemahgpeambkjdcjcni;https://github.com/megamen32/bezbrowser/releases/latest/download/updates.xml

## Linux (Chrome, Chromium, Chrome for Testing)

Create `/etc/opt/chrome/policies/managed/bezbrowser.json` (Chromium: `/etc/chromium/policies/managed/`):

    {
      "ExtensionInstallForcelist": [
        "mhomnhlegnokooemahgpeambkjdcjcni;https://github.com/megamen32/bezbrowser/releases/latest/download/updates.xml"
      ]
    }

The directory is root-owned, so use `sudo`. The policy applies to every profile of that browser. To keep an
existing user setting for other extensions, put the entry into the same file as your other policies instead of
adding a second `ExtensionInstallForcelist` key.

## macOS

Chrome on macOS honours force-installed extensions from outside the Chrome Web Store only on a managed Mac
(MDM enrolment or an installed configuration profile). Deliver a configuration profile (`.mobileconfig`) with a payload of type `com.google.Chrome`:

    <key>ExtensionInstallForcelist</key>
    <array>
      <string>mhomnhlegnokooemahgpeambkjdcjcni;https://github.com/megamen32/bezbrowser/releases/latest/download/updates.xml</string>
    </array>

For a Mac that is not managed, keep using the server updater (`scripts/auto-update.mjs`) or load the unpacked
extension and update it with `browser_extensions` action `update`.

## Windows

Chrome on Windows accepts a non-Store forcelist entry only on domain-joined, Microsoft Entra-joined or
Enterprise/Education-licensed machines. Set it with Group Policy (Google Chrome > Extensions > Configure the list
of force-installed apps and extensions) or in the registry:

    HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Google\Chrome\ExtensionInstallForcelist
      1 (REG_SZ) = mhomnhlegnokooemahgpeambkjdcjcni;https://github.com/megamen32/bezbrowser/releases/latest/download/updates.xml

On a personal Windows edition the entry is ignored; use the server updater there.

## Connection settings for a policy-installed copy

A CRX cannot carry `bootstrap.json`, so give the extension its server through the same policy file
(`chrome.storage.managed`; the value is readable by local users, treat it like the device key it is):

    {
      "ExtensionInstallForcelist": ["mhomnhlegnokooemahgpeambkjdcjcni;https://github.com/megamen32/bezbrowser/releases/latest/download/updates.xml"],
      "3rdparty": { "extensions": { "mhomnhlegnokooemahgpeambkjdcjcni": {
        "serverUrl": "wss://your-bezbrowser-host/bridge",
        "deviceKey": "<64 hex from your server config>",
        "browserLabel": "my-profile"
      } } }
    }

Change `bootstrapRevision` in that object to make installed copies re-read it. Options saved by the user
in the extension's options page still win.

## Migrating from an unpacked copy

The ID changed when the signing key was introduced, so an old unpacked extension and the policy-installed one
are separate extensions and can coexist. Once the new one connects, remove the unpacked copy
(`browser_extensions` action `uninstall`, or `chrome://extensions`) and disable the old server updater timer.

## Releasing

CI (`.github/workflows/release.yml`) signs with the repository secret `BEZBROWSER_CRX_SIGNING_KEY` through
`scripts/package-crx.mjs`, which refuses a key that does not match the manifest `key`. Without the secret the
release is still published, with a warning, but Chrome will not see it.
