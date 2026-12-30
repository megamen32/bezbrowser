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
import { withMacExtensionReload } from '../scripts/extension-worker-macos-reload.mjs';

// Installs through the real chrome://extensions page and the real folder panel of a throwaway Chrome.
// It takes the keyboard focus and needs to be the only Chrome on the machine.
const executable = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const skip = process.env.BEZBROWSER_MACOS_UI !== '1' && 'set BEZBROWSER_MACOS_UI=1 on a Mac without a running Chrome';
const osa = script => execFileSync('/usr/bin/osascript', ['-e', script], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const urls = () => osa('tell application id "com.google.Chrome" to get URL of tabs of windows');

async function until(check, timeoutMs) {
  for (const deadline = Date.now() + timeoutMs;;) {
    const value = await check();
    if (value || Date.now() > deadline) return value;
    await delay(300);
  }
}

async function unpacked(root, name, key, version = '1.0.0') {
  const directory = path.join(root, name);
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Install fixture', version, key }));
  return directory;
}

for (const language of ['en', 'ru']) {
  test('an extension is installed in the open Chrome and removed from it, language ' + language, { skip, timeout: 300000 }, async () => {
    const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bezbrowser install-'));
    const userDataDir = path.join(root, 'user data');
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const first = await unpacked(root, 'first folder', key), second = await unpacked(root, 'Вторая папка', key);
    const page = path.join(root, 'kept.html');
    await fs.writeFile(page, '<title>kept</title>');
    const chrome = spawn(executable, ['--user-data-dir=' + userDataDir, '--profile-directory=Default',
      '--no-first-run', '--no-default-browser-check', '--lang=' + language, '-AppleLanguages', '(' + language + ')', '-ApplePersistenceIgnoreState', 'YES', page], { stdio: 'ignore' });
    const previousChild = process.env.BEZBROWSER_WORKER_GUI_CHILD;
    process.env.BEZBROWSER_WORKER_GUI_CHILD = '1';
    try {
      assert(await until(() => fs.access(path.join(userDataDir, 'Default', 'Preferences')).then(() => true, () => false), 60000),
        'Chrome made no profile, exit code ' + chrome.exitCode + ', signal ' + chrome.signalCode);
      assert(await until(() => { try { return urls().includes('kept.html'); } catch { return false; } }, 40000), 'Chrome opened no window');
      const install = async (source, requestId) => {
        const started = Date.now();
        const response = await runExtensionWorker({ version: 1, action: 'install', requestId, source, stateDir: path.join(root, 'state'),
          profile: { id: 'fixture', expectedHost: os.hostname(), expectedUid: os.userInfo().uid, browser: 'chrome', executable, userDataDir, directory: 'Default' } });
        console.log(JSON.stringify({ language, requestId, ms: Date.now() - started, ok: response.ok, error: response.error, ui: response.result?.ui }));
        assert.equal(response.ok, true);
        assert.equal(response.result.enabled, true);
        return response.result;
      };
      const installed = await install(first, 'one');
      assert.equal(installed.path, first);
      assert.equal(installed.ui.nativeRegistration, 'observed');
      assert.equal((await install(first, 'again')).idempotentNoop, true);
      const moved = await install(second, 'other-folder');
      assert.equal(moved.extensionId, installed.extensionId);
      assert.equal(moved.path, second);
      await fs.writeFile(path.join(second, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Install fixture', version: '1.1.0', key }));
      const binding = { identity: { platform: 'darwin', browser: 'chrome', directory: 'Default' }, executable,
        browser: { executable }, userDataDir, profilePath: path.join(userDataDir, 'Default') };
      const reload = await withMacExtensionReload(binding, installed.extensionId, second, press => press(), undefined, 'Install fixture');
      assert.equal(reload.reloadScope, 'extension');
      const removal = { version: 1, action: 'uninstall', extensionId: installed.extensionId, stateDir: path.join(root, 'state'),
        profile: { id: 'fixture', expectedHost: os.hostname(), expectedUid: os.userInfo().uid, browser: 'chrome', executable, userDataDir, directory: 'Default' } };
      const removed = await runExtensionWorker({ ...removal, requestId: 'remove' });
      console.log(JSON.stringify({ language, requestId: 'remove', ok: removed.ok, error: removed.error, ui: removed.result?.ui }));
      assert.equal(removed.ok, true);
      assert.equal(removed.result.ui.nativeRegistration, 'absent');
      assert.equal((await runExtensionWorker({ ...removal, requestId: 'remove-again' })).result.idempotentNoop, true);
      assert.equal(chrome.exitCode, null);
      const left = urls();
      assert(left.includes('kept.html'), left);
      assert(!left.includes('chrome://'), left);
    } finally {
      if (previousChild === undefined) delete process.env.BEZBROWSER_WORKER_GUI_CHILD; else process.env.BEZBROWSER_WORKER_GUI_CHILD = previousChild;
      if (chrome.exitCode === null && chrome.signalCode === null) {
        const exited = once(chrome, 'exit');
        chrome.kill();
        // A Chrome that is still closing would hold up the start of the next one.
        if (!await Promise.race([exited, delay(15000)])) { chrome.kill('SIGKILL'); await exited; }
      }
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}
