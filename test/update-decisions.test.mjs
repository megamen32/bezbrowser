import test from 'node:test';
import assert from 'node:assert/strict';
import * as d from '../scripts/lib/update-decisions.mjs';
import { DEFAULT_CHANNEL } from '../scripts/lib/update-policy.mjs';
import { MANAGED_MARKER, extensionId } from '../scripts/lib/install-utils.mjs';

const prefix = '/owned', current = '/owned/releases/old', release = '/owned/releases/new';
const origin = 'https://bezbrowser.bezrabotnyi.com', version = '0.4.3', sourceDigest = 'a'.repeat(64);
const extension = { version, key: Buffer.from('fixture-public-key'.repeat(2)).toString('base64') };
const ownId = extensionId(extension);
const manifest = { schemaVersion: 1, version, sourceDigest, artifact: { bytes: 42, sha256: 'b'.repeat(64),
  url: 'https://github.com/megamen32/bezbrowser/releases/download/v0.4.3/bezbrowser-0.4.3-aaaaaaaaaaaa.zip' } };
const policy = { enabled: true, role: 'client', profileIds: ['profile-a'] };
const config = { publicUrl: origin, serverUrl: origin + '/mcp', deviceKey: 'c'.repeat(64) };
const receipt = { managedBy: MANAGED_MARKER, prefix, release: current, version: '0.4.2', sourceSha256: 'd'.repeat(64),
  extensionId: ownId, serverUrl: 'wss://bezbrowser.bezrabotnyi.com/bridge', service: 'none',
  configPath: '/private/server.json', nodePath: '/private/node', browserLabel: 'fixture' };
const installed = { current, receipt };
const binding = { profileId: 'profile-a', nativeId: 'native-a', browserId: 'browser-a',
  host: 'physical-host', uid: 7, userDataDir: '/physical/chrome', directory: 'Default' };
const bindings = [binding];
const proof = { live: 'verified', runtimeCodeVersion: version, browserId: binding.browserId, extension: { id: ownId },
  bootId: 'boot', epoch: 'epoch', chatInbox: { schemaVersion: 1, queueId: 'queue', revision: 1, pending: 0,
    requests: [{ text: 'private-inbox-text' }] } };
const journal = () => ({ ...d.createUpdateJournal(prefix, installed, manifest, policy, bindings), release });
const runtime = { runtimeVerification: 1, runtimeCodeVersion: version, pendingCommands: 0, profileGates: [], leases: [] };

test('local policy binds only the installed loopback service and waits for all its callers', () => {
  const local = { role: 'local', enabled: true, profileIds: [] };
  for (const [host, authority] of [['127.0.0.1', '127.0.0.1'], ['localhost', 'localhost'], ['::1', '[::1]']]) {
    const cfg = { host, port: 17865, deviceKey: config.deviceKey, autoUpdate: local };
    assert.equal(d.localOrigin(cfg), `http://${authority}:17865`);
    const owner = { ...receipt, serverUrl: `ws://${authority}:17865/bridge`, service: 'launchd' };
    assert.equal(d.centralBootstrapPath({ current, receipt: owner }, cfg, local), current + '/extension/bootstrap.json');
    assert.throws(() => d.centralBootstrapPath({ current, receipt: { ...owner, service: 'none' } }, cfg, local),
      { code: 'LOCAL_MANAGED_SERVICE_REQUIRED' });
    for (const patch of [{ port: 0 }, { bridgePath: '/other' }, { mcpPath: '//remote.test' }, { autoUpdate: { ...local, authConfigPath: '/remote' } }])
      assert.throws(() => d.localOrigin({ ...cfg, ...patch }), { code: 'LOCAL_ENDPOINT_MISMATCH' });
  }
  assert.equal(d.busy({ ...runtime, leases: [{ browserId: 'other' }] }, local, []), true);
  assert.equal(d.runtimeServerReady(runtime, local, '0.4.2'), false);
});

