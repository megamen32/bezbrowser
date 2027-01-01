import test from 'node:test';
import assert from 'node:assert/strict';
import { withMacExtensionReload, withMacExtensionInstall, withMacStoreInstall, withMacDeveloperMode, checkMacConsoleSession, checkMacAccessibility } from '../scripts/extension-worker-macos-reload.mjs';

const id = 'abcdefghijklmnopabcdefghijklmnop';
const directory = '/Users/fixture/extensions/demo';
const binding = { identity: { platform: 'darwin', browser: 'chrome', directory: 'Profile 2' },
  executable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  profilePath: '/Users/fixture/Chrome/Profile 2' };

function fixture({ onNative, onClose } = {}) {
  const steps = [], pressed = [], closed = [];
  let tabId = 6;
  const api = {
    async openOwnedTab(target, check) {
      assert.equal(target, binding);
      steps.push('open');
      return { pid: 5, windowId: 6, tabId: ++tabId, check };
    },
    async jxa(action, args) {
      steps.push(action);
      if (action === 'close') { closed.push(JSON.parse(args[0]).tabId); onClose?.(); }
      return {};
    },
    async navigate(tab, url) {
      assert.equal(tab.pid, 5);
      assert.match(url, /^chrome:\/\/extensions\//);
      steps.push('detail');
    },
    async nativeStep(mode, tab) {
      steps.push(mode);
      if (mode === 'press') pressed.push(tab.tabId);
      onNative?.(mode, tab);
      return { status: mode === 'press' ? 'reloaded' : 'ready' };
    },
  };
  const run = work => withMacExtensionReload(binding, id, directory, work, api);
  return { steps, pressed, closed, run, api };
}

test('stages and reloads using the same physically verified, owned tab', async () => {
  const { steps, pressed, closed, run } = fixture();
  const result = await run(async reload => { steps.push('stage'); return reload(); });
  assert.deepEqual(steps, ['open', 'profile', 'detail', 'probe', 'stage', 'press', 'close']);
  assert.deepEqual(pressed, [7]);
  assert.deepEqual(closed, [7]);
  assert.equal(result.reloadScope, 'extension');
  assert.equal(result.reloadEvidence, 'chrome-success-notification');
});

test('invalid target and failed profile proof never enter the file transaction', async () => {
  const { api, steps, closed, run } = fixture({ onNative() { throw new Error('Profile path mismatch'); } });
  await assert.rejects(withMacExtensionReload(binding, 'invalid', directory, assert.fail, api),
    { code: 'EXTENSION_RELOAD_UNAVAILABLE' });
  assert.deepEqual(steps, []);
  await assert.rejects(run(assert.fail), e => e.details.dispatched === false);
  assert.deepEqual(steps, ['open', 'profile', 'close']);
  assert.deepEqual(closed, [7]);
});

test('cleanup runs when staging throws and its own error preserves the primary failure', async () => {
  const { run, closed, pressed } = fixture({ onClose() { throw new Error('Apple Events unavailable'); } });
  const error = Object.assign(new Error('Package changed'), { code: 'PACKAGE_CHANGED' });
  await assert.rejects(run(async () => { throw error; }), e =>
    e === error && e.code === 'PACKAGE_CHANGED' && Boolean(e.details.uiCleanupWarning));
  assert.deepEqual(closed, [7]);
  assert.deepEqual(pressed, []);
});

test('cleanup failure is reported without discarding Chrome action evidence', async () => {
  const { run } = fixture({ onClose() { throw new Error('Apple Events unavailable'); } });
  const result = await run(reload => reload());
  assert.equal(result.reloadEvidence, 'chrome-success-notification');
  assert.match(result.uiCleanupWarning, /cleanup/);
});

test('explicit Chrome rejection reacquires and verifies a fresh native tab for rollback', async () => {
  const rejection = Object.assign(new Error('Rejected'), { code: 'EXTENSION_RELOAD_FAILED',
    details: { dispatched: true, outcomeUnknown: false } });
  const { run, steps, closed, pressed } = fixture({ onNative(mode, tab) {
    if (mode === 'press' && tab.tabId === 7) throw rejection;
  } });
  const result = await run(async reload => {
    await assert.rejects(reload(), error => error === rejection);
    steps.push('restore-files');
    return reload();
  });
  assert.equal(result.reloadEvidence, 'chrome-success-notification');
  assert.deepEqual(pressed, [7, 8]);
  assert.deepEqual(closed, [7, 8]);
  assert.deepEqual(steps, ['open', 'profile', 'detail', 'probe', 'press', 'restore-files', 'close',
    'open', 'profile', 'detail', 'probe', 'press', 'close']);
});

test('an uncertain post-click result can never issue a second native press', async () => {
  const { run, steps, pressed } = fixture({ onNative(mode) {
    if (mode === 'press') throw Object.assign(new Error('No Chrome receipt'), { code: 'OUTCOME_UNKNOWN',
      details: { dispatched: true, outcomeUnknown: true } });
  } });
  await run(async reload => {
    await assert.rejects(reload(), { code: 'OUTCOME_UNKNOWN' });
    await assert.rejects(reload(), { code: 'OUTCOME_UNKNOWN' });
  });
  assert.deepEqual(pressed, [7]);
  assert.equal(steps.at(-1), 'close');
});

test('Chrome marker capture, attach and cleanup ignore preexisting and user-navigated tabs', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const script = await readFile(new URL('../scripts/macos-extension-tab.jxa', import.meta.url), 'utf8');
  const marker = 'file:///private/tmp/fixture-probe.html', check = 'chrome://version/#bezbrowser-11';
  const windows = [];
  let clock = 0;
  function makeWindow(wid, initial) {
    const tabs = [], w = {
      id: () => wid, selected: 0, activeTab: () => tabs[w.selected], tabs: () => tabs,
      set activeTabIndex(oneBased) { w.selected = oneBased - 1; },
      set index(oneBased) { windows.splice(windows.indexOf(w), 1); windows.splice(oneBased - 1, 0, w); },
      add(tid, url) {
        let current = url;
        const t = { id: () => tid, get url() { return () => current; }, set url(value) { current = value; },
          close() { tabs.splice(tabs.indexOf(t), 1); if (!tabs.length) windows.splice(windows.indexOf(w), 1); } };
        tabs.push(t);
        return t;
      },
    };
    w.tabs.id = () => tabs.map(t => String(t.id()));
    for (const [tid, url] of initial) w.add(tid, url);
    windows.push(w);
    return w;
  }
  const existing = makeWindow(19, [[100, 'chrome://newtab/']]);
  const chrome = { running: () => true, windows: () => windows, activate() {} };
  const gui = { unixId: () => 77, frontmost: () => true, bundleIdentifier: () => 'com.google.Chrome' };
  const system = { applicationProcesses: {
    whose: query => query.bundleIdentifier ? () => [gui] : [{ bundleIdentifier: () => 'com.google.Chrome' }] } };
  const invoke = runInNewContext(script + ';run', {
    Application: name => name === 'com.google.Chrome' ? chrome : system,
    Date: { now: () => clock }, delay() { clock += 2000; },
  });
  const capture = JSON.parse(invoke(['capture', JSON.stringify({ candidatePids: [77, 78] })]));
  assert.deepEqual(capture.previousTabIds, [100]);
  const context = JSON.stringify({ ...capture, marker, check });
  existing.activeTab().url = marker;
  const cold = makeWindow(20, [[101, 'chrome://newtab/'], [102, marker]]);
  const acquired = JSON.parse(invoke(['attach', context]));
  assert.equal(acquired.windowId, 20);
  assert.equal(acquired.tabId, 102);
  assert.equal(cold.activeTab().url(), check);
  assert.equal(existing.activeTab().url(), marker);
  invoke(['detail', JSON.stringify(acquired), id]);
  assert.equal(cold.activeTab().url(), 'chrome://extensions/?id=' + id);
  cold.activeTab().url = 'https://example.test/my-work';
  invoke(['close', JSON.stringify(acquired), id]);
  assert.deepEqual(cold.tabs.id(), ['101', '102']);
  invoke(['cancel', context]);
  assert.deepEqual(existing.tabs.id(), ['100']);
  assert.deepEqual(cold.tabs.id(), ['101', '102']);
});

