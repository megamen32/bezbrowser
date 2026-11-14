import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { uninstallNativeProfileExtension, removeExtensionRegistration } from '../scripts/uninstall-native-profile-extension.mjs';

const ID = 'a'.repeat(32), OTHER = 'b'.repeat(32);
const browser = { family: 'chrome', executable: '/nonexistent/owned-native-uninstall-test-chrome' };
async function fixture(t, { secure = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-uninstall-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const profilePath = path.join(root, 'profile', 'Default');
  await fs.mkdir(profilePath, { recursive: true });
  const source = path.join(root, 'unpacked-source');
  await fs.mkdir(source); await fs.writeFile(path.join(source, 'manifest.json'), '{"keep":true}');
  const entry = { path: source, location: 4, creation_flags: 38, manifest: { version: '1.0.0' } };
  const prefs = { extensions: { settings: { [ID]: entry, [OTHER]: { path: '/other', state: 1 } }, ui: { developer_mode: true } },
    account_values: { extensions: { ui: { developer_mode: false } } },
    protection: { macs: { extensions: { settings: { [ID]: 'native-target-mac', [OTHER]: 'native-other-mac' },
      settings_encrypted_hash: { [ID]: 'native-target-encrypted', [OTHER]: 'native-other-encrypted' },
      ui: { developer_mode: 'native-mode-mac' } } }, super_mac: 'native-super-mac-unchanged' },
    unrelated: { nested: ['preserved', 42] } };
  const securePrefs = { extensions: { settings: { [ID]: entry } },
    protection: { macs: { extensions: { settings: { [ID]: 'secure-target-mac' },
      settings_encrypted_hash: { [ID]: 'secure-target-encrypted' } } }, super_mac: 'secure-super-mac-unchanged' },
    untouched: { keep: true } };
  await fs.writeFile(path.join(profilePath, 'Preferences'), JSON.stringify(prefs), { mode: 0o600 });
  if (secure) await fs.writeFile(path.join(profilePath, 'Secure Preferences'), JSON.stringify(securePrefs), { mode: 0o600 });
  for (const id of [ID, OTHER]) {
    const folder = path.join(profilePath, 'Local Extension Settings', id);
    await fs.mkdir(folder, { recursive: true }); await fs.writeFile(path.join(folder, 'marker'), id);
  }
  const shared = path.join(profilePath, 'Local Storage', 'leveldb');
  await fs.mkdir(shared, { recursive: true }); await fs.writeFile(path.join(shared, 'marker'), 'shared-origin-data');
  return { root, profilePath, prefs, securePrefs, source, shared,
    options: { profilePath, extensionId: ID, browser, receiptPath: path.join(root, 'receipt.json') } };
}
const exists = file => fs.stat(file).then(() => true, () => false);

test('selective unregister preserves unrelated settings, native authenticators and developer modes', async t => {
  const f = await fixture(t);
  const result = await uninstallNativeProfileExtension(f.options);
  assert.equal(result.status, 'uninstalled'); assert.equal(result.installed, false);
  assert.equal(result.recomputesNativeAuthenticators, false);
  const prefs = JSON.parse(await fs.readFile(path.join(f.profilePath, 'Preferences'), 'utf8'));
  const secure = JSON.parse(await fs.readFile(path.join(f.profilePath, 'Secure Preferences'), 'utf8'));
  assert.deepEqual(prefs, removeExtensionRegistration(f.prefs, ID).value);
  assert.deepEqual(secure, removeExtensionRegistration(f.securePrefs, ID).value);
  assert.equal(prefs.protection.super_mac, 'native-super-mac-unchanged');
  assert.equal(prefs.protection.macs.extensions.settings[OTHER], 'native-other-mac');
  assert.equal(prefs.account_values.extensions.ui.developer_mode, false);
  assert.equal(await exists(path.join(f.profilePath, 'Local Extension Settings', ID)), false);
  assert.equal(await fs.readFile(result.quarantined[0].backupPath + '/marker', 'utf8'), ID);
  assert.equal(await fs.readFile(path.join(f.profilePath, 'Local Extension Settings', OTHER, 'marker'), 'utf8'), OTHER);
  assert.equal(await fs.readFile(path.join(f.shared, 'marker'), 'utf8'), 'shared-origin-data');
  assert.equal(await fs.readFile(path.join(f.source, 'manifest.json'), 'utf8'), '{"keep":true}');
  const again = await uninstallNativeProfileExtension({ ...f.options, receiptPath: path.join(f.root, 'again.json') });
  assert.equal(again.status, 'already-absent'); assert.deepEqual(again.changes, []);
});

test('live profile ownership blocks all preference mutation', async t => {
  const f = await fixture(t), file = path.join(f.profilePath, 'Preferences');
  const before = await fs.readFile(file);
  await fs.symlink(os.hostname() + '-' + process.pid, path.join(path.dirname(f.profilePath), 'SingletonLock'));
  await assert.rejects(uninstallNativeProfileExtension(f.options), { code: 'LIVE_PROFILE' });
  assert.deepEqual(await fs.readFile(file), before);
  assert.equal(await exists(f.options.receiptPath), false);
});

test('CAS change after inspection preserves concurrent data and does not move extension storage', async t => {
  const f = await fixture(t), file = path.join(f.profilePath, 'Preferences');
  let failure;
  try {
    await uninstallNativeProfileExtension({ ...f.options, beforeCommit: async () => {
      const value = JSON.parse(await fs.readFile(file)); value.concurrent = 'new owner data';
      await fs.writeFile(file, JSON.stringify(value));
    } });
  } catch (error) { failure = error; }
  assert.equal(failure?.code, 'CAS_MISMATCH'); assert.equal(failure.rollbackFailed, false);
  const current = JSON.parse(await fs.readFile(file));
  assert.equal(current.concurrent, 'new owner data'); assert.ok(current.extensions.settings[ID]);
  assert.equal(await exists(path.join(f.profilePath, 'Local Extension Settings', ID)), true);
  assert.equal(JSON.parse(await fs.readFile(failure.receiptPath)).status, 'failed');
});

test('partial store commit rolls back exact preference bytes and quarantined directory', async t => {
  const f = await fixture(t), file = path.join(f.profilePath, 'Preferences');
  const original = await fs.readFile(file);
  let failure;
  try {
    await uninstallNativeProfileExtension({ ...f.options, afterStoreCommit: async () => { throw new Error('injected commit failure'); } });
  } catch (error) { failure = error; }
  assert.equal(failure?.message, 'injected commit failure'); assert.equal(failure.rollbackFailed, false);
  assert.deepEqual(await fs.readFile(file), original);
  assert.equal(await fs.readFile(path.join(f.profilePath, 'Local Extension Settings', ID, 'marker'), 'utf8'), ID);
  const receipt = JSON.parse(await fs.readFile(failure.receiptPath));
  assert.ok(receipt.rollback.every(item => item.status === 'restored'));
});

test('rollback never overwrites a store that changed after the native commit', async t => {
  const f = await fixture(t), file = path.join(f.profilePath, 'Preferences');
  let failure;
  try {
    await uninstallNativeProfileExtension({ ...f.options, afterStoreCommit: async ({ file: committed }) => {
      const value = JSON.parse(await fs.readFile(committed)); value.concurrentAfterCommit = true;
      await fs.writeFile(committed, JSON.stringify(value)); throw new Error('injected concurrent writer');
    } });
  } catch (error) { failure = error; }
  assert.equal(failure?.rollbackFailed, true);
  assert.equal(JSON.parse(await fs.readFile(file)).concurrentAfterCommit, true);
  const receipt = JSON.parse(await fs.readFile(failure.receiptPath));
  assert.ok(receipt.rollback.some(item => item.status === 'not-restored'));
  assert.equal(await exists(receipt.changes[0].backupPath), true);
});

test('preference symlink and ancestor directory escape are rejected without touching their target', async t => {
  const f = await fixture(t), prefs = path.join(f.profilePath, 'Preferences');
  const outside = path.join(f.root, 'outside-preferences');
  await fs.rename(prefs, outside); await fs.symlink(outside, prefs);
  await assert.rejects(uninstallNativeProfileExtension(f.options), { code: 'UNOWNED_PREFERENCE_STORE' });
  assert.deepEqual(JSON.parse(await fs.readFile(outside)), f.prefs);
  await fs.unlink(prefs); await fs.rename(outside, prefs);
  const folder = path.join(f.profilePath, 'Local Extension Settings');
  const outsideFolder = path.join(f.root, 'outside-extension-data');
  await fs.rename(folder, outsideFolder); await fs.symlink(outsideFolder, folder);
  await assert.rejects(uninstallNativeProfileExtension(f.options), { code: 'EXTENSION_DIRECTORY_ESCAPE' });
  assert.equal(await fs.readFile(path.join(outsideFolder, ID, 'marker'), 'utf8'), ID);
});

test('receipt collision and invalid ID cannot cause profile writes', async t => {
  const f = await fixture(t, { secure: false }), file = path.join(f.profilePath, 'Preferences');
  const original = await fs.readFile(file);
  await fs.writeFile(f.options.receiptPath, 'existing receipt');
  await assert.rejects(uninstallNativeProfileExtension(f.options), { code: 'EEXIST' });
  assert.equal(await fs.readFile(f.options.receiptPath, 'utf8'), 'existing receipt');
  assert.deepEqual(await fs.readFile(file), original);
  await assert.rejects(uninstallNativeProfileExtension({ ...f.options, extensionId: '../other' }), { code: 'INVALID_EXTENSION_ID' });
});
