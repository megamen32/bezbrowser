import test from 'node:test';
import assert from 'node:assert/strict';
import { leavesField, paintFirst, sendsInput } from '../extension/first-frame.js';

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

test('a frame is drawn only for a page that was never painted, and a failure does not stop the input', async () => {
  const run = async answer => { const steps = [];
    await paintFirst(async (operation, args) => { steps.push(args.method ?? operation); if (answer instanceof Error) throw answer; return { result: { value: answer } }; });
    return steps; };
  assert.deepEqual(await run(false), ['evaluate']);
  assert.deepEqual(await run(true), ['evaluate', 'Page.captureScreenshot', 'Runtime.evaluate']);
  assert.deepEqual(await run(new Error('gone')), ['evaluate']);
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