async function chromeGuiFixture(initialProcesses) {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const script = await readFile(new URL('../scripts/macos-extension-tab.jxa', import.meta.url), 'utf8');
  let processes = initialProcesses, windowReads = 0;
  const chrome = { running: () => true, windows: () => { windowReads++; return []; } };
  const system = { applicationProcesses: { whose(query) {
    if (query.bundleIdentifier) return () => processes.filter(process => process.bundle === query.bundleIdentifier)
      .map(process => ({ unixId: () => process.pid, bundleIdentifier: () => process.bundle }));
    if (query.frontmost) return [{ bundleIdentifier: () => 'com.google.Chrome' }];
    assert.fail('Unexpected process query');
  } } };
  const invoke = runInNewContext(script + ';run', {
    Application: name => name === 'com.google.Chrome' ? chrome : system,
  });
  return {
    invoke,
    capture: candidatePids => JSON.parse(invoke(['capture', JSON.stringify({ candidatePids })])),
    replaceProcesses(next) { processes = next; windowReads = 0; },
    windowReads: () => windowReads,
  };
}

test('capture accepts one exact Chrome GUI process among multiple bound OS process candidates', async () => {
  const gui = await chromeGuiFixture([{ pid: 77, bundle: 'com.google.Chrome' }, { pid: 90, bundle: 'com.example.Other' }]);
  const captured = gui.capture([78, 77]);
  assert.equal(captured.pid, 77);
  assert.deepEqual(captured.previousTabIds, []);
});

