import test from 'node:test';
import assert from 'node:assert/strict';
import { leavesField, paintFirst, preparationPlan, sendsInput } from '../extension/first-frame.js';

test('steps that press or type keys are told from the rest', () => {
  for (const [operation, args, expected] of [
    ['click', {}, true],
    ['key', {}, true],
    ['cdp', { method: 'Input.dispatchMouseEvent' }, true],
    ['cdp', { method: 'Input.dispatchKeyEvent' }, true],
    ['cdp', { method: 'Input.insertText' }, false],
    ['cdp', { method: 'Runtime.evaluate' }, false],
    ['cdp', undefined, false],
    ['dom.action', { action: 'press' }, true],
    ['dom.action', { action: 'count' }, false],
    ['evaluate', {}, false],
    ['type', {}, false],
  ]) assert.equal(sendsInput(operation, args), expected, operation + ' ' + args?.method);
});

test('a frame is drawn only for a page that was never painted, and a press leaves the field after it', () => {
  for (const [neverPainted, leave, expected] of [
    [false, false, []],
    [false, true, []],
    [true, false, ['focus', 'draw', 'unfocus', 'settle']],
    [true, true, ['focus', 'draw', 'unfocus', 'settle', 'ready']],
  ]) assert.deepEqual(preparationPlan(neverPainted, leave), expected, neverPainted + ' ' + leave);
});

test('a page that cannot answer still gets its input', async () => {
  await paintFirst(async () => { throw new Error('gone'); }, true);
});

test('a page whose drawing fails loses the emulated focus and leaves the field all the same', async () => {
  const done = [];
  await paintFirst(async (operation, args, options) => {
    if (args.params?.enabled === false) assert.equal(options.cleanup, true, 'it may run after the time of the action');
    done.push(args.params?.enabled ?? (args.awaitPromise ? 'draw' : operation));
    if (args.awaitPromise) throw new Error('no frame');
    return { result: { value: true } };
  }, true);
  assert.deepEqual(done, ['evaluate', true, 'draw', false, 'cdp', 'evaluate']);
});

test('a press leaves the active field, keys keep it', () => {
  for (const [operation, args, expected] of [
    ['click', {}, true],
    ['key', {}, false],
    ['dom.action', { action: 'click' }, true],
    ['dom.action', { action: 'press' }, false],
    ['dom.action', { action: 'hover' }, false],
    ['cdp', { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed' } }, true],
    ['cdp', { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved' } }, false],
    ['cdp', { method: 'Input.dispatchKeyEvent', params: { type: 'keyDown' } }, false],
  ]) assert.equal(leavesField(operation, args), expected, operation + ' ' + (args.action ?? args.method));
});
