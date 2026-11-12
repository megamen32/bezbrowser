import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutor } from '../extension/executor.js';
import { deferred, fakeTimers, mockChrome, until } from './extension-fixtures.mjs';

function setup(t, options = {}) {
  const mock = mockChrome(options);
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
