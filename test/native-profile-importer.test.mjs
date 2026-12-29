import {once} from 'node:events';
import {spawn} from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {FORMAT, machineBinding, validateTemplate, mergeStore, templateAppliesTo, FOREIGN_AUTHENTICATORS_SINCE, inspectProfile, installTemplate, profileProcessState} from '../scripts/install-native-profile-template.mjs';

const ID = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const hash = data => createHash('sha256').update(data).digest('hex');
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-profile-importer-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const profile = path.join(root, 'user-data', 'Default');
  const extension = path.join(root, 'extension');
  await fs.mkdir(profile, {recursive: true, mode: 0o700}); await fs.mkdir(extension);
  const executable = path.join(root, 'fixture-browser');
  await fs.writeFile(executable, "#!/bin/sh\nprintf '%s\\n' 'Chrome 157.0.8103.51'\n", {mode: 0o700});
  const manifest = JSON.stringify({manifest_version: 3, name: 'Native fixture', version: '1.0.0'});
  await fs.writeFile(path.join(extension, 'manifest.json'), manifest);
  const values = {
    ['extensions.settings.' + ID]: {path: extension, location: 4, creation_flags: 38, active_permissions: {api: ['tabs']}},
    ['protection.macs.extensions.settings.' + ID]: 'native-entry-hmac',
    ['protection.macs.extensions.settings_encrypted_hash.' + ID]: 'native-entry-encrypted',
    'extensions.ui.developer_mode': true,
    'protection.macs.extensions.ui.developer_mode': 'native-mode-hmac',
    'protection.macs.extensions.ui.developer_mode_encrypted_hash': 'native-mode-encrypted',
  };
  const template = {
    format: FORMAT,
    browser: {family: 'chrome', version: '157.0.8103.51', platform: process.platform, architecture: process.arch, executable: await fs.realpath(executable), executableSha256: hash(await fs.readFile(executable))},
    machine: machineBinding(),
    extension: {id: ID, path: extension, manifestSha256: hash(manifest), version: '1.0.0'},
    stores: {'Secure Preferences': {values}},
  };
  const initial = {
    extensions: {settings: {[OTHER]: {path: '/owned/other-extension', creation_flags: 38}}, ui: {other_setting: 'keep'}},
    protection: {super_mac: 'original-aggregate', super_encrypted_hash: 'original-encrypted-aggregate', macs: {extensions: {settings: {[OTHER]: 'other-hmac'}, settings_encrypted_hash: {[OTHER]: 'other-encrypted'}, ui: {other_setting: 'other-auth'}}}},
    account_values: {owner_setting: 'keep-account-data'},
    unrelated: {items: [1, {text: 'keep foreign state'}]},
  };
  const store = path.join(profile, 'Secure Preferences');
  await fs.writeFile(store, JSON.stringify(initial), {mode: 0o600});
  await fs.writeFile(path.join(profile, 'Preferences'), '{"unrelated":true}', {mode: 0o600});
  const templatePath = path.join(root, 'template.json');
  await fs.writeFile(templatePath, JSON.stringify(template), {mode: 0o600});
  return {root, profilePath: profile, templatePath, template, values, store, initial, receiptPath: path.join(root, 'receipt.json')};
}

test('merge preserves all foreign values and both aggregates exactly', async t => {
  const f = await fixture(t);
  const original = structuredClone(f.initial);
  const result = mergeStore(f.initial, f.values);
  assert.deepEqual(f.initial, original);
  assert.deepEqual(result.extensions.settings[OTHER], original.extensions.settings[OTHER]);
  assert.deepEqual(result.unrelated, original.unrelated);
  assert.deepEqual(result.account_values, original.account_values);
  assert.equal(result.protection.super_mac, original.protection.super_mac);
  assert.equal(result.protection.super_encrypted_hash, original.protection.super_encrypted_hash);
  assert.equal(result.protection.macs.extensions.settings[OTHER], 'other-hmac');
});

