import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, webcrypto } from 'node:crypto';
import { createTransport, heartbeatExpired, heartbeatAction } from '../extension/transport.js';
import { normalizeServerUrl, hmacProof } from '../extension/common.js';
import { FakeSocket, fakeTimers, mockChrome, deferred, until } from './extension-fixtures.mjs';

const DEVICE_KEY = '00ffeeddccbbaa99887766554433221100-test-literal';
const NONCE = Buffer.alloc(32, 7).toString('base64url');
const sign = message => createHmac('sha256', DEVICE_KEY).update(message).digest('hex');

async function setup(t, options = {}) {
  FakeSocket.instances = [];
  const mock = mockChrome({ stored: { serverUrl: 'wss://bezbrowser.test/bridge', deviceKey: DEVICE_KEY,
    browserLabel: 'test', bootstrapInitialized: true, ...options.stored }, sendCommand: options.sendCommand });
  const timers = fakeTimers();
  const transport = createTransport({ chrome: mock.chrome, crypto: webcrypto, WebSocket: FakeSocket,
    fetch: async () => ({ ok: false }), random: () => .5, ...timers });
  t.after(() => transport.dispose());
  await transport.start();
  return { ...mock, timers, transport, socket: FakeSocket.instances.at(-1) };
}

async function authenticate(socket, epoch = 'epoch-1') {
  socket.receive({ type: 'challenge', protocol: 1, nonce: NONCE });
  await until(() => socket.sent.some(message => message.type === 'hello'));
  const hello = socket.sent.find(message => message.type === 'hello');
  assert.equal(hello.proof, sign(`bezbrowser:v1:${NONCE}:${hello.browserId}:${hello.bootId}`));
  socket.receive({ type: 'welcome', protocol: 1, epoch,
    proof: sign(`bezbrowser:v1:welcome:${NONCE}:${hello.browserId}:${hello.bootId}:${epoch}`) });
  return hello;
}

test('heartbeat expiry uses wall time, including suspend and clock rollback', () => {
  for (const [received, now, expired] of [
    [100, 100, false],
    [100, 45100, false],
    [100, 45101, true],
    [100, 99, true],
  ]) assert.equal(heartbeatExpired(received, now), expired);
});

test('heartbeat decision is pure and separates unauthenticated, ping, and close actions', () => {
  assert.equal(heartbeatAction(false, 1, 90000), 'ignore');
  assert.equal(heartbeatAction(true, 100, 45100), 'ping');
  assert.equal(heartbeatAction(true, 100, 45101), 'close');
});

test('a failed cached page-script restore does not block the bridge or recovery alarm', async t => {
  FakeSocket.instances = [];
  const { chrome, calls } = mockChrome({ stored: {
    serverUrl: 'wss://bezbrowser.test/bridge', deviceKey: DEVICE_KEY,
  } });
  const get = chrome.storage.local.get;
  chrome.storage.local.get = keys => keys === 'pageScripts'
    ? Promise.reject(new Error('Could not read the page-script cache')) : get(keys);
  const transport = createTransport({ chrome, crypto: webcrypto, WebSocket: FakeSocket,
    fetch: async () => ({ ok: false }), ...fakeTimers() });
  t.after(() => transport.dispose());
  await transport.start();
  assert.ok(calls.some(call => call.api === 'alarms.create'));
  await authenticate(FakeSocket.instances.at(-1));
  await until(() => transport.getStatus().state === 'connected');
});

test('literal UTF-8 device key authenticates both directions and heartbeat is application data', async t => {
  const s = await setup(t);
  const hello = await authenticate(s.socket);
  await until(() => s.transport.getStatus().state === 'connected');
  assert.equal(JSON.stringify(s.socket.sent).includes(DEVICE_KEY), false);
  assert.equal('deviceKey' in s.transport.getStatus(), false);
  assert.equal(s.storage.browserId, hello.browserId);
  assert.equal(await hmacProof(webcrypto, DEVICE_KEY, 'hello'), sign('hello'));
  s.timers.fireInterval(20000);
  assert.equal(s.socket.sent.at(-1).type, 'ping');
  s.socket.receive({ type: 'ping', id: 'server-ping' });
  await until(() => s.socket.sent.some(message => message.type === 'pong' && message.id === 'server-ping'));
  assert.ok(s.calls.some(call => call.api === 'alarms.create' && call.args[1].periodInMinutes === .5));
});

