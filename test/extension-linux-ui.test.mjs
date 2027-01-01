import test from 'node:test';
import assert from 'node:assert/strict';
import { FOLDER_DIALOG, INSTALL_KEYS, LINUX_UI_METHOD, developerModeSetting, developerModeValue, focusVerdict, linuxUiSupport, ownedWindow,
  pageVerdict, registrationVerdict, removalLaunch, removalNeedsProfileCheck, removalStepFailure, removalVerificationFailure, removalWindow } from '../scripts/lib/extension-linux-ui-policy.mjs';
import { withLinuxExtensionInstall, withLinuxExtensionRemoval } from '../scripts/extension-worker-linux-ui.mjs';

const linux = { platform: 'linux', family: 'chrome', display: ':0', tools: { xdotool: true, xprop: true } };
const code = expected => error => error.code === expected;

test('Linux UI install support names the missing requirement', () => {
  assert.deepEqual(linuxUiSupport(linux), { ok: true });
  for (const [change, expected] of [
    [{ platform: 'darwin' }, 'FAST_INSTALL_UNAVAILABLE'], [{ family: 'brave' }, 'FAST_INSTALL_UNAVAILABLE'],
    [{ display: '' }, 'DISPLAY_REQUIRED'], [{ tools: {} }, 'X11_TOOL_REQUIRED'], [{ tools: { xdotool: true } }, 'X11_TOOL_REQUIRED'],
  ]) {
    const verdict = linuxUiSupport({ ...linux, ...change });
    assert.equal(verdict.ok, false); assert.equal(verdict.code, expected, JSON.stringify(change));
  }
});

test('the owned window is the single window Chrome added for the selected profile', () => {
  assert.deepEqual(ownedWindow([1, 2], [1, 2]), { action: 'wait' });
  assert.deepEqual(ownedWindow([2, 1], [1, 3, 2]), { action: 'use', windowId: 3 });
  assert.equal(ownedWindow([1], [1, 4, 5]).code, 'OWNED_WINDOW_NOT_IDENTIFIED');
});

test('each removal launch carries its own marker in a local, scriptless page', () => {
  for (const nonce of ['nonce-one', 'nonce-two']) {
    const { marker, url } = removalLaunch(nonce);
    assert.equal(marker, 'BezBrowser removal ' + nonce);
    assert.match(url, /^data:text\/html,/);
    assert.equal(decodeURIComponent(url.split(',')[1]), '<title>' + marker + '</title>');
  }
});

test('removal ownership requires the launch marker in a single new window of the bound profile', () => {
  const marker = 'BezBrowser removal nonce-one';
  const window = (id, title) => ({ id, title });
  const marked = window(7, marker + ' - Google Chrome (Carevio)');
  const alreadyOpen = window(1, marker + ' - Google Chrome');
  const unrelated = window(8, 'Extensions - Google Chrome (Carevio)');
  for (const [windows, expected] of [
    [[alreadyOpen, unrelated, window(10, marker + '-different - Google Chrome')], { action: 'wait' }],
    [[alreadyOpen, marked, unrelated], { action: 'use', windowId: 7 }],
    [[window(7, marker), unrelated], { action: 'use', windowId: 7 }],
    [[marked, window(9, marker + ' - Google Chrome')], { action: 'fail', code: 'OWNED_WINDOW_NOT_IDENTIFIED' }],
    [[window(7, marker + ' - Google Chrome (Other)')], { action: 'fail', code: 'PROFILE_MISMATCH' }],
  ]) {
    const { message, ...plan } = removalWindow({ before: [1], windows, marker, profileName: 'Carevio' });
    assert.deepEqual(plan, expected);
  }
});

