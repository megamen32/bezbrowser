import test from 'node:test';
import assert from 'node:assert/strict';
import { appleEventsFailure, nativeStepOutcome, stepSucceeded } from '../scripts/lib/extension-macos-ui-policy.mjs';

const program = '/opt/bezbrowser/runtimes/node/bin/node';
const outcome = (mode, receipt, stderr) => nativeStepOutcome({ mode, stdout: receipt && JSON.stringify(receipt), stderr, program });

test('every native step has exactly one successful status', () => {
  for (const [mode, status] of [['profile', 'ready'], ['probe', 'ready'], ['developer', 'ready'], ['press', 'reloaded'],
    ['install', 'installed'], ['store', 'installed'], ['uninstall-confirm', 'confirmed']]) {
    assert.equal(stepSucceeded(mode, status), true, mode);
    assert.equal(outcome(mode, { status }).ok, true, mode);
    assert.equal(stepSucceeded(mode, 'unknown'), false, mode);
    assert.equal(stepSucceeded(mode, undefined), false, mode);
  }
  assert.equal(stepSucceeded('press', 'ready'), false);
  assert.equal(stepSucceeded('other', undefined), false);
});

test('a withheld permission names the program and the switch, and nothing was dispatched', () => {
  const denied = outcome('install', { status: 'untrusted' });
  assert.equal(denied.code, 'MACOS_PERMISSION_REQUIRED');
  assert.ok(denied.message.includes(program) && denied.message.includes('Accessibility'));
  assert.deepEqual(denied.details, { dispatched: false, outcomeUnknown: false, actionMayHaveOccurred: false, permission: 'Accessibility', program });
  assert.equal(appleEventsFailure({ stderr: 'execution error: Not authorized to send Apple events to Google Chrome. (-1743)', program }).details.permission, 'Automation');
  assert.equal(appleEventsFailure({ stderr: 'osascript is not allowed assistive access. (-25211)', program }).details.permission, 'Accessibility');
  assert.equal(appleEventsFailure({ stderr: 'Error: The verified Chrome tab lost focus. (-2700)', program }), undefined);
});

test('a refusal is definite, a lost answer after a press is not', () => {
  for (const [receipt, stderr, code, dispatched, outcomeUnknown] of [
    [{ status: 'failed', dispatched: true }, '', 'EXTENSION_RELOAD_FAILED', true, false],
    [{ status: 'unavailable', dispatched: false }, 'AXPress dispatch', 'EXTENSION_RELOAD_UNAVAILABLE', false, false],
    [{ status: 'unknown', dispatched: true }, '', 'OUTCOME_UNKNOWN', true, true],
    [undefined, 'error: no developer tools', 'EXTENSION_RELOAD_UNAVAILABLE', false, false],
    [undefined, 'AXPress dispatch', 'OUTCOME_UNKNOWN', true, true],
  ]) {
    const result = outcome('install', receipt, stderr);
    assert.equal(result.code, code);
    assert.equal(result.details.dispatched, dispatched);
    assert.equal(result.details.outcomeUnknown, outcomeUnknown);
  }
});