test('policy and release plans preserve downgrade, version reuse and same-version proof requirements', () => {
  assert.deepEqual(d.validatePolicy(policy), { ...policy, channel: DEFAULT_CHANNEL, intervalSeconds: 900 });
  assert.equal(d.validatePolicy({ enabled: true, role: 'central', profileIds: [] }).role, 'central');
  for (const [patch, code] of [[{ enabled: false }, 'AUTO_UPDATE_NOT_ENABLED'], [{ role: 'other' }, 'AUTO_UPDATE_NOT_ENABLED'],
    [{ profileIds: [] }, 'UPDATE_PROFILE_IDS_REQUIRED'], [{ profileIds: ['same', 'same'] }, 'UPDATE_PROFILE_IDS_REQUIRED'],
    [{ intervalSeconds: 59 }, 'INVALID_UPDATE_INTERVAL']]) assert.throws(() => d.validatePolicy({ ...policy, ...patch }), { code });
  for (const [value, expected] of [[null, 'select-release'], [{ status: 'completed' }, 'select-release'],
    [{ status: 'activating' }, 'resume']]) assert.equal(d.journalAction(value), expected);
  const same = { ...installed, receipt: { ...receipt, version, sourceSha256: sourceDigest } };
  assert.deepEqual(d.selectRelease({ ...installed, receipt: { ...receipt, version: '0.5.0' } }, null, manifest, policy),
    { action: 'return', result: { status: 'newer-installed', version: '0.5.0' } });
  assert.throws(() => d.selectRelease({ ...same, receipt: { ...same.receipt, sourceSha256: 'f'.repeat(64) } }, null, manifest, policy),
    { code: 'UPDATE_VERSION_REUSED' });
  assert.deepEqual(d.selectRelease(same, { status: 'completed', manifest }, manifest, policy),
    { action: 'return', result: { status: 'current', version } });
  assert.deepEqual(d.selectRelease(same, null, manifest, policy), { action: 'prepare', probeCentralRuntime: true });
  assert.deepEqual(d.selectRelease(installed, null, manifest, { ...policy, role: 'central' }),
    { action: 'prepare', probeCentralRuntime: false });
  assert.equal(d.authConfigurationPlan(policy, config).config, config);
  assert.deepEqual(d.authConfigurationPlan({ ...policy, authConfigPath: '/private/auth.json' }, config),
    { action: 'read', path: '/private/auth.json' });
});

test('runtime and busy decisions bind only the configured physical profiles', () => {
  for (const [role, stateVersion, expected] of [['central', version, true], ['central', '0.4.4', false],
    ['client', '0.4.4', true], ['client', '0.4.2', false], ['client', 'invalid', false]]) {
    assert.equal(d.runtimeServerReady({ ...runtime, runtimeCodeVersion: stateVersion }, { ...policy, role }, version), expected);
  }
  assert.equal(d.runtimeServerReady({ ...runtime, runtimeVerification: 0 }, policy, version), false);
  assert.deepEqual(d.centralRuntimePlan(runtime, policy, version, 'active'), { action: 'continue' });
  for (const [phase, status, reason] of [['prepare', 'deferred', 'central-runtime-upgrade-required'],
    ['active', 'pending', 'central-runtime-not-verified']]) {
    assert.deepEqual(d.centralRuntimePlan({}, policy, version, phase), { action: 'return', result: { status, reason, version } });
  }
  for (const [role, patch, expected] of [
    ['central', { pendingCommands: 1 }, true], ['client', { pendingCommands: 1 }, false],
    ['client', { leases: [{ browserId: 'unrelated' }] }, false],
    ['client', { leases: [{ browserId: binding.browserId }] }, true],
    ['client', { profileGates: [{ browserIds: [binding.browserId] }] }, true],
  ]) assert.equal(d.busy({ ...runtime, ...patch }, { ...policy, role }, bindings), expected);
  assert.deepEqual(d.browserAvailabilityPlan(runtime, policy, bindings), { action: 'continue' });
  assert.deepEqual(d.browserAvailabilityPlan({ ...runtime, leases: [{ browserId: binding.browserId }] }, policy, bindings),
    { action: 'return', result: { status: 'deferred', reason: 'browser-busy' } });
  const profile = { ...binding, nativeExecutorConfigured: true };
  assert.deepEqual(d.nativeBindings({ profiles: [profile] }, policy, { hostname: 'physical-host', uid: 7 }), bindings);
  for (const patch of [{ host: 'another' }, { uid: 8 }, { browserId: '' }, { nativeExecutorConfigured: false }]) {
    assert.throws(() => d.nativeBindings({ profiles: [{ ...profile, ...patch }] }, policy, { hostname: 'physical-host', uid: 7 }),
      { code: 'UPDATE_PROFILE_HOST_MISMATCH' });
  }
});