test('a removal failure needs profile reconciliation starting at the page press', () => {
  for (const [stderr, dispatched, message] of [
    [undefined, false, 'The Chrome accessibility step did not finish.'],
    ['The Remove extension label is not supported.\n', false, 'The Remove extension label is not supported.'],
    ['Remove page dispatch\nChrome did not expose a unique native Remove confirmation.\n', true,
      'Chrome did not expose a unique native Remove confirmation.'],
    ['Remove page dispatch\nRemove confirmation dispatch\n', true, 'Remove confirmation dispatch'],
  ]) {
    const failure = removalStepFailure(stderr);
    assert.deepEqual(failure, { dispatched, message });
    assert.equal(removalNeedsProfileCheck({ details: failure }), dispatched);
  }
  assert.equal(removalNeedsProfileCheck(undefined), true);
  assert.equal(removalNeedsProfileCheck(new Error('Before page press')), false);
});

test('a failed removal profile read is uncertain, not proof the extension was retained', () => {
  const missing = { code: 'NATIVE_UNINSTALL_NOT_OBSERVED' };
  const dispatched = { code: 'OPERATION_OUTCOME_UNKNOWN' };
  assert.equal(removalVerificationFailure(dispatched, missing), missing);
  assert.equal(removalVerificationFailure(undefined, missing), missing);
  for (const [profileError, cause] of [[new SyntaxError(), 'SyntaxError'], [{ code: 'EIO' }, 'EIO']]) {
    assert.equal(removalVerificationFailure(dispatched, profileError), dispatched);
    const error = removalVerificationFailure(undefined, profileError);
    assert.equal(error.code, 'OPERATION_OUTCOME_UNKNOWN');
    assert.deepEqual(error.details, { dispatched: true, outcomeUnknown: true, actionMayHaveOccurred: true, profileVerificationError: cause });
  }
});

test('removal uses only its marked window and verifies the profile after a page press', async () => {
  const marker = 'BezBrowser removal nonce-one';
  const details = 'chrome://extensions/?id=' + 'a'.repeat(32);
  const noConfirm = Object.assign(new Error('The dialog was gone before the native step confirmed it.'), {
    code: 'OPERATION_OUTCOME_UNKNOWN', details: { dispatched: true },
  });
  const unsupported = Object.assign(new Error('The Remove extension label is not supported.'), { code: 'FAST_UNINSTALL_UNAVAILABLE' });
  const stillRegistered = Object.assign(new Error('The profile still holds the extension.'), { code: 'NATIVE_UNINSTALL_NOT_OBSERVED' });
  for (const { ownedTitle = marker + ' - Google Chrome', stepError, profileError, expectedError, verify } of [
    { verify: true },
    { stepError: noConfirm, verify: true },
    { stepError: noConfirm, profileError: stillRegistered, expectedError: stillRegistered.code, verify: true },
    { stepError: noConfirm, profileError: new SyntaxError(), expectedError: noConfirm.code, verify: true },
    { profileError: new SyntaxError(), expectedError: noConfirm.code, verify: true },
    { stepError: unsupported, expectedError: unsupported.code },
    { ownedTitle: 'Extensions - Google Chrome', expectedError: 'OWNED_WINDOW_NOT_IDENTIFIED' },
  ]) {
    const events = [];
    let closed = false;
    const desktop = {
      visible: async () => [1],
      windows: async () => [1],
      visibleTitles: async () => [{ id: 2, title: 'Extensions - Google Chrome' }, { id: 3, title: ownedTitle }],
      open: async (_pids, before, _executable, args, select) => {
        assert.match(args.at(-1), /^data:text\/html,/);
        const plan = await select(before, [1, 2, 3]);
        return plan.action === 'wait' ? { action: 'fail', code: 'OWNED_WINDOW_NOT_IDENTIFIED' } : plan;
      },
      key: async (id, key) => { events.push([id, key]); if (key === 'ctrl+w') closed = true; },
      type: async (id, text) => { events.push([id, 'type', text]); },
      remove: async (id, url) => { events.push([id, 'remove', url]); if (stepError) throw stepError; },
      exists: async id => id === 1 || (id === 3 && !closed),
    };
    const run = () => withLinuxExtensionRemoval({
      extensionId: 'a'.repeat(32), executable: 'chrome', launch: ['--new-window'],
      beforeRemove: () => { events.push(['journal']); },
      verifyRemoval: async () => {
        events.push(['profile']);
        if (profileError) throw profileError;
        return { nativeRegistration: 'absent' };
      },
    }, {
      desktop: () => desktop, processes: async () => [{ pid: 7 }], support: async () => ({ ok: true }),
      wait: async () => {}, nonce: () => 'nonce-one', timing: { closeMs: 0 },
    });
    if (expectedError) await assert.rejects(run, code(expectedError));
    else assert.deepEqual(await run(), { method: LINUX_UI_METHOD, uninstallScope: 'extension', nativeRegistration: 'absent' });
    assert.deepEqual(events, ownedTitle.startsWith(marker) ? [[3, 'ctrl+l'], [3, 'type', details], [3, 'Delete'], [3, 'Return'],
      ['journal'], [3, 'remove', details], [3, 'ctrl+w'], ...(verify ? [['profile']] : [])] : []);
  }
});

