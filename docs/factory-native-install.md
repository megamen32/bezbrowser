# Native profile template factory

The factory asks the installed browser to produce the extension registration and its
authenticators in a new temporary profile. It closes that browser before exporting
a private template. An importer can then apply that template to an explicitly
closed profile on the same machine, with the same browser binary and extension path.

## Command

```sh
node scripts/create-native-profile-template.mjs \
  --browser-executable '/absolute/path/to/browser' \
  --extension '/absolute/final/extension/path' \
  --output '/absolute/private/native-template.json' \
  --browser-family chrome
```

Supported families are `chrome`, `brave`, `edge` and `chromium`. Google Chrome for
Testing uses `chrome`. The family is detected from the installed binary's
`--version` output unless supplied. `--work-dir ABS` selects the parent directory
for a freshly created temporary directory. It never selects an existing profile.
The output must not already exist.

The runtime uses Node.js standard libraries only and supports Node.js 22.13 or
later, matching the package engine requirement. Node.js 24 is also supported.

## Native procedure

1. Resolve and hash the actual browser executable and extension manifest.
2. Start that binary with a fresh private user-data directory, headless mode,
   `--remote-debugging-pipe` and `--enable-unsafe-extension-debugging`. Extension
   mutation commands require this explicitly enabled pipe connection. The flags
   belong only to the factory's temporary browser; no debugging port is opened.
3. Open its own `chrome://extensions/` page and read
   `chrome.developerPrivate.getProfileConfiguration()`. Proceed only if the native
   browser allows unpacked extensions and policy does not prohibit developer mode.
4. Call `Extensions.loadUnpacked` with the final absolute extension directory.
   Use the native returned id; when the manifest has a public key, verify its id.
5. Call `updateProfileConfiguration({inDeveloperMode:true})` and native
   `reload(id,{failQuietly:true,populateErrorForUnpacked:true})`. This produces the
   normal unpacked registration instead of a temporary CDP registration.
6. Verify that the extension is enabled, request `Browser.close` and await the
   actual child-process exit. Read stable, flushed preferences only after exit.
7. Check that the native record has no `INSTALLED_VIA_CDP` bit, has the final path
   and has no disable reasons. The observed normal flag value is `38`.
8. Copy the exact native values to a mode `0600` template, remove the temporary
   profile and return a summary without authenticators.

The factory never recomputes signatures, changes preference values offline,
changes another browser, or leaves a debugging listener in a personal profile.
Failure cleanup is limited to the process spawned by this factory. A failed
native reload or unclean exit does not publish a template.

The normal extension background can run while the temporary browser is alive.
For an extension with a configured relay, this can briefly create an additional
browser connection, which closes with the factory browser.

## Template contract

`format` is `bezbrowser.native-profile-template.v1`.

| Field | Meaning |
| --- | --- |
| `browser.family` | chrome, brave, edge or chromium |
| `browser.version` | First standalone three or four component version from native `--version` output |
| `browser.versionOutput` | Native advertised version text |
| `browser.product` | CDP `Browser.getVersion.product` evidence |
| `browser.platform` / `architecture` | Node platform and architecture on the factory host |
| `browser.executable` / `executableSha256` | Canonical executable path and SHA-256 |
| `extension.id` / `path` | Native id and canonical final unpacked directory |
| `extension.version` / `manifestSha256` | Manifest version and SHA-256 of its exact bytes |
| `machine.identitySha256` | Digest of the agreed machine/user tuple |
| `machine.hostnameHash` | SHA-256 of the hostname |
| `sourceUserDataDir` | Temporary factory directory, removed before publication |
| `sourceProfileDirectory` | `Default` inside that temporary directory |
| `stores` | Exact values grouped by original preference filename |
| `provenance` | Native policy check, clean process exit and cleanup evidence |

All hashes are lowercase hexadecimal. The machine tuple is UTF-8
`JSON.stringify({platform:process.platform,architecture:process.arch,hostname:os.hostname(),uid:os.userInfo().uid,home:os.homedir()})`,
in that exact property order. The template contains the digest, not the raw tuple.

`stores.Preferences.values` and `stores["Secure Preferences"].values` contain only
these six possible dotted paths, substituting the native extension id for `<id>`:

- `extensions.settings.<id>`
- `protection.macs.extensions.settings.<id>`
- `protection.macs.extensions.settings_encrypted_hash.<id>`
- `extensions.ui.developer_mode`
- `protection.macs.extensions.ui.developer_mode`
- `protection.macs.extensions.ui.developer_mode_encrypted_hash`

Only present values are exported. Original scopes are retained. The whole native
extension record is preserved byte-equivalently as a JSON value, including fields
that are covered by its authenticators. No aggregate `super_mac` or
`super_encrypted_hash` is exported. No unrelated extension or account-scoped
setting is exported. macOS requires both authenticators for the ordinary native
extension record and developer mode. Linux can export unsigned native values
when that browser does not emit authenticators.

A template is bound to one machine, user, browser binary and final extension
directory. An importer must validate those bindings and the allowlist, require a
closed explicit target profile, preserve unrelated values and keep each native
value in its original preference store. The template is not a cross-machine or
cross-version installation package.

## Contract tests

```sh
BEZBROWSER_TEMPLATE_BROWSER=/absolute/path/to/browser \
  node --test test/native-profile-template.test.mjs
```

The real-browser case creates an arbitrary MV3 extension without a manifest key,
uses a final directory containing spaces, checks native permanent flags and
mode-0600 output, and confirms that the owned process and profile are gone.
Without the environment variable, the pure contract checks still run.
