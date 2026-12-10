import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { runStdio } from '../src/mcp-stdio.mjs';

const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {} };
const listen = { jsonrpc: '2.0', id: 1, method: 'subscriptions/listen',
  params: { notifications: { resourceSubscriptions: ['bezbrowser://chat/inbox/test'] }, _meta: meta } };
const tool = id => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'browser_status', arguments: {}, _meta: meta } });
const cancel = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } };

async function until(predicate, message = 'Condition timed out') {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(message);
}
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Backpressure cancellation did not settle')), 2000);
  })]); } finally { clearTimeout(timer); }
}

class SlowOutput extends Writable {
  constructor() { super({ highWaterMark: 1 }); this.frames = []; this.callbacks = []; }
  _write(chunk, _encoding, callback) { this.frames.push(chunk.toString()); this.callbacks.push(callback); }
  release() { const callback = this.callbacks.shift(); assert.ok(callback, 'Expected one blocked stdout write'); callback(); }
}

function fixture(t, { result = {} } = {}) {
  const input = new PassThrough(), output = new SlowOutput(), stop = new AbortController();
  const requests = []; let pulls = 0, cancelled = false;
  const fetchImpl = async (_url, init) => {
    const request = JSON.parse(init.body); requests.push(request);
    if (request.method !== 'subscriptions/listen') return Response.json({ jsonrpc: '2.0', id: request.id, result });
    return new Response(new ReadableStream({
      pull(controller) {
        pulls++;
        const message = { jsonrpc: '2.0', method: 'notifications/resources/updated', params: {
          uri: 'bezbrowser://chat/inbox/test', sequence: pulls, _meta: { 'io.modelcontextprotocol/subscriptionId': 1 } } };
        controller.enqueue(new TextEncoder().encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
  };
  const running = runStdio({ url: 'http://127.0.0.1:17865/mcp', token: 'fixture-token', input, output, signal: stop.signal, fetchImpl });
  // Tests that provoke overflow attach their rejection assertion before writing.
  void running.catch(() => {});
  t.after(async () => { stop.abort(); await running.catch(() => {}); input.destroy(); output.destroy(); });
  return { input, output, stop, running, requests, send(message) { input.write(`${JSON.stringify(message)}\n`); },
    get pulls() { return pulls; }, get cancelled() { return cancelled; } };
}

test('slow stdout stops SSE reads without blocking independent tool dispatch, and shutdown needs no drain', async t => {
  const f = fixture(t);
  f.send(listen);
  await until(() => f.output.frames.length === 1);
  assert.equal(f.pulls, 1);
  f.send(tool(2));
  await until(() => f.requests.some(request => request.id === 2));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.pulls, 1, 'A stalled writer must not keep pulling notification frames');
  assert.equal(f.output.frames.length, 1, 'Independent responses must share the drain gate');
  f.stop.abort(); await bounded(f.running);
  assert.equal(f.cancelled, true);
  assert.equal(f.output.listenerCount('drain'), 0);
  assert.equal(f.output.listenerCount('close'), 0);
});

test('draining stdout resumes exactly the next notifications in order', async t => {
  const f = fixture(t);
  f.send(listen);
  for (let expected = 1; expected <= 4; expected++) {
    await until(() => f.output.frames.length === expected);
    assert.equal(f.pulls, expected);
    assert.equal(JSON.parse(f.output.frames.at(-1)).params.sequence, expected);
    if (expected < 4) f.output.release();
  }
  f.stop.abort(); await bounded(f.running);
});

test('cancelling a subscription releases its drain waiter while preserving the stdio connection', async t => {
  const f = fixture(t);
  f.send(listen); await until(() => f.output.frames.length === 1);
  f.send(cancel); await until(() => f.cancelled);
  f.send(tool(2)); await until(() => f.requests.some(request => request.id === 2));
  assert.equal(f.pulls, 1);
  f.output.release();
  await until(() => f.output.frames.length === 2);
  assert.equal(JSON.parse(f.output.frames[1]).id, 2);
  f.output.release();
  f.send(tool(3)); await until(() => f.output.frames.length === 3);
  assert.equal(JSON.parse(f.output.frames[2]).id, 3);
  f.output.release(); f.stop.abort(); await bounded(f.running);
});

test('unsolicited input-error floods cannot create unlimited blocked output promises', async t => {
  const f = fixture(t);
  const failed = assert.rejects(f.running, /stdio output buffer exceeded/);
  f.send(listen); await until(() => f.output.frames.length === 1);
  for (let i = 0; i < 1030; i++) f.input.write('invalid JSON\n');
  await bounded(failed);
  assert.equal(f.output.frames.length, 1);
  assert.equal(f.cancelled, true);
});

test('multi-megabyte valid result frames remain supported and wait for stdout backpressure', async t => {
  const data = 'я'.repeat(1024 * 1024);
  const f = fixture(t, { result: { data } });
  f.send(tool(2)); await until(() => f.output.frames.length === 1);
  assert.equal(JSON.parse(f.output.frames[0]).result.data, data);
  assert.ok(f.output.writableLength > 2 * 1024 * 1024);
  f.send(tool(3));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.requests.length, 1, 'The same sequential tool lane must wait until its response can be delivered');
  f.output.release(); await until(() => f.output.frames.length === 2);
  f.output.release(); f.stop.abort(); await bounded(f.running);
});