test('keys, focus and page titles decide each install step', () => {
  assert.deepEqual(INSTALL_KEYS(false), ['Tab', 'space', 'Tab', 'Return']);
  assert.deepEqual(INSTALL_KEYS(true), ['Tab', 'Tab', 'Return']);
  assert.equal(focusVerdict({ active: 7, focus: 7, wanted: 7 }), 'ready');
  for (const where of [{ active: 8, focus: 7 }, { active: 7, focus: undefined }, { active: undefined, focus: undefined }])
    assert.equal(focusVerdict({ ...where, wanted: 7 }), 'unfocused');
  const title = { profileName: 'Carevio', previous: ['about:blank'] };
  assert.deepEqual(pageVerdict({ ...title, title: '' }), { action: 'wait' });
  assert.deepEqual(pageVerdict({ ...title, title: 'about:blank' }), { action: 'wait' });
  assert.deepEqual(pageVerdict({ ...title, title: 'срщьу - Поиск в Google - Google Chrome (Carevio)' }).code, 'ADDRESS_TEXT_MISMATCH');
  assert.deepEqual(pageVerdict({ ...title, title: 'x - Google Search - Google Chrome (Carevio)' }).code, 'ADDRESS_TEXT_MISMATCH');
  assert.deepEqual(pageVerdict({ ...title, title: 'Extensions - Google Chrome (Никита)' }).code, 'PROFILE_MISMATCH');
  assert.deepEqual(pageVerdict({ ...title, title: 'Extensions - Google Chrome (Carevio)' }), { action: 'ready', profileTitle: 'verified' });
  // A default-named profile gets no title suffix, so the page is accepted without a profile check.
  assert.deepEqual(pageVerdict({ ...title, title: 'about:blank - Google Chrome' }), { action: 'ready', profileTitle: 'absent' });
});

test('the native registration must match the prepared directory and be enabled and persistent', () => {
  const entry = { path: '/pkg', persistent: true, enabled: true };
  assert.deepEqual(registrationVerdict({ entry: undefined, directory: '/pkg' }), { action: 'wait' });
  assert.equal(registrationVerdict({ entry, directory: '/pkg' }).action, 'ready');
  assert.equal(registrationVerdict({ entry: { ...entry, path: '/old' }, directory: '/pkg', previousPath: '/old' }).action, 'wait');
  for (const earlier of [{ ...entry, persistent: false }, { ...entry, enabled: false }])
    assert.equal(registrationVerdict({ entry: earlier, directory: '/pkg', previousPath: '/pkg' }).action, 'wait');
  assert.equal(registrationVerdict({ entry, directory: '/pkg', previousPath: '/pkg' }).action, 'ready');
  for (const other of [{ ...entry, path: '/elsewhere' }, { ...entry, persistent: false }, { ...entry, enabled: false }])
    assert.equal(registrationVerdict({ entry: other, directory: '/pkg' }).code, 'NATIVE_REGISTRATION_NOT_OBSERVED');
});

