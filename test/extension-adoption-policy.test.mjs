import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdoptionPolicy, adoptionProfile } from '../scripts/lib/extension-adoption-policy.mjs';

const bridgeId = 'gobhoocjlpfamhhjpnckaclmedbidoha';
const policy = createAdoptionPolicy({ bridgeId, identifyExtension: key => key === 'own-key' ? bridgeId : 'foreign' });
const request = { extensionId: bridgeId, expectedPath: '/installed/extension', action: 'adoption_probe' };
const entry = { extensionId: bridgeId, installType: 'development', persistent: true, enabled: true, path: request.expectedPath, version: '0.4.0' };
const file = { isFile: true, isDirectory: false, uid: 501, mode: 0o600, nlink: 1, size: 12 };
const code = expected => error => error.code === expected;

test('adoption request and manifest decisions pin only the existing own package', () => {
  policy.request(request);
  for (const [patch, expected] of [[{ source: '/new' }, 'ADOPTION_SOURCE_NOT_ALLOWED'], [{ extensionId: 'foreign' }, 'ADOPTION_ID_MISMATCH'], [{ expectedPath: '/installed/../other' }, 'ADOPTION_PATH_MISMATCH']])
    assert.throws(() => policy.request({ ...request, ...patch }), code(expected));
  assert.equal(policy.registered([entry]), entry);
  assert.throws(() => policy.registered([{ ...entry, enabled: false }]), code('ADOPTION_NATIVE_REGISTRATION_REQUIRED'));
  policy.path(entry.path, request.expectedPath); policy.canonical(request.expectedPath, request.expectedPath);
  assert.throws(() => policy.path('/changed', request.expectedPath), code('ADOPTION_PATH_MISMATCH'));
  assert.throws(() => policy.canonical('/alias', request.expectedPath), code('ADOPTION_UNSAFE_FILES'));
  policy.manifestStat(file, 501);
  assert.throws(() => policy.manifestStat({ ...file, mode: 0o620 }, 501), code('ADOPTION_UNSAFE_FILES'));
  const manifest = policy.parseManifest('{"key":"own-key","version":"0.4.0"}');
  policy.manifest(manifest, entry);
  assert.throws(() => policy.parseManifest('{broken'), code('ADOPTION_ID_MISMATCH'));
  assert.throws(() => policy.manifest({ ...manifest, key: 'other' }, entry), code('ADOPTION_ID_MISMATCH'));
  assert.throws(() => policy.manifest({ ...manifest, version: '0.4.1' }, entry), code('ADOPTION_VERSION_MISMATCH'));
});

test('tree accounting rejects aliases, linked files, writeable files and bounded traversal overflow', () => {
  const counts = { count: 0, bytes: 0 };
  const observed = policy.treeEntry(file, { uid: 501, depth: 1, counts });
  assert.deepEqual(observed, { kind: 'file', counts: { count: 1, bytes: 12 } });
  assert.deepEqual(counts, { count: 0, bytes: 0 });
  const directory = { ...file, isFile: false, isDirectory: true, mode: 0o700 };
  assert.equal(policy.treeEntry(directory, { uid: 501, depth: 0, counts }).kind, 'directory');
  policy.root(directory); policy.child('worker.js');
  assert.throws(() => policy.child('.git'), code('ADOPTION_UNSAFE_FILES'));
  assert.throws(() => policy.root(file), code('ADOPTION_UNSAFE_FILES'));
  for (const stat of [{ ...file, uid: 0 }, { ...file, mode: 0o622 }, { ...file, nlink: 2 }, { ...file, size: 128 * 1024 * 1024 + 1 }, { ...file, isFile: false }])
    assert.throws(() => policy.treeEntry(stat, { uid: 501, depth: 0, counts }), code('ADOPTION_UNSAFE_FILES'));
  for (const state of [{ depth: 129, counts }, { depth: 1, counts: { count: 50000, bytes: 0 } }, { depth: 1, counts: { count: 0, bytes: 512 * 1024 * 1024 } }])
    assert.throws(() => policy.treeEntry(file, { uid: 501, ...state }), code('ADOPTION_UNSAFE_FILES'));
});

test('caller pins and the second registration observation must still agree', () => {
  const fingerprint = 'a'.repeat(64), manifest = { version: entry.version };
  policy.fingerprint(request, manifest, fingerprint);
  const adopt = { ...request, action: 'adopt_existing', expectedVersion: entry.version, expectedFingerprint: fingerprint };
  policy.fingerprint(adopt, manifest, fingerprint);
  assert.throws(() => policy.fingerprint({ ...adopt, expectedVersion: '0.4.1' }, manifest, fingerprint), code('ADOPTION_VERSION_MISMATCH'));
  assert.throws(() => policy.fingerprint({ ...adopt, expectedFingerprint: 'b'.repeat(64) }, manifest, fingerprint), code('ADOPTION_FINGERPRINT_MISMATCH'));
  policy.currentVersion(entry, manifest); policy.path(entry.path, request.expectedPath, true); policy.registered([entry], true);
  assert.throws(() => policy.currentVersion({ ...entry, version: '0.4.1' }, manifest), code('ADOPTION_VERSION_MISMATCH'));
  assert.throws(() => policy.path('/changed', request.expectedPath, true), code('ADOPTION_PATH_MISMATCH'));
  const identity = { id: 'one', hostname: 'host', uid: 501, userDataDir: '/profiles', directory: 'Default', path: '/profiles/Default', browserId: 'browser', secret: 'excluded' };
  assert.equal(adoptionProfile(identity).secret, undefined);
  assert.deepEqual(policy.result(request.expectedPath, manifest, fingerprint, entry), { path: request.expectedPath, extensionId: bridgeId, version: entry.version, fingerprint, entry });
});
