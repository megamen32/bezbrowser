import test from 'node:test';
import assert from 'node:assert/strict';
import { createRetirementPolicy } from '../scripts/lib/service-retirement-policy.mjs';

const marker = 'Managed by bezbrowser-server-mcp', policy = createRetirementPolicy({ managedMarker: marker });
const service = { type: 'systemd', label: 'owned.service', file: '/private/owned.service', argv: ['/node', '/release/cli', 'serve'] };
const prefix = '/owned', release = '/owned/releases/old', requestId = 'original-operation', directory = '/owned/retirements/id';
const receipt = { managedBy: marker, format: 1, prefix, release, releaseId: 'old', configPath: '/private/config', nodePath: '/node', stateDir: '/state' };
const config = { version: 1, stateDir: '/state', deviceKey: 'a'.repeat(64), bearerToken: 'b'.repeat(64) };
const file = { isFile: true, isDirectory: false, isSymbolicLink: false, uid: 501, mode: 0o600 };
const state = { loaded: true, active: true, disabled: false, unitFileState: 'enabled' };
const final = { loaded: false, active: false, disabled: true };
const code = expected => error => error.code === expected;
const systemd = patch => ({ status: 0, stdout: Object.entries({ LoadState: 'loaded', ActiveState: 'active', MainPID: '12', FragmentPath: service.file, DropInPaths: '', UnitFileState: 'enabled', ...patch }).map(([k, v]) => k + '=' + v).join('\n') });

test('retirement admission requires the exact owner, current release and protected inputs', () => {
  policy.expectedCurrent(release); policy.arguments({ prefix, release, requestId });
  assert.throws(() => policy.expectedCurrent('none'), code('EXPECTED_CURRENT_REQUIRED'));
  assert.throws(() => policy.arguments({ prefix, release: '/elsewhere', requestId }), code('INVALID_RETIREMENT'));
  policy.directory({ ...file, isFile: false, isDirectory: true, mode: 0o700 }, 501); policy.file(file, 501);
  assert.throws(() => policy.file({ ...file, mode: 0o640 }, 501), code('OWNERSHIP_MISMATCH'));
  assert.throws(() => policy.directory({ ...file, isFile: false, isDirectory: true, mode: 0o775 }, 501), code('OWNERSHIP_MISMATCH'));
  policy.lockOwner({ lockToken: 'token' }, 'token'); policy.current(release, 501, release, 501);
  policy.currentRelease(release, release);
  assert.throws(() => policy.currentRelease('/newer', release), code('CURRENT_RELEASE_CHANGED'));
  assert.throws(() => policy.lockOwner({ lockToken: 'other' }, 'token'), code('INSTALLATION_LOCK_CHANGED'));
  assert.throws(() => policy.current('/newer', 501, release, 501), code('CURRENT_RELEASE_CHANGED'));
  policy.installation(receipt, prefix, release); policy.config(config, receipt); policy.service(service, service);
  assert.deepEqual(policy.serviceRequests(receipt), { requested: 'auto', recorded: 'auto' });
  assert.deepEqual(policy.serviceRequests({ service: 'systemd' }, 'launchd'), { requested: 'launchd', recorded: 'systemd' });
  assert.throws(() => policy.installation({ ...receipt, releaseId: 'foreign' }, prefix, release), code('RECEIPT_IDENTITY_MISMATCH'));
  assert.throws(() => policy.config({ ...config, stateDir: '/foreign' }, receipt), code('CONFIG_IDENTITY_MISMATCH'));
  assert.throws(() => policy.service(service, { ...service, type: 'launchd' }), code('SERVICE_IDENTITY_MISMATCH'));
  assert.throws(() => policy.parseOwnedJson('{broken'), code('INVALID_MANAGED_JSON'));
  assert.deepEqual(policy.parseOwnedJson('{"version":1}'), { version: 1 });
  assert.throws(() => policy.lockCreationError({ code: 'EEXIST' }), code('INSTALLATION_BUSY'));
  assert.throws(() => policy.lockCreationError({ code: 'EACCES' }), code('EACCES'));
  policy.directoryCreateError({ code: 'EEXIST' });
  assert.throws(() => policy.directoryCreateError({ code: 'EACCES' }), code('EACCES'));
});

test('systemd observations must identify the exact unit and running process', () => {
  assert.deepEqual(policy.systemdState(service, systemd()), { processIds: [12], state });
  assert.deepEqual(policy.processObservation(501, '/node\0/release/cli\0serve\0'), { uid: 501, argv: service.argv });
  policy.process({ uid: 501, argv: service.argv }, 501, service.argv);
  assert.throws(() => policy.process({ uid: 0, argv: service.argv }, 501, service.argv), code('SERVICE_IDENTITY_MISMATCH'));
  for (const patch of [{ DropInPaths: '/foreign' }, { MainPID: 'not-pid' }, { ActiveState: 'inactive' }])
    assert.throws(() => policy.systemdState(service, systemd(patch)), code('SERVICE_STATE_UNCONFIRMED'));
  assert.throws(() => policy.systemdState(service, systemd({ FragmentPath: '/foreign' })), code('SERVICE_IDENTITY_MISMATCH'));
  assert.equal(policy.inspection(service).program, 'systemctl');
  assert.equal(policy.commandResult({ status: 0, stdout: 'ok' }, 'systemctl', ['--user', 'show']), 'ok');
  assert.throws(() => policy.commandResult({ status: 1 }, 'systemctl', ['--user', 'stop']), code('SERVICE_COMMAND_FAILED'));
});

