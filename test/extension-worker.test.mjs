import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runExtensionWorker, verifyProfileBinding, readNativeExtensions } from '../scripts/extension-worker.mjs';
import { collectNativeStores } from '../scripts/create-native-profile-template.mjs';
import { validateTemplate, FORMAT } from '../scripts/install-native-profile-template.mjs';

const workerScript = fileURLToPath(new URL('../scripts/extension-worker.mjs', import.meta.url));
const id = 'abcdefghijklmnopabcdefghijklmnop';

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-worker-contract-')));
  const userDataDir = path.join(root, 'browser');
  await fs.mkdir(path.join(userDataDir, 'Default'), { recursive: true });
  await fs.writeFile(path.join(userDataDir, 'Default', 'Preferences'), '{}');
  await fs.writeFile(path.join(userDataDir, 'Local State'), JSON.stringify({ profile: { last_active_profiles: ['Default'], last_used: 'Default' } }));
  const executable = path.join(root, 'version-browser');
  await fs.writeFile(executable, '#!/bin/sh\nprintf "Google Chrome 157.0.0.0\\n"\n', { mode: 0o700 });
  const profile = { id: 'contract-profile', expectedHost: os.hostname(), expectedUid: os.userInfo().uid,
    browser: 'chrome', executable, userDataDir, directory: 'Default' };
  return { root, profile, request: { version: 1, profile, stateDir: path.join(root, 'state') } };
}

test('physical host, UID and profile ownership bindings precede source acquisition', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const probe = await runExtensionWorker({ ...f.request, action: 'probe', profile: { ...f.profile, expectedHost: undefined, expectedUid: undefined } });
  assert.equal(probe.ok, true, JSON.stringify(probe));
  assert.equal(probe.result.expectedHost, os.hostname());
  assert.equal(probe.result.expectedUid, os.userInfo().uid);
  for (const [patch, code] of [[{ expectedHost: 'some-other-physical-host' }, 'HOST_MISMATCH'],
    [{ expectedUid: os.userInfo().uid + 1 }, 'UID_MISMATCH'], [{ expectedHost: undefined }, 'PROFILE_IDENTITY_REQUIRED'],
    [{ directory: '../elsewhere' }, 'PROFILE_OUTSIDE_ROOT']]) {
    const result = await runExtensionWorker({ ...f.request, profile: { ...f.profile, ...patch }, action: 'install', requestId: 'binding', source: '/missing' });
    assert.equal(result.error.code, code, JSON.stringify(result));
  }
  const outside = path.join(f.root, 'outside'); await fs.mkdir(outside);
  await fs.symlink(outside, path.join(f.profile.userDataDir, 'Alias'));
  const escaped = await runExtensionWorker({ ...f.request, profile: { ...f.profile, directory: 'Alias' }, action: 'probe' });
  assert.equal(escaped.error.code, 'PROFILE_SYMLINK_OUTSIDE_ROOT');
  await assert.rejects(fs.stat(f.request.stateDir), { code: 'ENOENT' });
});

test('Linux Chrome launcher wrappers bind their verified native executable', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const launcher = path.join(f.root, 'google-chrome'), native = path.join(f.root, 'chrome');
  const code = '#!/bin/sh\nprintf "Google Chrome 157.0.0.0\\n"\n';
  await fs.writeFile(launcher, code, { mode: 0o700 }); await fs.writeFile(native, code, { mode: 0o700 });
  const result = await runExtensionWorker({ ...f.request, action: 'probe', profile: { ...f.profile, executable: launcher } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.result.profile.executable, native); assert.equal(result.result.profile.requestedExecutable, launcher);
  await fs.writeFile(native, '#!/bin/sh\nprintf "Google Chrome 158.0.0.0\\n"\n');
  const changed = await runExtensionWorker({ ...f.request, action: 'probe', profile: { ...f.profile, executable: launcher } });
  assert.equal(changed.error.code, 'BROWSER_WRAPPER_MISMATCH');
});