test('an unauthenticated welcome or a command before authentication executes nothing', async t => {
  const s = await setup(t);
  s.socket.receive({ type: 'challenge', protocol: 1, nonce: NONCE });
  await until(() => s.socket.sent.some(message => message.type === 'hello'));
  s.socket.receive({ type: 'welcome', protocol: 1, epoch: 'untrusted', proof: '0'.repeat(64) });
  await until(() => s.socket.readyState === 3);
  assert.equal(s.transport.getStatus().error.code, 'SERVER_AUTH_FAILED');
  assert.equal(s.calls.some(call => call.api === 'tabs.query'), false);
  await s.transport.reconnect();
  const socket = FakeSocket.instances.at(-1);
  socket.receive({ type: 'command', id: 'pre-auth', epoch: 'untrusted', operation: 'tabs.list', args: {} });
  await until(() => socket.readyState === 3);
  assert.equal(s.calls.some(call => call.api === 'tabs.query'), false);
});

test('disconnect never replays a command or sends its response on a replacement socket', async t => {
  const operation = deferred();
  const s = await setup(t, { sendCommand: async (_target, method) =>
    method === 'Runtime.evaluate' ? operation.promise : {} });
  const originalHello = await authenticate(s.socket);
  await until(() => s.transport.getStatus().state === 'connected');
  const lease = { tabId: 1, leaseId: 'l1', fence: 1, expiresAt: 100000 };
  s.socket.receive({ type: 'lease', epoch: 'epoch-1', lease });
  s.socket.receive({ type: 'command', id: 'in-flight', epoch: 'epoch-1', operation: 'evaluate',
    args: { tabId: 1, expression: 'sideEffect()' }, lease });
  await until(() => s.calls.some(call => call.args[1] === 'Runtime.evaluate'));
  s.socket.close();
  await until(() => s.calls.some(call => call.api === 'debugger.detach'));
  await s.transport.reconnect();
  const replacement = FakeSocket.instances.at(-1);
  const nextHello = await authenticate(replacement, 'epoch-2');
  await until(() => s.transport.getStatus().epoch === 'epoch-2');
  assert.equal(nextHello.browserId, originalHello.browserId);
  const nextLease = { ...lease, leaseId: 'new-connection-lease', fence: 2 };
  replacement.receive({ type: 'lease', epoch: 'epoch-2', lease: nextLease });
  replacement.receive({ type: 'command', id: 'after-reconnect', epoch: 'epoch-2', operation: 'navigate',
    args: { tabId: 1, url: 'https://after-reconnect.test/' }, lease: nextLease });
  await until(() => replacement.sent.some(message => message.type === 'result' && message.id === 'after-reconnect'));
  assert.equal(replacement.sent.find(message => message.id === 'after-reconnect').error, undefined);
  assert.equal(s.calls.filter(call => call.api === 'debugger.detach').length, 1);
  assert.equal(s.calls.filter(call => call.api === 'debugger.attach').length, 2);
  // The new owner ran while the old native promise was still unresolved.
  operation.resolve({ result: { value: 'old result' } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(s.calls.filter(call => call.args[1] === 'Runtime.evaluate').length, 1);
  assert.equal(replacement.sent.some(message => message.type === 'result' && message.id === 'in-flight'), false);
  assert.equal(s.socket.sent.some(message => message.type === 'result' && message.id === 'in-flight'), false);
});

test('duplicate command ids execute only once and debugger events carry the current epoch/session', async t => {
  const s = await setup(t);
  await authenticate(s.socket);
  await until(() => s.transport.getStatus().state === 'connected');
  const command = { type: 'command', id: 'one-create', epoch: 'epoch-1', operation: 'tabs.create', args: { url: 'https://x.test' } };
  s.socket.receive(command);
  await until(() => s.socket.sent.some(message => message.type === 'result' && message.id === command.id));
  s.socket.receive(command);
  await until(() => s.socket.sent.some(message => message.error?.code === 'DUPLICATE_COMMAND'));
  assert.equal(s.calls.filter(call => call.api === 'tabs.create').length, 1);
  assert.equal(s.calls.find(call => call.api === 'tabs.create').args[0].active, false);
  s.chrome.debugger.onEvent.emit({ tabId: 1, sessionId: 'child-1' }, 'Runtime.consoleAPICalled', { args: [] });
  assert.deepEqual(s.socket.sent.at(-1), { type: 'event', epoch: 'epoch-1', event: 'cdp',
    data: { tabId: 1, sessionId: 'child-1', method: 'Runtime.consoleAPICalled', params: { args: [] } } });
});

test('optional bootstrap initializes config once and public status never returns the key', async t => {
  FakeSocket.instances = [];
  const mock = mockChrome(); let loads = 0;
  const timers = fakeTimers();
  const transport = createTransport({ chrome: mock.chrome, WebSocket: FakeSocket, crypto: webcrypto, ...timers,
    fetch: async () => { loads++; return { ok: true, json: async () =>
      ({ serverUrl: 'wss://boot.test', deviceKey: DEVICE_KEY, browserLabel: 'Boot profile', bootstrapRevision: 'rev-1' }) }; } });
  t.after(() => transport.dispose());
  await transport.start(); await transport.reconfigure();
  assert.equal(loads, 1);
  assert.equal(mock.storage.serverUrl, 'wss://boot.test/bridge');
  assert.equal(mock.storage.bootstrapRevision, 'rev-1');
  assert.equal(transport.getStatus().browserLabel, 'Boot profile');
  assert.equal(JSON.stringify(transport.getStatus()).includes(DEVICE_KEY), false);
});

test('a new packaged bootstrap revision moves the endpoint without changing browser identity', async t => {
  FakeSocket.instances = [];
  const mock = mockChrome({ stored: { serverUrl: 'wss://old.test/bridge', deviceKey: DEVICE_KEY,
    browserLabel: 'old', browserId: 'stable-browser', bootstrapInitialized: true, bootstrapRevision: 'rev-1' } });
  const timers = fakeTimers();
  const transport = createTransport({ chrome: mock.chrome, WebSocket: FakeSocket, crypto: webcrypto, ...timers,
    fetch: async () => ({ ok: true, json: async () => ({ serverUrl: 'wss://new.test', deviceKey: DEVICE_KEY,
      browserLabel: 'new', bootstrapRevision: 'rev-2' }) }) });
  t.after(() => transport.dispose());
  await transport.start();
  assert.equal(FakeSocket.instances.at(-1).url, 'wss://new.test/bridge');
  assert.equal(mock.storage.browserId, 'stable-browser');
  assert.equal(mock.storage.bootstrapRevision, 'rev-2');
  assert.equal(transport.getStatus().browserLabel, 'new');
});

test('bootstrap refresh repairs a stale endpoint even when its revision was already recorded', async t => {
  FakeSocket.instances = [];
  const mock = mockChrome({ stored: { serverUrl: 'wss://stale.test/bridge', deviceKey: DEVICE_KEY,
    browserLabel: 'stale', browserId: 'stable-browser', bootstrapInitialized: true, bootstrapRevision: 'same-rev' } });
  const timers = fakeTimers();
  const transport = createTransport({ chrome: mock.chrome, WebSocket: FakeSocket, crypto: webcrypto, ...timers,
    fetch: async () => ({ ok: true, json: async () => ({ serverUrl: 'ws://127.0.0.1:17865/bridge',
      deviceKey: DEVICE_KEY, browserLabel: 'repaired', bootstrapRevision: 'same-rev' }) }) });
  t.after(() => transport.dispose());
  await transport.start();
  assert.equal(FakeSocket.instances.at(-1).url, 'ws://127.0.0.1:17865/bridge');
  assert.equal(mock.storage.browserId, 'stable-browser');
  assert.equal(mock.storage.serverUrl, 'ws://127.0.0.1:17865/bridge');
  assert.equal(transport.getStatus().browserLabel, 'repaired');
});

test('managed bootstrap accepts a serverUrls-only policy', async t => {
  FakeSocket.instances = [];
  const mock = mockChrome({ managed: { serverUrls: ['wss://managed-a.test', 'wss://managed-b.test'], deviceKey: DEVICE_KEY,
    browserLabel: 'managed' } });
  const transport = createTransport({ chrome: mock.chrome, WebSocket: FakeSocket, crypto: webcrypto, ...fakeTimers(),
    fetch: async () => ({ ok: false }) });
  t.after(() => transport.dispose());
  await transport.start();
  assert.deepEqual(FakeSocket.instances.map(socket => socket.url), ['wss://managed-a.test/bridge', 'wss://managed-b.test/bridge']);
  assert.deepEqual(mock.storage.serverUrls, ['wss://managed-a.test/bridge', 'wss://managed-b.test/bridge']);
});

test('managed tab limit is read even when the bridge is already configured locally', async t => {
  FakeSocket.instances = [];
  const mock = mockChrome({
    stored: { serverUrl: 'wss://local.test/bridge', deviceKey: DEVICE_KEY, browserLabel: 'local' },
    managed: { tabLimit: 2 },
  });
  const transport = createTransport({ chrome: mock.chrome, WebSocket: FakeSocket, crypto: webcrypto, ...fakeTimers(),
    fetch: async () => ({ ok: false }) });
  t.after(() => transport.dispose());
  await transport.start();
  assert.equal(mock.storage.tabLimit, 2);
});

test('explicit options survive a packaged endpoint change', async t => {
  const mock = mockChrome({ stored: { serverUrl: 'wss://remote.test/bridge', deviceKey: DEVICE_KEY,
    browserLabel: 'manual', browserId: 'stable-browser', explicitOptions: true } });
  const transport = createTransport({ chrome: mock.chrome, WebSocket: FakeSocket, crypto: webcrypto, ...fakeTimers(),
    fetch: async () => ({ ok: true, json: async () => ({ serverUrl: 'ws://127.0.0.1:17865/bridge',
      deviceKey: 'b'.repeat(64), browserLabel: 'local' }) }) });
  t.after(() => transport.dispose());
  await transport.start();
  assert.equal(FakeSocket.instances.at(-1).url, 'wss://remote.test/bridge');
  assert.equal(mock.storage.browserLabel, 'manual');
  assert.equal(mock.storage.deviceKey, DEVICE_KEY);
});

test('invalid replacement configuration does not reconnect using stale credentials', async t => {
  const s = await setup(t);
  await s.chrome.storage.local.set({ serverUrl: 'not a URL' });
  await s.transport.reconfigure();
  const count = FakeSocket.instances.length;
  s.transport.ensureConnected();
  assert.equal(s.transport.getStatus().state, 'unconfigured');
  assert.equal(FakeSocket.instances.length, count);
  assert.equal(normalizeServerUrl('http://127.0.0.1:1234'), 'ws://127.0.0.1:1234/bridge');
  assert.throws(() => normalizeServerUrl('ws://remote.test'), { code: 'INVALID_CONFIG' });
});

test('outbound invalidations require authenticated current transport and reconnection callbacks do not replay payloads', async t => {
  const s = await setup(t); const connected = [];
  const unsubscribe = s.transport.onConnected(status => { connected.push(status.epoch); });
  assert.equal(s.transport.emitEvent('chat.changed', { queueId: 'queue', revision: 1 }), false);
  assert.equal(s.socket.sent.some(packet => packet.type === 'event'), false);
  await authenticate(s.socket);
  await until(() => connected.length === 1);
  assert.deepEqual(connected, ['epoch-1']);
  assert.equal(s.transport.emitEvent('chat.changed', { queueId: 'queue', revision: 2 }), true);
  assert.deepEqual(s.socket.sent.at(-1), { type: 'event', epoch: 'epoch-1', event: 'chat.changed', data: { queueId: 'queue', revision: 2 } });
  s.socket.close();
  assert.equal(s.transport.emitEvent('chat.changed', { queueId: 'queue', revision: 3 }), false);
  await s.transport.reconnect(); const replacement = FakeSocket.instances.at(-1);
  await authenticate(replacement, 'epoch-2'); await until(() => connected.length === 2);
  assert.deepEqual(connected, ['epoch-1', 'epoch-2']);
  assert.equal(replacement.sent.some(packet => packet.type === 'event'), false);
  assert.equal(s.transport.emitEvent('chat.changed', { queueId: 'queue', revision: 4 }), true);
  assert.equal(replacement.sent.at(-1).epoch, 'epoch-2');
  assert.equal(s.socket.sent.some(packet => packet.data?.revision === 4), false);
  let immediate = 0;
  const removeImmediate = s.transport.onConnected(() => { immediate++; throw new Error('observer failed'); });
  assert.equal(immediate, 1); removeImmediate(); unsubscribe();
  await s.transport.reconnect(); const third = FakeSocket.instances.at(-1);
  await authenticate(third, 'epoch-3'); await until(() => s.transport.getStatus().epoch === 'epoch-3');
  assert.deepEqual(connected, ['epoch-1', 'epoch-2']);
});
