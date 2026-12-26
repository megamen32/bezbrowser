import test from 'node:test';
import assert from 'node:assert/strict';
import { createForeignFrames, debuggerLost, foreignFrameRefusal, isMouseMove, repeatable, staysQuiet, sendAgain, suggestionsSettled } from '../extension/foreign-frames.js';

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

test('a command refused because of a foreign frame is sent again without the frame', async () => {
  const event = { addListener() {}, removeListener() {} };
  const run = async (failures, check) => {
    const calls = [];
    const frames = createForeignFrames({ chrome: { runtime: { getURL: () => 'chrome-extension://own/' },
      tabs: { onRemoved: event, get: async () => ({ url: 'https://a.example/' }) },
      scripting: { executeScript: async () => { calls.push('sweep'); } },
      debugger: { sendCommand: async (target, method) => { calls.push(method); const message = failures.shift(); if (message) throw new Error(message); return 'answer'; } } } });
    const result = await frames.send({ tabId: 7 }, 'Input.dispatchKeyEvent', {}, check).catch(error => error.message);
    return [result, calls.join(), frames.quiet(7)];
  };
  assert.deepEqual(await run([refusal]), ['answer', 'Input.dispatchKeyEvent,sweep,Emulation.setFocusEmulationEnabled,Input.dispatchKeyEvent', true]);
  // Chrome may already have carried out a command it was handling when it detached.
  assert.deepEqual(await run(['Detached while handling command.']), ['Detached while handling command.', 'Input.dispatchKeyEvent', false]);
  // Cancelled during the pause: the tab may belong to another command by now.
  assert.deepEqual(await run([refusal], () => { throw new Error('cancelled'); }), ['cancelled', 'Input.dispatchKeyEvent,sweep', true]);
});

test('only a refused command is sent again, and not for ever', () => {
  for (const [message, attemptsLeft, expected] of [
    [refusal, 3, true],
    [refusal, 1, true],
    [refusal, 0, false],
    ['Detached while handling command.', 3, false],
    ['other', 3, false],
    [undefined, 3, false],
  ]) assert.equal(sendAgain(message && { message }, attemptsLeft), expected, message + ' ' + attemptsLeft);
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
