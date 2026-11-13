# Native profile templates

These scripts install an unpacked extension persistently into an existing Chromium profile. The browser creates the registration and its authenticators in an isolated temporary profile. The importer copies only that exact registration and Developer Mode values into a closed target profile. The standalone bezbrowser server continues to own its browser connections, leases, and MCP Tasks; GPTAdmin Node requires no browser installation logic.

## Create and import

Use the same OS user, host, browser executable, and final extension directory for both commands. The extension directory must stay at the exact path captured in the template.

```sh
node scripts/create-native-profile-template.mjs \
  --browser-executable '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
  --extension '/absolute/permanent/extension' \
  --output '/absolute/private/native-template.json'

node scripts/install-native-profile-template.mjs \
  --template '/absolute/private/native-template.json' \
  --profile '/absolute/user-data/Profile 2' \
  --dry-run

node scripts/install-native-profile-template.mjs \
  --template '/absolute/private/native-template.json' \
  --profile '/absolute/user-data/Profile 2' \
  --receipt '/absolute/private/import-receipt.json'
```

The importer does not stop or launch a browser. Close the browser processes that own the selected user-data directory, import, then launch the browser normally. A successful import receipt proves the file transaction. Verify persistence after a full browser exit and a second normal launch, and check the extension's own MCP connection and operations separately.

The factory uses temporary CDP loading followed by the browser's normal extension reload. It exports only after the browser has removed `INSTALLED_VIA_CDP` from its native registration and has exited. An ordinary `Extensions.loadUnpacked` registration alone is temporary: Chromium deletes entries carrying bit 32768 at a subsequent startup.

## Exact data contract

The format is `bezbrowser.native-profile-template.v1`. Its `browser`, `machine`, and `extension` metadata bind the template to the executable hash, browser version, platform, architecture, OS user and host, extension path, and manifest hash. `stores.Preferences.values` and `stores["Secure Preferences"].values` contain exact dotted paths. A value stays in the native store where the browser wrote it.

| Value | Ordinary path |
| --- | --- |
| Own extension registration | `extensions.settings.<id>` |
| Registration HMAC | `protection.macs.extensions.settings.<id>` |
| Registration encrypted hash | `protection.macs.extensions.settings_encrypted_hash.<id>` |
| Developer Mode TRUE | `extensions.ui.developer_mode` |
| Developer Mode HMAC | `protection.macs.extensions.ui.developer_mode` |
| Developer Mode encrypted hash | `protection.macs.extensions.ui.developer_mode_encrypted_hash` |

The importer accepts exactly these six ordinary paths and, optionally, the following native account-scope triple:

- `account_values.extensions.ui.developer_mode`, whose value must be `true`.
- `protection.macs.account_values.extensions.ui.developer_mode`.
- `protection.macs.account_values.extensions.ui.developer_mode_encrypted_hash`.

The optional triple must come from the browser at that exact scope. Ordinary and account signatures are not interchangeable. If the target contains account-scope Developer Mode `false` and the template lacks the native account triple, preflight reports `ACCOUNT_DEVELOPER_MODE_FALSE` before any file transaction. The ordinary-only factory does not claim to generate account-scope signatures.

On protected macOS profiles, both native authenticators are required for each value. Linux templates preserve the native authenticators available in their source stores. The importer does not calculate HMACs, decrypt OS keys, modify aggregate `super_mac` or `super_encrypted_hash`, or change protection features. All other preferences, extension records, account data, and extension storage stay outside the import.

## Process coordination and recovery

`inspectProfile({templatePath, profilePath})` is a read-only exported preflight. It returns `closed`, main-owner `processes`, `changes`, and `blockers: [{code, message}]`. A restart wrapper may resolve `LIVE_PROFILE` by gracefully stopping the exact owners it verified. Other codes require resolving the stated condition before stopping a user's browser: `PROFILE_LOCK_UNVERIFIED`, `ACCOUNT_DEVELOPER_MODE_FALSE`, `PREF_STORE_CONFLICT`, and `AUTH_MIGRATION_REQUIRED`.

The importer verifies macOS/Linux process ownership and Chrome's `SingletonLock`, acquires its own user-data-directory import lock, creates mode-0600 backups and receipt, checks every original file hash, and atomically replaces only the selected stores. It checks closure and hashes again immediately before each replacement. This coordination assumes the browser remains closed throughout the transaction; the wrapper should retain its own process coordination until verification completes.

If a multi-store transaction fails, rollback restores only a store whose bytes still match this import's committed hash. A concurrent foreign write is preserved. Errors expose `receiptPath` and `rollbackFailed`; the receipt records each restoration. When `rollbackFailed` is true, keep the browser closed and inspect the receipt and its private backups before recovery. A template may be applied again after a verified outcome; an unknown or partially restored outcome must first be reconciled with its receipt.

With an explicit receipt path, backups are stored beside it under `.native-profile-install-backups/<runId>`. Otherwise they are under `~/.local/share/bezbrowser/native-profile-installs/<runId>`. Templates, backups, and receipts can contain private profile metadata and remain local files.

## Evidence and source

On 2026-11-13 the actual factory and importer CLIs passed on Intel Chrome 157.0.8103.51. The factory created a native template automatically in an isolated profile and exited in 2.5 seconds. The importer applied all six paths to a fresh closed target that had no own extension. Two cold restarts retained flags 38, enabled state, and the same independently generated browser identity. Public MCP acceptance then passed: two independent agents and fixture tabs, isolated typing/clicking, foreign and stale lease rejection, a completed modern MCP Task, both PNG screenshots, and closure of both owned tabs. All owned browser processes exited afterward.

The product receipt is `~/.local/share/bezbrowser-deploy/fleet-20261113/pref-template-test-finish-defaults-1/product-smoke/product-run-receipt.json` on Mac Intel; its acceptance run ID is `e618544a-95de-42eb-9f1d-ca8bcd689623`. The factory template and import receipt are private files beside it. Headless screenshot verification used Chromium's `CDPScreenshotNewSurface` feature; no protection or permission features were disabled.

The initial experiment also preserved target aggregate authenticators and passed two cold restarts. Its negative control with Developer Mode OFF kept the registration but produced disable reason 16777216. Source-level tests cover preservation of other values, account scope, active process ownership, binding mismatches, concurrent file changes, and multi-store rollback that preserves a concurrent foreign update.

Relevant Chromium sources:

- [Extension preference registration and CDP cleanup](https://chromium.googlesource.com/chromium/src/+/HEAD/extensions/browser/extension_prefs.cc)
- [Split preference authentication and aggregate trust](https://chromium.googlesource.com/chromium/src/+/HEAD/services/preferences/tracked/pref_hash_store_impl.cc)
- [Preference hash inputs](https://chromium.googlesource.com/chromium/src/+/HEAD/services/preferences/tracked/pref_hash_calculator.cc)
- [Developer extension disable reason](https://chromium.googlesource.com/chromium/src/+/HEAD/extensions/browser/disable_reason.h)
- [Local and account preference precedence](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/components/sync_preferences/dual_layer_user_pref_store.cc)

These links follow Chromium HEAD and may be newer than an installed browser. Cold-start receipts establish behavior on the exact tested executable; regenerate the template after that executable or the extension manifest changes.
