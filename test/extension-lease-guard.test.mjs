import test from 'node:test';
import assert from 'node:assert/strict';
import { leaseGuardDecision } from '../src/extension-manager-policy.mjs';

test('lease guard preserves conflict details and force behavior', () => {
  const affectedBrowserIds = ['A', 'B'];
  for (const [foreignLeases, force, expected] of [
    [[], false, { allow: true }],
    [[{ expiresAt: 20 }, { expiresAt: 10 }], false, { allow: false, code: 'PROFILE_IN_USE',
      details: { affectedBrowserIds, leaseCount: 2, expiresAt: 20, dispatched: false } }],
    [[{ expiresAt: 20 }], true, { allow: true }],
  ]) assert.deepEqual(leaseGuardDecision({ action: 'install', restart: true, affectedBrowserIds, foreignLeases, force }), expected);
});

test('connect opens windows regardless of foreign leases, other actions keep their scope', () => {
  const A = ['A'], AB = ['A', 'B'];
  const deny = (ids, count, expiresAt) => ({ allow: false, code: 'PROFILE_IN_USE',
    details: { affectedBrowserIds: ids, leaseCount: count, expiresAt, dispatched: false } });
  const cases = [
    ...[[], [10], [20], [10, 20]].map(times => ['connect', AB, times, false, { allow: true }]),
    ['install', AB, [], false, { allow: true }],
    ['install', AB, [20], false, { allow: true }],
    ['uninstall', AB, [20], false, { allow: true }],
    ['reload', AB, [20], false, deny(AB, 1, 20)],
    ['update', AB, [30, 10], false, deny(AB, 2, 30)],
    ['update_files', A, [], false, { allow: true }],
    ['update_files', A, [10], false, deny(A, 1, 10)],
    ['update_files', AB, [20], false, deny(AB, 1, 20)],
    ['install', AB, [20], true, { allow: true }],
    ['unknown', AB, [20], false, deny(AB, 1, 20)],
  ];
  for (const [action, affectedBrowserIds, times, force, expected] of cases)
    assert.deepEqual(leaseGuardDecision({ action, affectedBrowserIds, foreignLeases: times.map(expiresAt => ({ expiresAt })), force }), expected, `${action} ${times}`);
});