test('native inventory includes existing extensions and retains disabled/normal metadata', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  await fs.writeFile(path.join(f.profile.userDataDir, 'Default', 'Preferences'), JSON.stringify({ extensions: { settings: {
    [id]: { location: 1, creation_flags: 0, path: id + '/1.2.3_0', manifest: { name: 'Installed elsewhere', version: '1.2.3' }, disable_reasons: [1], from_webstore: true },
  } } }));
  const binding = await verifyProfileBinding(f.profile);
  const [entry] = await readNativeExtensions(binding);
  assert.equal(entry.extensionId, id); assert.equal(entry.enabled, false); assert.equal(entry.installType, 'normal');
  assert.equal(entry.fromWebStore, true); assert.equal(entry.persistent, true);
  assert.equal(entry.path, path.join(f.profile.userDataDir, 'Default', 'Extensions', id, '1.2.3_0'));
});

test('failed requests are durable and idempotent, while changed arguments cannot reuse an id', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const input = { ...f.request, action: 'install', requestId: 'never-replay-blindly', source: path.join(f.root, 'missing-source') };
  const first = await runExtensionWorker(input); assert.equal(first.ok, false);
  const second = await runExtensionWorker(input); assert.equal(second.error.code, first.error.code);
  assert.equal(second.error.details.idempotentReplay, true);
  const status = await runExtensionWorker({ ...f.request, action: 'status', requestId: input.requestId });
  assert.equal(status.ok, true); assert.equal(status.result.status, 'failed');
  assert.equal(status.result.error.code, first.error.code);
  const changed = await runExtensionWorker({ ...input, source: path.join(f.root, 'different-source') });
  assert.equal(changed.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await fs.stat(status.result.journalPath)).mode & 0o777, 0o600);
  assert.equal(await fs.readFile(path.join(f.profile.userDataDir, 'Default', 'Preferences'), 'utf8'), '{}');
});

test('a lost executor becomes unknown and the same request never starts again', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const input = { ...f.request, action: 'install', requestId: 'lost-executor', source: path.join(f.root, 'absent') };
  await runExtensionWorker(input);
  const initial = await runExtensionWorker({ ...f.request, action: 'status', requestId: input.requestId });
  const journal = JSON.parse(await fs.readFile(initial.result.journalPath, 'utf8'));
  journal.status = 'running'; journal.phase = 'installing'; journal.owner.fingerprint = '0'.repeat(64);
  delete journal.error; delete journal.finishedAt;
  await fs.writeFile(initial.result.journalPath, JSON.stringify(journal));
  const observed = await runExtensionWorker({ ...f.request, action: 'status', requestId: input.requestId });
  assert.equal(observed.result.status, 'unknown'); assert.equal(observed.result.phase, 'installing');
  const retry = await runExtensionWorker(input);
  assert.equal(retry.error.code, 'OPERATION_OUTCOME_UNKNOWN');
  assert.equal(await fs.readFile(path.join(f.profile.userDataDir, 'Default', 'Preferences'), 'utf8'), '{}');
});

test('an explicit disabled template must match the genuine native disabled record', () => {
  const extension = { id, path: '/installed-extension', version: '1.0.0', enabled: false, manifestSha256: 'a'.repeat(64) };
  const record = { location: 4, creation_flags: 38, path: extension.path, disable_reasons: [1] };
  const documents = { Preferences: { extensions: { settings: { [id]: record }, ui: { developer_mode: true } } } };
  const stores = collectNativeStores(documents, extension, 'linux');
  assert.deepEqual(stores.Preferences.values['extensions.settings.' + id], record);
  assert.throws(() => collectNativeStores(documents, { ...extension, enabled: true }, 'linux'), /disabled/);
  const template = { format: FORMAT, extension, stores, browser: { family: 'chrome', version: '157.0.0.0',
    executable: '/browser', executableSha256: 'b'.repeat(64), platform: 'linux' }, machine: { identitySha256: 'c'.repeat(64), hostnameHash: 'd'.repeat(64) } };
  assert.equal(validateTemplate(template), template);
  assert.throws(() => validateTemplate({ ...template, extension: { ...extension, enabled: true } }), /enabled\/disabled/);
  assert.throws(() => validateTemplate({ ...template, extension: { ...extension, enabled: undefined } }), /enabled\/disabled/);
  assert.throws(() => validateTemplate({ ...template, extension: { ...extension, enabled: 'false' } }), /boolean/);
});