test('filesystem and release observations preserve exact admission codes', () => {
  const privateStat = { isFile: true, isSymbolicLink: false, uid: 7, mode: 0o600, size: 10 };
  const staged = { ...receipt, release, version, sourceSha256: sourceDigest };
  for (const [run, code] of [
    [() => d.validatePrivateJsonFile(privateStat, 7)],
    [() => d.validatePrivateJsonFile({ ...privateStat, mode: 0o644 }, 7), 'UPDATE_CONFIG_NOT_PRIVATE'],
    [() => d.validatePrivateJsonFile({ ...privateStat, uid: 8 }, 7), 'UPDATE_CONFIG_NOT_PRIVATE'],
    [() => d.validateInstallationLink({ isSymbolicLink: true, uid: 7 }, 7)],
    [() => d.validateInstallationLink({ isSymbolicLink: false, uid: 7 }, 7), 'UPDATE_INSTALLATION_NOT_MANAGED'],
    [() => d.validateInstallationTarget(prefix, current)],
    [() => d.validateInstallationTarget(prefix, '/elsewhere'), 'UPDATE_INSTALLATION_NOT_MANAGED'],
    [() => d.validateInstallationReceipt(prefix, current, receipt)],
    [() => d.validateInstallationReceipt(prefix, current, { ...receipt, prefix: '/foreign' }), 'UPDATE_INSTALLATION_NOT_MANAGED'],
    [() => d.validateStageResult({ staged: true, release, sourceSha256: sourceDigest }, manifest, prefix)],
    [() => d.validateStageResult({ staged: false, release, sourceSha256: sourceDigest }, manifest, prefix), 'UPDATE_STAGE_MISMATCH'],
    [() => d.validateStagePath(prefix, release)],
    [() => d.validateStagePath(prefix, '/foreign/releases/new'), 'UPDATE_STAGE_MISMATCH'],
    [() => d.validateStageReceipt(staged, installed, journal(), prefix, manifest, ownId)],
    [() => d.validateStageReceipt({ ...staged, extensionId: 'foreign' }, installed, journal(), prefix, manifest, ownId), 'UPDATE_STAGE_MISMATCH'],
    [() => d.validateStageDigest(sourceDigest, manifest)],
    [() => d.validateStageDigest('different', manifest), 'UPDATE_STAGE_MISMATCH'],
    [() => d.validateActivationResponse({ activated: true })],
    [() => d.validateActivationResponse({ activated: false }), 'UPDATE_ACTIVATION_UNCONFIRMED'],
    [() => d.validateActivationReadback({ current: release, receipt: staged }, journal(), manifest)],
    [() => d.validateActivationReadback({ current, receipt: staged }, journal(), manifest), 'UPDATE_ACTIVATION_UNCONFIRMED'],
    [() => d.validateSourceDigest(sourceDigest, sourceDigest)],
    [() => d.validateSourceDigest('different', sourceDigest), 'UPDATE_SOURCE_DIGEST_MISMATCH'],
    [() => d.validateExtractedMetadata({ version }, extension, manifest, ownId)],
    [() => d.validateExtractedMetadata({ version: '0.4.2' }, extension, manifest, ownId), 'UPDATE_VERSION_BINDING_MISMATCH'],
    [() => d.validateExtractedMetadata({ version }, extension, manifest, 'foreign'), 'UPDATE_EXTENSION_ID_CHANGED'],
  ]) { if (code) assert.throws(run, { code }); else assert.doesNotThrow(run); }
  assert.equal(d.ignoreDirectorySyncError({ code: 'EINVAL' }), true);
  assert.equal(d.ignoreDirectorySyncError({ code: 'ENOTSUP' }), true);
  assert.equal(d.ignoreDirectorySyncError({ code: 'EACCES' }), false);
  assert.equal(d.ignoreMissingFile({ code: 'ENOENT' }), true);
  assert.equal(d.ignoreMissingFile({ code: 'EACCES' }), false);
});

