import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSessionLaunchPlan, createSessionRestoreMarker, registrationOutcome, persistenceVerdict, settleRegistration } from '../scripts/install-extension.mjs';

const buildPlan = options => buildSessionLaunchPlan({ restoreMarker: createSessionRestoreMarker(), ...options });
const userDataDir = '/tmp/Chrome profile root';
const active = ['Default', 'Profile 3', 'Profile 8', 'Profile 9'];

test('all active profiles restore in one startup without a profile override and with an owned marker', () => {
  const plan = buildPlan({ userDataDir, profileNames: ['Profile 3', 'Profile 8', 'Profile 9', 'Default'],
    localState: { profile: { last_active_profiles: active, last_used: 'Default' } } });
  assert.deepEqual(plan.expectedNativeProfiles, active);
  assert.deepEqual(plan.additionalProfiles, []);
  assert.equal(plan.launches.length, 1);
  assert.deepEqual(plan.launches[0].args, ['--user-data-dir=' + userDataDir, '--restore-last-session', plan.restoreMarker.url]);
  assert.ok(plan.launches.every(launch => launch.args.every(arg => !arg.startsWith('--profile-directory'))));
  const prefix = 'data:text/html;charset=utf-8,';
  assert.ok(plan.restoreMarker.url.startsWith(prefix));
  const html = decodeURIComponent(plan.restoreMarker.url.slice(prefix.length));
  assert.ok(html.includes('data-bezbrowser-install="' + plan.restoreMarker.id + '"'));
  assert.ok(html.includes('setTimeout(()=>window.close(),1000)'));
  const otherMarker = createSessionRestoreMarker();
  assert.notEqual(otherMarker.id, plan.restoreMarker.id);
  assert.notEqual(otherMarker.url, plan.restoreMarker.url);
});

test('an inactive selected profile gets exactly one additional explicit startup without a marker', () => {
  const plan = buildPlan({ userDataDir, profileNames: [...active, 'Profile 7', 'Profile 7'],
    localState: { profile: { last_active_profiles: active, last_used: 'Default' } } });
  assert.deepEqual(plan.additionalProfiles, ['Profile 7']);
  assert.equal(plan.launches.length, 2);
  assert.equal(plan.launches[0].kind, 'native-session-restore');
  assert.equal(plan.launches[1].kind, 'additional-profile');
  assert.equal(plan.launches[1].profile, 'Profile 7');
  assert.equal(plan.launches.flatMap(item => item.args).filter(arg => arg.startsWith('--profile-directory')).length, 1);
  assert.deepEqual(plan.launches[1].args, ['--user-data-dir=' + userDataDir, '--profile-directory=Profile 7', '--new-window', '--restore-last-session']);
});

test('one native profile or last-used fallback starts explicitly and leaves no self-closing marker', () => {
  for (const profile of [
    { last_active_profiles: ['Profile 3'], last_used: 'Default' },
    { last_active_profiles: [], last_used: 'Profile 3' },
  ]) {
    const plan = buildPlan({ userDataDir, profileNames: ['Profile 3', 'Default'], localState: { profile } });
    assert.deepEqual(plan.expectedNativeProfiles, ['Profile 3']);
    assert.deepEqual(plan.additionalProfiles, ['Default']);
    assert.deepEqual(plan.launches[0].args, ['--user-data-dir=' + userDataDir, '--profile-directory=Profile 3', '--restore-last-session']);
    assert.equal(plan.restoreMarker, null);
    assert.equal(plan.launches.length, 2);
  }
});

test('fresh profiles use the requested profile, then Default when no request is available', () => {
  for (const localState of [{}, { profile: { last_active_profiles: ['../outside', null, '.'], last_used: '../outside' } }]) {
    for (const names of [['Profile 7', 'Profile 7'], []]) {
      const expected = names[0] || 'Default';
      const plan = buildPlan({ userDataDir, profileNames: names, localState });
      assert.deepEqual(plan.expectedNativeProfiles, [expected]);
      assert.deepEqual(plan.additionalProfiles, []);
      assert.equal(plan.launches.length, 1);
      assert.equal(plan.nativeSelectionSource, names.length ? 'requested_profile' : 'Default');
      assert.equal(plan.restoreMarker, null);
      assert.ok(plan.launches[0].args.includes('--profile-directory=' + expected));
    }
  }
});

