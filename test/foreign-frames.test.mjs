import test from 'node:test';
import assert from 'node:assert/strict';
import { createForeignFrames, debuggerLost, foreignFrameRefusal, isMouseMove, repeatable, staysQuiet, suggestionsSettled } from '../extension/foreign-frames.js';

const refusal = 'Cannot access a chrome-extension:// URL of different extension';

test('a lost debugger is told from other failures', () => {
  for (const [error, expected] of [
    [{ message: refusal }, true],
    [{ code: 'CHROME_ERROR', message: 'Detached while handling command.' }, true],
    [{ code: 'DEBUGGER_DETACHED', message: 'Chrome detached the debugger.' }, true],
    [{ code: 'OUTCOME_UNKNOWN', message: 'x', details: { reason: 'DEBUGGER_DETACHED' } }, true],
    [{ code: 'OUTCOME_UNKNOWN', message: 'x', details: { reason: 'TAB_CLOSED' } }, false],
    [{ code: 'SITE_MISMATCH', message: 'This tab shows other.example' }, false],
    [undefined, false],
  ]) assert.equal(debuggerLost(error), expected, JSON.stringify(error));
  assert.equal(foreignFrameRefusal('Cannot access a chrome:// URL'), false);
});

test('a quiet tab stays quiet on the same site only', () => {
  for (const [site, url, expected] of [
    ['a.example', 'https://a.example/password', true],
    ['a.example', 'https://b.example/', false],
    ['a.example', 'about:blank', false],
    ['', 'about:blank', false],
  ]) assert.equal(staysQuiet(site, url), expected, url);
});

test('repeatable work is repeated only after a lost debugger, and not for ever', async () => {
  const run = async errors => { let calls = 0;
    const result = await repeatable(async () => { calls += 1; const error = errors.shift(); if (error) throw error; return 'done'; }, 3, 0).catch(error => error.message);
    return [result, calls]; };
  const lost = () => new Error(refusal);
  assert.deepEqual(await run([]), ['done', 1]);
  assert.deepEqual(await run([lost()]), ['done', 2]);
  assert.deepEqual(await run([new Error('other')]), ['other', 1]);
  assert.deepEqual(await run([lost(), lost(), lost(), lost()]), [refusal, 3]);
});

test('waiting for the suggestions ends with the time of the action', async () => {
  let calls = 0;
  const step = Object.assign(async () => { calls += 1; throw new Error(refusal); }, { remaining: () => 0 });
  const started = performance.now();
  await suggestionsSettled(step);
  assert.equal(calls, 1);
  assert.ok(performance.now() - started < 50);
});

test('attach leaves an ordinary tab and an ordinary refusal alone', async () => {
  const event = { addListener() {}, removeListener() {} };
  const chrome = failure => ({ debugger: { attach: async () => { if (failure) throw new Error(failure); } }, tabs: { onRemoved: event },
    scripting: { executeScript() { throw new Error('must not run'); } } });
  const plain = createForeignFrames({ chrome: chrome() });
  await plain.attach(7);
  assert.equal(plain.quiet(7), false);
  await assert.rejects(createForeignFrames({ chrome: chrome('Another debugger is already attached') }).attach(7), /Another debugger/);
});

test('only a mouse move is sent without waiting for its answer', () => {
  for (const [method, type, expected] of [
    ['Input.dispatchMouseEvent', 'mouseMoved', true],
    ['Input.dispatchMouseEvent', 'mousePressed', false],
    ['Input.dispatchMouseEvent', 'mouseReleased', false],
    ['Input.dispatchKeyEvent', 'keyDown', false],
  ]) assert.equal(isMouseMove(method, { type }), expected, type);
  assert.equal(isMouseMove('Page.enable', undefined), false);
});