test('launchd observations and stop/disable decisions preserve platform-specific guards', () => {
  const launch = { ...service, type: 'launchd', label: 'com.owned', target: 'gui/501/com.owned' };
  const text = `path = ${launch.file}\nprogram = /node\narguments = {\n/node\n/release/cli\nserve\n}\nstate = running\n`;
  const base = policy.launchdState(launch, { status: 0, stdout: text });
  assert.deepEqual(policy.launchdDisabled(launch, base, 'disabled services = {\n"com.owned" => true\n}'), { loaded: true, active: true, disabled: true });
  assert.throws(() => policy.launchdState(launch, { status: 0, stdout: text.replace('/node', '/foreign') }), code('SERVICE_IDENTITY_MISMATCH'));
  assert.throws(() => policy.launchdState(launch, { status: 1, stderr: 'permission denied' }), code('SERVICE_STATE_UNCONFIRMED'));
  assert.deepEqual(policy.launchdState(launch, { status: 1, stderr: 'Could not find service "com.owned"' }), { loaded: false, active: false });
  assert.throws(() => policy.launchdDisabled(launch, base, 'unknown'), code('SERVICE_STATE_UNCONFIRMED'));
  assert.equal(policy.inspection(launch).program, 'launchctl');
  assert.equal(policy.stopPlan(launch, state).kind, 'launchd');
  assert.equal(policy.stopPlan(service, state).kind, 'command');
  assert.equal(policy.stopPlan(service, final).kind, 'none');
  assert.deepEqual(policy.disableCommand(service).args, ['--user', 'disable', service.label]);
  assert.deepEqual(policy.disableCommand(launch).args, ['disable', launch.target]);
  assert.equal(policy.reloadCommands(service).length, 1); assert.equal(policy.reloadCommands(launch).length, 0);
  policy.stopped(service, { ...state, active: false }); policy.disabled(final); policy.finalState(final);
  assert.throws(() => policy.stopped(launch, { ...state, active: false }), code('SERVICE_STOP_UNCONFIRMED'));
  assert.throws(() => policy.disabled(state), code('SERVICE_DISABLE_UNCONFIRMED'));
  assert.throws(() => policy.finalState(state), code('RETIREMENT_UNCONFIRMED'));
  assert.equal(policy.stopFailure({ code: 'EPERM' }).code, 'EPERM');
});

test('receipt plans preserve before-images, explicit time, no replay and uncertain effects', () => {
  const owner = policy.ownerRecord({ requestId, lockToken: 'token', pid: 12, hostname: 'host', now: 'fixed-time' });
  assert.equal(owner.createdAt, 'fixed-time'); assert.equal(policy.ownsLock(owner, 'token'), true); assert.equal(policy.ownsLock(owner, 'foreign'), false);
  const journal = policy.prepared({ requestId, prefix, release, directory, service, before: state, uid: 501,
    modes: { service: 0o600, install: 0o600, config: 0o600 }, currentLink: 'releases/old', now: 'fixed-time' });
  const completed = policy.completed(journal, 'finished-time');
  assert.equal(journal.status, 'running'); assert.equal(completed.finishedAt, 'finished-time');
  assert.equal(policy.phase(journal, 'stopping').phase, 'stopping');
  assert.deepEqual(policy.snapshots('install', 'config', 'definition', true), ['install', 'config', 'definition']);
  assert.deepEqual(policy.snapshots('install', 'config', 'definition', false), ['install', 'config']);
  assert.equal(policy.attemptPlan(true).kind, 'replay'); assert.equal(policy.attemptPlan(false).kind, 'prepare');
  policy.replayIdentity(completed, { directory, prefix, release, requestId, service });
  assert.throws(() => policy.replayIdentity({ ...completed, status: 'unknown' }, { directory, prefix, release, requestId, service }), code('RETIREMENT_RECONCILIATION_REQUIRED'));
  policy.definitionAbsent(false, true); policy.beforeImage('same', 'same'); policy.replayState(final); policy.definition('same', 'same'); policy.unchanged({ ino: 1 }, { ino: 1 });
  assert.throws(() => policy.definitionAbsent(true, true), code('RETIREMENT_RECONCILIATION_REQUIRED'));
  assert.throws(() => policy.definitionAbsent(true, false), code('RETIREMENT_UNCONFIRMED'));
  assert.throws(() => policy.beforeImage('new', 'old'), code('RETIREMENT_RECONCILIATION_REQUIRED'));
  assert.throws(() => policy.replayState(state), code('RETIREMENT_RECONCILIATION_REQUIRED'));
  assert.throws(() => policy.definition('foreign', 'owned'), code('SERVICE_IDENTITY_MISMATCH'));
  assert.throws(() => policy.unchanged({ ino: 2 }, { ino: 1 }), code('RETIREMENT_INPUT_CHANGED'));
  assert.equal(policy.priorReceipt({ text: '{broken' }), undefined);
  assert.equal(policy.priorReceipt({ error: { code: 'EACCES' } }), undefined);
  assert.deepEqual(policy.priorReceipt({ text: '{"status":"completed"}' }), { status: 'completed' });
  assert.equal(policy.compact(completed, '/receipt', true).idempotentReplay, true);
  for (const effectStarted of [false, true]) {
    const failure = policy.failure(journal, { effectStarted, errorCode: 'STOP_FAILED', receiptPath: '/receipt' });
    assert.equal(failure.journal.status, effectStarted ? 'unknown' : 'failed');
    assert.equal(failure.errorMetadata.outcomeUnknown, effectStarted ? true : undefined);
  }
  assert.equal(policy.failure(undefined, { effectStarted: false }).journal, undefined);
  assert.equal(policy.receiptWriteError({}).receiptWriteErrorCode, 'RECEIPT_WRITE_FAILED');
});