test('fresh Local State determines restored profiles independently of older requested union without mutating inputs', () => {
  const localState = { profile: { last_active_profiles: ['Default', 'Profile 8'], last_used: 'Default' } };
  const before = structuredClone(localState);
  const names = [...active];
  const plan = buildPlan({ userDataDir, profileNames: names, localState });
  assert.deepEqual(plan.expectedNativeProfiles, ['Default', 'Profile 8']);
  assert.deepEqual(plan.additionalProfiles, ['Profile 3', 'Profile 9']);
  assert.deepEqual(localState, before);
  assert.deepEqual(names, active);
});

test('custom arguments preserve native launch behavior, and conflicting profile selection or marker fails', () => {
  const plan = buildPlan({ userDataDir, profileNames: ['Default'], extraArgs: ['--window-size=1200,800'],
    localState: { profile: { last_active_profiles: active } } });
  assert.deepEqual(plan.launches[0].args, ['--user-data-dir=' + userDataDir, '--restore-last-session', '--window-size=1200,800', plan.restoreMarker.url]);
  for (const override of ['--profile-directory=Profile 3', '--profile-directory', '--user-data-dir=/elsewhere']) {
    assert.throws(() => buildPlan({ userDataDir, profileNames: ['Default'], extraArgs: [override] }),
      error => error.code === 'CONFLICTING_LAUNCH_ARGUMENT');
  }
  assert.throws(() => buildSessionLaunchPlan({ userDataDir, profileNames: active,
    localState: { profile: { last_active_profiles: active } } }), error => error.code === 'INVALID_RESTORE_MARKER');
});

const ID = 'a'.repeat(32);
const storeFor = (entry, settings = {[ID]: entry}) => ({extensions: {settings}});

test('a registration is judged by what Chrome still holds after startup', () => {
  for (const [label, store, expectedPath, expected] of [
    ['enabled record', storeFor({path: '/ext', location: 4}), '/ext', 'enabled'],
    ['enabled with an empty disable list', storeFor({path: '/ext', disable_reasons: []}), '/ext', 'enabled'],
    ['legacy disable flag set', storeFor({path: '/ext', disable_reasons: true}), '/ext', 'disabled'],
    ['disabled by reason', storeFor({path: '/ext', disable_reasons: [16777216]}), '/ext', 'disabled'],
    ['erased by Chrome', storeFor({disable_reasons: [16777216]}), '/ext', 'replaced'],
    ['record gone', storeFor(undefined), '/ext', 'missing'],
    ['no extension table', {extensions: {ui: {developer_mode: true}}}, '/ext', 'missing'],
    ['no store', undefined, '/ext', 'missing'],
    ['other path', storeFor({path: '/other'}), '/ext', 'replaced'],
    ['path not required', storeFor({}), undefined, 'enabled'],
    ['other extension ignored', {extensions: {settings: {['b'.repeat(32)]: {path: '/ext'}}}}, '/ext', 'missing'],
  ]) assert.equal(registrationOutcome(store, ID, expectedPath), expected, label);
});

test('the worst observed state decides persistence and an unreadable store verifies nothing', () => {
  for (const [samples, expected] of [
    [['enabled', 'enabled', 'enabled'], 'enabled'],
    [['enabled', 'disabled'], 'disabled'],
    [['enabled', 'replaced', 'missing'], 'missing'],
    [['unreadable'], 'unverified'],
    [['enabled', 'unreadable'], 'unverified'],
    [[], 'unverified'],
    [['unknown-value'], 'unverified'],
  ]) assert.equal(persistenceVerdict(samples), expected, JSON.stringify(samples));
});

test('settling samples the whole window without sleeping or touching files', async () => {
  for (const [script, settleMs, stepMs, expectedSamples, expectedWaited] of [
    [['enabled', 'enabled', 'missing'], 2000, 1000, ['enabled', 'enabled', 'missing'], 2000],
    [['enabled', 'missing', 'missing'], 1500, 1000, ['enabled', 'missing', 'missing'], 1500],
    [['unreadable'], 20000, 1000, ['unreadable'], 0],
    [['enabled'], 0, 1000, ['enabled'], 0],
  ]) {
    const waits = [];
    let reads = 0;
    const samples = await settleRegistration({settleMs, stepMs, read: async () => script[reads++], pause: async ms => { waits.push(ms); }});
    assert.deepEqual(samples, expectedSamples, JSON.stringify(script));
    assert.equal(waits.reduce((sum, ms) => sum + ms, 0), expectedWaited, JSON.stringify(script));
  }
});