test('Developer mode prefers the account value over the local one and defaults to off', () => {
  assert.equal(developerModeValue([]), false);
  assert.equal(developerModeSetting([{}, {}]), undefined);
  assert.equal(developerModeSetting([{}, { extensions: { ui: { developer_mode: false } } }]), false);
  assert.equal(developerModeSetting([{}, { account_values: { extensions: { ui: { developer_mode: true } } } }]), true);
  assert.equal(developerModeValue([{}]), false);
  assert.equal(developerModeValue([{ extensions: { ui: { developer_mode: true } } }]), true);
  assert.equal(developerModeValue([{ account_values: { extensions: { ui: { developer_mode: false } } }, extensions: { ui: { developer_mode: true } } }]), false);
});

const extensionId = 'a'.repeat(32), directory = '/packages/extension';
const ownedKeys = world => world.keys.filter(([id]) => id === 11).map(([, key]) => key);
// A scripted X server: the owned window, Chrome's focus order on chrome://extensions and the folder dialog.
function fixture(options = {}) {
  const suffix = options.suffix ?? ' (Carevio)';
  const world = { windows: new Map(), developerMode: options.developerMode ?? false, navigations: 0, reads: 0,
    installed: false, keys: [], typed: [], launched: undefined };
  if (options.otherWindows !== 0) world.windows.set(10, { pid: 1, title: 'ChatGPT - Google Chrome' + suffix });
  const focus = id => { if (!world.windows.has(id)) throw Object.assign(new Error('No window'), { code: 1 }); return { active: id, focus: id }; };
  const navigate = (window, url) => {
    window.omnibox = undefined;
    window.page = url === 'chrome://extensions/' && options.page !== 'search' ? 'extensions' : 'blank';
    window.title = (window.page === 'extensions' ? 'Расширения' : options.page === 'search' ? 'query - Поиск в Google' : 'about:blank') + ' - Google Chrome' + window.suffix;
    window.index = 0;
    if (window.page === 'extensions') world.navigations++;
  };
  const desktop = {
    windows: async pids => [...world.windows].filter(([, window]) => pids.includes(window.pid)).map(([id]) => id),
    visible: async () => [...world.windows.keys()],
    title: async id => { const window = world.windows.get(id); if (!window) throw Object.assign(new Error('No window'), { code: 1 }); return window.title; },
    exists: async id => world.windows.has(id),
    open: async (pids, before, executable, launch) => {
      world.launched = launch;
      world.windows.set(11, { pid: 1, title: 'about:blank - Google Chrome' + suffix, suffix, page: 'blank' });
      focus(11);
      return ownedWindow(before, await desktop.windows(pids));
    },
    focus: async id => { try { return focus(id); } catch { return { active: undefined, focus: undefined }; } },
    async key(id, key) {
      world.keys.push([id, key]);
      const window = world.windows.get(id);
      if (!window) throw Object.assign(new Error('No window'), { code: 1 });
      if (window.dialog) {
        if (key === 'Escape') { world.windows.delete(id); focus(11); }
        else if (key === 'Return' && world.typed.slice(-2).join('') === directory + '/') { world.windows.delete(id); focus(11); world.installed = true; }
      } else if (key === 'ctrl+l') window.omnibox = '';
      else if (key === 'ctrl+w') world.windows.delete(id);
      else if (key === 'Return' && window.omnibox !== undefined) navigate(window, window.omnibox);
      else if (key === 'Tab') window.index = (window.index ?? 0) + 1;
      else if (key === 'space' && window.index === 1 && (options.toggleRegistersOn ?? (() => true))(world.navigations)) world.developerMode = true;
      else if (key === 'Return' && window.page === 'extensions' && window.index === 2 && world.developerMode) {
        world.windows.set(12, { pid: 2, title: 'Выберите каталог расширения', dialog: true, transient: 11, types: [FOLDER_DIALOG] });
        focus(12);
      }
    },
    type: async (id, text) => {
      world.typed.push(text);
      const window = world.windows.get(id);
      if (window.omnibox !== undefined) window.omnibox += text;
    },
    dialogs: async (owned, known) => [...world.windows].filter(([id, window]) => !known.includes(id) && window.transient === owned).map(([id]) => id),
  };
  const entry = { extensionId, path: directory, persistent: true, enabled: true, preferenceStore: 'Preferences', creationFlags: 38 };
  const input = { extensionId, directory, executable: '/opt/google/chrome/chrome', launch: ['--new-window', 'about:blank'],
    profileName: 'Carevio', developerMode: options.developerMode ?? false,
    beforeInstall: options.beforeInstall ?? (() => {}),
    readEntry: async () => world.installed && world.reads++ >= (options.flushReads ?? 0) ? entry : undefined,
    readDeveloperMode: async () => { world.devReads = (world.devReads ?? 0) + 1; return world.developerMode && world.devReads > 1; } };
  const api = { desktop: () => desktop, processes: async () => options.processes ?? [{ pid: 1 }],
    support: async () => options.support ?? { ok: true }, wait: async () => {},
    timing: { pollMs: 0, pageMs: 0, dialogMs: 0, preferenceMs: 0, registrationMs: 0, closeMs: 0 } };
  return { world, desktop, input, api, run: () => withLinuxExtensionInstall(input, api) };
}

