import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutor } from '../extension/executor.js';
import { deferred, event, fakeTimers, mockChrome, until } from './extension-fixtures.mjs';

function setup(t, options = {}) {
  const mock = mockChrome(options);
  options.configureChrome?.(mock.chrome);
  const timers = fakeTimers();
  const executor = createExecutor({ chrome: mock.chrome, ...timers });
  t.after(() => executor.dispose());
  const connection = executor.createConnection('epoch-1', () => true);
  const lease = { tabId: 1, leaseId: 'owner-1', fence: 1, expiresAt: 100000 };
  executor.updateLease(connection, lease);
  let id = 0;
  const command = (operation, args = {}, extra = {}) => ({ id: `command-${++id}`, epoch: connection.epoch,
    operation, args: { tabId: 1, ...args }, lease, ...extra });
  return { ...mock, timers, executor, connection, lease, command };
}

const unknown = reason => error => error.code === 'OUTCOME_UNKNOWN' &&
  error.details?.outcomeUnknown === true && error.details.reason === reason;

function inputFixture(t, options = {}) {
  return setup(t, { ...options, sendCommand: (target, method, params) => {
    const custom = options.sendCommand?.(target, method, params);
    if (custom !== undefined) return custom;
    if (method === 'Page.getFrameTree') return { frameTree: { frame: {
      id: 'main-frame', loaderId: 'document-loader', url: 'https://example.test/',
    } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 71 };
    if (method === 'Runtime.evaluate') return { result: { value: params.contextId ? {
      ok: true, value: { documentId: 'document', ref: 'field-ref', point: { x: 20, y: 30 },
        box: { x: 10, y: 20, width: 20, height: 20 }, focused: true },
    } : false } };
    return {};
  } });
}
const inputCalls = (s, type) => s.calls.filter(call => call.api === 'debugger.sendCommand' && call.args[2]?.type === type);

test('cancellation between accepted down and its timed release promptly releases once with the same lease', async t => {
  for (const [action, down, up] of [['click', 'mousePressed', 'mouseReleased'], ['press', 'keyDown', 'keyUp']]) {
    await t.test(action, async t => {
      const s = inputFixture(t);
      const command = s.command('dom.action', { action, locator: { css: '#field' }, key: 'Control+A', durationMs: 180 });
      const running = s.executor.execute(command, s.connection);
      const rejected = assert.rejects(running, unknown('CANCELLED'));
      let settled = false; running.catch(() => { settled = true; });
      await until(() => inputCalls(s, down).length === 1);
      // The down has returned, leaving the DOM action in its duration delay.
      assert.equal(inputCalls(s, up).length, 0);
      s.executor.cancel(s.connection, command.id);
      await until(() => inputCalls(s, up).length === 1);
      assert.equal(settled, false, 'cleanup should precede the end of the action duration');
      assert.equal(s.calls.some(call => call.api === 'debugger.detach'), false);
      await rejected;
      assert.equal(inputCalls(s, up).length, 1, 'interrupt and finally must share one release');
      await s.executor.execute(s.command('navigate', { url: 'https://after-cancel.test/' }), s.connection);
      assert.equal(inputCalls(s, up).length, 1, 'the next command must not repeat completed cleanup');
    });
  }
});

test('user pause releases a held key while keeping the tab paused for subsequent commands', async t => {
  const s = inputFixture(t, { configureChrome: chrome => { chrome.storage.onChanged = event(); } });
  const command = s.command('dom.action', { action: 'press', locator: { css: '#field' }, key: 'Shift', durationMs: 80 });
  const running = s.executor.execute(command, s.connection);
  const rejected = assert.rejects(running, unknown('USER_PAUSED'));
  await until(() => inputCalls(s, 'keyDown').length === 1);
  const paused = { 1: { paused: true, reason: 'user' } };
  s.storage['bezbrowser.pausedTabs.v1'] = paused;
  s.chrome.storage.onChanged.emit({ 'bezbrowser.pausedTabs.v1': { newValue: paused } }, 'local');
  await until(() => inputCalls(s, 'keyUp').length === 1);
  await rejected;
  await assert.rejects(s.executor.execute(s.command('navigate', { url: 'https://blocked.test/' }), s.connection), { code: 'USER_PAUSED' });
  assert.equal(inputCalls(s, 'keyUp').length, 1);
  assert.equal(s.calls.some(call => call.api === 'debugger.detach'), false);
});

test('a cleanup call blocked by a modal is bounded and recovers before the next command', async t => {
  const cleanup = deferred();
  const s = inputFixture(t, { sendCommand: (_target, method, params) =>
    method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' ? cleanup.promise : undefined });
  const command = s.command('dom.action', { action: 'press', locator: { css: '#field' }, key: 'Control+A', durationMs: 60 });
  const running = s.executor.execute(command, s.connection);
  const rejected = assert.rejects(running, unknown('CANCELLED'));
  await until(() => inputCalls(s, 'keyDown').length === 1);
  s.executor.cancel(s.connection, command.id);
  await until(() => inputCalls(s, 'keyUp').length === 1);
  const next = s.executor.execute(s.command('navigate', { url: 'https://after-cleanup.test/' }), s.connection);
  assert.equal(s.calls.some(call => call.args[1] === 'Page.navigate'), false);
  await until(() => [...s.timers.timers.values()].some(timer => timer.delay === 1000));
  s.timers.advance(1000);
  await rejected; await next;
  assert.equal(s.calls.filter(call => call.api === 'debugger.detach').length, 1);
  assert.equal(s.calls.filter(call => call.api === 'debugger.attach').length, 2);
  assert.equal(inputCalls(s, 'keyUp').length, 1);
  // A late completion of the old cleanup cannot detach or reset the new run.
  cleanup.resolve({}); await new Promise(resolve => setTimeout(resolve, 0));
  await s.executor.execute(s.command('navigate', { url: 'https://still-current.test/' }), s.connection);
  assert.equal(s.calls.filter(call => call.api === 'debugger.detach').length, 1);
  assert.equal(inputCalls(s, 'keyUp').length, 1);
});

test('a normal key release without a command deadline has a 30-second fallback, not the emergency timeout', async t => {
  const s = inputFixture(t, { sendCommand: (_target, method, params) =>
    method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' ? new Promise(() => {}) : undefined });
  const running = s.executor.execute(s.command('key', { key: 'Escape' }), s.connection);
  const rejected = assert.rejects(running, unknown('INPUT_CLEANUP_TIMEOUT'));
  await until(() => inputCalls(s, 'keyUp').length === 1);
  s.timers.advance(1500);
  assert.equal(s.calls.some(call => call.api === 'debugger.detach'), false);
  s.timers.advance(28500); await rejected;
  await s.executor.execute(s.command('navigate', { url: 'https://after-release-timeout.test/' }), s.connection);
  assert.equal(s.calls.filter(call => call.api === 'debugger.detach').length, 1);
});

test('a normal mouse release survives a prompt beyond 1.5 seconds and completes through out-of-band dialog control', async t => {
  for (const deadline of [undefined, 10000]) await t.test(deadline === undefined ? 'fallback deadline' : 'explicit deadline', async t => {
    const released = deferred(); let s;
    s = inputFixture(t, { sendCommand: (_target, method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        s.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.javascriptDialogOpening', {
          type: 'prompt', message: 'Your name', url: 'https://example.test/',
        });
        return released.promise;
      }
      if (method === 'Page.handleJavaScriptDialog') {
        assert.equal(params.promptText, 'Ada'); released.resolve({}); return {};
      }
    } });
    const running = s.executor.execute(s.command('click', { x: 20, y: 30 }, deadline === undefined ? {} : { deadline }), s.connection);
    let settled = false; running.then(() => { settled = true; }, () => { settled = true; });
    await until(() => inputCalls(s, 'mouseReleased').length === 1);
    s.timers.advance(1500); await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(s.calls.some(call => call.api === 'debugger.detach'), false);
    const observed = await s.executor.execute(s.command('dialogs.get'), s.connection);
    assert.equal(observed.dialog.type, 'prompt');
    await s.executor.execute(s.command('dialogs.handle', {
      dialogId: observed.dialog.dialogId, accept: true, promptText: 'Ada',
    }), s.connection);
    assert.equal((await running).clicked, true);
    assert.equal(inputCalls(s, 'mouseReleased').length, 1);
    assert.equal(s.calls.some(call => call.api === 'debugger.detach'), false);
  });
});

test('a normal input release remains bounded by the explicit command deadline', async t => {
  const s = inputFixture(t, { sendCommand: (_target, method, params) =>
    method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' ? new Promise(() => {}) : undefined });
  const running = s.executor.execute(s.command('key', { key: 'Escape' }, { deadline: 2600 }), s.connection);
  const rejected = assert.rejects(running, unknown('DEADLINE_EXCEEDED'));
  await until(() => inputCalls(s, 'keyUp').length === 1);
  s.timers.advance(1500);
  assert.equal(s.calls.some(call => call.api === 'debugger.detach'), false);
  s.timers.advance(100); await rejected;
  assert.equal(s.calls.filter(call => call.api === 'debugger.detach').length, 1);
});

test('lease transfer forbids the old release and recovers before the new owner can act', async t => {
  const detached = deferred();
  const s = inputFixture(t, { detach: () => detached.promise });
  const command = s.command('dom.action', { action: 'click', locator: { css: '#field' }, durationMs: 40 });
  const running = s.executor.execute(command, s.connection);
  const rejected = assert.rejects(running, { code: 'LEASE_LOST' });
  await until(() => inputCalls(s, 'mousePressed').length === 1);
  const lease = { ...s.lease, leaseId: 'new-owner', fence: 2 };
  s.executor.updateLease(s.connection, lease);
  const next = s.executor.execute(s.command('navigate', { url: 'https://new-owner.test/' }, { lease }), s.connection);
  await assert.rejects(s.executor.execute(s.command('dialogs.get', {}, { lease }), s.connection),
    { code: 'DEBUGGER_RECOVERY_PENDING' });
  await until(() => s.calls.some(call => call.api === 'debugger.detach'));
  assert.equal(inputCalls(s, 'mouseReleased').length, 0);
  assert.equal(s.calls.some(call => call.args[1] === 'Page.navigate'), false);
  detached.resolve(); await rejected; await next;
  assert.equal(inputCalls(s, 'mouseReleased').length, 0);
  assert.equal(s.calls.filter(call => call.api === 'debugger.attach').length, 2);
  assert.equal(s.calls.filter(call => call.args[1] === 'Page.navigate').length, 1);
});

test('cancelling an out-of-band dialog command cannot release or detach the main runner input', async t => {
  const handled = deferred();
  const s = inputFixture(t, { sendCommand: (_target, method) => method === 'Page.handleJavaScriptDialog' ? handled.promise : undefined });
  const main = s.executor.execute(s.command('dom.action', { action: 'press', locator: { css: '#field' }, key: 'Shift', durationMs: 150 }), s.connection);
  await until(() => inputCalls(s, 'keyDown').length === 1);
  s.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.javascriptDialogOpening', {
    type: 'alert', message: 'A dialog', url: 'https://example.test/',
  });
  const observed = await s.executor.execute(s.command('dialogs.get'), s.connection);
  const dialogCommand = s.command('dialogs.handle', { dialogId: observed.dialog.dialogId, accept: true });
  const dialog = s.executor.execute(dialogCommand, s.connection);
  const rejected = assert.rejects(dialog, unknown('CANCELLED'));
  await until(() => s.calls.some(call => call.args[1] === 'Page.handleJavaScriptDialog'));
  s.executor.cancel(s.connection, dialogCommand.id);
  await rejected;
  assert.equal(inputCalls(s, 'keyUp').length, 0);
  assert.equal(s.calls.some(call => call.api === 'debugger.detach'), false);
  handled.resolve({}); await main;
  assert.equal(inputCalls(s, 'keyUp').length, 1);
  assert.equal(s.calls.some(call => call.api === 'debugger.detach'), false);
});

test('hung CDP cancellation waits for detach before a new owner runs and never replays old steps', async t => {
  const oldNative = deferred(); const detach = deferred();
  const s = setup(t, { detach: () => detach.promise, sendCommand: (_target, method) =>
    method === 'Runtime.evaluate' ? oldNative.promise : {} });
  const command = s.command('type', { selector: '#field', text: 'old' });
  const old = s.executor.execute(command, s.connection);
  const rejected = assert.rejects(old, unknown('CANCELLED'));
  await until(() => s.calls.some(call => call.args[1] === 'Runtime.evaluate'));
  s.executor.cancel(s.connection, command.id);
  await until(() => s.calls.some(call => call.api === 'debugger.detach'));
  const lease = { ...s.lease, leaseId: 'owner-2', fence: 2 };
  s.executor.updateLease(s.connection, lease);
  let settled = false; old.catch(() => { settled = true; });
  const next = s.executor.execute(s.command('navigate', { url: 'https://new-owner.test/' }, { lease }), s.connection);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(s.calls.some(call => call.args[1] === 'Page.navigate'), false);
  detach.resolve();
  await rejected; await next;
  assert.equal(s.calls.filter(call => call.api === 'debugger.attach').length, 2);
  assert.equal(s.calls.filter(call => call.args[1] === 'Emulation.setFocusEmulationEnabled').length, 2);
  assert.equal(s.calls.filter(call => call.args[1] === 'Page.navigate').length, 1);
  assert.equal(s.calls.some(call => call.args[1] === 'Input.insertText'), false);
  // Chrome may reject a pending request after the local interrupt already won.
  oldNative.reject(new Error('Detached while handling command.'));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(s.calls.some(call => call.args[1] === 'Input.insertText'), false);
});

test('native CDP deadline wakes the queue without waiting for the server cancel frame', async t => {
  const never = new Promise(() => {});
  const s = setup(t, { sendCommand: (_target, method) => method === 'Page.captureScreenshot' ? never : {} });
  const old = s.executor.execute(s.command('screenshot', {}, { deadline: 1025 }), s.connection);
  const rejected = assert.rejects(old, unknown('DEADLINE_EXCEEDED'));
  await until(() => s.calls.some(call => call.args[1] === 'Page.captureScreenshot'));
  s.timers.advance(25);
  await rejected;
  await s.executor.execute(s.command('navigate', { url: 'https://after-timeout.test/' }), s.connection);
  assert.equal(s.calls.filter(call => call.api === 'debugger.detach').length, 1);
  assert.equal(s.calls.filter(call => call.args[1] === 'Page.captureScreenshot').length, 1);
  assert.equal(s.calls.filter(call => call.args[1] === 'Page.navigate').length, 1);
});

test('old-connection cancellation cannot detach a new epoch even when command ids match', async t => {
  const firstNative = deferred(); const nextNative = deferred(); let evaluations = 0;
  const s = setup(t, { sendCommand: (_target, method) => method === 'Runtime.evaluate'
    ? (++evaluations === 1 ? firstNative.promise : nextNative.promise) : {} });
  const oldCommand = s.command('evaluate', { expression: 'old()' }, { id: 'same-id' });
  const old = s.executor.execute(oldCommand, s.connection);
  const rejected = assert.rejects(old, unknown('STALE_EPOCH'));
  await until(() => evaluations === 1);
  const replacement = s.executor.createConnection('epoch-2', () => true);
  const lease = { ...s.lease, leaseId: 'new-epoch-owner', fence: 2 };
  s.executor.updateLease(replacement, lease);
  const next = s.executor.execute(s.command('evaluate', { expression: 'new()' },
    { id: 'same-id', epoch: 'epoch-2', lease }), replacement);
  await rejected;
  await until(() => evaluations === 2);
  s.executor.cancel(s.connection, 'same-id');
  s.executor.disconnect(s.connection);
  assert.equal(s.calls.filter(call => call.api === 'debugger.detach').length, 1);
  firstNative.resolve({ result: { value: 'late-old-result' } });
  nextNative.resolve({ result: { value: 'new-result' } });
  assert.deepEqual(await next, { result: { value: 'new-result' } });
  assert.equal(s.calls.filter(call => call.api === 'debugger.detach').length, 1);
});

test('a stalled detach fails boundedly, blocks reattach, and its late confirmation releases only its recovery token', async t => {
  const detach = deferred(); const never = new Promise(() => {});
  const s = setup(t, { detach: () => detach.promise,
    sendCommand: (_target, method) => method === 'Page.captureScreenshot' ? never : {} });
  const command = s.command('screenshot');
  const old = s.executor.execute(command, s.connection);
  const rejected = assert.rejects(old, error => unknown('CANCELLED')(error) &&
    error.details.recoveryCode === 'DEBUGGER_DETACH_TIMEOUT');
  await until(() => s.calls.some(call => call.args[1] === 'Page.captureScreenshot'));
  s.executor.cancel(s.connection, command.id);
  await until(() => [...s.timers.timers.values()].some(timer => timer.delay === 5000));
  s.timers.advance(5000); await rejected;
  await assert.rejects(s.executor.execute(s.command('navigate', { url: 'https://waiting.test/' }), s.connection),
    { code: 'DEBUGGER_RECOVERY_PENDING' });
  assert.equal(s.calls.filter(call => call.api === 'debugger.attach').length, 1);
  detach.resolve(); await new Promise(resolve => setTimeout(resolve, 0));
  await s.executor.execute(s.command('navigate', { url: 'https://recovered.test/' }), s.connection);
  assert.equal(s.calls.filter(call => call.api === 'debugger.attach').length, 2);
  s.executor.cancel(s.connection, command.id);
  assert.equal(s.calls.filter(call => call.api === 'debugger.detach').length, 1);
});

test('cancelling a queued command cannot detach another active command on that tab', async t => {
  const native = deferred();
  const s = setup(t, { sendCommand: (_target, method) => method === 'Runtime.evaluate' ? native.promise : {} });
  const active = s.executor.execute(s.command('evaluate', { expression: 'active()' }), s.connection);
  await until(() => s.calls.some(call => call.args[1] === 'Runtime.evaluate'));
  const queuedCommand = s.command('tabs.close');
  const queued = s.executor.execute(queuedCommand, s.connection);
  const rejected = assert.rejects(queued, { code: 'CANCELLED' });
  s.executor.cancel(s.connection, queuedCommand.id);
  assert.equal(s.calls.some(call => call.api === 'debugger.detach'), false);
  native.resolve({ result: { value: true } }); await active; await rejected;
  assert.equal(s.calls.some(call => call.api === 'tabs.remove'), false);
});

test('cancellation at native attach settlement cannot resurrect a detached cached session', async t => {
  // Exercise the native-response/async-continuation boundary, including the
  // microtask where detach completes before attach() resumes its state update.
  for (const microtasks of [0, 1, 2, 3, 4, 5]) {
    const attached = deferred(); let nativeAttached = false;
    const s = setup(t, {
      detach: () => { nativeAttached = false; },
      sendCommand: () => {
        if (!nativeAttached) throw new Error('Debugger is not attached');
        return {};
      },
    });
    s.chrome.debugger.attach = (...args) => {
      s.calls.push({ api: 'debugger.attach', args });
      return attached.promise.then(() => { nativeAttached = true; });
    };
    const command = s.command('navigate', { url: 'https://old.test/' });
    const old = s.executor.execute(command, s.connection);
    const rejected = assert.rejects(old, unknown('CANCELLED'));
    await until(() => s.calls.some(call => call.api === 'debugger.attach'));
    attached.resolve();
    for (let i = 0; i < microtasks; i++) await Promise.resolve();
    s.executor.cancel(s.connection, command.id);
    await rejected;
    await s.executor.execute(s.command('navigate', { url: 'https://new.test/' }), s.connection);
    const detachCount = s.calls.filter(call => call.api === 'debugger.detach').length;
    assert.equal(s.calls.filter(call => call.api === 'debugger.attach').length, detachCount + 1);
    assert.equal(nativeAttached, true);
  }
});

test('cancellation at focus settlement cannot mark a fresh session initialized without focus', async t => {
  const focused = deferred(); let nativeFocused = false; let focusCalls = 0;
  const s = setup(t, {
    detach: () => { nativeFocused = false; },
    sendCommand: (_target, method) => {
      if (method === 'Emulation.setFocusEmulationEnabled') {
        focusCalls++;
        if (focusCalls === 1) return focused.promise.then(() => { nativeFocused = true; return {}; });
        nativeFocused = true;
      }
      if (method === 'Page.navigate' && !nativeFocused) throw new Error('New target focus was not initialized');
      return {};
    },
  });
  const command = s.command('navigate', { url: 'https://old.test/' });
  const old = s.executor.execute(command, s.connection);
  const rejected = assert.rejects(old, unknown('CANCELLED'));
  await until(() => focusCalls === 1);
  focused.resolve(); await Promise.resolve();
  s.executor.cancel(s.connection, command.id);
  await rejected;
  await s.executor.execute(s.command('navigate', { url: 'https://new.test/' }), s.connection);
  assert.equal(focusCalls, 2);
  assert.equal(nativeFocused, true);
});
