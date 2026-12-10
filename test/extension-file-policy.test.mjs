import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeFileReloadPlan, promotedFileStagePlan, requirePromotedManifest, requirePromotedFingerprint } from '../scripts/lib/extension-file-policy.mjs';

test('only the own bridge may defer file reload', () => {
  for (const [id, deferred, expected] of [['own', true, 'bridge'], ['own', false, 'native'], ['foreign', false, 'native']])
    assert.equal(bridgeFileReloadPlan(id, 'own', deferred), expected);
  assert.throws(() => bridgeFileReloadPlan('foreign', 'own', true), { code: 'SELF_RELOAD_REQUIRED' });
});

test('promoted file stage requires the own awaiting receipt with a complete fingerprint', () => {
  const journal = { fileUpdate: { awaitingReload: true, target: '/extension', afterFingerprint: 'f'.repeat(64) }, result: { version: '0.4.4' } };
  assert.deepEqual(promotedFileStagePlan(journal, 'own', 'own'), { target: '/extension', fingerprint: 'f'.repeat(64), version: '0.4.4' });
  for (const altered of [{}, { ...journal, fileUpdate: { ...journal.fileUpdate, awaitingReload: false } },
    { ...journal, fileUpdate: { ...journal.fileUpdate, afterFingerprint: 'short' } }, { ...journal, fileUpdate: { ...journal.fileUpdate, target: null } }])
    assert.throws(() => promotedFileStagePlan(altered, 'own', 'own'), { code: 'RUNTIME_PROOF_REQUIRED' });
  assert.throws(() => promotedFileStagePlan(journal, 'foreign', 'own'), { code: 'RUNTIME_PROOF_REQUIRED' });
});

test('promoted manifest must keep the staged identity and exact version', () => {
  assert.equal(requirePromotedManifest('own', '0.4.4', 'own', '0.4.4'), undefined);
  for (const [id, version] of [['other', '0.4.4'], ['own', '0.4.3']])
    assert.throws(() => requirePromotedManifest(id, version, 'own', '0.4.4'), { code: 'PACKAGE_CHANGED' });
});

test('promoted public file bytes must retain their staged fingerprint', () => {
  assert.equal(requirePromotedFingerprint('same', 'same'), undefined);
  for (const actual of ['different', undefined])
    assert.throws(() => requirePromotedFingerprint(actual, 'same'), { code: 'PACKAGE_CHANGED' });
});