test('Linux UI install enables Developer mode, loads the unpacked folder and closes only its own window', async () => {
  const keysAtJournal = [];
  const f = fixture({ beforeInstall() { keysAtJournal.push(f.world.keys.length); } });
  const result = await f.run();
  assert.deepEqual(result, { method: LINUX_UI_METHOD, installScope: 'extension', attempts: 1, profileTitle: 'verified',
    nativeRegistration: 'observed', preferenceStore: 'Preferences', creationFlags: 38 });
  assert.deepEqual(ownedKeys(f.world), ['ctrl+l', 'Delete', 'Return', 'Tab', 'space', 'Tab', 'Return', 'ctrl+w']);
  assert.deepEqual(f.world.keys.filter(([id]) => id === 12).map(([, key]) => key), ['Return']);
  assert.deepEqual(f.world.typed, ['chrome://extensions/', '/', directory.slice(1) + '/']);
  assert.deepEqual(keysAtJournal, [3]);
  assert.deepEqual([...f.world.windows.keys()], [10]);
  assert.equal(f.world.launched.at(-1), 'about:blank');
});

test('an enabled Developer mode is not toggled, a default-named profile has no title suffix, and a missing registration is not a success', async () => {
  const enabled = fixture({ developerMode: true, suffix: '' });
  const result = await enabled.run();
  assert.equal(result.profileTitle, 'absent');
  assert.deepEqual(ownedKeys(enabled.world), ['ctrl+l', 'Delete', 'Return', 'Tab', 'Tab', 'Return', 'ctrl+w']);
  const absent = fixture({ flushReads: Infinity });
  await assert.rejects(absent.run(), error => error.code === 'NATIVE_REGISTRATION_NOT_OBSERVED' && error.details.outcomeUnknown === true);
  assert.deepEqual([...absent.world.windows.keys()], [10]);
});

test('a toggle that did not register is retried on a fresh navigation after the preference was read back', async () => {
  const f = fixture({ toggleRegistersOn: navigation => navigation === 2 });
  const result = await f.run();
  assert.equal(result.attempts, 2);
  assert.equal(f.world.devReads, 1);
  assert.deepEqual(f.world.typed, ['chrome://extensions/', 'about:blank', 'chrome://extensions/', '/', directory.slice(1) + '/']);
  assert.deepEqual([...f.world.windows.keys()], [10]);
});