test('capture rejects two Chrome GUI processes even if only one belongs to the bound candidate set', async () => {
  const gui = await chromeGuiFixture([{ pid: 77, bundle: 'com.google.Chrome' }, { pid: 88, bundle: 'com.google.Chrome' }]);
  assert.throws(() => gui.capture([77, 78]), /exactly one Google Chrome GUI process/);
  assert.equal(gui.windowReads(), 0);
});

test('capture rejects a foreign GUI PID or a different bundle with a bound PID', async () => {
  const gui = await chromeGuiFixture([{ pid: 88, bundle: 'com.google.Chrome' }]);
  assert.throws(() => gui.capture([77, 78]), /differs from the bound profile owners/);
  assert.equal(gui.windowReads(), 0);
  gui.replaceProcesses([{ pid: 77, bundle: 'com.google.Chrome.canary' }]);
  assert.throws(() => gui.capture([77, 78]), /exactly one Google Chrome GUI process/);
  assert.equal(gui.windowReads(), 0);
});

test('attach, navigate and cleanup reject a changed or ambiguous GUI process after capture', async () => {
  const gui = await chromeGuiFixture([{ pid: 77, bundle: 'com.google.Chrome' }]);
  const handle = JSON.stringify({ ...gui.capture([77, 78]), windowId: 19, tabId: 100,
    marker: 'file:///private/tmp/owned-probe.html', check: 'chrome://version/#owned' });
  for (const [processes, message] of [
    [[{ pid: 78, bundle: 'com.google.Chrome' }], /Chrome process changed/],
    [[{ pid: 77, bundle: 'com.google.Chrome' }, { pid: 88, bundle: 'com.google.Chrome' }], /exactly one Google Chrome GUI process/],
  ]) {
    gui.replaceProcesses(processes);
    for (const action of ['attach', 'navigate', 'close', 'cancel'])
      assert.throws(() => gui.invoke([action, handle, 'chrome://extensions/']), message);
    assert.equal(gui.windowReads(), 0);
  }
});

test('only the confirmed lock of the bound active macOS console user prevents preflight', async () => {
  const active = { kCGSSessionUserIDKey: 501, kCGSSessionOnConsoleKey: true, kCGSessionLoginDoneKey: true };
  const locked = { ...active, CGSSessionScreenIsLocked: true };
  await assert.rejects(checkMacConsoleSession(501, async () => [locked]), error =>
    error.code === 'MACOS_SESSION_LOCKED' && error.details.dispatched === false &&
    error.details.outcomeUnknown === false && error.details.actionMayHaveOccurred === false);
  assert.equal(await checkMacConsoleSession(501, async () => [active, { ...locked, kCGSSessionUserIDKey: 502 }]), 'unlocked');
  assert.equal(await checkMacConsoleSession(501, async () => [{ ...locked, kCGSSessionOnConsoleKey: false }]), 'unknown');
  assert.equal(await checkMacConsoleSession(501, async () => [{ ...locked, CGSSessionScreenIsLocked: 'true' }]), 'unknown');
  assert.equal(await checkMacConsoleSession(501, async () => { throw new Error('Property not available'); }), 'unknown');
});


