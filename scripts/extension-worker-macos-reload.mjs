import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { isAgentDesktopMissing, runAgentDesktopStep, runAquaExecutable } from './agent-desktop-macos.mjs';

const execute = promisify(execFile);
const swift = fileURLToPath(new URL('./macos-extension-reload.swift', import.meta.url));
const controls = fileURLToPath(new URL('./macos-extension-tab.jxa', import.meta.url));
const method = 'macOS-Chrome-extensions-UI';

function failure(reason, dispatched = false) {
  const error = new Error(reason);
  error.code = dispatched ? 'OUTCOME_UNKNOWN' : 'EXTENSION_RELOAD_UNAVAILABLE';
  error.details = { dispatched, outcomeUnknown: dispatched, actionMayHaveOccurred: dispatched };
  return error;
}

function eligible(binding, id, directory) {
  if (binding.identity.platform !== 'darwin' || binding.identity.browser !== 'chrome' ||
      !binding.executable.endsWith('/Google Chrome.app/Contents/MacOS/Google Chrome') ||
      !/^[a-p]{32}$/.test(id) || typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw failure('Native extension reload requires an exact unpacked extension in the bound Google Chrome profile on macOS.');
  }
}

async function readConsoleUsers() {
  const options = { timeout: 2000, maxBuffer: 1024 * 1024 };
  const plist = await execute('/usr/sbin/ioreg', ['-a', '-n', 'Root', '-d', '1'],
    { ...options, encoding: 'buffer' });
  const parse = execute('/usr/bin/plutil', ['-extract', 'IOConsoleUsers', 'json', '-o', '-', '-'], options);
  // plutil can exit before consuming stdin when a platform does not expose this key.
  parse.child.stdin.on('error', () => {});
  parse.child.stdin.end(plist.stdout);
  return JSON.parse((await parse).stdout);
}

export async function checkMacConsoleSession(uid, readUsers = readConsoleUsers) {
  if (!Number.isSafeInteger(uid)) return 'unknown';
  let users;
  try { users = await readUsers(); } catch { return 'unknown'; }
  if (!Array.isArray(users)) return 'unknown';
  const active = users.filter(user => user?.kCGSSessionUserIDKey === uid &&
    user.kCGSSessionOnConsoleKey === true && user.kCGSessionLoginDoneKey === true);
  if (active.length !== 1) return 'unknown';
  if (active[0].CGSSessionScreenIsLocked === true) {
    const error = failure('The macOS console session for the bound Chrome user is locked. Unlock the Mac to update this extension.');
    error.code = 'MACOS_SESSION_LOCKED';
    throw error;
  }
  return active[0].CGSSessionScreenIsLocked === false || active[0].CGSSessionScreenIsLocked === undefined
    ? 'unlocked' : 'unknown';
}

async function jxa(action, args) {
  const { stdout } = await execute('/usr/bin/osascript', ['-l', 'JavaScript', controls, action, ...args],
    { timeout: 15000, maxBuffer: 64 * 1024 });
  return JSON.parse(stdout);
}

const STEP_DONE = { profile: 'ready', probe: 'ready', developer: 'ready', press: 'reloaded',
  install: 'installed', store: 'installed', 'uninstall-confirm': 'confirmed' };

export const stepSucceeded = (mode, status) => status !== undefined && STEP_DONE[mode] === status;