test('the install boundary is journalled before any page key and a failed journal stops the install', async () => {
  const failed = new Error('Journal write failed');
  const f = fixture({ beforeInstall() { throw failed; } });
  await assert.rejects(f.run(), error => error === failed);
  assert.equal(f.world.keys.some(([, key]) => ['Tab', 'space'].includes(key)), false);
  assert.deepEqual([...f.world.windows.keys()], [10]);
});

test('a missing requirement refuses before any window is opened', async () => {
  const f = fixture({ support: { ok: false, code: 'X11_TOOL_REQUIRED', message: 'The X11 extension install needs xdotool on the browser host.' } });
  await assert.rejects(f.run(), error => error.code === 'FAST_INSTALL_UNAVAILABLE' && error.details.dispatched === false &&
    error.details.outcomeUnknown === false && error.message.includes('xdotool'));
  assert.equal(f.world.launched, undefined);
  const stopped = fixture({ processes: [] });
  await assert.rejects(stopped.run(), code('FAST_INSTALL_UNAVAILABLE'));
  assert.equal(stopped.world.launched, undefined);
});

test('a window of another profile or a mistyped address never reaches the install keys', async () => {
  const foreign = fixture();
  foreign.desktop.open = async (pids, before, executable, launch) => {
    foreign.world.windows.set(11, { pid: 1, title: 'about:blank - Google Chrome (Никита)', suffix: ' (Никита)', page: 'blank' });
    return ownedWindow(before, await foreign.desktop.windows(pids));
  };
  await assert.rejects(foreign.run(), code('PROFILE_MISMATCH'));
  const searched = fixture({ page: 'search' });
  await assert.rejects(searched.run(), code('ADDRESS_TEXT_MISMATCH'));
  for (const f of [foreign, searched]) {
    assert.equal(f.world.keys.some(([, key]) => ['Tab', 'space'].includes(key)), false);
    assert.deepEqual([...f.world.windows.keys()], [10]);
  }
});

test('a folder dialog that never opens fails after two attempts and still closes the temporary window', async () => {
  const f = fixture({ toggleRegistersOn: () => false });
  f.world.windows.set(12, { pid: 2, title: 'Уведомление' });
  await assert.rejects(f.run(), code('EXTENSION_DIALOG_NOT_OPEN'));
  assert.equal(ownedKeys(f.world).filter(key => key === 'Return').length, 5);
  assert.equal(f.world.typed.at(-1), 'chrome://extensions/');
  assert.equal(ownedKeys(f.world).at(-1), 'ctrl+w');
  assert.deepEqual([...f.world.windows.keys()], [10, 12]);
});

test('the temporary window stays open when it is the only window or the dialog could not be dismissed', async () => {
  const only = fixture({ otherWindows: 0 });
  const result = await only.run();
  assert.equal(result.uiCleanupWarning, 'The temporary extension-management window was left open.');
  assert.equal(ownedKeys(only.world).includes('ctrl+w'), false);
  assert.deepEqual([...only.world.windows.keys()], [11]);
  const stuck = fixture({ flushReads: 0 });
  const key = stuck.desktop.key;
  stuck.desktop.key = (id, name) => name === 'Escape' ? Promise.resolve() : key(id, name);
  const type = stuck.desktop.type;
  stuck.desktop.type = (id, text) => id === 12 ? Promise.resolve() : type(id, text);
  await assert.rejects(stuck.run(), error => error.code === 'FOLDER_NOT_ACCEPTED' && error.details.outcomeUnknown === true);
  assert.equal(ownedKeys(stuck.world).includes('ctrl+w'), false);
  assert.deepEqual([...stuck.world.windows.keys()], [10, 11, 12]);
});
