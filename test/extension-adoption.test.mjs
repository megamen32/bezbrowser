import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { runExtensionWorker, verifyProfileBinding, proveFileScope } from '../scripts/extension-worker.mjs';
import { extensionIdFromKey } from '../src/extension-sources.mjs';

const bridgeManifest = JSON.parse(await fs.readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
const bridgeId = extensionIdFromKey(bridgeManifest.key);

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-adoption-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const userDataDir = path.join(root, 'Chrome');
  const profilePath = path.join(userDataDir, 'Default');
  const target = path.join(root, 'Downloads', 'bezbrowser-0.4.0', 'extension');
  await fs.mkdir(profilePath, { recursive: true, mode: 0o700 });
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(target, 'manifest.json'), JSON.stringify({ ...bridgeManifest, version: '0.4.0' }), { mode: 0o600 });
  await fs.writeFile(path.join(target, 'background.js'), '// existing installed bytes\n', { mode: 0o600 });
  const bootstrap = JSON.stringify({ serverUrl: 'wss://retained.example/bridge', deviceKey: 'fixture-key-must-remain-untouched' });
  await fs.writeFile(path.join(target, 'bootstrap.json'), bootstrap, { mode: 0o600 });
  const settings = { [bridgeId]: { location: 4, creation_flags: 38, state: 1, path: target, disable_reasons: [] } };
  const preferences = path.join(profilePath, 'Preferences');
  const preferenceText = JSON.stringify({ extensions: { settings }, unrelated: { retained: true } });
  await fs.writeFile(preferences, preferenceText, { mode: 0o600 });
  const localState = path.join(userDataDir, 'Local State');
  await fs.writeFile(localState, '{"retained":true}', { mode: 0o600 });
  const marker = path.join(root, 'browser-was-executed');
  const executable = path.join(root, 'browser-must-not-run');
  await fs.writeFile(executable, `#!/bin/sh\nprintf executed > '${marker}'\nprintf 'Google Chrome 157.0.0.0\\n'\n`, { mode: 0o700 });
  const profile = { id: 'existing-profile', browserId: 'retained-browser-id', expectedHost: os.hostname(),
    expectedUid: os.userInfo().uid, browser: 'chrome', executable, userDataDir, directory: 'Default' };
  const request = { version: 1, profile, stateDir: path.join(root, 'native-state'), extensionId: bridgeId, expectedPath: target };
  const binding = await verifyProfileBinding(profile, { verifyExecutable: false });
  const profileRoot = path.join(request.stateDir, 'profiles', binding.key);
  const locations = { profileRoot, registryPath: path.join(profileRoot, 'extensions.json'), operations: path.join(profileRoot, 'operations') };
  return { root, target, request, binding, locations, marker, bootstrap, preferences, preferenceText, localState, settings };
}

async function pinned(f, requestId = 'initial-adoption') {
  const probe = await runExtensionWorker({ ...f.request, action: 'adoption_probe' });
  assert.equal(probe.ok, true, JSON.stringify(probe));
  assert.match(probe.result.fingerprint, /^[0-9a-f]{64}$/u);
  assert.equal(probe.result.path, f.target);
  assert.equal(probe.result.version, '0.4.0');
  return { ...f.request, action: 'adopt_existing', requestId,
    expectedVersion: probe.result.version, expectedFingerprint: probe.result.fingerprint };
}

async function assertBrowserUntouched(f) {
  assert.equal(await fs.readFile(f.preferences, 'utf8'), f.preferenceText);
  assert.equal(await fs.readFile(f.localState, 'utf8'), '{"retained":true}');
  assert.equal(await fs.readFile(path.join(f.target, 'bootstrap.json'), 'utf8'), f.bootstrap);
  await assert.rejects(fs.stat(f.marker), { code: 'ENOENT' });
}