async function nativeStep(mode, handle, binding, extensionId, directory, expectedUrl, extensionName) {
  const args = [swift, mode, String(handle.pid), String(handle.windowId), String(handle.tabId),
    binding.profilePath, directory, extensionId, handle.check,
    expectedUrl ?? (mode === 'profile' ? handle.check : 'chrome://extensions/?id=' + extensionId), extensionName ?? '-', binding.executable];
  const accept = result => {
    if (stepSucceeded(mode, result.status)) return result;
    if (result.status === 'failed') {
      const error = failure(result.reason ?? 'Chrome rejected loading the new extension package.');
      error.code = 'EXTENSION_RELOAD_FAILED';
      error.details = { dispatched: true, outcomeUnknown: false, actionMayHaveOccurred: true };
      throw error;
    }
    throw failure(result.reason ?? 'Chrome did not confirm the requested extension action.', result.dispatched === true);
  };
  let aquaError;
  try {
    return accept(await runAquaExecutable('/usr/bin/swift', args, mode));
  } catch (error) {
    if (error.details?.dispatched) throw error;
    // agent-desktop picks whichever Chrome window has the focus and cannot tell profiles apart.
    // So it neither identifies the profile nor switches a profile-wide setting.
    if (mode === 'profile' || mode === 'developer') throw error;
    aquaError = error;
  }
  try {
    return await runAgentDesktopStep(mode, { pid: handle.pid, directory, profilePath: binding.profilePath,
      extensionId, extensionName, expectedUrl });
  } catch (error) {
    const safeAgentDesktopFallback = isAgentDesktopMissing(error) ||
      (error?.code === 'EXTENSION_RELOAD_UNAVAILABLE' && error.details?.dispatched === false);
    if (!safeAgentDesktopFallback) throw error;
    throw aquaError ?? error;
  }
}

async function navigate(tab, url) {
  return jxa('navigate', [JSON.stringify(tab), url]);
}

