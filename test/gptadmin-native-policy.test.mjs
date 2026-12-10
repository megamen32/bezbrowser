import test from 'node:test';
import assert from 'node:assert/strict';
import { createGptadminNativePolicy } from '../scripts/lib/gptadmin-native-policy.mjs';

const ownExtensionId = 'gobhoocjlpfamhhjpnckaclmedbidoha';
const policy = createGptadminNativePolicy({ ownExtensionId });
const profile = { id: 'profile-one', browserId: 'browser-one', expectedHost: 'physical-host', expectedUid: 501, userDataDir: '/profiles', directory: 'Default' };
const binding = { profile, stateDir: '/state' };
const config = { schemaVersion: 1, endpoint: 'https://hub.example/mcp', target: 'mcp:shell:physical-host:native', authFile: '/private/auth', journalDir: '/private/journal', profiles: [binding] };
const request = { version: 1, action: 'update_files', requestId: 'request-one', profile, stateDir: binding.stateDir,
  source: '/releases/extension', extensionId: ownExtensionId, bridgeReload: true, browserConnected: true };
const proof = { live: 'verified', extension: { id: ownExtensionId, enabled: true, version: '0.4.4' }, browserId: profile.browserId,
  runtimeCodeVersion: '0.4.4', previousBootId: 'old', bootId: 'new', epoch: 'epoch', chatInbox: { schemaVersion: 1, queueId: 'queue', revision: 1, pending: 0 } };
const result = { action: 'update_files', requestId: request.requestId, extensionId: ownExtensionId,
  profile: { id: profile.id, browserId: profile.browserId, hostname: profile.expectedHost, uid: profile.expectedUid, userDataDir: profile.userDataDir, directory: profile.directory },
  reloadScope: 'extension', version: '0.4.4', afterFingerprint: 'a'.repeat(64), requiresBridgeReload: true };
const final = { ...result, requiresBridgeReload: false, reloadEvidence: { method: 'own-extension-runtime-proof', ...proof } };
const wire = policy.mapRequest(request, config).wire;
const inputs = { request, wire, binding, bindingHash: 'bound-identity' };
const hub = envelope => ({ structuredContent: { status: 'completed', result: { structuredContent: envelope, isError: false } } });
const validate = (raw, payload = wire) => policy.validateResponse(raw, payload, { request, binding, token: 'private-token', endpoint: config.endpoint });
const status = (state, value = result) => ({ ok: true, result: { status: state, profile: result.profile, requestId: request.requestId, result: value } });
const code = expected => error => error.code === expected;

