import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { generateKeyPairSync } from 'node:crypto';
import { withMacDeveloperMode, withMacExtensionInstall, withMacExtensionReload } from '../scripts/extension-worker-macos-reload.mjs';
import { extensionIdFromKey } from '../src/extension-sources.mjs';
import { developerModeSetting } from '../scripts/lib/extension-linux-ui-policy.mjs';

// Presses the real controls in a real Chrome with a throwaway profile. It takes the keyboard focus
// and needs to be the only Chrome on the machine, so it runs only where that was asked for.
const executable = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const skip = process.env.BEZBROWSER_MACOS_UI !== '1' && 'set BEZBROWSER_MACOS_UI=1 on a Mac without a running Chrome';

const controls = fileURLToPath(new URL('../scripts/macos-extension-tab.jxa', import.meta.url));

function windowReady(pid) {
  try {
    const capture = JSON.parse(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', controls, 'capture',
      JSON.stringify({ candidatePids: [pid] })], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 }));
    return capture.old.windowId !== null;
  } catch (error) { console.log('Chrome is not ready: ' + String(error.stderr || error.message).trim()); return false; }
}

async function setting(profilePath) {
  const documents = await Promise.all(['Preferences', 'Secure Preferences'].map(async name => {
    try { return JSON.parse(await fs.readFile(path.join(profilePath, name), 'utf8')); } catch { return {}; }
  }));
  return developerModeSetting(documents);
}

async function installed(profilePath, id) {
  for (const name of ['Secure Preferences', 'Preferences']) {
    try {
      const entry = JSON.parse(await fs.readFile(path.join(profilePath, name), 'utf8')).extensions?.settings?.[id];
      if (entry?.path) return entry;
    } catch { /* Chrome is writing the file */ }
  }
}

async function demoExtension(directory) {
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  await fs.mkdir(directory, { recursive: true });
  const write = version => fs.writeFile(path.join(directory, 'manifest.json'),
    JSON.stringify({ manifest_version: 3, name: 'BezBrowser demo', version, key }));
  await write('1.0');
  return { extensionId: extensionIdFromKey(key), extensionName: 'BezBrowser demo', write };
}

async function until(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value || Date.now() > deadline) return value;
    await delay(200);
  }
}

test('Developer mode, install and reload work in a real Chrome started the usual way', { skip, timeout: 300000 }, async () => {
  const userDataDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bezbrowser-devmode-'));
  const profilePath = path.join(userDataDir, 'Default');
  const chrome = spawn(executable, ['--user-data-dir=' + userDataDir, '--profile-directory=Default',
    '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  try {
    assert(await until(() => fs.access(path.join(profilePath, 'Preferences')).then(() => true, () => false), 30000),
      'Chrome did not create its profile');
    assert(await until(() => windowReady(chrome.pid), 40000), 'Chrome did not open a window that can be controlled');
    assert.notEqual(await setting(profilePath), true);
    const binding = { identity: { platform: 'darwin', browser: 'chrome', directory: 'Default' }, executable,
      browser: { executable }, userDataDir, profilePath };
    const receipt = await withMacDeveloperMode(binding, 'abcdefghijklmnopabcdefghijklmnop', userDataDir);
    assert.equal(receipt.status, 'ready');
    assert.equal(await until(async () => await setting(profilePath) === true, 20000), true);

    const directory = path.join(userDataDir, 'folder with пробел', 'demo');
    const { extensionId, extensionName, write } = await demoExtension(directory);
    const install = await withMacExtensionInstall(binding, { extensionId, extensionName, directory, mode: 'unpacked' });
    assert.equal(install.status, 'installed');
    assert.equal((await until(() => installed(profilePath, extensionId), 20000))?.path, directory);

    await write('1.1');
    const reload = await withMacExtensionReload(binding, extensionId, directory, press => press(), undefined, extensionName);
    assert.equal(reload.reloadScope, 'extension');
  } finally {
    if (chrome.exitCode === null) { chrome.kill(); await Promise.race([once(chrome, 'exit'), delay(10000)]); }
    await fs.rm(userDataDir, { recursive: true, force: true, maxRetries: 5 });
  }
});