test('archive plans reject private entries and escapes before applying an entry', () => {
  assert.doesNotThrow(() => d.validateArchiveBytes(42, manifest.artifact.sha256, manifest, 1));
  for (const [length, sha, entries, code] of [[41, manifest.artifact.sha256, 1, 'UPDATE_CHECKSUM_MISMATCH'],
    [42, 'different', 1, 'UPDATE_CHECKSUM_MISMATCH'], [42, manifest.artifact.sha256, 0, 'EMPTY_UPDATE_ARCHIVE']]) {
    assert.throws(() => d.validateArchiveBytes(length, sha, manifest, entries), { code });
  }
  assert.deepEqual(d.archiveEntryPlan({ name: 'bezbrowser-0.4.3/', directory: true }, version, '/extract'), { action: 'skip' });
  assert.deepEqual(d.archiveEntryPlan({ name: 'bezbrowser-0.4.3/src/', directory: true }, version, '/extract'),
    { action: 'mkdir', destination: '/extract/src/' });
  for (const executable of [true, false]) assert.deepEqual(
    d.archiveEntryPlan({ name: 'bezbrowser-0.4.3/scripts/install.mjs', executable }, version, '/extract'),
    { action: 'write', destination: '/extract/scripts/install.mjs', mode: executable ? 0o700 : 0o600 });
  for (const [name, code] of [['wrong/root', 'UPDATE_ARCHIVE_ROOT_MISMATCH'],
    ['bezbrowser-0.4.3/extension/bootstrap.json', 'UPDATE_ARCHIVE_PRIVATE_FILE'],
    ['bezbrowser-0.4.3/src/node_modules/file', 'UPDATE_ARCHIVE_PRIVATE_FILE'],
    ['bezbrowser-0.4.3/private/file', 'UPDATE_ARCHIVE_UNEXPECTED_FILE'],
    ['bezbrowser-0.4.3/src/../../outside', 'UPDATE_ARCHIVE_PATH']]) {
    assert.throws(() => d.archiveEntryPlan({ name }, version, '/extract'), { code });
  }
});

test('central migration and retirement plans require original host configuration and concrete absence proof', () => {
  const bootstrap = { serverUrl: receipt.serverUrl, deviceKey: config.deviceKey };
  assert.doesNotThrow(() => d.validateCentralOrigin(config));
  assert.throws(() => d.validateCentralOrigin({ publicUrl: 'https://foreign.example' }), { code: 'CENTRAL_ORIGIN_MISMATCH' });
  assert.equal(d.centralBootstrapPath(installed, config, policy), current + '/extension/bootstrap.json');
  for (const patch of [{ publicUrl: 'http://local' }, { deviceKey: 'short' }]) {
    assert.throws(() => d.centralBootstrapPath(installed, { ...config, ...patch }, policy), { code: 'CENTRAL_BOOTSTRAP_MIGRATION_REQUIRED' });
  }
  assert.throws(() => d.centralBootstrapPath(installed, { ...config, serverUrl: 'http://local/mcp' }, policy),
    { code: 'LOCAL_DAEMON_RETIREMENT_REQUIRED' });
  assert.doesNotThrow(() => d.validateCentralBootstrap(bootstrap, installed, config));
  assert.throws(() => d.validateCentralBootstrap({ ...bootstrap, deviceKey: 'different' }, installed, config),
    { code: 'CENTRAL_BOOTSTRAP_MIGRATION_REQUIRED' });
  assert.deepEqual(d.clientRetirementPlan(receipt, { ...policy, role: 'central' }), { action: 'skip' });
  assert.deepEqual(d.clientRetirementPlan(receipt, policy), { action: 'verify', retirementReceipt: null });
  assert.throws(() => d.clientRetirementPlan({ ...receipt, service: 'launchd' }, policy), { code: 'LOCAL_DAEMON_RETIREMENT_REQUIRED' });
  const service = { type: 'launchd', label: 'owned', target: 'gui/7/owned' };
  const retired = { format: 'bezbrowser.service-retirement.v1', prefix, status: 'completed', service: { label: 'owned' },
    proof: { stopped: true, disabled: true, definitionAbsent: true } };
  assert.doesNotThrow(() => d.validateRetirementPath(prefix, prefix + '/retirements/one.json'));
  assert.throws(() => d.validateRetirementPath(prefix, '/foreign/one.json'), { code: 'INVALID_RETIREMENT_RECEIPT' });
  assert.doesNotThrow(() => d.validateRetirementReceipt(retired, receipt, service));
  assert.throws(() => d.validateRetirementReceipt({ ...retired, status: 'unknown' }, receipt, service),
    { code: 'LOCAL_DAEMON_RETIREMENT_REQUIRED' });
  assert.doesNotThrow(() => d.validateAbsentServiceDefinition({ code: 'ENOENT' }));
  assert.throws(() => d.validateAbsentServiceDefinition(), { code: 'LOCAL_DAEMON_RETIREMENT_REQUIRED' });
  assert.throws(() => d.validateAbsentServiceDefinition({ code: 'EACCES' }), { code: 'EACCES' });
  assert.deepEqual(d.retirementProbeCommands(service), [['launchctl', ['print', service.target]]]);
  assert.deepEqual(d.retirementProbeCommands({ type: 'systemd', label: 'owned' }),
    [['systemctl', ['--user', 'is-active', 'owned']], ['systemctl', ['--user', 'is-enabled', 'owned']]]);
  for (const [type, results, allowed] of [
    ['launchd', [{ status: 113, stderr: 'Could not find service' }], true],
    ['launchd', [{ status: 0 }], false], ['launchd', [{ status: 1, stderr: 'denied' }], false],
    ['systemd', [{ status: 3, stdout: 'inactive\n' }, { status: 1, stdout: 'disabled\n' }], true],
    ['systemd', [{ status: 4, stdout: 'unknown\n' }, { status: 1, stdout: 'not-found\n' }], true],
    ['systemd', [{ status: 0, stdout: 'active\n' }, { status: 1, stdout: 'disabled\n' }], false],
  ]) {
    const run = () => d.validateRetirementProbes({ ...service, type }, results);
    if (allowed) assert.doesNotThrow(run); else assert.throws(run, { code: 'LOCAL_DAEMON_RETIREMENT_UNCONFIRMED' });
  }
});