test('explicit file, identity, token and input observations decide admission without I/O', () => {
  policy.assertAbsolute('/private/config');
  assert.throws(() => policy.assertAbsolute('config'), code('NATIVE_EXECUTOR_CONFIG_INVALID'));
  const stat = { isFile: true, isSymbolicLink: false, uid: 1000, mode: 0o600, size: 16 };
  policy.privateStat(stat, 1000, 100); policy.privateRealpath('/private/config', '/private/config');
  assert.throws(() => policy.privateStat({ ...stat, mode: 0o640 }, 1000, 100), code('NATIVE_EXECUTOR_CONFIG_INVALID'));
  assert.throws(() => policy.privateRealpath('/private/config', '/other'), code('NATIVE_EXECUTOR_CONFIG_INVALID'));
  assert.equal(policy.token('0123456789abcdef\n'), '0123456789abcdef');
  assert.throws(() => policy.token('short'), code('NATIVE_EXECUTOR_CONFIG_INVALID'));
  assert.deepEqual(policy.parseInput(JSON.stringify(request)), request);
  assert.equal(policy.validateConfig(config).timeoutMs, 60000);
  assert.throws(() => policy.validateConfig({ ...config, target: 'shell:physical-host' }), code('NATIVE_EXECUTOR_CONFIG_INVALID'));
  assert.throws(() => policy.mapRequest({ ...request, profile: { ...profile, expectedUid: 0 } }, config), code('NATIVE_EXECUTOR_BINDING_MISMATCH'));
  assert.deepEqual(wire.fileScope, ['Default']);
  const mappedProof = policy.mapRequest({ version: 1, action: 'confirm_update_files', requestId: request.requestId, profile, stateDir: binding.stateDir, extensionId: ownExtensionId, runtimeProof: proof }, config).wire.runtimeProof;
  assert.deepEqual(mappedProof.extension, { id: ownExtensionId });
  assert.throws(() => policy.mapRequest({ ...request, fileScope: ['Default', 'Foreign'] }, config), code('INVALID_REQUEST'));
  const owner = policy.processIdentity(12, { stdout: '1000 fixed-start node' });
  assert.equal(policy.ownerMatches(owner, owner), true); assert.equal(policy.ownerMatches(owner, null), false);
  assert.equal(policy.ownerPid(owner), 12); assert.equal(policy.ownerPid({ pid: 'foreign' }), null);
  assert.equal(policy.processIdentity(12, { stdout: '' }), null); assert.equal(policy.processIdentity(12, { error: { code: 1 } }), null);
  assert.throws(() => policy.processIdentity(12, { error: { code: 'EIO' } }), code('EIO'));
  assert.equal(policy.ignoreDirectorySyncError({ code: 'ENOTSUP' }), true); assert.equal(policy.ignoreDirectorySyncError({ code: 'EIO' }), false);
  assert.equal(policy.cliConfigPath(['node', 'wrapper', '--config', '/private/config']), '/private/config');
  assert.throws(() => policy.cliConfigPath(['node', 'wrapper']), code('NATIVE_EXECUTOR_CONFIG_INVALID'));
  policy.inputSize(1024 * 1024); assert.throws(() => policy.inputSize(1024 * 1024 + 1), code('INVALID_REQUEST'));
  assert.equal(policy.parseJournal({ error: { code: 'ENOENT' } }), undefined);
  assert.deepEqual(policy.parseJournal({ text: '{"stages":{}}' }), { stages: {} });
  assert.throws(() => policy.parseJournal({ error: { code: 'EACCES' } }), code('EACCES'));
  assert.equal(policy.cliFailure({ code: 'INVALID_REQUEST' }).error.details.outcomeUnknown, false);
});

