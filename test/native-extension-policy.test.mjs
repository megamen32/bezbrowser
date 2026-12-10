import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeExtensionPolicy } from '../src/native-extension-policy.mjs';

const ownExtensionId = 'gobhoocjlpfamhhjpnckaclmedbidoha';
const policy = createNativeExtensionPolicy({ ownExtensionId });
const identity = { hostname: 'physical-host', uid: 501, home: '/home/browser' };
const file = { isFile: true, isDirectory: false, uid: 501, mode: 0o600, size: 12 };
const input = { id: 'chrome-default', browserId: 'browser-one', browser: 'chrome', executable: '/opt/chrome',
  userDataDir: '/profiles', directory: 'Default', stateDir: '/state' };
const header = { version: 1, expectedHost: identity.hostname, expectedUid: identity.uid, extensionId: ownExtensionId,
  nodePath: '/node', workerPath: '/release/scripts/extension-worker.mjs', sourceRoots: ['/releases'], profiles: [input] };
const facts = { executable: '/opt/chrome', userDataDir: '/profiles', profilePath: '/profiles/Default', stateDir: '/state' };
const binding = { stateDir: '/state', profile: { ...input, stateDir: undefined, expectedHost: identity.hostname, expectedUid: identity.uid },
  fileScope: ['Default', 'Profile 4'] };
delete binding.profile.stateDir;
const config = { ...header, profiles: new Map([[input.id, binding]]) };
const args = { action: 'update_files', profileId: input.id, requestId: 'request-one', source: '/releases/new/extension' };
const proof = { live: 'verified', extension: { id: ownExtensionId }, browserId: input.browserId, runtimeCodeVersion: '0.4.4',
  previousBootId: 'old', bootId: 'new', epoch: 'epoch', chatInbox: { schemaVersion: 1, queueId: 'queue', revision: 1, pending: 0 } };
const code = expected => error => error.code === expected;

test('path trust decisions preserve private ownership and refuse group-writable executables', () => {
  policy.configPath('/private/config.json'); policy.configuredPath('/node');
  assert.throws(() => policy.configPath('config.json'), code('NATIVE_CONFIG_INVALID'));
  assert.throws(() => policy.configuredPath('node'), code('NATIVE_CONFIG_INVALID'));
  for (const [mode, uid, accepted] of [[0o755, 501, true], [0o755, 0, true], [0o775, 501, false], [0o777, 0, false], [0o755, 502, false]]) {
    const observed = { ...file, mode, uid };
    const run = () => policy.pathTrust({ resolved: '/node', stat: observed, uid: 501 });
    if (accepted) assert.equal(run(), '/node'); else assert.throws(run, code('NATIVE_PATH_UNTRUSTED'));
  }
  policy.configFile(file, 501); policy.receiptFile(file, 501);
  assert.throws(() => policy.configFile({ ...file, mode: 0o644 }, 501), code('NATIVE_CONFIG_UNPROTECTED'));
  assert.throws(() => policy.receiptFile({ ...file, uid: 0 }, 501), code('NATIVE_RECEIPT_REFUSED'));
  assert.throws(() => policy.pathTrust({ resolved: '/state', stat: { ...file, isFile: false, isDirectory: true, uid: 0, mode: 0o700 }, uid: 501, directory: true, privateMode: true, ownerOnly: true }), code('NATIVE_PATH_UNTRUSTED'));
});

