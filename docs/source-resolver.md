# Extension source resolver

The resolver is part of bezbrowser's extension manager. It prepares an extension directory without opening a browser, changing a profile, or executing downloaded extension code. The on-demand native executor calls it on the physical browser host. Browser control and the extension's direct remote WSS connection do not depend on this executor remaining alive.

No extra packages or services are required: the implementation uses Node.js standard libraries.

## API

```js
import {
  prepareExtensionSource,
  searchExtensionSources,
} from './src/extension-sources.mjs';

const result = await prepareExtensionSource({
  source: 'https://chromewebstore.google.com/detail/json-formatter/bcjindcccaagfpapjjmafapmmgkkhgoa',
  expectedExtensionId: 'bcjindcccaagfpapjjmafapmmgkkhgoa', // optional
  destinationRoot: '/absolute/native-host/managed-extensions',
  browserVersion: '157.0.0.0', // pass the real target browser version
  signal: abortController.signal, // optional
});

const search = await searchExtensionSources({
  query: 'JSON Formatter',
  limit: 10,
});
```

`searchExtensionSources` works on the MCP server without a connected browser or native executor. It reads public Chrome Web Store search results and returns `{query, candidates: [{extensionId, name, url}], sourceUrl}`. A name is not treated as an ID. Preparation of a name or `{query}` selects only a unique exact title; an ambiguous result returns `SOURCE_AMBIGUOUS` with the candidate list in `error.details`. The caller can select the intended ID and retry.

Preparation returns:

| Field | Meaning |
| --- | --- |
| `directory` | Absolute native-host path ready for unpacked registration |
| `extensionId` | Identity computed using Chromium's key/path algorithm |
| `identity` | `{extensionId, kind: 'crx-key' | 'manifest-key' | 'path', pathBound}` |
| `manifest` | Parsed manifest, with the verified signing key inserted for CRX packages |
| `managed` | Whether the resolver created the prepared directory |
| `sha256` | SHA-256 of the downloaded/local archive, or manifest bytes for an existing folder |
| `provenance` | Source kind and input, optional final URL, digest kind, signature verification details and omitted packed metadata |

Existing unpacked folders are returned at their real path with `managed: false`. Only their manifest is hashed, explicitly marked as `digestKind: 'manifest'`. Their other files are left in place.

## Supported sources

- Absolute unpacked directory, `file:` URL, or `~/...` path on the native host.
- Local CRX2, CRX3 or ZIP file.
- HTTPS package URL. HTTP is supported on loopback for local package delivery. URL credentials and fragments are rejected; query tokens are omitted from returned provenance and network errors.
- Current or legacy Chrome Web Store detail URL, or a 32-character extension ID.
- Extension name or `{query: 'name'}`.

Web Store downloads use Google's official extension update endpoint and the target browser version. Preparation requires the downloaded CRX identity to match the requested Store ID.

For ZIP packages, the manifest may be at the archive root or inside one shared outer folder. ZIP64, multi-disk archives, encryption and compression methods other than stored/deflate are reported as unsupported formats.

## Identity and updates

CRX2 RSA/SHA-1 and CRX3 RSA/SHA-256 or ECDSA/SHA-256 signatures are verified before extraction. Every CRX3 proof must be valid, and at least one proof's public key must match the ID in the signed header. An explicit expected ID is checked before installation can begin.

A verified CRX public key is written to `manifest.key`, preserving the original extension ID after unpacking. A conflicting key already present in the manifest is rejected. Packed `_metadata/` verification files are omitted because registration uses unpacked content; those paths are included in provenance.

Managed directories are named by package identity and archive hash. New versions are prepared in new directories. The resolver never overwrites the installed version. Reusing an existing prepared directory requires an exact file-content match, including nested files and no symbolic links.

Unsigned ZIPs with a manifest key have stable identity. Without a key their identity depends on the final path, as in Chromium. A changed archive therefore has a changed path and ID. Passing the installed ID for such an update returns `EXTENSION_ID_MISMATCH` instead of silently installing another extension. Native installation code decides whether it can preserve an existing registered path. Reloading an existing unpacked directory keeps the path and its identity.

## Integrity and resource handling

ZIP local/central records, uncompressed lengths and CRCs are checked. Extraction rejects absolute/traversing paths, symbolic links, duplicate normalized names and corrupted entries. The resolver creates a private temporary directory and promotes it only after all files are written. Failure cleans up that temporary directory.

Limits are configurable through `limits`: archive 128 MiB, expanded content 512 MiB, single file 128 MiB, 50,000 entries, CRX header 1 MiB, search response 8 MiB, download timeout 60 seconds and six redirects by default. Decompression is bounded by declared file sizes and these limits. Cancellation is checked during download and extraction.

These checks concern package identity, integrity, format and available resources. There is no allowlist of extension products or publishers.

Errors use `ExtensionSourceError` with `code` and structured `details`. Representative codes include `EXTENSION_ID_MISMATCH`, `INVALID_CRX_SIGNATURE`, `INVALID_ZIP_PATH`, `SOURCE_CACHE_CONFLICT`, `SOURCE_TOO_LARGE`, `SOURCE_TIMEOUT` and `ABORTED`.

## Verification

```sh
node --test test/extension-sources.test.mjs
BEZBROWSER_TEST_WEBSTORE=1 node --test test/extension-sources.test.mjs
```

The suite creates real stored/deflated ZIP archives, signs CRX2/CRX3 fixtures with real RSA/ECDSA keys, and uses a real local HTTP server. It checks invalid signatures, mismatched identities, path traversal, symlinks, duplicate names, CRC failures, decompression limits, cache tampering, stable signed updates, redirects and cancellation.

The optional live test searches the public Store, verifies that a duplicated exact title is ambiguous, downloads a public extension, checks its signatures and prepares it. It does not install into a browser. Verified on 2026-11-14:

- JSON Formatter, ID `bcjindcccaagfpapjjmafapmmgkkhgoa`, version `0.10.2`.
- CRX3, 20,840 bytes, three valid proofs.
- Archive SHA-256: `5e0ebde71ee60f997a9f5fc0850e6ae4a9f67006dbf662f00507f99e957c2b21`.
- All 12 tests passed, including the live Store test.

## Primary implementation references

- [Chromium CRX3 format](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/components/crx_file/crx3.proto)
- [Chromium CRX verifier](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/components/crx_file/crx_verifier.cc). The verifier uses RSA PKCS1/SHA-256; its behavior takes precedence over the older PSS wording in the proto comment.
- [Chromium extension ID algorithm](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/components/crx_file/id_util.cc)
- [Chromium published path-ID test vector](https://chromium.googlesource.com/chromium/src/+/main/components/crx_file/id_util_unittest.cc)
- [Chromium manifest key decoding](https://chromium.googlesource.com/chromium/src/+/main/extensions/common/extension.cc)
- [Chrome extension installation and official update URL](https://developer.chrome.com/docs/extensions/how-to/distribute/install-extensions)