test('adoption probe pins only public installed bytes without a browser process or metadata write', async t => {
  const f = await fixture(t);
  const input = await pinned(f);
  await assert.rejects(fs.stat(f.request.stateDir), { code: 'ENOENT' });
  await assertBrowserUntouched(f);
  await fs.writeFile(path.join(f.target, 'bootstrap.json'), 'different retained credential bytes');
  const second = await runExtensionWorker({ ...f.request, action: 'adoption_probe' });
  assert.equal(second.result.fingerprint, input.expectedFingerprint);
});

test('explicit existing adoption creates honest provenance that admits the ordinary files gate', async t => {
  const f = await fixture(t);
  await assert.rejects(proveFileScope(f.request, f.binding, f.locations, f.target), { code: 'UNMANAGED_EXTENSION_DIRECTORY' });
  const input = await pinned(f);
  const adopted = await runExtensionWorker(input);
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.equal(adopted.result.adoption.kind, 'adopted-existing');
  assert.equal(adopted.result.path, f.target);
  assert.equal(adopted.result.version, '0.4.0');
  const registry = JSON.parse(await fs.readFile(f.locations.registryPath, 'utf8'));
  const remembered = registry.extensions[bridgeId];
  assert.equal(remembered.adoption.kind, 'adopted-existing');
  assert.equal(remembered.managed, true);
  assert.equal(remembered.path, f.target);
  const journal = JSON.parse(await fs.readFile(adopted.result.journalPath, 'utf8'));
  assert.equal(journal.action, 'adopt_existing');
  assert.equal(journal.status, 'completed');
  assert.equal(journal.shutdownStarted, undefined);
  assert.equal(journal.launchAttempted, undefined);
  await proveFileScope(f.request, f.binding, f.locations, f.target, remembered);
  await assertBrowserUntouched(f);
  assert.deepEqual((await fs.readdir(f.target)).sort(), ['background.js', 'bootstrap.json', 'manifest.json']);
});

test('wrong path, ID, version, fingerprint and physical identity cannot enroll an existing package', async t => {
  const cases = [
    ['path', f => ({ expectedPath: path.join(f.root, 'different') }), 'ADOPTION_PATH_MISMATCH'],
    ['id', () => ({ extensionId: 'abcdefghijklmnopabcdefghijklmnop' }), 'ADOPTION_ID_MISMATCH'],
    ['version', () => ({ expectedVersion: '9.9.9' }), 'ADOPTION_VERSION_MISMATCH'],
    ['fingerprint', () => ({ expectedFingerprint: '0'.repeat(64) }), 'ADOPTION_FINGERPRINT_MISMATCH'],
    ['replacement source', () => ({ source: '/different/package.zip' }), 'ADOPTION_SOURCE_NOT_ALLOWED'],
    ['host', f => ({ profile: { ...f.request.profile, expectedHost: 'foreign-host' } }), 'HOST_MISMATCH'],
    ['uid', f => ({ profile: { ...f.request.profile, expectedUid: os.userInfo().uid + 1 } }), 'UID_MISMATCH'],
  ];
  for (const [name, patch, code] of cases) await t.test(name, async t => {
    const f = await fixture(t);
    const input = await pinned(f);
    const result = await runExtensionWorker({ ...input, ...patch(f) });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code, JSON.stringify(result));
    await assert.rejects(fs.stat(f.locations.registryPath), { code: 'ENOENT' });
    await assertBrowserUntouched(f);
  });
});

test('disabled, normal or temporary native registrations cannot be adopted', async t => {
  for (const [name, patch] of [['disabled', { disable_reasons: [1] }], ['normal', { location: 1 }], ['temporary', { creation_flags: 32768 }]]) {
    await t.test(name, async t => {
      const f = await fixture(t);
      const input = await pinned(f);
      Object.assign(f.settings[bridgeId], patch);
      await fs.writeFile(f.preferences, JSON.stringify({ extensions: { settings: f.settings } }));
      const result = await runExtensionWorker(input);
      assert.equal(result.error.code, 'ADOPTION_NATIVE_REGISTRATION_REQUIRED', JSON.stringify(result));
      await assert.rejects(fs.stat(f.locations.registryPath), { code: 'ENOENT' });
      await assert.rejects(fs.stat(f.marker), { code: 'ENOENT' });
    });
  }
});