test('validation rejects aggregate import, CDP transient flags, and cross-scope authentication', async t => {
  const f = await fixture(t);
  const badAggregate = structuredClone(f.template);
  badAggregate.stores['Secure Preferences'].values['protection.super_mac'] = 'foreign';
  assert.throws(() => validateTemplate(badAggregate), /unsupported path/);
  const temporary = structuredClone(f.template);
  temporary.stores['Secure Preferences'].values['extensions.settings.' + ID].creation_flags |= 32768;
  assert.throws(() => validateTemplate(temporary), /INSTALLED_VIA_CDP/);
  const crossScope = structuredClone(f.template);
  crossScope.browser.platform = 'darwin';
  delete crossScope.stores['Secure Preferences'].values['protection.macs.extensions.ui.developer_mode'];
  crossScope.stores['Secure Preferences'].values['protection.macs.account_values.extensions.ui.developer_mode'] = 'native-mode-hmac';
  assert.throws(() => validateTemplate(crossScope), /both native authenticators|Orphan or cross-scope/);
});

test('read-only preflight detects account FALSE and accepts only exact account template scope', async t => {
  const f = await fixture(t);
  const value = structuredClone(f.initial);
  value.account_values.extensions = {ui: {developer_mode: false}};
  await fs.writeFile(f.store, JSON.stringify(value));
  const before = await fs.readFile(f.store);
  const plan = await inspectProfile(f);
  assert.equal(plan.closed, true);
  assert.equal(plan.missingAccountScope, true);
  assert.ok(plan.blockers.some(item => item.code === 'ACCOUNT_DEVELOPER_MODE_FALSE'));
  await assert.rejects(installTemplate(f), /account-scope Developer Mode FALSE/);
  assert.deepEqual(await fs.readFile(f.store), before);
  const values = f.template.stores['Secure Preferences'].values;
  values['account_values.extensions.ui.developer_mode'] = true;
  values['protection.macs.account_values.extensions.ui.developer_mode'] = 'native-account-mode-hmac';
  values['protection.macs.account_values.extensions.ui.developer_mode_encrypted_hash'] = 'native-account-mode-encrypted';
  await fs.writeFile(f.templatePath, JSON.stringify(f.template));
  assert.equal((await inspectProfile(f)).missingAccountScope, false);
});

test('actual importer preserves foreign data, writes private backups and receipts, and is idempotent', async t => {
  const f = await fixture(t);
  const before = await fs.readFile(f.store);
  const result = await installTemplate(f);
  assert.equal(result.status, 'installed');
  const after = JSON.parse(await fs.readFile(f.store, 'utf8'));
  assert.deepEqual(after, mergeStore(f.initial, f.values));
  const receipt = JSON.parse(await fs.readFile(result.receiptPath, 'utf8'));
  assert.equal(receipt.changes.length, 1);
  assert.deepEqual(await fs.readFile(receipt.changes[0].backupPath), before);
  assert.equal((await fs.stat(receipt.changes[0].backupPath)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(result.receiptPath)).mode & 0o777, 0o600);
  const repeated = await installTemplate({...f, receiptPath: path.join(f.root, 'second-receipt.json')});
  assert.equal(repeated.status, 'already-present');
  assert.deepEqual(await fs.readFile(f.store), Buffer.from(JSON.stringify(after)));
});

test('CAS detects a concurrent foreign write and leaves its exact bytes untouched', async t => {
  const f = await fixture(t);
  const concurrent = JSON.stringify({...f.initial, newForeignValue: 'arrived after planning'});
  let failed;
  try { await installTemplate({...f, beforeCommit: () => fs.writeFile(f.store, concurrent)}); }
  catch (error) { failed = error; }
  assert.match(failed.message, /CAS mismatch/);
  assert.equal(failed.rollbackFailed, false);
  assert.equal(await fs.readFile(f.store, 'utf8'), concurrent);
  const receipt = JSON.parse(await fs.readFile(failed.receiptPath, 'utf8'));
  assert.equal(receipt.status, 'failed');
  assert.deepEqual(receipt.rollback, []);
});

