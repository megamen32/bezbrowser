// Linux X11 extension management uses a temporary Chrome window without restarting the browser.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { EXTENSIONS_URL, FOLDER_DIALOG, INSTALL_KEYS, LINUX_UI_METHOD, focusVerdict, ownedWindow,
  pageVerdict, registrationVerdict, removalLaunch, removalNeedsProfileCheck, removalStepFailure, removalVerificationFailure, removalWindow } from './lib/extension-linux-ui-policy.mjs';

const execute = promisify(execFile);
const step = fileURLToPath(new URL('./linux-extension-remove.py', import.meta.url));
const TIMING = { openMs: 10000, pageMs: 10000, settleMs: 2500, keyMs: 350, toggleMs: 800, dialogMs: 8000,
  closeMs: 8000, entryMs: 500, registrationMs: 30000, preferenceMs: 12000, pollMs: 250 };
const fail = (code, message) => Object.assign(new Error(message), { code });
const unavailable = message => Object.assign(fail('FAST_INSTALL_UNAVAILABLE', message),
  { details: { dispatched: false, outcomeUnknown: false, actionMayHaveOccurred: false } });
const uncertain = (code, message) => Object.assign(fail(code, message), { details: { dispatched: true, outcomeUnknown: true, actionMayHaveOccurred: true } });
const ids = stdout => stdout.split('\n').map(line => line.trim()).filter(Boolean).map(Number).filter(Number.isSafeInteger).sort((a, b) => a - b);
const none = error => { if (Number(error.code) === 1) return ''; throw error; };

export function createLinuxDesktop({ run = execute, wait = delay, env = process.env } = {}) {
  const options = { env, maxBuffer: 1024 * 1024 };
  const xdo = (args, timeout = 15000) => run('xdotool', args, { ...options, timeout });
  const windows = async args => [...new Set(ids((await xdo(['search', ...args]).catch(none)).stdout))];
  const desktop = {
    windows: async pids => [...new Set((await Promise.all(pids.map(pid => windows(['--pid', String(pid)])))).flat())],
    visible: async () => windows(['--onlyvisible', '--name', '.+']),
    title: async windowId => (await xdo(['getwindowname', String(windowId)])).stdout.trim(),
    async visibleTitles(windowIds) {
      const visible = await desktop.visible();
      return Promise.all(windowIds.filter(id => visible.includes(id))
        .map(async id => ({ id, title: await desktop.title(id).catch(() => '') })));
    },
    exists: async windowId => { try { await desktop.title(windowId); return true; } catch { return false; } },
    async tools() {
      const present = async (tool, args) => { try { await run(tool, args, { ...options, timeout: 5000 }); return true; } catch { return false; } };
      return { xdotool: await present('xdotool', ['version']), xprop: await present('xprop', ['-version']) };
    },
    async open(pids, before, executable, args, select = ownedWindow) {
      const child = spawn(executable, args, { detached: true, stdio: 'ignore', env });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      child.unref();
      for (const end = Date.now() + TIMING.openMs; Date.now() < end; await wait(TIMING.pollMs)) {
        const plan = await select(before, await desktop.windows(pids));
        if (plan.action !== 'wait') return plan;
      }
      return { action: 'fail', code: 'OWNED_WINDOW_NOT_IDENTIFIED', message: 'Chrome did not open a window for the selected profile.' };
    },
    async focus(windowId) {
      await xdo(['windowactivate', '--sync', String(windowId)], 3000).catch(() => {});
      await xdo(['windowfocus', String(windowId)]);
      try {
        return { active: Number((await xdo(['getactivewindow'])).stdout.trim()), focus: Number((await xdo(['getwindowfocus'])).stdout.trim()) };
      } catch { return { active: undefined, focus: undefined }; }
    },
    // Text and keys go only to a window whose active and input focus were both rechecked first.
    async enter(windowId, args, timeout) {
      if (focusVerdict({ ...await desktop.focus(windowId), wanted: windowId }) !== 'ready')
        throw fail('WINDOW_NOT_FOCUSED', 'Chrome did not focus the extension-management window; nothing was sent to it.');
      await xdo(args, timeout);
      await wait(args[0] === 'key' && args[2] === 'space' ? TIMING.toggleMs : TIMING.keyMs);
    },
    key: (windowId, key) => desktop.enter(windowId, ['key', '--clearmodifiers', key]),
    type: (windowId, text) => desktop.enter(windowId, ['type', '--clearmodifiers', '--delay', '20', text]),
    async remove(windowId, url) {
      if (focusVerdict({ ...await desktop.focus(windowId), wanted: windowId }) !== 'ready')
        throw fail('WINDOW_NOT_FOCUSED', 'Chrome did not focus the extension-management window.');
      const { stdout } = await xdo(['getwindowpid', String(windowId)]);
      try {
        await run('/usr/bin/python3', [step, stdout.trim(), String(windowId), url], { ...options, timeout: 50000 });
      } catch (error) {
        const { dispatched, message } = removalStepFailure(error.stderr);
        throw dispatched ? uncertain('OPERATION_OUTCOME_UNKNOWN', message) : fail('FAST_UNINSTALL_UNAVAILABLE', message);
      }
    },
    // New modal dialog windows of the owned window. Windows of other applications are ignored.
    async dialogs(owned, known) {
      const added = (await desktop.visible()).filter(windowId => !known.includes(windowId));
      const described = await Promise.all(added.map(async windowId => {
        const { stdout } = await run('xprop', ['-id', String(windowId), 'WM_TRANSIENT_FOR', '_NET_WM_WINDOW_TYPE'], options);
        const target = stdout.match(/WM_TRANSIENT_FOR\(WINDOW\): window id # (\S+)/);
        return { transientFor: target ? Number(target[1]) : undefined, types: [...stdout.matchAll(/_NET_WM_WINDOW_TYPE_\w+/g)].map(match => match[0]) };
      }));
      return added.filter((_, index) => described[index].transientFor === owned && described[index].types.includes(FOLDER_DIALOG));
    },
  };
  return desktop;
}

export const nativeLinuxApi = { desktop: () => createLinuxDesktop(), wait: delay, nonce: randomUUID };

// One observation is always made, even with a zero budget.
async function until(wait, read, ready, timeoutMs, pollMs) {
  for (const end = Date.now() + timeoutMs;; await wait(pollMs)) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() >= end) return undefined;
  }
}