test('CLI accepts one JSON request and emits exactly one JSON response', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerScript], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
    child.once('error', reject); child.once('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify({ ...f.request, action: 'probe' }));
  });
  assert.equal(result.code, 0); assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.equal(JSON.parse(result.stdout).result.profile.id, f.profile.id);
});

async function connectBrowser(root) {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    try {
      const [port, address] = (await fs.readFile(path.join(root, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
      const socket = new WebSocket('ws://127.0.0.1:' + port + address);
      await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
      let next = 0; const pending = new Map();
      socket.addEventListener('message', event => {
        const message = JSON.parse(event.data); const item = pending.get(message.id); if (!item) return;
        pending.delete(message.id); clearTimeout(item.timer);
        if (message.error) item.reject(new Error(JSON.stringify(message.error))); else item.resolve(message.result);
      });
      return { socket, call(method, params = {}, sessionId) {
        const id = ++next;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 10_000);
          pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        });
      } };
    } catch { await delay(100); }
  }
  throw new Error('Owned test browser did not become ready.');
}

async function closeBrowser(root) {
  const cdp = await connectBrowser(root);
  const lock = await fs.readlink(path.join(root, 'SingletonLock'));
  const pid = Number(lock.split('-').at(-1));
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
  await cdp.call('Browser.close').catch(() => {}); cdp.socket.close();
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    // Chrome removes SingletonLock before its final preference/session flush.
    // Keep the known owned main PID until it actually exits before deleting files.
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await delay(100);
  }
  throw new Error('Owned test browser did not close.');
}

async function extensionPage(cdp) {
  const { targetId } = await cdp.call('Target.createTarget', { url: 'chrome://extensions/' });
  const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
  await cdp.call('Runtime.enable', {}, sessionId);
  for (let count = 0; count < 50; count++) {
    const value = await evaluate(cdp, sessionId, "typeof globalThis.chrome?.management?.setEnabled === 'function'");
    if (value) return sessionId;
    await delay(100);
  }
  throw new Error('Owned native extensions page did not become ready.');
}

async function evaluate(cdp, sessionId, expression) {
  const value = await cdp.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  assert.equal(value.exceptionDetails, undefined, JSON.stringify(value.exceptionDetails)); return value.result?.value;
}

async function workerSession(cdp, extensionId) {
  const { targetId } = await cdp.call('Target.createTarget', { url: 'chrome-extension://' + extensionId + '/check.html' });
  const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
  await cdp.call('Runtime.enable', {}, sessionId);
  for (let ready = 0; ready < 70; ready++) {
    if (await evaluate(cdp, sessionId, "typeof globalThis.chrome?.storage?.local?.get === 'function'")) return sessionId;
    await delay(100);
  }
  throw new Error('Owned extension storage context did not start.');
}

async function initializeOwnedBrowser(profile) {
  const args = ['--user-data-dir=' + profile.userDataDir, ...profile.launchArgs, 'about:blank'];
  let child;
  if (process.platform === 'darwin' && profile.executable.includes('.app/Contents/MacOS/')) {
    const app = profile.executable.slice(0, profile.executable.indexOf('.app/Contents/MacOS/') + 4);
    child = spawn('/usr/bin/open', ['-na', app, '--args', ...args], { stdio: 'ignore' });
  } else child = spawn(profile.executable, args, { stdio: 'ignore' });
  child.on('error', error => { throw error; });
  const cdp = await connectBrowser(profile.userDataDir);
  await extensionPage(cdp); cdp.socket.close();
  await closeBrowser(profile.userDataDir);
}