test('symlinked or other-writable files are refused, including excluded bootstrap metadata', async t => {
  for (const name of ['background.js', 'bootstrap.json', '_metadata/unsafe']) await t.test(name, async t => {
    const f = await fixture(t);
    const input = await pinned(f);
    const file = path.join(f.target, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.rm(file, { force: true });
    await fs.symlink(f.preferences, file);
    const result = await runExtensionWorker(input);
    assert.equal(result.error.code, 'ADOPTION_UNSAFE_FILES', JSON.stringify(result));
    await assert.rejects(fs.stat(f.locations.registryPath), { code: 'ENOENT' });
  });
  await t.test('writable by others', async t => {
    const f = await fixture(t);
    const input = await pinned(f);
    await fs.chmod(path.join(f.target, 'background.js'), 0o666);
    const result = await runExtensionWorker(input);
    assert.equal(result.error.code, 'ADOPTION_UNSAFE_FILES', JSON.stringify(result));
  });
});

test('same adoption request replays its receipt without another registry write; changed pins conflict', async t => {
  const f = await fixture(t);
  const input = await pinned(f);
  const first = await runExtensionWorker(input);
  assert.equal(first.ok, true, JSON.stringify(first));
  const before = await fs.readFile(f.locations.registryPath, 'utf8');
  const modified = (await fs.stat(f.locations.registryPath)).mtimeMs;
  const replay = await runExtensionWorker(input);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.result.idempotentReplay, true);
  assert.equal(await fs.readFile(f.locations.registryPath, 'utf8'), before);
  assert.equal((await fs.stat(f.locations.registryPath)).mtimeMs, modified);
  const conflict = await runExtensionWorker({ ...input, expectedFingerprint: '1'.repeat(64) });
  assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT');
  await assertBrowserUntouched(f);
});

test('initial adoption refuses every existing provenance entry without overwriting it', async t => {
  for (const [name, entry] of [
    ['conflicting path', { managed: true, path: '/different/installed/extension' }],
    ['unmanaged same path', 'same'],
    ['incomplete entry', null],
  ]) await t.test(name, async t => {
    const f = await fixture(t);
    const input = await pinned(f);
    await fs.mkdir(f.locations.profileRoot, { recursive: true });
    const registry = JSON.stringify({ version: 1, extensions: {
      [bridgeId]: entry === 'same' ? { managed: false, path: f.target } : entry,
    } });
    await fs.writeFile(f.locations.registryPath, registry, { mode: 0o600 });
    const result = await runExtensionWorker(input);
    assert.equal(result.error.code, 'ADOPTION_PROVENANCE_EXISTS', JSON.stringify(result));
    assert.equal(await fs.readFile(f.locations.registryPath, 'utf8'), registry);
    await assertBrowserUntouched(f);
  });
});

test('a different installed manifest key is refused even under the stable registered ID', async t => {
  const f = await fixture(t);
  const input = await pinned(f);
  await fs.writeFile(path.join(f.target, 'manifest.json'), JSON.stringify({ ...bridgeManifest, key: undefined, version: '0.4.0' }));
  const result = await runExtensionWorker(input);
  assert.equal(result.error.code, 'ADOPTION_ID_MISMATCH', JSON.stringify(result));
  await assert.rejects(fs.stat(f.locations.registryPath), { code: 'ENOENT' });
  await assertBrowserUntouched(f);
});

