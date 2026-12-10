import path from 'node:path';

const fail = (code, message) => Object.assign(new Error(message), { code });
const assert = (condition, code, message) => { if (!condition) throw fail(code, message); };

export function adoptionProfile(identity) {
  return { id: identity.id, hostname: identity.hostname, uid: identity.uid,
    userDataDir: identity.userDataDir, directory: identity.directory, path: identity.path,
    ...(identity.browserId ? { browserId: identity.browserId } : {}) };
}

export function createAdoptionPolicy({ bridgeId, identifyExtension }) {
  return {
    request(request) {
      assert(request.extensionId === bridgeId, 'ADOPTION_ID_MISMATCH', 'Initial adoption is limited to this Bezbrowser extension ID.');
      assert(request.source === undefined, 'ADOPTION_SOURCE_NOT_ALLOWED', 'Adoption records only the installed files; it cannot set a replacement source.');
      assert(typeof request.expectedPath === 'string' && path.isAbsolute(request.expectedPath) &&
        path.normalize(request.expectedPath) === request.expectedPath, 'ADOPTION_PATH_MISMATCH', 'Pin the exact canonical registered extension directory.');
    },
    canonical(target, resolved) {
      assert(resolved === target, 'ADOPTION_UNSAFE_FILES', 'Adoption requires a canonical directory without symlink aliases.');
    },
    treeEntry(stat, { uid, depth, counts }) {
      assert((stat.isDirectory || stat.isFile) && stat.uid === uid && !(stat.mode & 0o022),
        'ADOPTION_UNSAFE_FILES', 'Every adopted entry must be an ordinary file or directory controlled by the browser user.');
      const count = counts.count + 1;
      assert(count <= 50000 && depth <= 128, 'ADOPTION_UNSAFE_FILES', 'The adopted directory exceeds the inspection limits.');
      if (stat.isDirectory) return { kind: 'directory', counts: { count, bytes: counts.bytes } };
      assert(stat.nlink === 1 && stat.size <= 128 * 1024 * 1024 && counts.bytes + stat.size <= 512 * 1024 * 1024,
        'ADOPTION_UNSAFE_FILES', 'An adopted file is linked or exceeds the inspection limits.');
      return { kind: 'file', counts: { count, bytes: counts.bytes + stat.size } };
    },
    child(name) {
      assert(name !== '.git', 'ADOPTION_UNSAFE_FILES', 'A Git checkout cannot be adopted for package replacement.');
    },
    root(stat) {
      assert(stat.isDirectory, 'ADOPTION_UNSAFE_FILES', 'The adopted package must be a directory.');
    },
    registered(rows, current = false) {
      const entry = rows.find(row => row.extensionId === bridgeId);
      assert(entry?.installType === 'development' && entry.persistent && entry.enabled && (current || entry.path),
        'ADOPTION_NATIVE_REGISTRATION_REQUIRED', current ? 'The native unpacked registration changed during inspection.' :
          'Adoption requires the existing enabled, persistently registered unpacked extension.');
      return entry;
    },
    path(observed, expected, current = false) {
      assert(observed === expected, 'ADOPTION_PATH_MISMATCH', current ? 'The native registered path changed during inspection.' :
        'The pinned directory differs from the native extension registration.');
    },
    manifestStat(stat, uid) {
      assert(stat.isFile && stat.uid === uid && !(stat.mode & 0o022) && stat.size <= 4 * 1024 * 1024,
        'ADOPTION_UNSAFE_FILES', 'The installed manifest must be an ordinary file controlled by the browser user.');
    },
    parseManifest(text) {
      try { return JSON.parse(text); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw fail('ADOPTION_ID_MISMATCH', 'The installed manifest is not valid JSON.');
      }
    },
    manifest(manifest, entry) {
      let manifestId;
      try { if (typeof manifest?.key === 'string') manifestId = identifyExtension(manifest.key); }
      catch { /* Report only the stable refusal code, never manifest contents. */ }
      assert(manifestId === bridgeId, 'ADOPTION_ID_MISMATCH', 'The installed manifest does not retain the stable Bezbrowser ID.');
      assert(typeof manifest.version === 'string' && /^\d+(?:\.\d+){0,3}$/.test(manifest.version) && manifest.version === entry.version,
        'ADOPTION_VERSION_MISMATCH', 'The installed manifest and observed native version must agree.');
    },
    fingerprint(request, manifest, fingerprint) {
      if (request.action === 'adopt_existing') {
        assert(request.expectedVersion === manifest.version, 'ADOPTION_VERSION_MISMATCH', 'The installed version differs from the caller pin.');
        assert(/^[0-9a-f]{64}$/.test(request.expectedFingerprint ?? '') && request.expectedFingerprint === fingerprint,
          'ADOPTION_FINGERPRINT_MISMATCH', 'The installed public files differ from the caller pin.');
      }
    },
    currentVersion(current, manifest) {
      assert(current.version === manifest.version, 'ADOPTION_VERSION_MISMATCH', 'The native version changed during inspection.');
    },
    result(target, manifest, fingerprint, entry) {
      return { path: target, extensionId: bridgeId, version: manifest.version, fingerprint, entry };
    },
  };
}
