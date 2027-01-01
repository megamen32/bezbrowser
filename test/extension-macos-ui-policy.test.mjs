import test from 'node:test';
import assert from 'node:assert/strict';
import { appleEventsFailure, nativeStepOutcome, stepSucceeded, storeNeedsProfileCheck, storeRegistration, storeVerificationFailure } from '../scripts/lib/extension-macos-ui-policy.mjs';

const program = '/opt/bezbrowser/runtimes/node/bin/node';
const outcome = (mode, receipt, stderr) => nativeStepOutcome({ mode, stdout: receipt && JSON.stringify(receipt), stderr, program });

test('every native step has exactly one successful status', () => {
  for (const [mode, status] of [['profile', 'ready'], ['probe', 'ready'], ['developer', 'ready'], ['press', 'reloaded'],
    ['install', 'installed'], ['store', 'confirmed'], ['remove', 'removed']]) {
    assert.equal(stepSucceeded(mode, status), true, mode);
    assert.equal(outcome(mode, { status }).ok, true, mode);
    assert.equal(stepSucceeded(mode, 'unknown'), false, mode);
    assert.equal(stepSucceeded(mode, undefined), false, mode);
  }
  assert.equal(stepSucceeded('store', 'installed'), false);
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

test('a store dialog receipt does not count as a profile registration', () => {
  const extensionId = 'a'.repeat(32);
  const fields = { enabled: true, version: '1.2.0', persistent: true, installType: 'normal', preferenceStore: 'Secure Preferences' };
  const entry = { ...fields, extensionId };
  const other = { ...fields, extensionId: 'b'.repeat(32) };
  for (const [entries, expected] of [[[], undefined], [[other], undefined],
    [[other, entry], { ...fields, installed: true }]]) {
    assert.deepEqual(storeRegistration(entries, extensionId), expected);
  }
});

test('the Store profile is checked after confirmation or possible dispatch, never after a pre-press failure', () => {
  for (const [error, check] of [[undefined, true], [{ details: { dispatched: true } }, true],
    [{ details: { dispatched: false } }, false], [new Error('Navigation failed'), false]]) {
    assert.equal(storeNeedsProfileCheck(error), check);
  }
});

test('Store verification distinguishes a missing registration from an unreadable or uncertain profile', () => {
  const unknown = outcome('store', { status: 'unknown', dispatched: true, reason: 'Chrome lost focus.' });
  const missing = { code: 'NATIVE_REGISTRATION_NOT_OBSERVED' };
  const id = 'a'.repeat(32);
  assert.equal(storeVerificationFailure(undefined, missing, id), missing);
  for (const [stepError, profileError, cause] of [
    [unknown, missing, missing.code], [unknown, new SyntaxError(), 'SyntaxError'],
    [undefined, { code: 'EIO' }, 'EIO'],
  ]) {
    const error = storeVerificationFailure(stepError, profileError, id);
    assert.equal(error.code, 'OPERATION_OUTCOME_UNKNOWN');
    assert.deepEqual(error.details, { dispatched: true, outcomeUnknown: true, actionMayHaveOccurred: true,
      extensionId: id, profileVerificationError: cause });
    if (stepError) assert.equal(error.message, stepError.message);
  }
});

test('automation observation fallback is selected as a pure policy decision', async () => {
  const { selectAutomationObservation } = await import('../scripts/lib/extension-macos-ui-policy.mjs');
  const rechecked = { 'com.google.Chrome': 0 };
  const preflight = { 'com.google.Chrome': -1743 };
  for (const [current, previous, expected] of [
    [rechecked, preflight, rechecked], [undefined, preflight, preflight], [null, preflight, preflight],
    [undefined, undefined, undefined],
  ]) assert.equal(selectAutomationObservation(current, previous), expected);
});

test('preflight recognizes only known denied or consent-required statuses, never unrelated failures', async () => {
  const { permissionPreflightFailure, capturePermissionRecheck, mustRefuseBeforeCapture } = await import('../scripts/lib/extension-macos-ui-policy.mjs');
  for (const [status, missing] of [[0, false], [-600, false], [-1743, true], [-1744, true], [-1, false], ['-1743', false]]) {
    const refusal = permissionPreflightFailure({ automation: { 'com.google.Chrome': status }, program });
    assert.equal(Boolean(refusal), missing);
    if (missing) assert.deepEqual(refusal.details.missingPermissions, [{ permission: 'Automation', target: 'Google Chrome' }]);
  }
  for (const [accessibility, status, expected] of [
    [false, 0, true], [true, -1743, true], [true, -1744, false], [undefined, -600, false], [true, 0, false],
  ]) assert.equal(mustRefuseBeforeCapture({ accessibility, automation: { 'com.google.Chrome': status } }), expected);
  for (const [action, error, expected] of [
    ['capture', { killed: true, signal: 'SIGTERM', stderr: '' }, true],
    ['attach', { killed: true, signal: 'SIGTERM', stderr: '' }, false],
    ['capture', { killed: false, signal: 'SIGTERM', stderr: '' }, false],
    ['capture', { killed: true, signal: 'SIGTERM', stderr: 'unrelated error' }, false],
  ]) assert.equal(capturePermissionRecheck(action, error), expected);
});