test('a written registry without its final receipt stays unknown and cannot authorize files or replay', async t => {
  const f = await fixture(t);
  const input = await pinned(f);
  const rename = fs.rename;
  t.after(() => { fs.rename = rename; });
  let interrupted = false;
  fs.rename = async (from, to) => {
    if (!interrupted && to.endsWith('/receipt.json')) {
      const journal = JSON.parse(await fs.readFile(from, 'utf8'));
      if (journal.action === 'adopt_existing' && journal.status === 'completed') {
        interrupted = true;
        throw Object.assign(new Error('fixture interrupted final receipt'), { code: 'EIO' });
      }
    }
    return rename(from, to);
  };
  const result = await runExtensionWorker(input);
  assert.equal(interrupted, true);
  assert.equal(result.error.code, 'OPERATION_OUTCOME_UNKNOWN', JSON.stringify(result));
  assert.equal(result.error.details.actionMayHaveOccurred, true);
  const before = await fs.readFile(f.locations.registryPath, 'utf8');
  const journal = JSON.parse(await fs.readFile(result.error.details.journalPath, 'utf8'));
  assert.equal(journal.status, 'unknown');
  await assert.rejects(proveFileScope(f.request, f.binding, f.locations, f.target, JSON.parse(before).extensions[bridgeId]),
    { code: 'UNMANAGED_EXTENSION_DIRECTORY' });
  const replay = await runExtensionWorker(input);
  assert.equal(replay.error.code, 'OPERATION_OUTCOME_UNKNOWN');
  assert.equal(await fs.readFile(f.locations.registryPath, 'utf8'), before);
  assert.equal((await fs.readdir(path.join(f.request.stateDir, 'locks'))).length, 1);
  await assertBrowserUntouched(f);
});

test('persistent receipt-write failure preserves an unknown adoption and the original native gate', async t => {
  const f = await fixture(t);
  const input = await pinned(f);
  const rename = fs.rename;
  t.after(() => { fs.rename = rename; });
  let blockedWrites = 0;
  fs.rename = async (from, to) => {
    if (to.endsWith('/receipt.json')) {
      const journal = JSON.parse(await fs.readFile(from, 'utf8'));
      if (journal.action === 'adopt_existing' && ['completed', 'unknown'].includes(journal.status)) {
        blockedWrites++;
        throw Object.assign(new Error('fixture cannot persist any final receipt'), { code: 'EACCES' });
      }
    }
    return rename(from, to);
  };
  const result = await runExtensionWorker(input);
  assert.equal(blockedWrites, 2);
  assert.equal(result.error.code, 'OPERATION_OUTCOME_UNKNOWN', JSON.stringify(result));
  assert.equal(result.error.details.actionMayHaveOccurred, true);
  assert.equal(result.error.details.finalReceiptDurable, false);
  const before = await fs.readFile(f.locations.registryPath, 'utf8');
  const journal = JSON.parse(await fs.readFile(result.error.details.journalPath, 'utf8'));
  assert.equal(journal.phase, 'adopting-existing');
  assert.equal(journal.status, 'running');
  assert.equal((await fs.readdir(path.join(f.request.stateDir, 'locks'))).length, 1);
  await assert.rejects(proveFileScope(f.request, f.binding, f.locations, f.target, JSON.parse(before).extensions[bridgeId]),
    { code: 'UNMANAGED_EXTENSION_DIRECTORY' });
  const replay = await runExtensionWorker(input);
  assert.equal(replay.error.code, 'OPERATION_IN_PROGRESS');
  assert.equal(blockedWrites, 2);
  assert.equal(await fs.readFile(f.locations.registryPath, 'utf8'), before);
  await assertBrowserUntouched(f);
});

test('a change at the durable metadata boundary is rechecked before registry admission', async t => {
  const f = await fixture(t);
  const input = await pinned(f);
  const rename = fs.rename;
  t.after(() => { fs.rename = rename; });
  let changed = false;
  fs.rename = async (from, to) => {
    await rename(from, to);
    if (!changed && to.endsWith('/receipt.json')) {
      const journal = JSON.parse(await fs.readFile(to, 'utf8'));
      if (journal.phase === 'adopting-existing') {
        changed = true;
        await fs.writeFile(path.join(f.target, 'background.js'), '// changed after initial validation\n');
      }
    }
  };
  const result = await runExtensionWorker(input);
  assert.equal(changed, true);
  assert.equal(result.error.code, 'ADOPTION_FINGERPRINT_MISMATCH', JSON.stringify(result));
  await assert.rejects(fs.stat(f.locations.registryPath), { code: 'ENOENT' });
  await assertBrowserUntouched(f);
});

