import { FIRST_EXTENSION_ID, bridgeExtensionId } from '../src/own-extension.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { runExtensionWorker, verifyProfileBinding, readNativeExtensions, proveFileScope } from '../scripts/extension-worker.mjs';
import { collectNativeStores } from '../scripts/create-native-profile-template.mjs';
import { validateTemplate, FORMAT } from '../scripts/install-native-profile-template.mjs';

import { promoteExtensionFiles } from '../scripts/lib/extension-file-update.mjs';
import { prepareExtensionSource, extensionIdFromKey, extensionIdFromPath } from '../src/extension-sources.mjs';
import bridgeManifest from '../extension/manifest.json' with { type: 'json' };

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
    [id]: { location: 1, creation_flags: 0, path: id + '/1.2.3_0', manifest: { name: 'Installed elsewhere', version: '1.2.3' }, disable_reasons: [1], from_webstore: true,
      service_worker_registration_info: { version: '1.2.0' } },
  } } }));
  const binding = await verifyProfileBinding(f.profile);
  const [entry] = await readNativeExtensions(binding);
  assert.equal(entry.extensionId, id); assert.equal(entry.enabled, false); assert.equal(entry.installType, 'normal');
  assert.equal(entry.fromWebStore, true); assert.equal(entry.persistent, true); assert.equal(entry.version, '1.2.3'); assert.equal(entry.loadedVersion, '1.2.0');
  assert.equal(entry.path, path.join(f.profile.userDataDir, 'Default', 'Extensions', id, '1.2.3_0'));
});

test('a record Chrome leaves without an extension does not count as installed', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const other = 'b'.repeat(32), real = 'c'.repeat(32), directory = path.join(f.root, 'real');
  await fs.mkdir(directory); await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ name: 'Real', version: '1.0', manifest_version: 3 }));
  const profilePath = path.join(f.profile.userDataDir, 'Default');
  await fs.writeFile(path.join(profilePath, 'Preferences'), JSON.stringify({ extensions: { settings: { [real]: {} } } }));
  await fs.writeFile(path.join(profilePath, 'Secure Preferences'), JSON.stringify({ extensions: { settings: {
    [id]: {}, [other]: { disable_reasons: [], lastpingday: '13443004800146641' }, [real]: { path: directory, location: 4, creation_flags: 1 },
  } } }));
  const entries = await readNativeExtensions(await verifyProfileBinding(f.profile));
  assert.deepEqual(entries.map(entry => entry.extensionId), [real]);
  assert.equal(entries[0].version, '1.0');
});

test('bootstrap from a package without connection settings names what is missing and writes nothing', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const directory = path.join(f.root, 'public-package');
  await fs.mkdir(directory); await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ name: 'Own', version: '1.0', manifest_version: 3 }));
  await fs.writeFile(path.join(f.profile.userDataDir, 'Default', 'Secure Preferences'), JSON.stringify({ extensions: { settings: {
    [id]: { path: directory, location: 4, creation_flags: 1 } } } }));
  const result = await runExtensionWorker({ ...f.request, action: 'bootstrap', requestId: 'public-bootstrap', extensionId: id, source: directory });
  assert.equal(result.error.code, 'INVALID_BOOTSTRAP');
  assert.deepEqual(await fs.readdir(directory), ['manifest.json']);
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

test('macOS install works in the open Chrome unless a restart is explicitly selected', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const previousGuiChild = process.env.BEZBROWSER_WORKER_GUI_CHILD;
  process.env.BEZBROWSER_WORKER_GUI_CHILD = '1';
  t.after(() => {
    if (previousGuiChild === undefined) delete process.env.BEZBROWSER_WORKER_GUI_CHILD;
    else process.env.BEZBROWSER_WORKER_GUI_CHILD = previousGuiChild;
  });
  const input = { ...f.request, action: 'install', browserConnected: true, source: path.join(f.root, 'missing-source') };
  // The open-Chrome path looks for a running Chrome first, so without one it stops in that phase.
  const phase = async extra => {
    const result = await runExtensionWorker({ ...input, ...extra });
    assert.equal(result.ok, false);
    return result.error.details.phase;
  };
  const byDefault = await phase({ requestId: 'default' });
  assert.equal(byDefault, await phase({ requestId: 'explicit-ui', lifecycle: 'ui' }));
  assert.notEqual(byDefault, 'preparing-source');
  assert.equal(await phase({ requestId: 'explicit-restart', lifecycle: 'restart' }), 'preparing-source');
});