test('configuration decisions bind explicit identity, worker version and unique physical profiles', () => {
  policy.configHeader(header, identity);
  assert.throws(() => policy.configHeader(header, { ...identity, hostname: 'foreign' }), code('HOST_MISMATCH'));
  assert.throws(() => policy.configHeader(header, { ...identity, uid: 502 }), code('UID_MISMATCH'));
  assert.deepEqual(policy.workerMetadata(header.workerPath), { workerManifestPath: '/release/extension/manifest.json', packagePath: '/release/package.json' });
  assert.throws(() => policy.workerMetadata('/release/other.mjs'), code('NATIVE_CONFIG_INVALID'));
  policy.metadataSize(file); policy.workerIdentity(ownExtensionId);
  assert.throws(() => policy.metadataSize({ size: 65537 }), code('NATIVE_CONFIG_INVALID'));
  assert.throws(() => policy.workerIdentity('foreign'), code('NATIVE_CONFIG_INVALID'));
  for (const version of ['0.4.3', '0.4.4', '0.5.0', '1.0.0']) policy.workerVersion({ name: 'bezbrowser-server-mcp', version });
  for (const version of ['0.4.2', '0.4.4-rc1', '0.3.99']) assert.throws(() => policy.workerVersion({ name: 'bezbrowser-server-mcp', version }), code('NATIVE_WORKER_VERSION_REFUSED'));
  policy.sourceRootInputs(header.sourceRoots); policy.profileInputs(header.profiles); policy.profileInput(input);
  assert.throws(() => policy.sourceRootInputs([]), code('NATIVE_CONFIG_INVALID'));
  assert.throws(() => policy.profileInputs([]), code('NATIVE_CONFIG_INVALID'));
  assert.throws(() => policy.profileInput({ ...input, argv: ['anything'] }), code('NATIVE_CONFIG_INVALID'));
  assert.deepEqual(policy.sourceRoots(['/releases'], identity.home), ['/releases']);
  for (const root of ['/', identity.home]) assert.throws(() => policy.sourceRoots([root], identity.home), code('NATIVE_CONFIG_INVALID'));
  policy.profileLocation(input, facts);
  assert.throws(() => policy.profileLocation(input, { ...facts, profilePath: '/profiles/Other' }), code('NATIVE_CONFIG_INVALID'));
  const first = policy.bindProfile(input, facts, header, []);
  assert.throws(() => policy.bindProfile(input, facts, header, [first]), code('NATIVE_CONFIG_INVALID'));
  const result = policy.configuration({ nodePath: '/node', workerPath: header.workerPath, sourceRoots: ['/releases'], profileBindings: [first], ...identity, expectedHost: header.expectedHost, expectedUid: 501 });
  assert.deepEqual(result.profiles.get(input.id).fileScope, ['Default']);
});

test('source and receipt decisions reject escapes and foreign native lanes from data only', () => {
  policy.sourceAbsolute('/releases/new/extension');
  assert.throws(() => policy.sourceAbsolute('https://elsewhere/file'), code('NATIVE_SOURCE_REFUSED'));
  assert.deepEqual(policy.sourceAncestors(config, '/releases/new/extension'), ['/releases/new/extension', '/releases/new', '/releases']);
  assert.throws(() => policy.sourceAncestors(config, '/releases-other/extension'), code('NATIVE_SOURCE_REFUSED'));
  policy.sourceManifestStat(file); policy.sourceIdentity(ownExtensionId);
  assert.throws(() => policy.sourceManifestStat({ ...file, isFile: false }), code('NATIVE_SOURCE_REFUSED'));
  assert.throws(() => policy.sourceIdentity('foreign'), code('NATIVE_SOURCE_REFUSED'));
  const receiptPath = policy.receiptPath(binding, args.requestId);
  assert.match(receiptPath, /^\/state\/profiles\/[a-f0-9]{64}\/operations\/[a-f0-9]{64}\/receipt\.json$/);
  assert.equal(policy.receiptMissing({ code: 'ENOENT' }), true);
  assert.equal(policy.receiptMissing(), false);
  assert.throws(() => policy.receiptMissing({ code: 'EACCES' }), code('EACCES'));
  const journal = { action: 'update_files', requestId: args.requestId, profile: { id: input.id }, bridgeBrowserId: input.browserId, extensionId: ownExtensionId };
  policy.receiptIdentity(journal, binding, args.requestId);
  assert.throws(() => policy.receiptIdentity({ ...journal, action: 'install' }, binding, args.requestId), code('NATIVE_RECEIPT_REFUSED'));
});