test('a forged managed registry flag without a completed adoption receipt stays inadmissible', async t => {
  const f = await fixture(t);
  await assert.rejects(proveFileScope(f.request, f.binding, f.locations, f.target, {
    managed: true, path: f.target, adoption: { kind: 'adopted-existing', requestId: 'missing-receipt' },
  }), { code: 'UNMANAGED_EXTENSION_DIRECTORY' });
});

test('completed admission cannot be borrowed by another configured profile or altered registry evidence', async t => {
  const f = await fixture(t);
  const adopted = await runExtensionWorker(await pinned(f));
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  const remembered = JSON.parse(await fs.readFile(f.locations.registryPath, 'utf8')).extensions[bridgeId];
  await assert.rejects(proveFileScope(f.request, { ...f.binding, identity: { ...f.binding.identity, id: 'foreign-profile' } },
    f.locations, f.target, remembered), { code: 'UNMANAGED_EXTENSION_DIRECTORY' });
  await assert.rejects(proveFileScope(f.request, f.binding, f.locations, f.target, {
    ...remembered, adoption: { ...remembered.adoption, fingerprint: '0'.repeat(64) },
  }), { code: 'UNMANAGED_EXTENSION_DIRECTORY' });
  await assertBrowserUntouched(f);
});

test('completed adoption retains the ordinary shared-profile files gate', async t => {
  const f = await fixture(t);
  const adopted = await runExtensionWorker(await pinned(f));
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  const remembered = JSON.parse(await fs.readFile(f.locations.registryPath, 'utf8')).extensions[bridgeId];
  const other = path.join(f.request.profile.userDataDir, 'Profile 1');
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, 'Preferences'), JSON.stringify({ extensions: { settings: f.settings } }), { mode: 0o600 });
  await assert.rejects(proveFileScope(f.request, f.binding, f.locations, f.target, remembered), { code: 'SHARED_EXTENSION_DIRECTORY' });
  await proveFileScope({ ...f.request, fileScope: ['Default', 'Profile 1'] }, f.binding, f.locations, f.target, remembered);
  await assertBrowserUntouched(f);
});

test('Linux launcher aliases are inspected without executing either Chrome binary', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t);
  const launcher = path.join(f.root, 'google-chrome');
  const native = path.join(f.root, 'chrome');
  await fs.copyFile(f.request.profile.executable, launcher);
  await fs.copyFile(f.request.profile.executable, native);
  f.request.profile.executable = launcher;
  const adopted = await runExtensionWorker(await pinned(f));
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  await assertBrowserUntouched(f);
});

test('macOS metadata adoption does not enter the GUI trampoline or execute Chrome', async t => {
  const f = await fixture(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const input = await pinned(f);
  const result = await runExtensionWorker(input);
  assert.equal(result.ok, true, JSON.stringify(result));
  await assertBrowserUntouched(f);
});

test('a subsequent portable files stage preserves explicit adoption admission', async t => {
  const f = await fixture(t);
  const adopted = await runExtensionWorker(await pinned(f));
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  const source = path.join(f.root, 'new-package');
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({ ...bridgeManifest, version: '0.4.3' }));
  await fs.writeFile(path.join(source, 'background.js'), '// new public package bytes\n');
  const staged = await runExtensionWorker({ ...f.request, action: 'update_files', requestId: 'ordinary-files-stage',
    source, bridgeReload: true, browserConnected: true, fileScope: ['Default'] });
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.result.requiresBridgeReload, true);
  const registry = JSON.parse(await fs.readFile(f.locations.registryPath, 'utf8'));
  assert.equal(registry.extensions[bridgeId].adoption.kind, 'adopted-existing');
  assert.equal(registry.extensions[bridgeId].managed, true);
  await proveFileScope(f.request, f.binding, f.locations, f.target, registry.extensions[bridgeId]);
  await assertBrowserUntouched(f);
});
