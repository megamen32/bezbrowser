import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, webcrypto } from 'node:crypto';
import { createTransport } from '../extension/transport.js';
import { FakeSocket, fakeTimers, mockChrome, until } from './extension-fixtures.mjs';

const KEY = '00ffeeddccbbaa99887766554433221100-test-literal';
const NONCE = Buffer.alloc(32, 7).toString('base64url');
const sign = message => createHmac('sha256', KEY).update(message).digest('hex');
const A = 'wss://a.test/bridge';
const B = 'wss://b.test/bridge';
const C = 'wss://c.test/bridge';

async function setup(t, serverUrls) {
  FakeSocket.instances = [];
  const mock = mockChrome({ stored: { serverUrls, deviceKey: KEY, browserLabel: 'test', bootstrapInitialized: true } });
  const timers = fakeTimers();
  const transport = createTransport({ chrome: mock.chrome, crypto: webcrypto, WebSocket: FakeSocket,
    fetch: async () => ({ ok: false }), random: () => .5, ...timers });
  t.after(() => transport.dispose());
  await transport.start();
  return { ...mock, timers, transport };
}

const latest = () => FakeSocket.instances.at(-1);
// The transport's onerror handler closes the attempt as CONNECTION_FAILED.
const failSocket = socket => socket.onerror();
const connected = s => () => s.transport.getStatus().state === 'connected';

async function authenticate(socket, epoch = 'epoch-1') {
  socket.receive({ type: 'challenge', protocol: 1, nonce: NONCE });
  await until(() => socket.sent.some(message => message.type === 'hello'));
  const hello = socket.sent.find(message => message.type === 'hello');
  socket.receive({ type: 'welcome', protocol: 1, epoch,
    proof: sign('bezbrowser:v1:welcome:' + NONCE + ':' + hello.browserId + ':' + hello.bootId + ':' + epoch) });
}

test('when the first address fails the transport hands over to the second', async t => {
  const s = await setup(t, [A, B]);
  assert.equal(latest().url, A);
  failSocket(latest());
  assert.equal(latest().url, B);
  assert.equal(FakeSocket.instances.length, 2);
  await authenticate(latest());
  await until(connected(s));
  assert.equal(s.transport.getStatus().activeUrl, B);
  assert.deepEqual(s.transport.getStatus().serverUrls, [A, B]);
});

test('when the second drops after the first backoff expired, the first is tried again at once', async t => {
  const s = await setup(t, [A, B]);
  failSocket(latest());
  await authenticate(latest());
  await until(connected(s));
  s.timers.advance(600);
  latest().close();
  assert.equal(latest().url, A);
});

test('when the second drops inside the first backoff window the transport waits and then retries the first', async t => {
  const s = await setup(t, [A, B]);
  failSocket(latest());
  await authenticate(latest());
  await until(connected(s));
  const count = FakeSocket.instances.length;
  latest().close();
  assert.equal(FakeSocket.instances.length, count);
  assert.equal(s.transport.getStatus().state, 'backoff');
  s.timers.advance(499);
  assert.equal(FakeSocket.instances.length, count);
  s.timers.advance(1);
  assert.equal(latest().url, A);
});

test('while the second address is active the first is not tried, even after its backoff expired', async t => {
  const s = await setup(t, [A, B]);
  failSocket(latest());
  await authenticate(latest());
  await until(connected(s));
  const count = FakeSocket.instances.length;
  s.timers.advance(60000);
  assert.equal(FakeSocket.instances.length, count);
  assert.equal(s.transport.getStatus().activeUrl, B);
});

test('reconfigure with no active address reconnects to the remaining address', async t => {
  const s = await setup(t, [A]);
  failSocket(latest());
  assert.equal(s.transport.getStatus().state, 'backoff');
  await s.chrome.storage.local.set({ serverUrls: [A, B] });
  await s.transport.reconfigure();
  assert.equal(latest().url, B);
  assert.equal(s.transport.getStatus().activeUrl, B);
});

test('reconfigure that removes the active address moves to a remaining address', async t => {
  const s = await setup(t, [A, B]);
  failSocket(latest());
  await authenticate(latest());
  await until(connected(s));
  await s.chrome.storage.local.set({ serverUrls: [A, C] });
  await s.transport.reconfigure();
  assert.equal(latest().url, C);
  assert.equal(s.transport.getStatus().activeUrl, C);
});