test('Linux UI install refuses without a display before any window is opened or the browser is stopped', {
  skip: process.platform !== 'linux',
}, async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const extensionPath = path.join(f.root, 'unpacked'); await fs.mkdir(extensionPath);
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await fs.writeFile(path.join(extensionPath, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Linux UI contract',
    version: '1.0.0', key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    permissions: ['storage'], background: { service_worker: 'worker.js' } }));
  await fs.writeFile(path.join(extensionPath, 'worker.js'), '');
  const display = process.env.DISPLAY; delete process.env.DISPLAY;
  t.after(() => { if (display !== undefined) process.env.DISPLAY = display; });
  const result = await runExtensionWorker({ ...f.request, action: 'install', requestId: 'ui-without-display', source: extensionPath, lifecycle: 'ui' });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'FAST_INSTALL_UNAVAILABLE');
  assert.equal(result.error.message, 'The profile env needs DISPLAY for the X11 extension install.');
  assert.equal(result.error.details.next_action, 'lifecycle:"restart"');
  const status = await runExtensionWorker({ ...f.request, action: 'status', requestId: 'ui-without-display' });
  assert.equal(status.result.status, 'failed');
  assert.equal(status.result.shutdownStarted, undefined);
  assert.equal(status.result.launchAttempted, undefined);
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

test('explicit recovery closes a pre-mutation unknown receipt after the owner has exited', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const input = { ...f.request, action: 'install', requestId: 'recover-stale-failed', source: path.join(f.root, 'absent') };
  await runExtensionWorker(input);
  const initial = await runExtensionWorker({ ...f.request, action: 'status', requestId: input.requestId });
  const journal = JSON.parse(await fs.readFile(initial.result.journalPath, 'utf8'));
  journal.status = 'failed'; journal.phase = 'preparing-source'; journal.owner = { pid: 999999, fingerprint: '0'.repeat(64) };
  journal.error = { code: 'OUTCOME_UNKNOWN', message: 'helper timeout', details: { outcomeUnknown: true, actionMayHaveOccurred: true } };
  await fs.writeFile(initial.result.journalPath, JSON.stringify(journal));
  const recovered = await runExtensionWorker({ ...f.request, action: 'status', requestId: input.requestId, recoverStale: true });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.result.status, 'failed');
  assert.equal(recovered.result.recoveredStale, true);
  assert.equal(recovered.result.error.code, 'PROFILE_OPERATION_RECOVERED');
  assert.equal(recovered.result.error.details.actionMayHaveOccurred, false);
});

test('an unknown install after its mutation boundary cannot be recovered as having no effect', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const input = { ...f.request, action: 'install', requestId: 'unknown-ui-install', source: path.join(f.root, 'absent') };
  await runExtensionWorker(input);
  const initial = await runExtensionWorker({ ...f.request, action: 'status', requestId: input.requestId });
  const journal = JSON.parse(await fs.readFile(initial.result.journalPath, 'utf8'));
  journal.status = 'failed'; journal.phase = 'installing-extension';
  journal.owner = { pid: 999999, fingerprint: '0'.repeat(64) };
  journal.error = { code: 'OUTCOME_UNKNOWN', message: 'install response lost',
    details: { outcomeUnknown: true, actionMayHaveOccurred: true } };
  const saved = JSON.stringify(journal);
  await fs.writeFile(initial.result.journalPath, saved);
  const result = await runExtensionWorker({ ...f.request, action: 'status', requestId: input.requestId, recoverStale: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.result.recoveredStale, undefined);
  assert.equal(result.result.error.code, 'OUTCOME_UNKNOWN');
  assert.equal(result.result.error.details.actionMayHaveOccurred, true);
  assert.equal(await fs.readFile(initial.result.journalPath, 'utf8'), saved);
});