test('journal and activation plans retain durable keys and never redispatch an uncertain activation', () => {
  const j = journal();
  const { release: _release, ...fresh } = j;
  assert.deepEqual(d.createUpdateJournal(prefix, installed, manifest, policy, bindings), fresh);
  assert.match(j.requestId, /^auto-[a-f0-9]{40}$/);
  assert.equal(j.profiles[0].requestId, j.requestId + ':profile-a');
  assert.doesNotThrow(() => d.validateJournalPolicy(j, policy));
  assert.throws(() => d.validateJournalPolicy(j, { ...policy, role: 'central' }), { code: 'UPDATE_JOURNAL_POLICY_CHANGED' });
  assert.doesNotThrow(() => d.validateJournalBindings(j, bindings));
  assert.throws(() => d.validateJournalBindings(j, [{ ...binding, browserId: 'changed' }]), { code: 'UPDATE_PROFILE_BINDING_CHANGED' });
  assert.equal(d.stagingAction(j), 'read-release'); assert.equal(d.stagingAction(fresh), 'stage');
  assert.deepEqual(d.activationPlan({ current }, j, manifest), { action: 'activate' });
  assert.deepEqual(d.activationPlan({ current }, { ...j, status: 'activating' }, manifest),
    { action: 'return', result: { status: 'pending', reason: 'activation-outcome-unknown', version } });
  assert.deepEqual(d.activationPlan({ current: release }, { ...j, status: 'activating' }, manifest), { action: 'verify' });
  assert.throws(() => d.activationPlan({ current: '/owned/releases/newer' }, j, manifest), { code: 'UPDATE_CURRENT_CHANGED' });
  const install = d.installationCommand(installed, policy, prefix, '/source');
  assert.deepEqual(install, ['/private/node', ['/source/scripts/install.mjs', '--prefix', prefix, '--config-dir', '/private',
    '--server-url', receipt.serverUrl, '--browser-label', 'fixture', '--service', 'none']]);
  const activate = d.activationCommand(installed, policy, prefix, j);
  assert.deepEqual(activate, ['/private/node', [release + '/scripts/service.mjs', 'activate', '--prefix', prefix,
    '--release', release, '--expected-current', current, '--service', 'none']]);
  assert.equal(d.installationCommand({ ...installed, receipt: { ...receipt, service: '' } }, { role: 'central' }, prefix, '/source')[1].at(-1), 'auto');
  assert.equal(d.activationCommand({ ...installed, receipt: { ...receipt, service: 'launchd' } }, { role: 'central' }, prefix, j)[1].at(-1), 'launchd');
  const frozen = Object.freeze({ ...j, profiles: Object.freeze(j.profiles.map(entry => Object.freeze(entry))) });
  for (const [event, expected] of [
    [{ type: 'source', source: '/source' }, { status: 'staging', source: '/source' }],
    [{ type: 'staged', release }, { status: 'staged', release }],
    [{ type: 'activating' }, { status: 'activating' }],
    [{ type: 'verifying' }, { status: 'verifying-extensions' }],
    [{ type: 'completed', completedAt: '2026-12-10T00:00:00.000Z' }, { status: 'completed', completedAt: '2026-12-10T00:00:00.000Z' }],
    [{ type: 'failed', error: { code: 'PROFILE_BUSY' } }, { lastError: 'PROFILE_BUSY' }],
  ]) {
    const next = d.advanceUpdateJournal(frozen, event);
    for (const [key, value] of Object.entries(expected)) assert.equal(next[key], value);
    assert.equal(next.requestId, j.requestId); assert.equal(frozen.status, 'preparing');
  }
  assert.equal(d.advanceUpdateJournal(frozen, { type: 'submitting' }).profiles[0].status, 'submitting');
  assert.equal(frozen.profiles[0].status, 'pending');
  assert.throws(() => d.advanceUpdateJournal(frozen, { type: 'foreign' }), { code: 'INVALID_UPDATE_JOURNAL_EVENT' });
});

