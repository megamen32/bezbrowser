import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { NativeCdpPipe } from '../scripts/lib/native-cdp-pipe.mjs';

function connection(t, options) {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const requests = [];
  writable.on('data', frame => {
    assert.equal(frame.at(-1), 0);
    requests.push(JSON.parse(frame.subarray(0, -1)));
  });
  const cdp = new NativeCdpPipe(readable, writable, options);
  t.after(() => cdp.close());
  return { cdp, readable, writable, requests,
    respond: message => readable.write(Buffer.from(JSON.stringify(message) + '\0')) };
}

test('pipe correlates out-of-order replies across fragmented UTF-8 and coalesced frames', async t => {
  const { cdp, readable, requests } = connection(t);
  const first = cdp.call('Browser.getVersion');
  const second = cdp.call('Runtime.evaluate', { expression: '"Привет"' }, 'owned-session');
  assert.equal(requests[1].sessionId, 'owned-session');
  const frames = Buffer.from(JSON.stringify({ id: requests[1].id, result: { value: 'Привет' } }) + '\0'
    + JSON.stringify({ method: 'Target.created', params: {} }) + '\0'
    + JSON.stringify({ id: requests[0].id, result: { product: 'Chrome/148' } }) + '\0');
  const split = frames.indexOf(Buffer.from('Привет')) + 1;
  readable.write(frames.subarray(0, split));
  readable.write(frames.subarray(split));
  assert.deepEqual(await Promise.all([first, second]), [{ product: 'Chrome/148' }, { value: 'Привет' }]);
});

test('one CDP error rejects its request while later commands still work', async t => {
  const { cdp, requests, respond } = connection(t);
  const rejected = assert.rejects(cdp.call('Extensions.loadUnpacked'), /Native CDP Extensions.loadUnpacked: denied/);
  respond({ id: requests[0].id, error: { code: -32000, message: 'denied' } });
  await rejected;
  const next = cdp.call('Browser.getVersion');
  respond({ id: requests[1].id, result: { product: 'Chrome/148' } });
  assert.deepEqual(await next, { product: 'Chrome/148' });
});

test('request deadline expires and a late reply cannot resolve another command', async t => {
  const { cdp, requests, respond } = connection(t, { timeoutMs: 15 });
  await assert.rejects(cdp.call('Unanswered'), /timed out: Unanswered/);
  const next = cdp.call('Next');
  respond({ id: requests[0].id, result: { wrong: true } });
  respond({ id: requests[1].id, result: { correct: true } });
  assert.deepEqual(await next, { correct: true });
});

test('pipe EOF rejects every pending request and future calls', async t => {
  const { cdp, readable } = connection(t);
  const rejected = Promise.all([
    assert.rejects(cdp.call('One'), /pipe ended/),
    assert.rejects(cdp.call('Two'), /pipe ended/),
  ]);
  readable.end();
  await rejected;
  await assert.rejects(cdp.call('AfterClose'), /pipe ended/);
});

test('oversized partial frames and invalid JSON close the connection without unbounded buffering', async t => {
  for (const payload of [Buffer.alloc(65, 120), Buffer.from('{invalid}\0')]) {
    const { cdp, readable } = connection(t, { maxFrameBytes: 64 });
    const rejected = assert.rejects(cdp.call('Small'), /frame exceeds|invalid JSON/);
    readable.write(payload.subarray(0, 20));
    readable.write(payload.subarray(20));
    await rejected;
    assert.equal(readable.destroyed, true);
    await assert.rejects(cdp.call('AfterFailure'), /frame exceeds|invalid JSON/);
  }
});

test('coalesced replies are limited per frame rather than per stream chunk', async t => {
  const { cdp, readable, requests } = connection(t, { maxFrameBytes: 64 });
  const pending = [cdp.call('One'), cdp.call('Two'), cdp.call('Three')];
  const chunk = Buffer.from(requests.map(({ id }) => JSON.stringify({ id, result: { value: 'reply' } }) + '\0').join(''));
  assert.ok(chunk.length > 64);
  readable.write(chunk);
  assert.deepEqual(await Promise.all(pending), [{ value: 'reply' }, { value: 'reply' }, { value: 'reply' }]);
});

test('write failure rejects the pending request and closes both owned pipes', async t => {
  const readable = new PassThrough();
  const writable = new Writable({ write(_chunk, _encoding, callback) { callback(new Error('broken pipe')); } });
  const cdp = new NativeCdpPipe(readable, writable);
  t.after(() => cdp.close());
  await assert.rejects(cdp.call('Browser.getVersion'), /write pipe failed/);
  assert.equal(readable.destroyed, true);
  assert.equal(writable.destroyed, true);
});

test('closing the factory cancels pending deadlines and rejects new work', async t => {
  const { cdp } = connection(t);
  const rejected = assert.rejects(cdp.call('Pending'), /factory finished/);
  cdp.close();
  cdp.close();
  await rejected;
  await assert.rejects(cdp.call('AfterClose'), /factory finished/);
});