test('first dispatch reserves a durable stage; replay and recovery-only state never resend', () => {
  const first = policy.plan(inputs);
  assert.equal(first.kind, 'dispatch'); assert.equal(first.persist, true); assert.equal(first.reserve, true);
  assert.equal(first.journal.stages.update_files.phase, 'dispatching');
  const original = JSON.stringify(first.journal);
  const lost = policy.markUnknown(first.journal, wire.action);
  assert.equal(JSON.stringify(first.journal), original);
  assert.equal(policy.plan({ ...inputs, journal: lost }).kind, 'reconcile');
  assert.throws(() => policy.plan({ ...inputs, wire: { ...wire, source: '/changed' }, journal: lost }), code('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => policy.plan({ ...inputs, bindingHash: 'different-target', journal: lost }), code('IDEMPOTENCY_CONFLICT'));
  const read = policy.plan({ ...inputs, request: { ...request, action: 'status' }, wire: { action: 'status', profileId: profile.id, requestId: request.requestId } });
  assert.equal(read.journal.recoveryOnly, true); assert.equal(read.kind, 'reconcile'); assert.equal(read.persist, true);
  assert.equal(policy.plan({ ...inputs, journal: read.journal }).kind, 'reconcile');
  const done = policy.applyResponse(first.journal, wire.action, { ok: true, result });
  const cached = policy.plan({ ...inputs, journal: done.journal });
  assert.equal(cached.kind, 'return'); assert.deepEqual(cached.response, { ok: true, result });
  assert.match(policy.journalLocation(config, binding, request).key, /^[a-f0-9]{64}$/);
});

test('validated native outcomes keep definite refusal separate from lost or malformed transport', () => {
  assert.deepEqual(validate(hub({ ok: true, result })), { ok: true, result });
  const refusal = validate(hub({ ok: false, error: { code: 'NATIVE_SOURCE_REFUSED', message: 'private-token' } }));
  assert.equal(refusal.error.details.outcomeUnknown, false); assert.equal(JSON.stringify(refusal).includes('private-token'), false);
  const uncertain = validate(hub({ ok: false, error: { code: 'OUTCOME_UNKNOWN', message: 'uncertain' } }));
  assert.equal(uncertain.error.details.outcomeUnknown, true);
  for (const raw of [{ structuredContent: { status: 'failed' } }, hub({ ok: true, result: { ...result, diagnostic: 'private-token' } }), hub({ ok: true, result: { ...result, profile: { ...result.profile, uid: 0 } } })])
    assert.throws(() => validate(raw), code('OUTCOME_UNKNOWN'));
  const first = policy.plan(inputs).journal;
  assert.equal(policy.applyResponse(first, wire.action, refusal).journal.stages.update_files.phase, 'completed');
  assert.equal(policy.applyResponse(first, wire.action, uncertain).journal.stages.update_files.phase, 'unknown');
  assert.equal(policy.errorResponse({ code: 'INVALID_REQUEST' }, false).error.details.outcomeUnknown, false);
  assert.equal(policy.errorResponse({ code: 'INVALID_REQUEST' }, true).error.details.outcomeUnknown, true);
});

test('status reconciliation settles only matching native stages and original confirmation proof', () => {
  const first = policy.plan(inputs).journal;
  const pending = policy.reconcile(first, 'update_files', status('awaiting_reload'));
  assert.equal(pending.persist, true); assert.equal(pending.journal.stages.update_files.phase, 'completed');
  const confirmRequest = { version: 1, action: 'confirm_update_files', requestId: request.requestId, profile, stateDir: binding.stateDir, extensionId: ownExtensionId, runtimeProof: proof };
  const confirmWire = policy.mapRequest(confirmRequest, config).wire;
  const confirming = policy.plan({ ...inputs, request: confirmRequest, wire: confirmWire, journal: pending.journal }).journal;
  const before = JSON.stringify(confirming);
  const mismatch = policy.reconcile(confirming, 'confirm_update_files', status('completed', { ...final, reloadEvidence: { ...final.reloadEvidence, bootId: 'foreign-boot' } }));
  assert.equal(mismatch.response.error.details.outcomeUnknown, true); assert.equal(mismatch.persist, false);
  assert.equal(JSON.stringify(confirming), before);
  const complete = policy.reconcile(confirming, 'confirm_update_files', status('completed', final));
  assert.equal(complete.journal.stages.confirm_update_files.phase, 'completed');
  assert.deepEqual(complete.journal.stages.update_files.response, { ok: true, result: final });
  assert.equal(policy.plan({ ...inputs, request: confirmRequest, wire: { ...confirmWire, runtimeProof: { ...confirmWire.runtimeProof, chatInbox: { ...proof.chatInbox, revision: 2 } } }, journal: complete.journal }).kind, 'return');
  assert.equal(policy.reconcile(first, 'update_files', status('unknown')).response.error.details.outcomeUnknown, true);
  const failed = { ok: true, result: { status: 'failed', profile: result.profile, requestId: request.requestId, error: { code: 'NATIVE_SOURCE_REFUSED' } } };
  assert.equal(policy.reconcile(first, 'update_files', failed).journal.stages.update_files.response.error.details.outcomeUnknown, false);
  assert.equal(validate(hub(status('completed', final)), { action: 'status' }).result.status, 'completed');
  assert.deepEqual(policy.applyResponse(confirming, 'confirm_update_files', { ok: true, result: final }).journal.stages.update_files.response, { ok: true, result: final });
});
