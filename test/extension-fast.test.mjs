import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesAxTarget, profileReceipt, resolveProfileTargets } from '../src/extension-fast.mjs';

const profiles = [
  { id: 'chrome-default', browserId: 'b0', directory: 'Default', label: 'Mac M1: Chrome Никита' },
  { id: 'chrome-profile-4', browserId: 'b4', directory: 'Profile 4', label: 'Mac M1: Chrome Carevio' },
];

test('profile selectors resolve names, directories, IDs and all profiles', () => {
  assert.equal(resolveProfileTargets(profiles, 'Carevio')[0].id, 'chrome-profile-4');
  assert.equal(resolveProfileTargets(profiles, 'Profile 4')[0].browserId, 'b4');
  assert.equal(resolveProfileTargets(profiles, ['chrome-default', 'b4']).length, 2);
  assert.deepEqual(resolveProfileTargets(profiles, '*'), profiles);
});

test('receipt shaping stays compact and reports uninstall as disabled', () => {
  const receipt = profileReceipt(profiles[1], { extensionId: 'a'.repeat(32), version: '1.2.3', uninstalled: true }, Date.now() - 12);
  assert.deepEqual({ ...receipt, ms: undefined }, { profile: 'Profile 4', extensionId: 'a'.repeat(32), version: '1.2.3', enabled: false, ms: undefined });
  assert.ok(receipt.ms >= 12);
});

test('AX target matching requires a role and localized accessible name', () => {
  assert.equal(matchesAxTarget({ role: 'AXButton', title: 'Загрузить распакованное расширение' }, {
    roles: ['AXButton'], includes: ['load unpacked', 'загрузить распакованное'],
  }), true);
  assert.equal(matchesAxTarget({ role: 'AXLink', title: 'Загрузить распакованное расширение' }, {
    roles: ['AXButton'], includes: ['загрузить распакованное'],
  }), false);
  assert.equal(matchesAxTarget({ role: 'AXButton', title: 'Другой элемент' }, {
    roles: ['AXButton'], includes: ['remove', 'удалить'],
  }), false);
});