export async function withLinuxExtensionInstall({ extensionId, directory, previousPath, executable, launch, profileName,
  developerMode, beforeInstall, readEntry, readDeveloperMode }, api) {
  const { wait } = api;
  const timing = { ...TIMING, ...api.timing };
  const support = await api.support();
  if (!support.ok) throw unavailable(support.message);
  const pids = (await api.processes()).map(process => process.pid);
  if (!pids.length) throw unavailable('The bound Chrome data directory has no running browser process.');
  const desktop = api.desktop();
  const others = await desktop.windows(pids);
  let owned, dialog, result, attempts = 0, profileTitle, cleanupWarning;
  const gone = windowId => until(wait, () => desktop.exists(windowId), value => value === false, timing.closeMs, timing.pollMs);
  const go = async url => {
    const first = await desktop.title(owned);
    await desktop.key(owned, 'ctrl+l');
    await desktop.type(owned, url);
    await desktop.key(owned, 'Delete');
    await desktop.key(owned, 'Return');
    const page = await until(wait, async () => pageVerdict({ title: await desktop.title(owned), previous: [first], profileName }),
      value => value.action !== 'wait', timing.pageMs, timing.pollMs);
    if (page?.action !== 'ready') throw fail(page?.code ?? 'EXTENSIONS_PAGE_NOT_OPEN', page?.message ?? 'Chrome did not open the requested page.');
    profileTitle = page.profileTitle;
  };
  try {
    const plan = await desktop.open(pids, others, executable, launch);
    if (plan.action !== 'use') throw unavailable(plan.message);
    owned = plan.windowId;
    for (; !dialog;) {
      if (++attempts > 2) throw fail('EXTENSION_DIALOG_NOT_OPEN', 'Chrome did not open the Load unpacked folder dialog after two attempts.');
      // A fresh navigation gives the page its initial focus order.
      if (attempts > 1) await go('about:blank');
      await go(EXTENSIONS_URL);
      await wait(timing.settleMs);
      await beforeInstall();
      const keys = INSTALL_KEYS(developerMode);
      for (const key of keys) await desktop.key(owned, key);
      const found = await until(wait, () => desktop.dialogs(owned, [...others, owned]), value => value.length > 0, timing.dialogMs, timing.pollMs);
      if (found?.length > 1) throw fail('UNEXPECTED_WINDOW', 'Chrome opened more than one dialog for the extension-management window.');
      [dialog] = found ?? [];
      // A Developer mode toggle that registered only in memory is read back once Chrome flushes the preference.
      if (!dialog && keys.includes('space')) developerMode = await until(wait, readDeveloperMode, value => value === true, timing.preferenceMs, timing.pollMs) ?? false;
    }
    // The leading slash opens the location entry of the folder dialog; characters typed while it
    // opens are dropped, so the rest of the path follows only after it is ready.
    await wait(timing.entryMs);
    await desktop.type(dialog, '/');
    await wait(timing.entryMs);
    await desktop.type(dialog, directory.slice(1) + '/');
    await desktop.key(dialog, 'Return');
    if (await gone(dialog) === undefined) throw uncertain('FOLDER_NOT_ACCEPTED', 'The folder dialog stayed open after the extension directory was submitted.');
    const entry = await until(wait, () => readEntry(extensionId), value => registrationVerdict({ entry: value, directory, previousPath }).action !== 'wait', timing.registrationMs, timing.pollMs);
    const verdict = registrationVerdict({ entry, directory, previousPath });
    if (verdict.action !== 'ready') throw uncertain(verdict.code ?? 'NATIVE_REGISTRATION_NOT_OBSERVED',
      verdict.message ?? 'The extension registration was not observed in the profile after the folder was submitted.');
    result = { method: LINUX_UI_METHOD, installScope: 'extension', attempts, profileTitle, nativeRegistration: 'observed',
      preferenceStore: entry.preferenceStore, creationFlags: entry.creationFlags };
  } finally {
    if (dialog && await desktop.exists(dialog)) {
      await desktop.key(dialog, 'Escape').catch(() => {});
      if (await gone(dialog) === undefined) cleanupWarning = 'Chrome left the extension folder dialog open.';
    }
    // The temporary window is closed only while it is the focused window and Chrome keeps another one.
    const closable = owned && others.length && !(dialog && await desktop.exists(dialog));
    if (!closable || focusVerdict({ ...await desktop.focus(owned).catch(() => ({})), wanted: owned }) !== 'ready')
      cleanupWarning ??= 'The temporary extension-management window was left open.';
    else {
      await desktop.key(owned, 'ctrl+w').catch(() => {});
      if (await gone(owned) === undefined) cleanupWarning ??= 'Chrome kept the temporary extension-management window open.';
    }
  }
  return cleanupWarning ? { ...result, uiCleanupWarning: cleanupWarning } : result;
}