test('real isolated browser install, disabled update, storage preservation, reload and uninstall', {
  skip: !process.env.BEZBROWSER_WORKER_BROWSER, timeout: 240_000,
}, async t => {
  const f = await fixture(); let running = false;
  t.after(async () => { if (running) await closeBrowser(f.profile.userDataDir).catch(() => {}); await fs.rm(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  f.profile.executable = process.env.BEZBROWSER_WORKER_BROWSER;
  f.profile.launchArgs = ['--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'];
  running = true; await initializeOwnedBrowser(f.profile); running = false;
  const extensionPath = path.join(f.root, 'permanent extension'); await fs.mkdir(extensionPath);
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const manifest = { manifest_version: 3, name: 'Native worker lifecycle contract', version: '1.0.0',
    key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), permissions: ['storage'], background: { service_worker: 'worker.js' } };
  await fs.writeFile(path.join(extensionPath, 'manifest.json'), JSON.stringify(manifest));
  await fs.writeFile(path.join(extensionPath, 'check.html'), '<!doctype html><title>Owned storage contract</title>');
  await fs.writeFile(path.join(extensionPath, 'worker.js'), "chrome.storage.local.get('marker').then(value => { if (!value.marker) chrome.storage.local.set({marker:'survives-update-and-reload'}); });\n");
  const installed = await runExtensionWorker({ ...f.request, action: 'install', requestId: 'install-v1', source: extensionPath });
  assert.equal(installed.ok, true, JSON.stringify(installed)); running = true;
  assert.equal(installed.result.version, '1.0.0'); assert.equal(installed.result.enabled, true); assert.equal(installed.result.persistent, true);
  assert.equal(installed.result.persistenceEvidence.creationFlags, 38);
  const extensionId = installed.result.extensionId;
  let cdp = await connectBrowser(f.profile.userDataDir);
  let service = await workerSession(cdp, extensionId);
  await evaluate(cdp, service, "chrome.storage.local.set({marker:'survives-update-and-reload'})");
  assert.equal((await evaluate(cdp, service, "chrome.storage.local.get('marker')")).marker, 'survives-update-and-reload');
  let nativePage = await extensionPage(cdp);
  await evaluate(cdp, nativePage, 'chrome.management.setEnabled(' + JSON.stringify(extensionId) + ',false)');
  cdp.socket.close(); await closeBrowser(f.profile.userDataDir); running = false;
  manifest.version = '2.0.0'; await fs.writeFile(path.join(extensionPath, 'manifest.json'), JSON.stringify(manifest));
  const updated = await runExtensionWorker({ ...f.request, action: 'update', requestId: 'update-v2-disabled', extensionId });
  assert.equal(updated.ok, true, JSON.stringify(updated)); running = true;
  assert.equal(updated.result.extensionId, extensionId); assert.equal(updated.result.version, '2.0.0'); assert.equal(updated.result.enabled, false);
  cdp = await connectBrowser(f.profile.userDataDir);
  const live = (await cdp.call('Extensions.getExtensions')).extensions.find(value => value.id === extensionId);
  assert.equal(live.enabled, false); assert.equal(live.version, '2.0.0');
  nativePage = await extensionPage(cdp);
  await evaluate(cdp, nativePage, 'chrome.management.setEnabled(' + JSON.stringify(extensionId) + ',true)');
  service = await workerSession(cdp, extensionId);
  assert.equal((await evaluate(cdp, service, "chrome.storage.local.get('marker')")).marker, 'survives-update-and-reload');
  cdp.socket.close();
  const reloaded = await runExtensionWorker({ ...f.request, action: 'reload', requestId: 'reload-v2', extensionId });
  assert.equal(reloaded.ok, true, JSON.stringify(reloaded));
  assert.equal(reloaded.result.reloadScope, 'browser'); assert.equal(reloaded.result.extensionId, extensionId);
  assert.equal(reloaded.result.enabled, true); assert.equal(reloaded.result.installType, 'development');
  cdp = await connectBrowser(f.profile.userDataDir); service = await workerSession(cdp, extensionId);
  assert.equal((await evaluate(cdp, service, "chrome.storage.local.get('marker')")).marker, 'survives-update-and-reload');
  cdp.socket.close();
  const before = reloaded.result.persistenceEvidence.browserPids;
  const replay = await runExtensionWorker({ ...f.request, action: 'reload', requestId: 'reload-v2', extensionId });
  assert.equal(replay.ok, true); assert.equal(replay.result.idempotentReplay, true);
  assert.deepEqual(replay.result.persistenceEvidence.browserPids, before);
  const completed = await runExtensionWorker({ ...f.request, action: 'status', requestId: 'reload-v2' });
  assert.equal(completed.result.status, 'completed'); assert.equal(completed.result.result.extensionId, extensionId);
  const removed = await runExtensionWorker({ ...f.request, action: 'uninstall', requestId: 'uninstall-v2', extensionId });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(removed.result.installed, false); assert.equal(removed.result.enabled, false);
  assert.equal(removed.result.uninstallScope, 'profile');
  cdp = await connectBrowser(f.profile.userDataDir);
  assert.equal((await cdp.call('Extensions.getExtensions')).extensions.some(value => value.id === extensionId), false);
  cdp.socket.close();
  const removedAgain = await runExtensionWorker({ ...f.request, action: 'uninstall', requestId: 'uninstall-v2', extensionId });
  assert.equal(removedAgain.ok, true); assert.equal(removedAgain.result.idempotentReplay, true);
  assert.deepEqual(removedAgain.result.persistenceEvidence.browserPids, removed.result.persistenceEvidence.browserPids);
});


function storedZip(files) {
  const local = [], directory = []; let offset = 0;
  for (const [filename, text] of Object.entries(files)) {
    const name = Buffer.from(filename), data = Buffer.from(text); let crc = 0xffffffff;
    for (const byte of data) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
    crc = (crc ^ 0xffffffff) >>> 0;
    const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x314, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE((0o100644 << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    local.push(header, name, data); directory.push(central, name); offset += header.length + name.length + data.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, central, end]);
}

test('real unsigned ZIP update retains its physical path, extension id and data', {
  skip: !process.env.BEZBROWSER_WORKER_BROWSER, timeout: 240_000,
}, async t => {
  const f = await fixture(); let running = false;
  t.after(async () => { if (running) await closeBrowser(f.profile.userDataDir).catch(() => {}); await fs.rm(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  f.profile.executable = process.env.BEZBROWSER_WORKER_BROWSER;
  f.profile.launchArgs = ['--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'];
  running = true; await initializeOwnedBrowser(f.profile); running = false;
  const archive = path.join(f.root, 'unsigned.zip');
  const manifest = { manifest_version: 3, name: 'Unsigned ZIP stable path contract', version: '1.0.0', permissions: ['storage'] };
  const pack = () => storedZip({ 'manifest.json': JSON.stringify(manifest), 'check.html': '<!doctype html><title>Owned ZIP storage contract</title>' });
  await fs.writeFile(archive, pack());
  const installed = await runExtensionWorker({ ...f.request, action: 'install', requestId: 'zip-install', source: archive });
  assert.equal(installed.ok, true, JSON.stringify(installed)); running = true;
  assert.equal(installed.result.package.identity.pathBound, true);
  const extensionId = installed.result.extensionId, installedPath = installed.result.path;
  let cdp = await connectBrowser(f.profile.userDataDir);
  let session = await workerSession(cdp, extensionId);
  await evaluate(cdp, session, "chrome.storage.local.set({zipMarker:'same-id-same-storage'})");
  cdp.socket.close();
  manifest.version = '2.0.0'; await fs.writeFile(archive, pack());
  const updated = await runExtensionWorker({ ...f.request, action: 'update', requestId: 'zip-update', extensionId });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(updated.result.version, '2.0.0'); assert.equal(updated.result.extensionId, extensionId);
  assert.equal(updated.result.path, installedPath); assert.equal(updated.result.persistent, true);
  const receipt = JSON.parse(await fs.readFile(updated.result.journalPath, 'utf8'));
  assert.equal(receipt.packagePromotion.status, 'promoted');
  assert.equal(JSON.parse(await fs.readFile(path.join(receipt.packagePromotion.backup, 'manifest.json'), 'utf8')).version, '1.0.0');
  assert.equal(JSON.parse(await fs.readFile(path.join(installedPath, 'manifest.json'), 'utf8')).version, '2.0.0');
  cdp = await connectBrowser(f.profile.userDataDir); session = await workerSession(cdp, extensionId);
  assert.equal((await evaluate(cdp, session, "chrome.storage.local.get('zipMarker')")).zipMarker, 'same-id-same-storage');
  const live = (await cdp.call('Extensions.getExtensions')).extensions.find(value => value.id === extensionId);
  assert.equal(live.version, '2.0.0'); assert.equal(live.path, installedPath); cdp.socket.close();
});

test('real Mac GUI worker finishes after caller loss and status removes its transient job', {
  skip: process.platform !== 'darwin' || !process.env.BEZBROWSER_WORKER_BROWSER, timeout: 120_000,
}, async t => {
  const f = await fixture(); let complete = false;
  t.after(async () => {
    if (!complete) { t.diagnostic('Retained owned interruption fixture: ' + f.root); return; }
    await closeBrowser(f.profile.userDataDir);
    await fs.rm(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  f.profile.executable = process.env.BEZBROWSER_WORKER_BROWSER;
  f.profile.launchArgs = ['--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'];
  await initializeOwnedBrowser(f.profile);
  const app = f.profile.executable.slice(0, f.profile.executable.indexOf('.app/Contents/MacOS/') + 4);
  f.profile.lifecycle = { mode: 'supervised', stop: { command: '/bin/sleep', args: ['2'] },
    start: { command: '/usr/bin/open', args: ['-na', app, '--args', '--user-data-dir=' + f.profile.userDataDir,
      '--profile-directory=Default', ...f.profile.launchArgs] } };
  const extension = path.join(f.root, 'interruption extension'); await fs.mkdir(extension);
  await fs.writeFile(path.join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'GUI caller-loss contract', version: '1.0.0' }));
  const input = { ...f.request, action: 'install', requestId: 'survive-caller-loss', source: extension };
  const caller = spawn(process.execPath, [workerScript], { stdio: ['pipe', 'ignore', 'ignore'] });
  const callerExit = new Promise((resolve, reject) => { caller.once('error', reject); caller.once('close', (code, signal) => resolve({ code, signal })); });
  caller.stdin.end(JSON.stringify(input));
  let operation, guiPath, gui;
  const acceptedDeadline = Date.now() + 30_000;
  while (Date.now() < acceptedDeadline) {
    try {
      const profiles = await fs.readdir(path.join(f.request.stateDir, 'profiles'));
      const operations = path.join(f.request.stateDir, 'profiles', profiles[0], 'operations');
      const ids = await fs.readdir(operations);
      operation = JSON.parse(await fs.readFile(path.join(operations, ids[0], 'receipt.json'), 'utf8'));
      const jobs = await fs.readdir(path.join(f.request.stateDir, 'gui-executions'));
      guiPath = path.join(f.request.stateDir, 'gui-executions', jobs[0], 'receipt.json');
      gui = JSON.parse(await fs.readFile(guiPath, 'utf8'));
      if (operation.phase === 'closing-browser' && operation.command?.status === 'running') break;
    } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    await delay(50);
  }
  assert.equal(operation?.phase, 'closing-browser');
  assert.equal(operation.command?.status, 'running');
  assert.notEqual(operation.owner.pid, caller.pid);
  caller.kill('SIGKILL');
  assert.equal((await callerExit).signal, 'SIGKILL');
  let recovered;
  const completionDeadline = Date.now() + 45_000;
  while (Date.now() < completionDeadline) {
    recovered = await runExtensionWorker({ ...f.request, action: 'status', requestId: input.requestId });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    if (['completed', 'failed', 'unknown'].includes(recovered.result.status)) break;
    await delay(150);
  }
  assert.equal(recovered.result.status, 'completed', JSON.stringify(recovered));
  const live = await connectBrowser(f.profile.userDataDir);
  assert.equal((await live.call('Extensions.getExtensions')).extensions.some(value => value.id === recovered.result.result.extensionId && value.enabled), true);
  live.socket.close();
  gui = JSON.parse(await fs.readFile(guiPath, 'utf8'));
  assert.equal(gui.status, 'completed'); assert.equal(typeof gui.cleanedAt, 'string');
  await assert.rejects(fs.stat(path.join(path.dirname(guiPath), 'request.json')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(path.dirname(guiPath), 'job.plist')), { code: 'ENOENT' });
  complete = true;
});
