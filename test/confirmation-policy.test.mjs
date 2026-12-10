import test from 'node:test';
import assert from 'node:assert/strict';
import { requireConfirmationOwner, requireConfirmationFile, requireConfirmationAvailable,
  confirmationClaimMatches } from '../scripts/lib/confirmation-policy.mjs';
import * as policy from '../scripts/lib/confirmation-policy.mjs';

test('confirmation owner requires a stable fingerprint and numeric PID', () => {
  assert.equal(requireConfirmationOwner({ pid: 7, fingerprint: 'owner' }), undefined);
  for (const owner of [null, { pid: 7 }, { pid: '7', fingerprint: 'owner' }])
    assert.throws(() => requireConfirmationOwner(owner), { code: 'PROFILE_OPERATION_UNKNOWN' });
});

test('confirmation database belongs to the supplied user as an ordinary file', () => {
  assert.equal(requireConfirmationFile({ regular: true, uid: 501, symlink: false }, 501), undefined);
  for (const observed of [{ regular: false, uid: 501 }, { regular: true, uid: 502 }, { regular: true, uid: 501, symlink: true }])
    assert.throws(() => requireConfirmationFile(observed, 501), { code: 'FILE_OWNER_MISMATCH' });
});

test('confirmation never steals a live observed owner', () => {
  for (const [observed, alive, blocked] of [[undefined, true, false], [{ nonce: 'a' }, false, false], [{ nonce: 'a' }, true, true]]) {
    if (blocked) assert.throws(() => requireConfirmationAvailable(observed, alive), { code: 'PROFILE_OPERATION_IN_PROGRESS' });
    else assert.equal(requireConfirmationAvailable(observed, alive), undefined);
  }
});

test('confirmation claim requires the original observation at transaction time', () => {
  for (const [current, observed, expected] of [[undefined, undefined, true], [{ nonce: 'a' }, { nonce: 'a' }, true],
    [{ nonce: 'b' }, { nonce: 'a' }, false], [undefined, { nonce: 'a' }, false], [{ nonce: 'a' }, undefined, false]])
    assert.equal(confirmationClaimMatches(current, observed), expected);
});

test('confirmation attempts stop after acquisition or exactly three unclaimed transactions', () => {
  for (const attempt of [0, 1, 2]) assert.equal(policy.confirmationAttemptPlan(attempt, false), 'claim');
  for (const attempt of [0, 1, 2, 3, 4]) assert.equal(policy.confirmationAttemptPlan(attempt, true), 'complete');
  for (const attempt of [3, 4]) assert.throws(() => policy.confirmationAttemptPlan(attempt, false),
    { code: 'PROFILE_OPERATION_IN_PROGRESS', message: 'PROFILE_OPERATION_IN_PROGRESS' });
});