async function openOwnedTab(binding, check) {
  const { profileProcessState } = await import('./install-native-profile-template.mjs');
  const state = await profileProcessState(binding.profilePath, binding.browser);
  if (!state.processes.length) throw failure('The bound Chrome data directory has no running browser process.');
  const capture = await jxa('capture', [JSON.stringify({ candidatePids: state.processes.map(process => process.pid) })]);
  const folder = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bezbrowser-tab-'));
  const markerFile = path.join(folder, 'probe.html');
  const marker = pathToFileURL(markerFile).href;
  const route = { ...capture, marker, check };
  try {
    await fs.writeFile(markerFile, '', { flag: 'wx', mode: 0o600 });
    await execute(binding.executable, ['--user-data-dir=' + binding.userDataDir,
      '--profile-directory=' + binding.identity.directory, marker], { timeout: 10000, maxBuffer: 64 * 1024 });
    return await jxa('attach', [JSON.stringify(route)]);
  } catch (error) {
    // The unique URL also identifies the tab if an Apple Event timed out before
    // its IDs reached the worker. A preexisting tab is never eligible for cleanup.
    await jxa('cancel', [JSON.stringify(route)]).catch(() => {});
    throw error;
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

const native = { openOwnedTab, jxa, nativeStep, navigate };

// The same verified native tab stays open across the file transaction. Chrome's
// PID, tab, window, active URL, unpacked directory and button are reread at press.
export async function withMacExtensionReload(binding, extensionId, directory, work, api = native, extensionName) {
  eligible(binding, extensionId, directory);
  let tab, lastAttempt, cleanupWarning;

  async function closeTab() {
    if (!tab) return;
    const owned = tab;
    tab = undefined;
    try { await api.jxa('close', [JSON.stringify(owned), extensionId]); }
    catch { cleanupWarning = 'Chrome could not confirm cleanup of a temporary extension-management tab.'; }
  }

  async function openTab() {
    try {
      tab = await api.openOwnedTab(binding, 'chrome://version/#bezbrowser-' + randomUUID());
      if (![tab.pid, tab.windowId, tab.tabId].every(value => Number.isSafeInteger(value) && value > 0))
        throw failure('Chrome did not identify the temporary tab and owning process.');
      await api.nativeStep('profile', tab, binding, extensionId, directory, undefined, extensionName);
      await api.navigate(tab, 'chrome://extensions/?id=' + extensionId);
      const probe = await api.nativeStep('probe', tab, binding, extensionId, directory,
        'chrome://extensions/?id=' + extensionId, extensionName);
      if (probe.status !== 'ready') throw failure('Chrome did not confirm the Reload control.');
    } catch (error) {
      if (error.details) throw error;
      throw failure('The exact Chrome profile or its native Reload control is unavailable: ' + error.message);
    }
  }

  async function reload() {
    if (lastAttempt === 'rejected') {
      // The package has been rolled back. Chrome can replace the original
      // details page with an error, so reacquire the exact physical target.
      lastAttempt = 'rollback';
      await closeTab();
      await openTab();
    } else if (lastAttempt) {
      throw failure('A reload has already been attempted for this transaction.', true);
    } else {
      lastAttempt = 'initial';
    }
    try {
      const result = await api.nativeStep('press', tab, binding, extensionId, directory,
        'chrome://extensions/?id=' + extensionId, extensionName);
      if (result.status !== 'reloaded') throw failure('Chrome did not confirm the reload.', true);
    } catch (error) {
      if (lastAttempt === 'initial' && error.code === 'EXTENSION_RELOAD_FAILED' && error.details?.outcomeUnknown === false)
        lastAttempt = 'rejected';
      throw error;
    }
    return { method, extensionId, reloadScope: 'extension', profileDirectory: binding.identity.directory,
      profilePathVerified: true, packagePathVerified: true, reloadEvidence: 'chrome-success-notification' };
  }

  let result, operationError;
  try {
    await openTab();
    result = await work(reload);
  } catch (error) {
    operationError = error;
  } finally {
    await closeTab();
  }
  if (operationError) {
    if (cleanupWarning) operationError.details = { ...operationError.details, uiCleanupWarning: cleanupWarning };
    throw operationError;
  }
  return cleanupWarning ? { ...result, uiCleanupWarning: cleanupWarning } : result;
}

// Presses the switch on Chrome's own extensions page: Chrome 159 signs the stored value and
// drops one written from outside. A switch that is already on is left alone.
export async function withMacDeveloperMode(binding, extensionId, directory, api = native) {
  eligible(binding, extensionId, directory);
  let tab;
  try {
    tab = await api.openOwnedTab(binding, 'chrome://version/#bezbrowser-' + randomUUID());
    await api.nativeStep('profile', tab, binding, extensionId, directory);
    await api.navigate(tab, 'chrome://extensions/');
    return await api.nativeStep('developer', tab, binding, extensionId, directory, 'chrome://extensions/');
  } finally {
    if (tab) await api.jxa('close', [JSON.stringify(tab), extensionId]).catch(() => {});
  }
}

export async function withMacExtensionInstall(binding, { extensionId, extensionName, directory, url, mode, beforeInstall }, api = native) {
  eligible(binding, extensionId, directory ?? binding.profilePath);
  let tab;
  try {
    const target = mode === 'store' ? url : 'chrome://extensions/';
    tab = await api.openOwnedTab(binding, 'chrome://version/#bezbrowser-' + randomUUID());
    await api.nativeStep('profile', tab, binding, extensionId, directory ?? binding.profilePath, undefined, extensionName);
    await api.navigate(tab, target);
    await beforeInstall?.();
    const receipt = await api.nativeStep(mode === 'store' ? 'store' : 'install', tab, binding,
      extensionId, directory ?? binding.profilePath, target, extensionName);
    return { method: 'macOS-Chrome-extensions-UI', installScope: 'extension', ...receipt };
  } finally {
    if (tab) await api.jxa('close', [JSON.stringify(tab), extensionId]).catch(() => {});
  }
}

export async function confirmMacExtensionUninstall(binding, extensionId, api = native, extensionName) {
  eligible(binding, extensionId, binding.profilePath);
  const { profileProcessState } = await import('./install-native-profile-template.mjs');
  const state = await profileProcessState(binding.profilePath, binding.browser);
  if (!state.processes.length) throw failure('The bound Chrome data directory has no running browser process.');
  const capture = await api.jxa('capture', [JSON.stringify({ candidatePids: state.processes.map(process => process.pid) })]);
  const result = await api.nativeStep('uninstall-confirm', capture, binding, extensionId, binding.profilePath,
    undefined, extensionName);
  return { method: 'macOS-Chrome-native-confirmation', ...result };
}
