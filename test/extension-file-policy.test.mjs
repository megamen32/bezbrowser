import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeFileReloadPlan, legacyManifestKeyPlan, promotedFileStagePlan, requirePromotedManifest, requirePromotedFingerprint } from '../scripts/lib/extension-file-policy.mjs';
import { extensionIdFromKey } from '../src/extension-sources.mjs';

const LEGACY_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoyr2JIZXTsCWbeS5lOM+mkDXo4PANgbcyLYcy8DEDiiCrE84Ln5mgH8eSYy/cZDiRsz376vYQPWiLgcQOX0PQciTFe3GAplfRTktTP3fZhtLuKIc8UszWSjGreMDTtZhbHthvMq1A8/e8wk0VDEbpfEfeQTDSbCeBgHUAn327t0ZhAv2jAXuVx6Stmu0+4iD65VOISExD41D+CBjZ1aRzmGxRUCXQnXus2eT+q3t8i5jcua+7fclUqf2r+IzxtfOBR95n1WB8Z8vk3RrrFb5EeC77XKFjMclZmgCLhgPtdi1VwtNhOocUZg75/SxkG4tWmGw7Z79YlOpzhrAw1W5nQIDAQAB';
const CURRENT_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAuutl0oKcM9XYc9IQivK20cah017cInClqsANx0TMsNfwyrQwb2T2/26GLqKGOAkWr9XxnXexeJ5jLwsVT4LRpYhc0S1d7NnehTCA1IGTMkUuSdPow9NQOFfO511QZZoh4hffMzdWP5S/W+GWc4dFxFVd7X6+1KNw2SoYesVkbcqaxojX1AbIeKRzPTvQvTt5bXzFo/6bv+agGYaUqf/Ryu26IJqDOxTh+NMI74KrKK76uvA+AdtzgOLDpX3SsZKXNSHtYqGDd8Xy7vt7PiuwOwV8Z0R8Zuik6+ZsYXGGyCP07QVvpVvnSpMNIYsyjBozO/ZhPDlX4XQKaaSmFcZV6wIDAQAB';
const LEGACY_ID = extensionIdFromKey(LEGACY_KEY);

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

test('only a pre-0.6.0 copy whose key matches the registered ID carries its key', () => {
  assert.deepEqual(legacyManifestKeyPlan({ version: '0.5.1', key: LEGACY_KEY }, LEGACY_ID), { carryKey: LEGACY_KEY });
  assert.equal(legacyManifestKeyPlan({ version: '0.5', key: LEGACY_KEY }, LEGACY_ID)?.carryKey, LEGACY_KEY);
  assert.equal(legacyManifestKeyPlan({ version: '0.5.1.1', key: LEGACY_KEY }, LEGACY_ID)?.carryKey, LEGACY_KEY);
  for (const installed of [{ version: '0.6.0', key: LEGACY_KEY }, { version: '0.8.14', key: LEGACY_KEY },
    { version: '1.0', key: LEGACY_KEY }, { version: 'unknown', key: LEGACY_KEY },
    { version: '0.5.1' }, { version: '0.5.1', key: CURRENT_KEY }, { version: '0.5.1', key: 'broken key' }, {}, undefined])
    assert.equal(legacyManifestKeyPlan(installed, LEGACY_ID), undefined);
  for (const registered of [undefined, 'nope', extensionIdFromKey(CURRENT_KEY)])
    assert.equal(legacyManifestKeyPlan({ version: '0.5.1', key: LEGACY_KEY }, registered), undefined);
});