test('a failed install profile check never reaches the install boundary', async () => {
  const unknown = Object.assign(new Error('Profile helper timed out'), {
    code: 'OUTCOME_UNKNOWN', details: { dispatched: true, outcomeUnknown: true },
  });
  const { api, steps, closed } = fixture({ onNative(mode) {
    if (mode === 'profile') throw unknown;
  } });
  await assert.rejects(withMacExtensionInstall(binding, {
    extensionId: id, directory, mode: 'unpacked', beforeInstall: assert.fail,
  }, api), error => error === unknown);
  assert.deepEqual(steps, ['open', 'profile', 'close']);
  assert.deepEqual(closed, [7]);
});

test('install persists its mutation boundary before an unknown native result and never repeats it', async () => {
  let phase = 'preparing-source';
  const unknown = Object.assign(new Error('Install response was lost'), {
    code: 'OUTCOME_UNKNOWN', details: { dispatched: true, outcomeUnknown: true },
  });
  const { api, steps, closed } = fixture({ onNative(mode) {
    if (mode === 'install') {
      assert.equal(phase, 'installing-extension');
      throw unknown;
    }
  } });
  await assert.rejects(withMacExtensionInstall(binding, {
    extensionId: id, directory, mode: 'unpacked',
    async beforeInstall() {
      await Promise.resolve();
      phase = 'installing-extension';
      steps.push('journal');
    },
  }, api), error => error === unknown);
  assert.deepEqual(steps, ['open', 'profile', 'detail', 'journal', 'install', 'close']);
  assert.deepEqual(closed, [7]);
});

test('Store install waits for the profile even when the Add extension press loses focus', async () => {
  const url = `https://chromewebstore.google.com/detail/${id}`;
  const dispatched = Object.assign(new Error('Chrome lost focus.'), { code: 'OUTCOME_UNKNOWN', details: { dispatched: true } });
  const denied = Object.assign(new Error('Chrome did not show a dialog.'), { code: 'EXTENSION_RELOAD_UNAVAILABLE' });
  const missing = Object.assign(new Error('The profile does not hold this extension.'), { code: 'NATIVE_REGISTRATION_NOT_OBSERVED' });
  for (const [stepError, profileError, expectedError, verify] of [
    [undefined, undefined, undefined, true], [dispatched, undefined, undefined, true],
    [undefined, missing, missing.code, true], [dispatched, missing, 'OPERATION_OUTCOME_UNKNOWN', true],
    [denied, undefined, denied.code, false],
  ]) {
    const { api, steps } = fixture();
    api.navigate = async (_tab, target) => { assert.equal(target, url); steps.push('navigate'); };
    const nativeStep = api.nativeStep;
    api.nativeStep = async (mode, tab) => {
      const receipt = await nativeStep(mode, tab);
      if (mode !== 'store') return receipt;
      if (stepError) throw stepError;
      return { status: 'confirmed' };
    };
    const install = withMacStoreInstall(binding, { extensionId: id, url }, async () => {
      steps.push('verify');
      if (profileError) throw profileError;
      return { installed: true, preferenceStore: 'Secure Preferences' };
    }, api);
    if (expectedError) await assert.rejects(install, { code: expectedError });
    else {
      const result = await install;
      assert.equal(result.installed, true);
      assert.equal(result.ui.nativeRegistration, 'observed');
      assert.equal(result.ui.preferenceStore, 'Secure Preferences');
      assert.equal(result.ui.status, stepError ? undefined : 'confirmed');
    }
    assert.deepEqual(steps, ['open', 'profile', 'navigate', 'store', 'close', ...(verify ? ['verify'] : [])]);
  }
});

test('a failed install journal write prevents the native install', async () => {
  const failed = new Error('Journal write failed');
  const { api, steps } = fixture();
  await assert.rejects(withMacExtensionInstall(binding, {
    extensionId: id, directory, mode: 'unpacked', beforeInstall() { throw failed; },
  }, api), error => error === failed);
  assert.deepEqual(steps, ['open', 'profile', 'detail', 'close']);
});

