import test from 'node:test';
import assert from 'node:assert/strict';
import { reloadStartAction, reloadStartPlan, requireReloadConnection, reloadTabState, reloadReadinessPlan,
  reloadDispatchPhase, reloadFailureCode, reloadCleanupPlan, requireReloadCloseReceipt } from '../src/self-reload-policy.mjs';

const state = Object.freeze({ phase: 'created', marker: 'm', url: 'chrome-extension://own/options.html#bezbrowser-update-m', tabId: 7 });
const unknown = { code: 'OUTCOME_UNKNOWN' };

test('only pre-dispatch reload phases permit a continuation', () => {
  for (const [phase, action] of [[undefined, 'create'], ['opening', 'recover'], ['created', 'recover'],
    ['dispatching', 'return'], ['dispatch_unknown', 'return'], ['dispatched', 'return']])
    assert.equal(reloadStartAction(phase === undefined ? undefined : { phase }), action);
});

test('reload start resumes only pre-dispatch phases and uses supplied identity', () => {
  for (const phase of ['dispatching', 'dispatched', 'dispatch_unknown'])
    assert.equal(reloadStartPlan({ state: { ...state, phase } }).action, 'return');
  for (const phase of ['opening', 'created'])
    assert.equal(reloadStartPlan({ state: { ...state, phase }, bootId: 'old' }).action, 'recover');
  assert.throws(() => reloadStartPlan({ state }), unknown);
  assert.deepEqual(reloadStartPlan({ bootId: 'old', epoch: 'e', extensionId: 'own', marker: 'm' }), {
    action: 'create', state: { phase: 'opening', marker: 'm', url: state.url, previousBootId: 'old', previousEpoch: 'e' },
  });
});

test('reload commands require the exact observed connection', () => {
  for (const same of [true, false]) {
    if (same) assert.equal(requireReloadConnection(same, 'changed'), undefined);
    else assert.throws(() => requireReloadConnection(same, 'changed'), { ...unknown, message: 'changed' });
  }
});

test('reload tab binding requires the exact marker and numeric creation receipt', () => {
  assert.deepEqual(reloadTabState({ state, created: { tabId: 8 } }), { ...state, tabId: 8 });
  assert.deepEqual(reloadTabState({ state, rows: [{ tabId: 1, url: 'user' }, { tabId: 7, url: state.url }] }), state);
  for (const input of [{ created: null }, { created: { tabId: '7' } }, { rows: [] },
    { rows: [{ tabId: 8, url: state.url }] }, { rows: [{ tabId: 7, url: state.url }, { tabId: 8, url: state.url }] }])
    assert.throws(() => reloadTabState({ state, ...input }), unknown);
  assert.equal(reloadTabState({ state: { ...state, tabId: undefined }, rows: [{ tabId: 9, url: state.url }] }).tabId, 9);
});

test('reload readiness uses supplied time and exact boolean response', () => {
  for (const [response, now, expected] of [
    [{ result: { value: true } }, 110, { ready: true, retry: false, waitMs: 0 }],
    [{ result: { value: 'true' } }, 0, { ready: false, retry: true, waitMs: 100 }],
    [undefined, 80, { ready: false, retry: true, waitMs: 20 }],
    [undefined, 100, { ready: false, retry: false, waitMs: 0 }],
  ]) assert.deepEqual(reloadReadinessPlan({ response, now, deadline: 100, sameConnection: true }), expected);
  assert.throws(() => reloadReadinessPlan({ failed: true, sameConnection: false, now: 0, deadline: 100 }), unknown);
});

test('dispatch classification preserves uncertain sends and unexpected errors', () => {
  for (const [error, phase] of [[undefined, 'dispatched'], [{ code: 'OUTCOME_UNKNOWN' }, 'dispatch_unknown'],
    [{ details: { outcomeUnknown: true } }, 'dispatch_unknown']]) assert.equal(reloadDispatchPhase(error), phase);
  const error = new Error('ordinary');
  assert.throws(() => reloadDispatchPhase(error), value => value === error);
});

test('reload error projection omits arbitrary error text', () => {
  for (const [error, expected] of [[{ code: 'NATIVE_REFUSED' }, 'NATIVE_REFUSED'], [undefined, 'SELF_RELOAD_FAILED'],
    [{ code: 'token secret' }, 'SELF_RELOAD_FAILED'], [{ code: 'A'.repeat(81) }, 'SELF_RELOAD_FAILED']])
    assert.equal(reloadFailureCode(error), expected);
});

test('reload cleanup never closes an ambiguous or no-longer-owned tab', () => {
  for (const cleanup of ['closed', 'absent', 'no_longer_owned'])
    assert.deepEqual(reloadCleanupPlan({ state: { ...state, cleanup } }), { action: 'return' });
  assert.deepEqual(reloadCleanupPlan({}), { action: 'return' });
  assert.deepEqual(reloadCleanupPlan({ state }), { action: 'inspect' });
  for (const [rows, expected] of [[[], { action: 'save', cleanup: 'absent' }],
    [[{ tabId: 7, url: 'user' }], { action: 'save', cleanup: 'no_longer_owned' }],
    [[{ tabId: 7, url: state.url }], { action: 'close', tabId: 7 }]])
    assert.deepEqual(reloadCleanupPlan({ state, rows, inspect: true, sameConnection: true }), expected);
  for (const input of [{ rows: [] , sameConnection: false }, { rows: {} },
    { rows: [{ tabId: 8, url: state.url }] },
    { rows: [{ tabId: 7, url: state.url }, { tabId: 8, url: state.url }] },
    { state: { ...state, cleanup: 'closing' }, rows: [{ tabId: 7, url: state.url }] }])
    assert.throws(() => reloadCleanupPlan({ state, sameConnection: true, inspect: true, ...input }), unknown);
});

test('reload close requires an exact positive close receipt', () => {
  assert.equal(requireReloadCloseReceipt({ closed: true, tabId: 7 }, 7), undefined);
  for (const receipt of [null, { closed: true, tabId: 8 }, { closed: false, tabId: 7 }])
    assert.throws(() => requireReloadCloseReceipt(receipt, 7), unknown);
});