test('live Singleton owner is a LIVE_PROFILE blocker and never writes preferences', async t => {
  const f = await fixture(t);
  await fs.symlink(os.hostname() + '-' + process.pid, path.join(path.dirname(f.profilePath), 'SingletonLock'));
  const before = await fs.readFile(f.store);
  const plan = await inspectProfile(f);
  assert.equal(plan.closed, false);
  assert.ok(plan.blockers.some(item => item.code === 'LIVE_PROFILE'));
  await assert.rejects(installTemplate(f), /owner is alive/);
  assert.deepEqual(await fs.readFile(f.store), before);
});

test('process ownership excludes sibling roots and helper processes', async t => {
  const f = await fixture(t);
  const dir = path.dirname(f.profilePath);
  const browser = f.template.browser;
  const rows = [
    {pid: 100, uid: os.userInfo().uid, command: browser.executable + ' --user-data-dir=' + dir + ' --headless=new'},
    {pid: 101, uid: os.userInfo().uid, command: browser.executable + ' --user-data-dir=' + dir + '-sibling --headless=new'},
    {pid: 102, uid: os.userInfo().uid, command: browser.executable + ' --type=renderer --user-data-dir=' + dir},
    {pid: 103, uid: os.userInfo().uid, command: browser.executable + '-foreign --user-data-dir=' + dir},
    {pid: 104, uid: os.userInfo().uid, program: browser.executable, command: '/usr/bin/google-chrome-stable --user-data-dir=' + dir},
    {pid: 105, uid: os.userInfo().uid, program: browser.executable, command: '/usr/bin/google-chrome-stable --type=gpu-process --user-data-dir=' + dir},
    {pid: 106, uid: os.userInfo().uid, program: '/usr/bin/other', command: '/usr/bin/google-chrome-stable --user-data-dir=' + dir},
  ];
  const state = await profileProcessState(f.profilePath, browser, rows);
  assert.deepEqual(state.processes, [{pid: 100}, {pid: 104}]);
});

test('a program that the Linux launcher started under its own name is found', {skip: process.platform !== 'linux'}, async t => {
  const f = await fixture(t);
  const executable = await fs.realpath(process.execPath);
  const child = spawn('/bin/bash', ['-c', 'exec -a /usr/bin/google-chrome-stable "$0" "$@"', executable, '-e', 'console.log(1); setTimeout(() => {}, 30000)',
    '--', '--user-data-dir=' + path.dirname(f.profilePath)], {stdio: ['ignore', 'pipe', 'ignore']});
  t.after(() => child.kill());
  await once(child.stdout, 'data');
  const state = await profileProcessState(f.profilePath, {...f.template.browser, executable});
  assert.deepEqual(state.processes, [{pid: child.pid}]);
});

test('binding mismatch is detected before target mutation', async t => {
  const f = await fixture(t);
  f.template.machine.identitySha256 = '0'.repeat(64);
  await fs.writeFile(f.templatePath, JSON.stringify(f.template));
  const before = await fs.readFile(f.store);
  await assert.rejects(installTemplate(f), /different host/);
  assert.deepEqual(await fs.readFile(f.store), before);
});

