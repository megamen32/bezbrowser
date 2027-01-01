import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { runExtensionWorker } from '../scripts/extension-worker.mjs';
import { describesExtension } from '../scripts/lib/extension-worker-policy.mjs';

// Installs through the real chrome://extensions page and the real folder dialog of a throwaway Chrome
// on its own X11 display. It types into that display, so it never runs on one that somebody uses.
const executable = process.env.BEZBROWSER_LINUX_UI_CHROME;
const skip = !executable && 'set BEZBROWSER_LINUX_UI_CHROME to a Google Chrome and DISPLAY to a spare X11 display';

async function until(check, timeoutMs) {
  for (const deadline = Date.now() + timeoutMs;;) {
    const value = await check();
    if (value || Date.now() > deadline) return value;
    await delay(300);
  }
}

test('an extension is installed and removed in the same open Chrome on Linux X11', { skip, timeout: 180000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-install-'));
  const userDataDir = path.join(root, 'user-data');
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const source = path.join(root, 'unpacked');
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Install fixture', version: '1.0.0', key }));
  const chrome = spawn(executable, ['--user-data-dir=' + userDataDir, '--profile-directory=Default',
    '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  try {
    assert(await until(() => fs.access(path.join(userDataDir, 'Default', 'Preferences')).then(() => true, () => false), 30000), 'Chrome made no profile');
    assert(await until(() => { try { return execFileSync('xdotool', ['search', '--onlyvisible', '--pid', String(chrome.pid)]).length > 0; } catch { return false; } }, 30000),
      'Chrome opened no window');
    const request = { version: 1, stateDir: path.join(root, 'state'),
      profile: { id: 'fixture', expectedHost: os.hostname(), expectedUid: os.userInfo().uid, browser: 'chrome', executable,
        userDataDir, directory: 'Default', env: { DISPLAY: process.env.DISPLAY } } };
    const mutate = async (requestId, change) => {
      const started = Date.now();
      const response = await runExtensionWorker({ ...request, requestId, ...change });
      console.log(JSON.stringify({ requestId, ms: Date.now() - started, ok: response.ok, error: response.error, ui: response.result?.ui }));
      assert.equal(response.ok, true);
      return response.result;
    };
    const installed = await mutate('one', { action: 'install', source });
    assert.equal(installed.path, source);
    assert.equal(installed.ui.nativeRegistration, 'observed');
    assert.equal(installed.ui.uiCleanupWarning, undefined);
    assert.equal((await mutate('again', { action: 'install', source })).idempotentNoop, true);
    const originalWindow = execFileSync('xdotool', ['search', '--onlyvisible', '--pid', String(chrome.pid)], { encoding: 'utf8' }).trim().split('\n')[0];
    const removed = await mutate('remove', { action: 'uninstall', extensionId: installed.extensionId });
    assert.equal(removed.installed, false);
    assert.equal(removed.ui.uninstallScope, 'extension');
    assert.equal(removed.ui.nativeRegistration, 'absent');
    assert.equal(removed.ui.uiCleanupWarning, undefined);
    for (const file of ['Preferences', 'Secure Preferences']) {
      const prefs = JSON.parse(await fs.readFile(path.join(userDataDir, 'Default', file), 'utf8').catch(error => {
        if (error.code === 'ENOENT' && file !== installed.ui.preferenceStore) return '{}';
        throw error;
      }));
      const entry = prefs.extensions?.settings?.[installed.extensionId];
      assert.ok(!entry || !describesExtension(entry), `Chrome still registers the extension in ${file}`);
    }
    assert.ok(execFileSync('xdotool', ['search', '--onlyvisible', '--pid', String(chrome.pid)], { encoding: 'utf8' })
      .trim().split('\n').includes(originalWindow), 'the original Chrome window is still open');
    assert.equal(chrome.exitCode, null);
  } finally {
    if (chrome.exitCode === null) { chrome.kill(); await Promise.race([once(chrome, 'exit'), delay(10000)]); }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
