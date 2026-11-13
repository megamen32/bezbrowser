import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nativeTemplatePaths, collectNativeStores, machineBinding, parseBrowserVersion } from '../scripts/create-native-profile-template.mjs';

const id = 'abcdefghijklmnopabcdefghijklmnop';
const extension = { id, path: '/owned final extension', version: '1.2.3' };
const allowed = nativeTemplatePaths(id);
function nativeDocument({ flags = 38, encrypted = true } = {}) {
  return {
    extensions: { settings: { [id]: { creation_flags: flags, location: 4, path: extension.path, disable_reasons: [] },
      unrelated: { untouched: true } }, ui: { developer_mode: true } },
    protection: { super_mac: 'aggregate-must-not-move', macs: { extensions: {
      settings: { [id]: 'native-extension-mac', unrelated: 'not-exported' },
      ...(encrypted ? { settings_encrypted_hash: { [id]: 'native-extension-encrypted-hash' } } : {}),
      ui: { developer_mode: 'native-mode-mac',
        ...(encrypted ? { developer_mode_encrypted_hash: 'native-mode-encrypted-hash' } : {}) },
    } } },
    account_values: { extensions: { ui: { developer_mode: false } } },
  };
}

test('template keeps only six exact native paths in the original preference store', () => {
  const document = nativeDocument();
  const result = collectNativeStores({ 'Secure Preferences': document, Preferences: { unrelated: true } }, extension, 'darwin');
  assert.deepEqual(Object.keys(result), ['Secure Preferences']);
  assert.deepEqual(Object.keys(result['Secure Preferences'].values), allowed);
  assert.deepEqual(result['Secure Preferences'].values[allowed[0]], document.extensions.settings[id]);
  assert.equal(result['Secure Preferences'].values[allowed[1]], 'native-extension-mac');
  assert.equal(JSON.stringify(result).includes('aggregate-must-not-move'), false);
  assert.equal(JSON.stringify(result).includes('unrelated'), false);
  result['Secure Preferences'].values[allowed[0]].path = 'changed copy';
  assert.equal(document.extensions.settings[id].path, extension.path);
});

test('native record export rejects temporary flags, disabled state and changed final path', () => {
  assert.throws(() => collectNativeStores({ Preferences: nativeDocument({ flags: 32806 }) }, extension), /temporary CDP/);
  const disabled = nativeDocument(); disabled.extensions.settings[id].disable_reasons = [16777216];
  assert.throws(() => collectNativeStores({ Preferences: disabled }, extension), /disabled/);
  assert.throws(() => collectNativeStores({ Preferences: nativeDocument() }, { ...extension, path: '/different' }), /path or location/);
  const mode = nativeDocument(); mode.extensions.ui.developer_mode = false;
  assert.throws(() => collectNativeStores({ Preferences: mode }, extension), /developer mode is not true/);
});

test('macOS authenticators stay mandatory while Linux exports exactly the available native values', () => {
  const document = nativeDocument({ encrypted: false });
  assert.throws(() => collectNativeStores({ Preferences: document }, extension, 'darwin'), /authenticators are missing/);
  const linux = collectNativeStores({ Preferences: document }, extension, 'linux');
  assert.equal(Object.keys(linux.Preferences.values).length, 4);
  const unsigned = nativeDocument(); delete unsigned.protection;
  assert.equal(Object.keys(collectNativeStores({ Preferences: unsigned }, extension, 'linux').Preferences.values).length, 2);
  assert.throws(() => collectNativeStores({ Preferences: nativeDocument(), 'Secure Preferences': nativeDocument() }, extension), /exactly one/);
});

test('binding uses the agreed machine tuple and native advertised browser version', () => {
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  assert.deepEqual(machineBinding(), {
    identitySha256: hash(JSON.stringify({ platform: process.platform, architecture: process.arch,
      hostname: os.hostname(), uid: os.userInfo().uid, home: os.homedir() })),
    hostnameHash: hash(os.hostname()),
  });
  assert.equal(parseBrowserVersion('Google Chrome for Testing 154.0.8037.92'), '154.0.8037.92');
  assert.equal(parseBrowserVersion('Brave Browser 1.85.112 Chromium: 154.0.8037.92'), '1.85.112');
  assert.throws(() => nativeTemplatePaths('__proto__'), /Invalid native extension id/);
});

test('actual browser makes a persistent native template and closes its isolated process', {
  skip: !process.env.BEZBROWSER_TEMPLATE_BROWSER, timeout: 90_000,
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-factory-contract-'));
  const extensionPath = path.join(root, 'final unpacked extension');
  await fs.mkdir(extensionPath, { mode: 0o700 });
  await fs.writeFile(path.join(extensionPath, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Native factory contract', version: '1.0.0',
    permissions: ['storage'], background: { service_worker: 'worker.js' },
  }));
  await fs.writeFile(path.join(extensionPath, 'worker.js'), 'chrome.storage.local.set({nativeFactoryStarted:true});\n');
  const output = path.join(root, 'template.json');
  const script = fileURLToPath(new URL('../scripts/create-native-profile-template.mjs', import.meta.url));
  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, '--browser-executable', process.env.BEZBROWSER_TEMPLATE_BROWSER,
        '--extension', extensionPath, '--output', output, '--work-dir', root], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', value => { stdout += value; });
      child.stderr.on('data', value => { stderr += value; });
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    });
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    const template = JSON.parse(await fs.readFile(output, 'utf8'));
    assert.equal((await fs.stat(output)).mode & 0o777, 0o600);
    assert.equal(template.format, 'bezbrowser.native-profile-template.v1');
    assert.match(template.extension.id, /^[a-p]{32}$/);
    assert.equal(template.extension.path, extensionPath);
    assert.equal(template.provenance.browserExit.exitCode, 0);
    assert.equal(template.provenance.browserExit.signal, null);
    assert.equal(template.provenance.policyCheck.canLoadUnpacked, true);
    assert.equal(template.provenance.temporaryProfileRemoved, true);
    assert.equal(summary.extensionId, template.extension.id);
    await assert.rejects(fs.stat(template.sourceUserDataDir), { code: 'ENOENT' });
    assert.throws(() => process.kill(template.provenance.browserExit.pid, 0), { code: 'ESRCH' });
    const fields = nativeTemplatePaths(template.extension.id);
    const store = Object.values(template.stores).find(value => value.values[fields[0]]);
    assert.equal(store.values[fields[0]].creation_flags, 38);
    assert.equal(store.values[fields[3]], true);
    assert.equal(result.stdout.includes('protection.macs'), false);
    assert.equal(result.stdout.includes(store.values[fields[1]] || 'NONEXISTENT_AUTH_VALUE'), false);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