test('runtime proofs require exact version and browser identity and persist only compact metadata', () => {
  assert.equal(d.runtimeComplete({ verification: proof }, version, binding, ownId), true);
  for (const patch of [{ runtimeCodeVersion: '0.4.4' }, { browserId: 'foreign' }, { extension: { id: 'foreign' } },
    { bootId: '' }, { epoch: '' }, { chatInbox: { ...proof.chatInbox, queueId: 'with space' } },
    { chatInbox: { ...proof.chatInbox, pending: -1 } }]) {
    assert.equal(Boolean(d.runtimeComplete({ verification: { ...proof, ...patch } }, version, binding, ownId)), false);
  }
  const compact = d.compactProof(proof);
  assert.equal(compact.chatInbox.requests, undefined);
  assert.equal(compact.extension, undefined);
  assert.equal(JSON.stringify(compact).includes('private-inbox-text'), false);
  assert.deepEqual(compact.chatInbox, { schemaVersion: 1, queueId: 'queue', revision: 1, pending: 0 });
});

test('profile recovery reads original keys and blocks every uncertain outcome before fleet submission', () => {
  const j = journal(), entry = Object.freeze({ ...j.profiles[0], status: 'submitting' });
  for (const [observation, expectedStatus, uncertain, reason] of [
    [{ status: 'completed', result: { verification: proof } }, 'completed', false],
    [{ status: 'unknown', error: { code: 'REQUEST_NOT_FOUND' } }, 'pending', false],
    [{ status: 'awaiting_reload' }, 'pending', false],
    [{ status: 'failed', error: { code: 'PROFILE_BUSY' } }, 'blocked', true, 'PROFILE_BUSY'],
    [{ status: 'failed', error: { code: 'private error text' } }, 'blocked', true, 'UPDATE_FAILED'],
    [{ status: 'running' }, 'unknown', true],
    [{ status: 'completed', result: { verification: { ...proof, browserId: 'foreign' } } }, 'unknown', true],
  ]) {
    const result = d.recoverProfile(entry, observation, version, binding, ownId);
    assert.equal(result.entry.status, expectedStatus); assert.equal(result.uncertain, uncertain);
    assert.equal(result.entry.requestId, entry.requestId);
    if (reason) assert.equal(result.entry.reason, reason);
    assert.equal(entry.status, 'submitting');
  }
  const mixed = { ...j, profiles: [j.profiles[0], { ...entry, status: 'completed' }, entry] };
  assert.deepEqual(d.profileRecoveryRequests(mixed), [{ index: 2, args: { action: 'status', profileId: entry.profileId,
    requestId: entry.requestId, verificationTimeoutMs: 10000 } }]);
  const recovered = d.recoverJournalProfile({ journal: { ...j, profiles: [entry] }, uncertain: true }, 0,
    { status: 'completed', result: { verification: proof } }, version, bindings, ownId);
  assert.equal(recovered.uncertain, true, 'a later known reply cannot clear an earlier uncertain profile');
  assert.equal(d.recoveryCompletionPlan(recovered, version).action, 'return');
  assert.deepEqual(d.recoveryCompletionPlan({ journal: j, uncertain: false }, version), { action: 'continue' });
  const replaced = d.replaceProfile(mixed, 2, { ...entry, status: 'pending' });
  assert.equal(replaced.profiles[0], mixed.profiles[0]);
  assert.equal(mixed.profiles[2].status, 'submitting');
});