test('Developer mode is switched on the extensions page of the verified profile, and the tab is always closed', async () => {
  const { api, steps, closed } = fixture();
  assert.equal((await withMacDeveloperMode(binding, id, directory, api)).status, 'ready');
  assert.deepEqual(steps, ['open', 'profile', 'detail', 'developer', 'close']);
  assert.deepEqual(closed, [7]);
  const failing = fixture({ onNative(mode) { if (mode === 'developer') throw new Error('Chrome did not show Developer mode as on.'); } });
  await assert.rejects(withMacDeveloperMode(binding, id, directory, failing.api), /did not show/);
  assert.deepEqual(failing.closed, [7]);
});

test('missing Accessibility is refused before Chrome is touched, and an unreadable answer is not a refusal', async () => {
  await assert.rejects(checkMacAccessibility(async () => false), error =>
    error.code === 'MACOS_PERMISSION_REQUIRED' && error.message.includes(process.execPath) && error.details.dispatched === false);
  await checkMacAccessibility(async () => true);
  await checkMacAccessibility(async () => { throw new Error('osascript failed'); });
});

test('permission preflight reports all confirmed missing permissions without treating unknown as denial', async () => {
  const { checkMacPermissions } = await import('../scripts/extension-worker-macos-reload.mjs');
  const automation = async () => ({ 'com.google.Chrome': -1744, 'com.apple.systemevents': -1743 });
  await assert.rejects(checkMacPermissions(async () => false, automation), error => {
    assert.equal(error.code, 'MACOS_PERMISSION_REQUIRED');
    assert.equal(error.details.dispatched, false);
    assert.deepEqual(error.details.missingPermissions, [
      { permission: 'Accessibility' },
      { permission: 'Automation', target: 'Google Chrome' },
      { permission: 'Automation', target: 'System Events' },
    ]);
    for (const name of ['Accessibility', 'Automation', 'Google Chrome', 'System Events']) assert.ok(error.message.includes(name));
    return true;
  });
  await checkMacPermissions(async () => true, async () => ({ 'com.google.Chrome': -600, 'com.apple.systemevents': 0 }));
  await checkMacPermissions(async () => { throw Error('unreadable'); }, async () => { throw Error('unreadable'); });
});

test('only a killed first capture with confirmed Automation evidence names permission', async () => {
  const { runMacAppleEvents } = await import('../scripts/extension-worker-macos-reload.mjs');
  const timeout = Object.assign(new Error('osascript timed out'), { killed: true, signal: 'SIGTERM', stderr: '' });
  const denied = async () => ({ 'com.google.Chrome': -1743, 'com.apple.systemevents': 0 });
  const fail = async () => { throw timeout; };
  await assert.rejects(runMacAppleEvents('capture', fail, denied), error =>
    error.code === 'MACOS_PERMISSION_REQUIRED' && error.details.permission === 'Automation' &&
    error.details.missingPermissions[0].target === 'Google Chrome' && error.details.dispatched === false);
  await assert.rejects(runMacAppleEvents('capture', fail, async () => ({ 'com.google.Chrome': 0 })), error => error === timeout);
  await assert.rejects(runMacAppleEvents('attach', fail, denied), error => error === timeout);
  const unrelated = Object.assign(new Error('osascript syntax error'), { stderr: 'Syntax error (-2740)' });
  await assert.rejects(runMacAppleEvents('capture', async () => { throw unrelated; }, denied), error => error === unrelated);
});

test('not-yet-requested consent may use the ordinary first capture prompt, without granting anything', async () => {
  const { checkMacPermissions, runMacAppleEvents } = await import('../scripts/extension-worker-macos-reload.mjs');
  const pending = { 'com.google.Chrome': -1744, 'com.apple.systemevents': -1744 };
  const observed = await checkMacPermissions(async () => true, async () => pending);
  assert.deepEqual(observed.automation, pending);
  const timeout = Object.assign(new Error('osascript timed out'), { killed: true, signal: 'SIGTERM', stderr: '' });
  await assert.rejects(runMacAppleEvents('capture', async () => { throw timeout; }, async () => undefined, observed.automation), error => {
    assert.equal(error.code, 'MACOS_PERMISSION_REQUIRED');
    assert.deepEqual(error.details.missingPermissions, [
      { permission: 'Automation', target: 'Google Chrome' }, { permission: 'Automation', target: 'System Events' },
    ]);
    return true;
  });
});