// Address controls by accessible role and document URI, not by screen coordinates or tab order.
export async function withLinuxExtensionRemoval({ extensionId, executable, launch, profileName, beforeRemove, verifyRemoval }, api) {
  const support = await api.support();
  if (!support.ok) throw fail('FAST_UNINSTALL_UNAVAILABLE', support.message.replaceAll('install', 'uninstall'));
  const desktop = api.desktop();
  const timing = { ...TIMING, ...api.timing };
  const pids = (await api.processes()).map(({ pid }) => pid);
  const visible = await desktop.visible();
  // Every window of the bound browser, visible or not: only a window this launch adds can belong to this removal.
  const before = await desktop.windows(pids);
  const others = before.filter(id => visible.includes(id));
  if (!others.length) throw fail('FAST_UNINSTALL_UNAVAILABLE', 'No open X11 window for the bound Chrome data directory.');
  const detailsUrl = EXTENSIONS_URL + '?id=' + extensionId;
  const { marker, url } = removalLaunch(api.nonce());
  let owned, uiCleanupWarning, failure;
  try {
    const opened = await desktop.open(pids, before, executable, [...launch, url], async (previous, current) =>
      removalWindow({ before: previous, windows: await desktop.visibleTitles(current), marker, profileName }));
    if (opened.action !== 'use') throw fail(opened.code, opened.message);
    owned = opened.windowId;
    // Chrome doesn't accept chrome://extensions/ as a desktop launch URL; navigate from the owned tab.
    await desktop.key(owned, 'ctrl+l');
    await desktop.type(owned, detailsUrl);
    await desktop.key(owned, 'Delete');
    await desktop.key(owned, 'Return');
    await beforeRemove();
    failure = await desktop.remove(owned, detailsUrl).catch(error => error);
  } finally {
    // Even on a navigation failure, only the window identified by the launch marker can be closed.
    if (owned) {
      const otherWindow = (await Promise.all(others.map(id => desktop.exists(id)))).some(Boolean);
      if (otherWindow) await desktop.key(owned, 'ctrl+w').catch(() => {});
      if (await until(api.wait, () => desktop.exists(owned), value => value === false, timing.closeMs, timing.pollMs) === undefined)
        uiCleanupWarning = 'The temporary extension-management window was left open.';
    }
  }
  if (!removalNeedsProfileCheck(failure)) throw failure;
  // The dialog can disappear before our first confirmation attempt. Only the bound profile
  // tells us whether a dispatched removal actually finished.
  const registration = await verifyRemoval().catch(error => { throw removalVerificationFailure(failure, error); });
  return { method: LINUX_UI_METHOD, uninstallScope: 'extension', ...registration,
    ...(uiCleanupWarning ? { uiCleanupWarning } : {}) };
}