test('fleet reducers preserve known undispatched continuations and do not infer completion', () => {
  const j = journal(), entry = Object.freeze({ ...j.profiles[0], status: 'submitting' });
  const submission = d.fleetSubmissionPlan(j, policy, ownId);
  assert.deepEqual(submission, { action: 'submit', args: { action: 'fleet_update', extensionId: ownId, profileIds: policy.profileIds,
    source: release + '/extension', updateMode: 'files', autoConnect: false, requestId: j.requestId, verificationTimeoutMs: 30000 } });
  for (const [item, expectedStatus, reason] of [
    [{ status: 'completed', result: { verification: proof, requestId: 'returned-key' } }, 'completed'],
    [{ status: 'pending', attempts: 0 }, 'pending', 'OFFLINE_PROFILE_SKIPPED'],
    [{ status: 'pending', attempts: 1 }, 'unknown', 'EXTENSION_NOT_VERIFIED'],
    [{ status: 'failed', error: { code: 'NATIVE_BUSY', details: { dispatched: false } } }, 'pending', 'NATIVE_BUSY'],
    [{ status: 'failed', error: { code: 'NATIVE_BUSY', details: { dispatched: true } } }, 'blocked', 'NATIVE_BUSY'],
    [undefined, 'unknown', 'EXTENSION_NOT_VERIFIED'],
  ]) {
    const next = d.fleetProfile(entry, item, version, binding, ownId);
    assert.equal(next.status, expectedStatus);
    assert.equal(next.requestId, item?.result?.requestId ?? entry.requestId);
    if (reason) assert.equal(next.reason, reason);
    assert.equal(entry.status, 'submitting');
  }
  const completed = d.applyFleetResult({ ...j, profiles: [entry] },
    { profiles: [{ profileId: binding.profileId, status: 'completed', result: { verification: proof } }] }, version, bindings, ownId);
  assert.equal(completed.profiles[0].status, 'completed');
  assert.deepEqual(d.fleetSubmissionPlan(completed, policy, ownId), { action: 'complete' });
  assert.deepEqual(d.profileCompletionPlan(completed, version), { action: 'complete' });
  assert.deepEqual(d.pendingUpdateResult(j, version), { status: 'pending', version, profiles: [{ profileId: 'profile-a', status: 'pending' }] });
  assert.equal(d.profileCompletionPlan(j, version).action, 'return');
  assert.deepEqual(d.completedUpdateResult(completed, manifest), { status: 'completed', version, sourceDigest, profiles: ['profile-a'] });
});

test('owner, error and CLI decisions use supplied observations without clocks or environment', () => {
  const identity = d.processIdentityResult(7, '7 fixed-start node-command\n');
  assert.equal(identity.pid, 7); assert.match(identity.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(d.processIdentityResult(7, ' \n'), null);
  assert.equal(d.processIdentityResult(7, undefined, { code: 1 }), null);
  assert.throws(() => d.processIdentityResult(7, undefined, { code: 'EACCES' }), { code: 'EACCES' });
  assert.deepEqual(d.ownerIdentityPlan({ pid: 7 }), { action: 'observe', pid: 7 });
  for (const owner of [undefined, { pid: '7' }, { pid: 1.5 }]) assert.deepEqual(d.ownerIdentityPlan(owner), { action: 'absent' });
  assert.equal(d.ownerIdentityMatches(identity, { ...identity }), true);
  assert.equal(d.ownerIdentityMatches(identity, null), false);
  const error = { code: 'PROFILE_OPERATION_IN_PROGRESS' };
  assert.deepEqual(d.updateFailurePlan(error), { action: 'return', result: { status: 'busy' } });
  const unknown = new Error('private diagnostic');
  assert.equal(d.updateFailurePlan(unknown).error, unknown);
  const failure = d.updateErrorPlan(journal(), unknown);
  assert.equal(failure.journal.lastError, 'UPDATE_FAILED');
  assert.equal(failure.error.message, 'UPDATE_FAILED');
  assert.equal(d.updateErrorPlan(undefined, unknown).journal, undefined);
  assert.equal(d.updaterCliPlan('foreign', { help: true }).action, 'help');
  for (const action of ['check', 'schedule']) assert.deepEqual(d.updaterCliPlan(action, { prefix }), { action, prefix });
  assert.throws(() => d.updaterCliPlan('check', {}), { code: 'UPDATE_PREFIX_REQUIRED' });
  assert.throws(() => d.updaterCliPlan('foreign', { prefix }), { code: 'INVALID_UPDATE_ACTION' });
});