test('a lost worker after native install admission keeps possible effects unknown', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const input = { ...f.request, action: 'install', requestId: 'lost-ui-install', source: path.join(f.root, 'absent') };
  await runExtensionWorker(input);
  const initial = await runExtensionWorker({ ...f.request, action: 'status', requestId: input.requestId });
  const journal = JSON.parse(await fs.readFile(initial.result.journalPath, 'utf8'));
  journal.status = 'running'; journal.phase = 'installing-extension';
  journal.owner = { pid: 999999, fingerprint: '0'.repeat(64) };
  delete journal.error; delete journal.finishedAt;
  const saved = JSON.stringify(journal);
  await fs.writeFile(initial.result.journalPath, saved);
  const result = await runExtensionWorker({ ...f.request, action: 'status', requestId: input.requestId, recoverStale: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.result.status, 'unknown');
  assert.equal(result.result.recoveredStale, undefined);
  assert.equal(result.result.error.code, 'OPERATION_OUTCOME_UNKNOWN');
  assert.equal(result.result.error.details.actionMayHaveOccurred, true);
  assert.equal(await fs.readFile(initial.result.journalPath, 'utf8'), saved);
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
  const installed = await runExtensionWorker({ ...f.request, action: 'install', requestId: 'install-v1', source: extensionPath, lifecycle: 'restart' });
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
  if (!['linux', 'darwin'].includes(process.platform)) {
    const refused = await runExtensionWorker({ ...f.request, action: 'uninstall', requestId: 'uninstall-open', extensionId });
    assert.equal(refused.error.code, 'UNINSTALL_NEEDS_RESTART');
    assert.equal(refused.error.details.dispatched, false);
  }
  const removed = await runExtensionWorker({ ...f.request, action: 'uninstall', lifecycle: 'restart', requestId: 'uninstall-v2', extensionId });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(removed.result.installed, false); assert.equal(removed.result.enabled, false);
  assert.equal(removed.result.uninstallScope, 'profile');
  cdp = await connectBrowser(f.profile.userDataDir);
  assert.equal((await cdp.call('Extensions.getExtensions')).extensions.some(value => value.id === extensionId), false);
  cdp.socket.close();
  const removedAgain = await runExtensionWorker({ ...f.request, action: 'uninstall', lifecycle: 'restart', requestId: 'uninstall-v2', extensionId });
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
  const installed = await runExtensionWorker({ ...f.request, action: 'install', requestId: 'zip-install', source: archive, lifecycle: 'restart' });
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
  const input = { ...f.request, action: 'install', requestId: 'survive-caller-loss', source: extension, lifecycle: 'restart' };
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

const FIRST_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoyr2JIZXTsCWbeS5lOM+mkDXo4PANgbcyLYcy8DEDiiCrE84Ln5mgH8eSYy/cZDiRsz376vYQPWiLgcQOX0PQciTFe3GAplfRTktTP3fZhtLuKIc8UszWSjGreMDTtZhbHthvMq1A8/e8wk0VDEbpfEfeQTDSbCeBgHUAn327t0ZhAv2jAXuVx6Stmu0+4iD65VOISExD41D+CBjZ1aRzmGxRUCXQnXus2eT+q3t8i5jcua+7fclUqf2r+IzxtfOBR95n1WB8Z8vk3RrrFb5EeC77XKFjMclZmgCLhgPtdi1VwtNhOocUZg75/SxkG4tWmGw7Z79YlOpzhrAw1W5nQIDAQAB';

async function fileUpdateFixture(t, key) {
  const f = await fixture();
  t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const target = path.join(f.root, 'installed'), source = path.join(f.root, 'new.zip');
  await fs.mkdir(target);
  const manifest = { name: 'Same version', manifest_version: 3, version: '1.0', background: { service_worker: 'worker.js' }, ...(key ? { key } : {}) };
  await fs.writeFile(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  await fs.writeFile(path.join(target, 'worker.js'), 'const generation = 1;');
  await fs.writeFile(path.join(target, 'bootstrap.json'), '{"profile":"mine"}');
  await fs.writeFile(source, storedZip({ 'manifest.json': JSON.stringify(manifest), 'worker.js': 'const generation = 2;',
    'bootstrap.json': '{"profile":"wrong"}' }));
  const prepared = await prepareExtensionSource({ source, destinationRoot: path.join(f.root, 'staged') });
  const extensionId = key ? extensionIdFromKey(key) : extensionIdFromPath(target);
  const request = { ...f.request, extensionId };
  const entry = { location: 4, creation_flags: 38, path: target };
  const prefs = JSON.stringify({ extensions: { settings: { [extensionId]: entry } } });
  await fs.writeFile(path.join(f.profile.userDataDir, 'Default', 'Secure Preferences'), prefs);
  return { ...f, target, prepared, extensionId, request, prefs,
    async run(overrides = {}) { return promoteExtensionFiles({ prepared, target, extensionId, checkWritableScope: async () => {},
      reload: async () => ({ reloadScope: 'extension' }), journal: {}, save: async () => {}, ...overrides }); } };
}

test('fast keyless ZIP update detects changed JavaScript at the same version and preserves profile state', async t => {
  const f = await fileUpdateFixture(t);
  const result = await f.run();
  assert.equal(result.changed, true);
  assert.match(result.beforeFingerprint, /^[a-f0-9]{64}$/);
  assert.notEqual(result.beforeFingerprint, result.afterFingerprint);
  assert.equal(await fs.readFile(path.join(f.target, 'worker.js'), 'utf8'), 'const generation = 2;');
  assert.equal(await fs.readFile(path.join(f.target, 'bootstrap.json'), 'utf8'), '{"profile":"wrong"}');
  assert.equal(await fs.readFile(path.join(result.backupPath, 'worker.js'), 'utf8'), 'const generation = 1;');
  assert.equal(await fs.readFile(path.join(f.profile.userDataDir, 'Default', 'Secure Preferences'), 'utf8'), f.prefs);
  const installed = await prepareExtensionSource({ source: f.target });
  let reloads = 0;
  const same = await f.run({ prepared: installed,
    checkWritableScope: () => { throw new Error('unchanged shared targets do not require a write'); },
    reload: async () => { reloads++; return { reloadScope: 'extension' }; } });
  assert.equal(same.changed, false); assert.equal(reloads, 1); assert.equal(same.backupPath, undefined);
  assert.equal(same.beforeFingerprint, result.afterFingerprint);
});

test('undispatched reload errors restore the previous package; an uncertain click retains its receipt and both complete versions', async t => {
  const f = await fileUpdateFixture(t);
  const journal = {};
  await assert.rejects(f.run({ journal, reload: async () => { throw Object.assign(new Error('window disappeared'), { code: 'NO_WINDOW' }); } }),
    { code: 'NO_WINDOW' });
  assert.equal(journal.fileUpdate.rolledBack, true);
  assert.equal(await fs.readFile(path.join(f.target, 'worker.js'), 'utf8'), 'const generation = 1;');
  await assert.rejects(f.run({ journal, reload: async () => { throw Object.assign(new Error('reply lost'),
    { code: 'RELOAD_LOST', details: { dispatched: true } }); } }), { code: 'OPERATION_OUTCOME_UNKNOWN' });
  assert.equal(await fs.readFile(path.join(f.target, 'worker.js'), 'utf8'), 'const generation = 2;');
  assert.equal(await fs.readFile(path.join(journal.fileUpdate.backupPath, 'worker.js'), 'utf8'), 'const generation = 1;');
});

test('a 0.5.1 unpacked copy updates to the current release under its previous manifest key', async t => {
  const legacyKey = FIRST_KEY;
  const currentKey = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAuutl0oKcM9XYc9IQivK20cah017cInClqsANx0TMsNfwyrQwb2T2/26GLqKGOAkWr9XxnXexeJ5jLwsVT4LRpYhc0S1d7NnehTCA1IGTMkUuSdPow9NQOFfO511QZZoh4hffMzdWP5S/W+GWc4dFxFVd7X6+1KNw2SoYesVkbcqaxojX1AbIeKRzPTvQvTt5bXzFo/6bv+agGYaUqf/Ryu26IJqDOxTh+NMI74KrKK76uvA+AdtzgOLDpX3SsZKXNSHtYqGDd8Xy7vt7PiuwOwV8Z0R8Zuik6+ZsYXGGyCP07QVvpVvnSpMNIYsyjBozO/ZhPDlX4XQKaaSmFcZV6wIDAQAB';
  const f = await fileUpdateFixture(t, legacyKey);
  assert.equal(f.extensionId, extensionIdFromKey(legacyKey));
  const current = { name: 'Same version', manifest_version: 3, version: '0.8.14',
    background: { service_worker: 'worker.js' }, key: currentKey };
  const source = path.join(f.root, 'current.zip');
  await fs.writeFile(source, storedZip({ 'manifest.json': JSON.stringify(current), 'worker.js': 'const generation = 2;' }));
  await assert.rejects(prepareExtensionSource({ source, expectedExtensionId: f.extensionId, destinationRoot: path.join(f.root, 'staged') }),
    { code: 'EXTENSION_ID_MISMATCH' });
  const prepared = await prepareExtensionSource({ source, expectedExtensionId: f.extensionId,
    destinationRoot: path.join(f.root, 'staged'), carryKey: legacyKey });
  assert.equal(prepared.manifest.key, legacyKey);
  const result = await f.run({ prepared });
  assert.equal(result.changed, true);
  const installed = JSON.parse(await fs.readFile(path.join(f.target, 'manifest.json'), 'utf8'));
  assert.equal(installed.version, '0.8.14');
  assert.equal(installed.key, legacyKey);
  assert.equal(extensionIdFromKey(installed.key), f.extensionId);
});

test('fast file ownership requires a managed target and the scope of all physical registrations', async t => {
  const f = await fileUpdateFixture(t);
  const binding = await verifyProfileBinding(f.profile);
  const locations = { profileRoot: f.root };
  await assert.rejects(proveFileScope(f.request, binding, locations, f.target, undefined), { code: 'UNMANAGED_EXTENSION_DIRECTORY' });
  const remembered = { managed: true, path: f.target };
  await proveFileScope(f.request, binding, locations, f.target, remembered);
  const sibling = path.join(f.profile.userDataDir, 'Profile 4');
  await fs.mkdir(sibling);
  await fs.writeFile(path.join(sibling, 'Preferences'), f.prefs);
  await assert.rejects(proveFileScope(f.request, binding, locations, f.target, remembered),
    error => error.code === 'SHARED_EXTENSION_DIRECTORY' && error.details.additionalProfile === 'Profile 4');
  await proveFileScope({ ...f.request, fileScope: ['Profile 4', 'Default'] }, binding, locations, f.target, remembered);
});

test('unsupported fast-reload hosts persist a definite pre-write error without changing installed files', {
  skip: process.platform === 'darwin',
}, async t => {
  const f = await fileUpdateFixture(t);
  const input = { ...f.request, action: 'update_files', requestId: 'no-hot-reload' };
  const result = await runExtensionWorker(input);
  assert.equal(result.error.code, 'EXTENSION_RELOAD_UNAVAILABLE', JSON.stringify(result));
  const replay = await runExtensionWorker(input);
  assert.equal(replay.error.details.idempotentReplay, true);
  const conflict = await runExtensionWorker({ ...input, fileScope: ['Default', 'Profile 1'] });
  assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(await fs.readFile(path.join(f.target, 'worker.js'), 'utf8'), 'const generation = 1;');
});

test('profile-owned packaged copies qualify only under their configured ID and authenticated installer device binding', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const binding = await verifyProfileBinding(f.profile);
  const prefix = path.join(f.root, 'bezbrowser'), releaseId = '0.3.1-fixture', release = path.join(prefix, 'releases', releaseId);
  const configPath = path.join(prefix, 'config.json');
  await fs.mkdir(release, { recursive: true });
  await fs.symlink(release, path.join(prefix, 'current'));
  await fs.writeFile(configPath, JSON.stringify({ deviceKey: 'a'.repeat(64) }));
  for (const home of [path.join(prefix, 'profiles', f.profile.id, 'releases', releaseId), path.join(prefix, 'profiles', f.profile.id)]) {
    const target = path.join(home, 'extension');
    await fs.mkdir(target, { recursive: true });
    const extensionId = extensionIdFromPath(target);
    await fs.writeFile(path.join(release, 'install.json'), JSON.stringify({ managedBy: 'Managed by bezbrowser-server-mcp',
      format: 1, extensionId, release, prefix, releaseId, configPath }));
    await fs.writeFile(path.join(target, 'manifest.json'), JSON.stringify({ name: 'Owned', manifest_version: 3, version: '1' }));
    await fs.writeFile(path.join(target, 'bootstrap.json'), JSON.stringify({ deviceKey: 'a'.repeat(64) }));
    await fs.writeFile(path.join(f.profile.userDataDir, 'Default', 'Preferences'), JSON.stringify({ extensions: { settings: {
      [extensionId]: { location: 4, creation_flags: 38, path: target } } } }));
    const request = { ...f.request, extensionId };
    const locations = { profileRoot: path.join(f.root, 'state') };
    await proveFileScope(request, binding, locations, target, { managed: true, path: '/stale/path' });
    await fs.writeFile(path.join(target, 'bootstrap.json'), JSON.stringify({ deviceKey: 'b'.repeat(64) }));
    await assert.rejects(proveFileScope(request, binding, locations, target, undefined), { code: 'UNMANAGED_EXTENSION_DIRECTORY' });
  }
});

test('a copy under the first manifest key is BezBrowser\'s own: bootstrap kept, ownership proven by the current release', async t => {
  const f = await fileUpdateFixture(t, FIRST_KEY);
  assert.equal(f.extensionId, FIRST_EXTENSION_ID);
  await f.run();
  assert.equal(await fs.readFile(path.join(f.target, 'bootstrap.json'), 'utf8'), '{"profile":"mine"}');

  const prefix = path.join(f.root, 'bezbrowser'), releaseId = '0.8.16-fixture', release = path.join(prefix, 'releases', releaseId);
  const configPath = path.join(prefix, 'config.json'), deviceKey = 'a'.repeat(64);
  await fs.mkdir(release, { recursive: true });
  await fs.symlink(release, path.join(prefix, 'current'));
  await fs.writeFile(configPath, JSON.stringify({ deviceKey }));
  await fs.writeFile(path.join(release, 'install.json'), JSON.stringify({ managedBy: 'Managed by bezbrowser-server-mcp',
    format: 1, extensionId: bridgeExtensionId, release, prefix, releaseId, configPath }));
  const binding = await verifyProfileBinding(f.profile), locations = { profileRoot: path.join(f.root, 'state') };
  // The second folder is another profile's copy of a release that is no longer there.
  for (const home of [path.join(prefix, 'profiles', f.profile.id), path.join(prefix, 'profiles', 'another', 'releases', '0.3.1-gone')]) {
    const target = path.join(home, 'extension');
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'manifest.json'), JSON.stringify({ name: 'Own', manifest_version: 3, version: '1', key: FIRST_KEY }));
    await fs.writeFile(path.join(target, 'bootstrap.json'), JSON.stringify({ deviceKey }));
    await fs.writeFile(path.join(f.profile.userDataDir, 'Default', 'Secure Preferences'), JSON.stringify({ extensions: { settings: {
      [FIRST_EXTENSION_ID]: { location: 4, creation_flags: 38, path: target } } } }));
    await proveFileScope(f.request, binding, locations, target, undefined);
    // The whole worker, given the package as it is published: under the current key and without a bootstrap.
    const source = path.join(f.root, 'published.zip');
    await fs.writeFile(source, storedZip({ 'manifest.json': JSON.stringify({ name: 'Own', manifest_version: 3, version: '2',
      key: JSON.parse(await fs.readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8')).key }) }));
    const updated = await runExtensionWorker({ ...f.request, action: 'update_files', requestId: 'first-key:' + home, source,
      stateDir: path.join(f.root, 'state-' + path.basename(home)), profile: { ...f.profile, browserId: 'bound' }, bridgeReload: true, browserConnected: true });
    assert.equal(updated.error, undefined, JSON.stringify(updated.error));
    const installed = JSON.parse(await fs.readFile(path.join(target, 'manifest.json'), 'utf8'));
    assert.deepEqual([installed.version, installed.key], ['2', FIRST_KEY]);
    assert.equal(JSON.parse(await fs.readFile(path.join(target, 'bootstrap.json'), 'utf8')).deviceKey, deviceKey);
    await fs.writeFile(path.join(target, 'bootstrap.json'), JSON.stringify({ deviceKey: 'b'.repeat(64) }));
    await assert.rejects(proveFileScope(f.request, binding, locations, target, undefined), { code: 'UNMANAGED_EXTENSION_DIRECTORY' });
  }
});

test('a positively rejected replacement restores and reloads original bytes before returning failure', async t => {
  const f = await fileUpdateFixture(t);
  const observed = [];
  const journal = {};
  const reload = async () => {
    observed.push(await fs.readFile(path.join(f.target, 'worker.js'), 'utf8'));
    if (observed.length === 1) throw Object.assign(new Error('Chrome rejected this worker'),
      { code: 'EXTENSION_RELOAD_FAILED', details: { dispatched: true, outcomeUnknown: false } });
    return { reloadScope: 'extension' };
  };
  await assert.rejects(f.run({ journal, reload }),
    e => e.code === 'EXTENSION_RELOAD_FAILED' && e.details.previousReloadConfirmed === true);
  assert.deepEqual(observed, ['const generation = 2;', 'const generation = 1;']);
  assert.equal(journal.fileUpdate.rolledBack, true);
  assert.equal(journal.fileUpdate.rollbackReload.reloadScope, 'extension');
});

test('only the packaged bezbrowser ID preserves its profile bootstrap; other IDs fingerprint and replace it', async t => {
  const { key } = JSON.parse(await fs.readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  const bridge = await fileUpdateFixture(t, key);
  await bridge.run();
  assert.equal(await fs.readFile(path.join(bridge.target, 'bootstrap.json'), 'utf8'), '{"profile":"mine"}');
  await fs.writeFile(path.join(bridge.prepared.directory, 'bootstrap.json'), '{"profile":"changed-source"}');
  assert.equal((await bridge.run()).changed, false);
  const generic = await fileUpdateFixture(t);
  await generic.run();
  await fs.writeFile(path.join(generic.prepared.directory, 'bootstrap.json'), '{"appVersion":"v3"}');
  const updated = await generic.run();
  assert.equal(updated.changed, true);
  assert.notEqual(updated.beforeFingerprint, updated.afterFingerprint);
  assert.equal(await fs.readFile(path.join(generic.target, 'bootstrap.json'), 'utf8'), '{"appVersion":"v3"}');
});

test('unpacked Git sources and read-only checkout reloads work, while writes retain nested checkout metadata', async t => {
  const f = await fileUpdateFixture(t);
  const git = path.join(f.prepared.directory, '.git');
  await fs.mkdir(git);
  await fs.writeFile(path.join(git, 'config'), 'fixture metadata');
  const unpacked = await prepareExtensionSource({ source: f.prepared.directory });
  await f.run({ prepared: unpacked });
  await assert.rejects(fs.access(path.join(f.target, '.git')), { code: 'ENOENT' });
  const nested = path.join(f.target, 'vendor', '.git');
  await fs.mkdir(path.dirname(nested));
  await fs.writeFile(nested, 'gitdir: protected-worktree');
  await fs.mkdir(path.join(f.target, '.git'));
  const installed = await prepareExtensionSource({ source: f.target });
  assert.equal((await f.run({ prepared: installed })).changed, false);
  await fs.rmdir(path.join(f.target, '.git'));
  await fs.writeFile(path.join(unpacked.directory, 'worker.js'), 'requested change');
  await assert.rejects(f.run({ prepared: unpacked }), { code: 'UNMANAGED_EXTENSION_DIRECTORY' });
  assert.equal(await fs.readFile(nested, 'utf8'), 'gitdir: protected-worktree');
  assert.equal(await fs.readFile(path.join(f.target, 'worker.js'), 'utf8'), 'const generation = 2;');
});

test('portable own-extension file stage preserves bootstrap and waits for bridge reload proof', async t => {
  const { key } = JSON.parse(await fs.readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  const f = await fileUpdateFixture(t, key), journal = {};
  let reloads = 0;
  const staged = await f.run({ journal, awaitBridgeReload: true, reload: async () => { reloads++; } });
  assert.equal(staged.requiresBridgeReload, true);
  assert.equal(reloads, 0);
  assert.equal(journal.phase, 'awaiting-runtime-reload');
  assert.equal(journal.fileUpdate.reloadConfirmed, undefined);
  assert.equal(await fs.readFile(path.join(f.target, 'bootstrap.json'), 'utf8'), '{"profile":"mine"}');
  assert.equal(await fs.readFile(path.join(staged.backupPath, 'worker.js'), 'utf8'), 'const generation = 1;');
});
test('portable file stage cannot defer a foreign extension reload', async t => {
  const f = await fileUpdateFixture(t);
  await assert.rejects(f.run({ awaitBridgeReload: true }), { code: 'SELF_RELOAD_REQUIRED' });
  assert.equal(await fs.readFile(path.join(f.target, 'worker.js'), 'utf8'), 'const generation = 1;');
});
test('native portable update keeps physical lock until exact runtime proof finalizes its receipt', async t => {
  const { key } = JSON.parse(await fs.readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  const f = await fileUpdateFixture(t, key);
  f.profile.browserId = 'bound-browser';
  const binding = await verifyProfileBinding(f.profile);
  const profileRoot = path.join(f.request.stateDir, 'profiles', binding.key), target = path.join(profileRoot, 'installed');
  await fs.mkdir(profileRoot, { recursive: true });
  await fs.rename(f.target, target);
  await fs.writeFile(path.join(f.profile.userDataDir, 'Default', 'Secure Preferences'), JSON.stringify({ extensions: { settings: {
    [f.extensionId]: { location: 4, creation_flags: 38, path: target },
  } } }));
  await fs.writeFile(path.join(profileRoot, 'extensions.json'), JSON.stringify({ extensions: {
    [f.extensionId]: { path: target, managed: true },
  } }), { mode: 0o600 });
  const input = { ...f.request, profile: f.profile, action: 'update_files', extensionId: f.extensionId,
    source: f.prepared.directory, requestId: 'portable', bridgeReload: true, browserConnected: true };
  const staged = await runExtensionWorker(input);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.result.requiresBridgeReload, true);
  const status = await runExtensionWorker({ ...input, action: 'status' });
  assert.equal(status.result.status, 'awaiting_reload');
  const other = await runExtensionWorker({ ...input, requestId: 'other' });
  assert.equal(other.error.code, 'PROFILE_OPERATION_IN_PROGRESS');
  const invalid = await runExtensionWorker({ ...input, action: 'confirm_update_files', runtimeProof: {} });
  assert.equal(invalid.error.code, 'RUNTIME_PROOF_REQUIRED');
  const proof = { live: 'verified', extension: { id: f.extensionId }, browserId: 'bound-browser',
    runtimeCodeVersion: staged.result.version, previousBootId: 'before', bootId: 'after', epoch: 'after-epoch',
    chatInbox: { schemaVersion: 1, queueId: 'queue', revision: 0, pending: 0 } };
  const done = await runExtensionWorker({ ...input, action: 'confirm_update_files', runtimeProof: proof });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.result.requiresBridgeReload, false);
  assert.equal(done.result.reloadEvidence.runtimeCodeVersion, staged.result.version);
  const replay = await runExtensionWorker({ ...input, action: 'confirm_update_files', runtimeProof: proof });
  assert.equal(replay.ok, true);
  assert.equal((await runExtensionWorker({ ...input, action: 'status' })).result.status, 'completed');
});

test('an update with Developer mode off stops before any file is written, on the account value as well', {
  skip: process.platform === 'darwin',
}, async t => {
  const { key } = JSON.parse(await fs.readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  const f = await fileUpdateFixture(t, key);
  const input = { ...f.request, profile: { ...f.profile, browserId: 'bound-browser' }, action: 'update_files',
    extensionId: f.extensionId, source: f.prepared.directory, requestId: 'mode-off', bridgeReload: true, browserConnected: true };
  const binding = await verifyProfileBinding(input.profile);
  const profileRoot = path.join(f.request.stateDir, 'profiles', binding.key), target = path.join(profileRoot, 'installed');
  await fs.mkdir(profileRoot, { recursive: true });
  await fs.rename(f.target, target);
  await fs.writeFile(path.join(profileRoot, 'extensions.json'), JSON.stringify({ extensions: { [f.extensionId]: { path: target, managed: true } } }), { mode: 0o600 });
  await fs.writeFile(path.join(f.profile.userDataDir, 'Default', 'Secure Preferences'), JSON.stringify({
    account_values: { extensions: { ui: { developer_mode: false } } },
    extensions: { ui: { developer_mode: true }, settings: { [f.extensionId]: { location: 4, creation_flags: 38, path: target } } } }));
  const result = await runExtensionWorker(input);
  assert.equal(result.error?.code, 'DEVELOPER_MODE_OFF', JSON.stringify(result));
  assert.equal(result.error.details.actionMayHaveOccurred, false);
  assert.equal(await fs.readFile(path.join(target, 'worker.js'), 'utf8'), 'const generation = 1;');
});

test('a restart-lifecycle mutation never closes a shared browser without confirmRestart', async t => {
  const f = await fixture(); t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const bridgeExtensionId = extensionIdFromKey(bridgeManifest.key);
  // A sibling profile of the same user-data directory, exactly as Chrome records it in Local State.
  const localState = JSON.parse(await fs.readFile(path.join(f.profile.userDataDir, 'Local State'), 'utf8'));
  await fs.mkdir(path.join(f.profile.userDataDir, 'Profile 2'));
  await fs.writeFile(path.join(f.profile.userDataDir, 'Local State'), JSON.stringify({ ...localState,
    profile: { ...localState.profile, info_cache: { Default: { name: 'Default' }, 'Profile 2': { name: 'Work 2' } } } }));
  await fs.writeFile(path.join(f.profile.userDataDir, 'Default', 'Preferences'), JSON.stringify({ extensions: { settings: {
    [bridgeExtensionId]: { location: 1, creation_flags: 0, path: path.join(f.root, 'extension'),
      manifest: { name: 'Bezbrowser Bridge', version: '0.8.0' }, enabled: true, persistent: true } } } }));
  const alive = async pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // The fixture browser keeps ps's command column anchored at the executable path
  // (exec -a "$0"), exactly how a real Chrome process appears to the process scan.
  await fs.writeFile(f.profile.executable,
    '#!/bin/bash\nif [ "$1" = "--version" ]; then printf "Google Chrome 157.0.0.0\\n"; exit 0; fi\n'
    + 'exec -a "$0" bash -c \'trap "exit 0" INT TERM; while :; do sleep 3600 & wait $!; done\' keeper "$@"\n', { mode: 0o700 });
  const keeperPids = [];
  t.after(() => { for (const pid of [...keeperPids]) { try { process.kill(pid, 'SIGKILL'); } catch {} } });
  const fake = spawn(f.profile.executable, ['--user-data-dir=' + f.profile.userDataDir, '--keep-alive'], { stdio: 'ignore' });
  t.after(() => { try { fake.kill('SIGKILL'); } catch {} });
  await delay(100);
  assert.ok(await alive(fake.pid));
  const refused = await runExtensionWorker({ ...f.request, action: 'reload', requestId: 'shared-guard', extensionId: bridgeExtensionId });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error.code, 'RESTART_CONFIRMATION_REQUIRED');
  assert.ok(refused.error.message.includes('Profile 2'));
  assert.ok(await alive(fake.pid), 'the shared browser must survive a refused restart');
  const refusedJournal = await fs.readFile(refused.error.details.journalPath, 'utf8').then(JSON.parse);
  assert.ok(!refusedJournal.shutdownStarted, 'a refused restart must not issue any browser shutdown');
  // Explicit confirmation proceeds past the guard and runs the real restart lifecycle.
  const confirmed = await runExtensionWorker({ ...f.request, action: 'reload', requestId: 'shared-guard-confirmed',
    extensionId: bridgeExtensionId, confirmRestart: true });
  assert.notEqual(confirmed.error?.code, 'RESTART_CONFIRMATION_REQUIRED', JSON.stringify(confirmed));
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  assert.equal(confirmed.result.reloadScope, 'browser');
  assert.ok(!await alive(fake.pid), 'the confirmed restart closed the originally running browser');
  keeperPids.push(...(confirmed.result.persistenceEvidence?.browserPids ?? []));
  assert.ok(keeperPids.length > 0, 'the restart lifecycle relaunched the browser');
});
