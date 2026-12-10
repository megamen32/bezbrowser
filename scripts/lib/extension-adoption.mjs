import fs from 'node:fs/promises';
import path from 'node:path';
import { extensionIdFromKey } from '../../src/extension-sources.mjs';
import bridgeManifest from '../../extension/manifest.json' with { type: 'json' };
import { fingerprintBridgeFiles } from './extension-file-update.mjs';
import { requireOutsideGit } from './install-utils.mjs';

const bridgeId = extensionIdFromKey(bridgeManifest.key);
const fail = (code, message) => Object.assign(new Error(message), { code });
const assert = (condition, code, message) => { if (!condition) throw fail(code, message); };

export function adoptionProfile(identity) {
  return { id: identity.id, hostname: identity.hostname, uid: identity.uid,
    userDataDir: identity.userDataDir, directory: identity.directory, path: identity.path,
    ...(identity.browserId ? { browserId: identity.browserId } : {}) };
}

// Inspect even excluded metadata and bootstrap entries, without reading their
// contents. An adoption receipt must not grant ownership over linked files.
export async function assertOwnedAdoptionTree(target, uid, signal) {
  assert(await fs.realpath(target) === target, 'ADOPTION_UNSAFE_FILES', 'Adoption requires a canonical directory without symlink aliases.');
  let count = 0, bytes = 0;
  async function visit(filename, depth = 0) {
    signal?.throwIfAborted();
    const stat = await fs.lstat(filename);
    assert((stat.isDirectory() || stat.isFile()) && stat.uid === uid && !(stat.mode & 0o022),
      'ADOPTION_UNSAFE_FILES', 'Every adopted entry must be an ordinary file or directory controlled by the browser user.');
    assert(++count <= 50000 && depth <= 128, 'ADOPTION_UNSAFE_FILES', 'The adopted directory exceeds the inspection limits.');
    if (stat.isDirectory()) {
      for (const name of await fs.readdir(filename)) {
        assert(name !== '.git', 'ADOPTION_UNSAFE_FILES', 'A Git checkout cannot be adopted for package replacement.');
        await visit(path.join(filename, name), depth + 1);
      }
    } else assert(stat.nlink === 1 && stat.size <= 128 * 1024 * 1024 && (bytes += stat.size) <= 512 * 1024 * 1024,
      'ADOPTION_UNSAFE_FILES', 'An adopted file is linked or exceeds the inspection limits.');
  }
  await visit(target);
  assert((await fs.lstat(target)).isDirectory(), 'ADOPTION_UNSAFE_FILES', 'The adopted package must be a directory.');
}

export async function inspectExistingAdoption(request, binding, readNative, signal) {
  assert(request.extensionId === bridgeId, 'ADOPTION_ID_MISMATCH', 'Initial adoption is limited to this Bezbrowser extension ID.');
  assert(request.source === undefined, 'ADOPTION_SOURCE_NOT_ALLOWED', 'Adoption records only the installed files; it cannot set a replacement source.');
  assert(typeof request.expectedPath === 'string' && path.isAbsolute(request.expectedPath) &&
    path.normalize(request.expectedPath) === request.expectedPath, 'ADOPTION_PATH_MISMATCH', 'Pin the exact canonical registered extension directory.');
  const entry = (await readNative(binding)).find(row => row.extensionId === bridgeId);
  assert(entry?.installType === 'development' && entry.persistent && entry.enabled && entry.path,
    'ADOPTION_NATIVE_REGISTRATION_REQUIRED', 'Adoption requires the existing enabled, persistently registered unpacked extension.');
  assert(entry.path === request.expectedPath && await fs.realpath(entry.path) === request.expectedPath,
    'ADOPTION_PATH_MISMATCH', 'The pinned directory differs from the native extension registration.');
  const target = request.expectedPath;
  await requireOutsideGit(target);
  await assertOwnedAdoptionTree(target, binding.identity.uid, signal);
  const handle = await fs.open(path.join(target, 'manifest.json'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let manifest;
  try {
    const stat = await handle.stat();
    assert(stat.isFile() && stat.uid === binding.identity.uid && !(stat.mode & 0o022) && stat.size <= 4 * 1024 * 1024,
      'ADOPTION_UNSAFE_FILES', 'The installed manifest must be an ordinary file controlled by the browser user.');
    try { manifest = JSON.parse(await handle.readFile('utf8')); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw fail('ADOPTION_ID_MISMATCH', 'The installed manifest is not valid JSON.');
    }
  } finally { await handle.close(); }
  let manifestId;
  try { if (typeof manifest?.key === 'string') manifestId = extensionIdFromKey(manifest.key); }
  catch { /* Report only the stable refusal code, never manifest contents. */ }
  assert(manifestId === bridgeId, 'ADOPTION_ID_MISMATCH', 'The installed manifest does not retain the stable Bezbrowser ID.');
  assert(typeof manifest.version === 'string' && /^\d+(?:\.\d+){0,3}$/.test(manifest.version) && manifest.version === entry.version,
    'ADOPTION_VERSION_MISMATCH', 'The installed manifest and observed native version must agree.');
  const fingerprint = await fingerprintBridgeFiles(target, { signal });
  if (request.action === 'adopt_existing') {
    assert(request.expectedVersion === manifest.version, 'ADOPTION_VERSION_MISMATCH', 'The installed version differs from the caller pin.');
    assert(/^[0-9a-f]{64}$/.test(request.expectedFingerprint ?? '') && request.expectedFingerprint === fingerprint,
      'ADOPTION_FINGERPRINT_MISMATCH', 'The installed public files differ from the caller pin.');
  }
  const current = (await readNative(binding)).find(row => row.extensionId === bridgeId);
  assert(current?.installType === 'development' && current.persistent && current.enabled,
    'ADOPTION_NATIVE_REGISTRATION_REQUIRED', 'The native unpacked registration changed during inspection.');
  assert(current.path === target && await fs.realpath(current.path) === target,
    'ADOPTION_PATH_MISMATCH', 'The native registered path changed during inspection.');
  assert(current.version === manifest.version, 'ADOPTION_VERSION_MISMATCH', 'The native version changed during inspection.');
  return { path: target, extensionId: bridgeId, version: manifest.version, fingerprint, entry };
}
