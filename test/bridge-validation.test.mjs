import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import WebSocket from 'ws';
import { BrowserBridge } from '../src/bridge.mjs';

const key = 'bridge-validation-device-key-for-test-only';

async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Expected bridge event did not arrive');
}

async function fixture(t) {
  const diagnostics = []; const commands = []; const outcomes = [];
  const bridge = new BrowserBridge({ deviceKey: key, requestTimeoutMs: 2000,
    onCommand: command => commands.push(command),
    onOutcome: (id, result, error) => outcomes.push({ id, result, error }),
  });
  bridge.on('protocolError', diagnostic => diagnostics.push(diagnostic));
  const server = createServer(); bridge.attach(server);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}/bridge`;
  const sockets = new Set();
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await bridge.close();
    await new Promise(resolve => server.close(resolve));
  });
  function socket() {
    const ws = new WebSocket(url); sockets.add(ws);
    return ws;
  }
  async function connect(browserId, { respond = true } = {}) {
    const ws = socket();
    const bootId = `worker-${browserId}`;
    const frames = [];
    const welcome = new Promise((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', raw => {
        const frame = JSON.parse(raw); frames.push(frame);
        if (frame.type === 'challenge') {
          ws.send(JSON.stringify({ type: 'hello', protocol: 1, browserId, bootId,
            proof: createHmac('sha256', key).update(`bezbrowser:v1:${frame.nonce}:${browserId}:${bootId}`).digest('hex') }));
        } else if (frame.type === 'welcome') resolve(frame);
        else if (frame.type === 'ping') ws.send(JSON.stringify({ type: 'pong', id: frame.id }));
        else if (frame.type === 'command' && respond) {
          ws.send(JSON.stringify({ type: 'result', id: frame.id, epoch: frame.epoch, result: { browserId, ok: true } }));
        }
      });
    });
    const accepted = await welcome;
    return { ws, epoch: accepted.epoch, frames };
  }
  async function checkHealthy(browserId = 'healthy') {
    const result = await bridge.command({ browserId, operation: 'status' });
    assert.deepEqual(result, { browserId, ok: true });
  }
  return { bridge, diagnostics, commands, outcomes, socket, connect, checkHealthy };
}

test('null, scalars, arrays and invalid JSON before authentication close only their socket', async t => {
  const f = await fixture(t);
  await f.connect('healthy');
  const invalid = ['null', 'true', '42', '"text"', '[]', '{}', '{'];
  for (const data of invalid) {
    const ws = f.socket();
    const closed = once(ws, 'close');
    await once(ws, 'open');
    ws.send(data);
    const [code] = await closed;
    assert.equal(code, data === '{' ? 1007 : 1008);
    await f.checkHealthy();
  }
  assert.equal(f.bridge.list().length, 1);
  assert.equal(f.diagnostics.filter(value => value.code === 'INVALID_MESSAGE').length, 6);
  assert.equal(f.diagnostics.filter(value => value.code === 'INVALID_JSON').length, 1);
});

test('malformed authenticated envelopes do not affect another browser or the server', async t => {
  const f = await fixture(t);
  await f.connect('healthy');
  const invalid = [null, false, 7, 'text', [], {}, { type: null }];
  for (let index = 0; index < invalid.length; index++) {
    const client = await f.connect(`bad-${index}`);
    const closed = once(client.ws, 'close');
    client.ws.send(JSON.stringify(invalid[index]));
    const [code] = await closed;
    assert.equal(code, 1008);
    await f.checkHealthy();
  }
  assert.equal(f.bridge.list().length, 1);
  assert.equal(f.diagnostics.filter(value => value.code === 'INVALID_MESSAGE').length, invalid.length);
});

test('invalid result payload fails the connection and records pending outcomes as unknown', async t => {
  const f = await fixture(t);
  await f.connect('healthy');
  const client = await f.connect('pending-browser', { respond: false });
  const work = f.bridge.command({ browserId: 'pending-browser', operation: 'evaluate', args: { tabId: 1 } });
  const rejected = assert.rejects(work, { code: 'OUTCOME_UNKNOWN' });
  await until(() => client.frames.some(frame => frame.type === 'command'));
  const command = client.frames.find(frame => frame.type === 'command');
  const closed = once(client.ws, 'close');
  client.ws.send(JSON.stringify({ type: 'result', id: command.id, epoch: client.epoch, error: null }));
  const [code] = await closed;
  await rejected;
  assert.equal(code, 1008);
  assert.ok(f.diagnostics.some(value => value.code === 'INVALID_RESULT'));
  assert.equal(f.outcomes.find(value => value.id === command.id).error.code, 'OUTCOME_UNKNOWN');
  assert.equal(f.commands.find(value => value.id === command.id).connectionEpoch, client.epoch);
  await f.checkHealthy();
});

test('a synchronous frame-processing exception is reported and isolated to the offending socket', async t => {
  const f = await fixture(t);
  await f.connect('healthy');
  const client = await f.connect('throwing-client');
  const failure = new Error('Synthetic subscriber failure');
  f.bridge.on('browserEvent', event => {
    if (event.browserId === 'throwing-client') throw failure;
  });
  const closed = once(client.ws, 'close');
  client.ws.send(JSON.stringify({ type: 'event', epoch: client.epoch, event: 'test.failure', data: {} }));
  const [code] = await closed;
  assert.equal(code, 1011);
  const diagnostic = f.diagnostics.find(value => value.code === 'FRAME_PROCESSING_FAILED');
  assert.equal(diagnostic.browserId, 'throwing-client');
  assert.equal(diagnostic.cause, failure);
  assert.equal(f.bridge.list().some(value => value.browserId === 'throwing-client'), false);
  await f.checkHealthy();
});

test('an asynchronous observer rejection is reported without becoming an unhandled rejection', async t => {
  const f = await fixture(t);
  const client = await f.connect('healthy');
  f.bridge.on('browserEvent', async () => { throw new Error('Synthetic asynchronous subscriber failure'); });
  client.ws.send(JSON.stringify({ type: 'event', epoch: client.epoch, event: 'test.asyncFailure', data: {} }));
  await until(() => f.diagnostics.some(value => value.code === 'EVENT_HANDLER_FAILED'));
  await f.checkHealthy();
});
