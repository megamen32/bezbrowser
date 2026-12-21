import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, webcrypto } from 'node:crypto';
import { createTransport } from '../extension/transport.js';
import { FakeSocket, fakeTimers, mockChrome, until } from './extension-fixtures.mjs';

const DEVICE_KEY = '00ffeeddccbbaa99887766554433221100-test-literal';
const NONCE = Buffer.alloc(32, 7).toString('base64url');
const sign = message => createHmac('sha256', DEVICE_KEY).update(message).digest('hex');
const A = 'wss://a.test/bridge';
const B = 'wss://b.test/bridge';

async function setup(t, serverUrls = [A, B]) {
  FakeSocket.instances = [];
  const mock = mockChrome({ stored: { serverUrl: '', serverUrls, deviceKey: DEVICE_KEY, browserLabel: 'test', bootstrapInitialized: true } });
  const timers = fakeTimers();
  const transport = createTransport({ chrome: mock.chrome, crypto: webcrypto, WebSocket: FakeSocket,
    fetch: async () => ({ ok: false }), random: () => .5, ...timers });
  t.after(() => transport.dispose());
  await transport.start();
  return { ...mock, timers, transport };
}

const socketFor = url => FakeSocket.instances.filter(socket => socket.url === url).at(-1);

async function authenticate(transport, socket, epoch) {
  socket.receive({ type: 'challenge', protocol: 1, nonce: NONCE });
  await until(() => socket.sent.some(message => message.type === 'hello'));
  const hello = socket.sent.find(message => message.type === 'hello');
  socket.receive({ type: 'welcome', protocol: 1, epoch,
    proof: sign(`bezbrowser:v1:welcome:${NONCE}:${hello.browserId}:${hello.bootId}:${epoch}`) });
  await until(() => transport.getStatus().bridges.some(bridge => bridge.url === socket.url && bridge.state === 'connected'));
}

async function authenticateBoth(s) {
  await authenticate(s.transport, socketFor(A), 'epoch-a');
  await authenticate(s.transport, socketFor(B), 'epoch-b');
}

test('one socket per configured bridge, both authenticate, status lists both', async t => {
  const s = await setup(t);
  assert.deepEqual(FakeSocket.instances.map(socket => socket.url).sort(), [A, B]);
  await authenticateBoth(s);
  const status = s.transport.getStatus();
  assert.equal(status.state, 'connected');
  assert.deepEqual(status.serverUrls, [A, B]);
  assert.deepEqual(status.bridges.map(bridge => [bridge.url, bridge.state, bridge.epoch]),
    [[A, 'connected', 'epoch-a'], [B, 'connected', 'epoch-b']]);
  assert.equal(status.epoch, 'epoch-a');
});

test('a command from the second bridge is answered only on the second socket', async t => {
  const s = await setup(t);
  await authenticateBoth(s);
  const socketA = socketFor(A);
  const socketB = socketFor(B);
  socketB.receive({ type: 'command', id: 'from-b', epoch: 'epoch-b', operation: 'tabs.list', args: {} });
  await until(() => socketB.sent.some(message => message.type === 'result' && message.id === 'from-b'));
  assert.equal(socketA.sent.some(message => message.id === 'from-b'), false);
  assert.ok(s.calls.some(call => call.api === 'tabs.query'));
});

test('closing one bridge leaves the other connected and only that bridge retries', async t => {
  const s = await setup(t);
  await authenticateBoth(s);
  const socketA = socketFor(A);
  const socketB = socketFor(B);
  socketA.close();
  await until(() => s.transport.getStatus().bridges.find(bridge => bridge.url === A).state === 'waiting');
  const status = s.transport.getStatus();
  assert.equal(status.state, 'connected');
  assert.equal(status.bridges.find(bridge => bridge.url === B).state, 'connected');
  assert.equal(socketB.readyState, 1);
  assert.equal(s.transport.emitEvent('bridge.test', { ok: true }), true);
  assert.ok(socketB.sent.some(message => message.type === 'event' && message.event === 'bridge.test'));
  s.timers.advance(600);
  assert.equal(FakeSocket.instances.filter(socket => socket.url === A).length, 2);
  assert.equal(FakeSocket.instances.filter(socket => socket.url === B).length, 1);
});

test('reconfigure without one bridge closes only that socket', async t => {
  const s = await setup(t);
  await authenticateBoth(s);
  const socketA = socketFor(A);
  const socketB = socketFor(B);
  await s.chrome.storage.local.set({ serverUrls: [B] });
  await s.transport.reconfigure();
  assert.equal(socketA.readyState, 3);
  assert.equal(socketB.readyState, 1);
  assert.equal(FakeSocket.instances.filter(socket => socket.url === B).length, 1);
  const status = s.transport.getStatus();
  assert.equal(status.state, 'connected');
  assert.deepEqual(status.serverUrls, [B]);
  assert.deepEqual(status.bridges.map(bridge => [bridge.url, bridge.state]), [[B, 'connected']]);
});