test('request planning keeps narrow scope, exact proof and original-receipt observation', () => {
  policy.validateArguments(args);
  for (const bad of [{ ...args, argv: ['/bin/sh'] }, { ...args, action: 'bootstrap' }, { ...args, fileScope: ['Default', 'Default'] }])
    assert.throws(() => policy.validateArguments(bad), code('NATIVE_TOOL_INVALID_REQUEST'));
  const plan = policy.request(args, config, identity);
  assert.equal(plan.observation.kind, 'source');
  assert.deepEqual(plan.request.fileScope, ['Default']);
  assert.equal(plan.request.bridgeReload, true); assert.equal(plan.request.browserConnected, true);
  assert.throws(() => policy.request({ ...args, fileScope: ['Default', 'Foreign'] }, config, identity), code('NATIVE_SCOPE_REFUSED'));
  assert.throws(() => policy.request(args, config, { ...identity, uid: 502 }), code('NATIVE_IDENTITY_CHANGED'));
  assert.throws(() => policy.request({ ...args, profileId: 'foreign' }, config, identity), code('NATIVE_PROFILE_REFUSED'));
  const confirm = { action: 'confirm_update_files', profileId: input.id, requestId: args.requestId, runtimeProof: proof };
  policy.validateArguments(confirm);
  assert.equal(policy.request(confirm, config, identity).observation.kind, 'receipt');
  assert.throws(() => policy.request({ ...confirm, runtimeProof: { ...proof, bootId: 'old' } }, config, identity), code('NATIVE_PROOF_REFUSED'));
  const status = policy.request({ action: 'status', profileId: input.id, requestId: args.requestId }, config, identity);
  assert.equal(status.observation.kind, 'receipt'); assert.equal(status.request.extensionId, undefined);
});

test('active-call planning and native output classification preserve uncertainty and safe data', () => {
  const request = policy.request(args, config, identity).request, identityKey = policy.callIdentity(request);
  assert.equal(policy.activeDecision(identityKey, { activeCount: 0 }).kind, 'start');
  assert.equal(policy.activeDecision(identityKey, { hasPrevious: true, previousFingerprint: identityKey.fingerprint, activeCount: 8 }).kind, 'reuse');
  assert.throws(() => policy.activeDecision(identityKey, { hasPrevious: true, previousFingerprint: 'changed', activeCount: 1 }), code('NATIVE_IDEMPOTENCY_CONFLICT'));
  assert.throws(() => policy.activeDecision(identityKey, { activeCount: 8 }), code('NATIVE_BUSY'));
  const native = { ok: false, error: { code: 'NATIVE_SOURCE_REFUSED', message: 'refused' } };
  assert.deepEqual(policy.workerEnvelope({ action: args.action, code: 0, tooLarge: false, stdout: JSON.stringify(native) }), native);
  for (const stdout of ['not json', JSON.stringify({ ok: true, result: { deviceKey: 'secret' } }), JSON.stringify({ ok: false, error: { code: 'NATIVE_WORKER_FAILED', message: 'raw diagnostic' } })])
    assert.equal(policy.workerEnvelope({ action: args.action, code: 0, tooLarge: false, stdout }).error.details.outcomeUnknown, true);
  assert.equal(policy.workerEnvelope({ action: 'status', code: 1, tooLarge: false, stdout: '' }).error.code, 'NATIVE_STATUS_UNAVAILABLE');
  assert.equal(policy.processError(args.action, false).error.code, 'NATIVE_EXECUTION_FAILED');
  assert.equal(policy.processError(args.action, true).error.code, 'OUTCOME_UNKNOWN');
  assert.equal(policy.refusal(new Error('private diagnostic')).error.message.includes('private diagnostic'), false);
  const first = policy.collectOutput({ bytes: 0, tooLarge: false, chunks: [] }, Buffer.from('ok'));
  assert.equal(first.bytes, 2);
  const large = policy.collectOutput(first, Buffer.alloc(256 * 1024));
  assert.equal(large.tooLarge, true); assert.deepEqual(large.chunks, []);
  assert.deepEqual(policy.collectOutput(large, Buffer.from('later')).chunks, []);
});