for (const foreignWrite of [false, true]) test('multi-store failure ' + (foreignWrite ? 'retains a concurrent foreign update and reports incomplete rollback' : 'restores exact committed bytes with CAS'), async t => {
  const f = await fixture(t);
  const modeValues = Object.fromEntries(Object.entries(f.values).filter(([key]) => key.includes('developer_mode')));
  const entryValues = Object.fromEntries(Object.entries(f.values).filter(([key]) => !key.includes('developer_mode')));
  f.template.stores = {Preferences: {values: modeValues}, 'Secure Preferences': {values: entryValues}};
  await fs.writeFile(f.templatePath, JSON.stringify(f.template));
  const preferences = path.join(f.profilePath, 'Preferences');
  const before = await fs.readFile(preferences);
  const secureBefore = await fs.readFile(f.store);
  const foreign = '{"newForeignValue":"retain this concurrent edit"}';
  let failed;
  try {
    await installTemplate({...f, afterStoreCommit: async ({file}) => {
      if (foreignWrite) await fs.writeFile(file, foreign);
      throw new Error('Injected failure after first store commit');
    }});
  } catch (error) { failed = error; }
  assert.match(failed.message, /Injected failure/);
  assert.equal(failed.rollbackFailed, foreignWrite);
  assert.deepEqual(await fs.readFile(preferences), foreignWrite ? Buffer.from(foreign) : before);
  assert.deepEqual(await fs.readFile(f.store), secureBefore);
  const receipt = JSON.parse(await fs.readFile(failed.receiptPath, 'utf8'));
  assert.equal(receipt.rollback[0].status, foreignWrite ? 'not-restored' : 'restored');
});


function includeAccountTemplate(f) {
  f.values['account_values.extensions.ui.developer_mode'] = true;
  f.values['protection.macs.account_values.extensions.ui.developer_mode'] = 'native-account-mode-hmac';
  f.values['protection.macs.account_values.extensions.ui.developer_mode_encrypted_hash'] = 'native-account-mode-encrypted';
}

test('native migration orphan authenticators leave the old preference store byte-identical', async t => {
  const f = await fixture(t);
  includeAccountTemplate(f);
  f.template.stores = {Preferences: {values: f.values}};
  await fs.writeFile(f.templatePath, JSON.stringify(f.template));
  const orphanValues = Object.fromEntries(Object.entries(f.values)
    .filter(([key]) => key.startsWith('protection.macs.'))
    .map(([key]) => [key, 'old-orphan-authenticator']));
  const oldStore = mergeStore(f.initial, orphanValues);
  const before = Buffer.from(JSON.stringify(oldStore, null, 2) + '\n');
  await fs.writeFile(f.store, before);
  const plan = await inspectProfile(f);
  assert.deepEqual(plan.blockers, []);
  const result = await installTemplate(f);
  assert.equal(result.status, 'installed');
  assert.deepEqual(await fs.readFile(f.store), before);
  const preferences = JSON.parse(await fs.readFile(path.join(f.profilePath, 'Preferences'), 'utf8'));
  assert.deepEqual(preferences, mergeStore({unrelated: true}, f.values));
  const receipt = JSON.parse(await fs.readFile(result.receiptPath, 'utf8'));
  assert.deepEqual(receipt.changes.map(change => change.store), ['Preferences']);
});

test('existing protected values in another store remain conflicts, even when falsy or empty', async t => {
  for (const valuePath of ['extensions.settings.' + ID, 'extensions.ui.developer_mode', 'account_values.extensions.ui.developer_mode']) {
    for (const value of [false, null, {}]) {
      for (const withAuthenticators of [false, true]) {
        await t.test(valuePath + ' = ' + JSON.stringify(value) + ', auth=' + withAuthenticators, async child => {
          const f = await fixture(child);
          includeAccountTemplate(f);
          await fs.writeFile(f.templatePath, JSON.stringify(f.template));
          const values = {[valuePath]: value};
          if (withAuthenticators) {
            const keys = valuePath.startsWith('extensions.settings.')
              ? ['protection.macs.extensions.settings.' + ID, 'protection.macs.extensions.settings_encrypted_hash.' + ID]
              : ['protection.macs.' + valuePath, 'protection.macs.' + valuePath + '_encrypted_hash'];
            for (const key of keys) values[key] = 'existing-native-authenticator';
          }
          const otherStore = path.join(f.profilePath, 'Preferences');
          const before = Buffer.from(JSON.stringify(mergeStore({foreign: 'keep'}, values), null, 2) + '\n');
          await fs.writeFile(otherStore, before);
          const secureBefore = await fs.readFile(f.store);
          const plan = await inspectProfile(f);
          assert.ok(plan.blockers.some(item => item.code === 'PREF_STORE_CONFLICT' && item.message.endsWith(valuePath)));
          await assert.rejects(installTemplate(f), /Preference exists in a different native store/);
          assert.deepEqual(await fs.readFile(otherStore), before);
          assert.deepEqual(await fs.readFile(f.store), secureBefore);
        });
      }
    }
  }
});

test('a template feeds only the directory kind that shares its authenticators', () => {
  for (const [label, input, expected] of [
    ['temporary directory, any Chrome', {defaultDataDir: false, browserMajor: 159}, true],
    ['default directory, Chrome 158', {defaultDataDir: true, browserMajor: 158}, true],
    ['default directory, Chrome 159', {defaultDataDir: true, browserMajor: 159}, false],
    ['default directory, a later Chrome', {defaultDataDir: true, browserMajor: 200}, false],
    ['unknown directory', {defaultDataDir: undefined, browserMajor: 159}, true],
    ['unknown Chrome version', {defaultDataDir: true, browserMajor: NaN}, false],
  ]) assert.equal(templateAppliesTo(input), expected, label);
  assert.equal(FOREIGN_AUTHENTICATORS_SINCE, 159);
});

// The fixture stands in for the macOS default user-data directory; the decision itself
// is covered by the templateAppliesTo table on every platform.
test('the default user-data directory refuses a foreign template on Chrome 159 and takes it unchanged on Chrome 158',
  { skip: process.platform === 'darwin' ? false : 'uses the macOS default user-data directory' }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'native-profile-default-dir-')));
  const home = process.env.HOME;
  // defaultDataDirs() is derived from the home directory, so the fixture home stands in for it.
  process.env.HOME = root;
  t.after(async () => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; await fs.rm(root, {recursive: true, force: true}); });
  const f = await fixture(t);
  const profile = path.join(root, 'Library', 'Application Support', 'Google', 'Chrome', 'Default');
  await fs.mkdir(profile, {recursive: true, mode: 0o700});
  await fs.copyFile(f.store, path.join(profile, 'Secure Preferences'));
  const options = {templatePath: f.templatePath, profilePath: profile, receiptPath: path.join(root, 'receipt.json')};
  const before = await fs.readFile(path.join(profile, 'Secure Preferences'));
  // The fixture executable reports the Chrome version the template is bound to.
  const bindBrowser = async version => {
    await fs.writeFile(f.template.browser.executable, "#!/bin/sh\nprintf '%s\\n' 'Chrome " + version + "'\n", {mode: 0o700});
    f.template.browser.version = version;
    f.template.browser.executableSha256 = hash(await fs.readFile(f.template.browser.executable));
    await fs.writeFile(f.templatePath, JSON.stringify(f.template));
  };
  for (const [version, applies] of [['157.0.8103.51', true], ['158.0.8127.38', true], ['159.0.8154.58', false], ['160.0.8000.1', false]]) {
    await bindBrowser(version);
    const plan = await inspectProfile(options);
    assert.equal(plan.defaultDataDir, true, version);
    assert.equal(plan.blockers.some(item => item.code === 'NATIVE_TEMPLATE_FOREIGN_AUTHENTICATORS'), !applies, version);
    if (applies) continue;
    await assert.rejects(installTemplate(options), new RegExp('Chrome ' + version.split('.')[0] + ' binds the encrypted authenticators'));
    assert.deepEqual(await fs.readFile(path.join(profile, 'Secure Preferences')), before, 'a refusal writes nothing');
    await assert.rejects(fs.access(options.receiptPath), 'a refusal leaves no receipt');
  }
  await bindBrowser('158.0.8127.38');
  assert.equal((await installTemplate(options)).status, 'installed');
  const after = JSON.parse(await fs.readFile(path.join(profile, 'Secure Preferences'), 'utf8'));
  assert.deepEqual(after, mergeStore(f.initial, f.values), 'before Chrome 159 every authenticator still travels');
});
