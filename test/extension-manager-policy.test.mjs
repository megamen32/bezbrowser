import test from 'node:test';
import assert from 'node:assert/strict';
import * as policy from '../src/extension-manager-policy.mjs';

const ownId = 'mhomnhlegnokooemahgpeambkjdcjcni', otherId = 'a'.repeat(32);
const fingerprint = 'b'.repeat(64), version = '0.4.4';
const native = { action: 'update_files', extensionId: ownId, version, enabled: true,
  reloadScope: 'extension', afterFingerprint: fingerprint, reloadEvidence: { method: 'fixture' } };
const staged = { ...native, reloadEvidence: undefined, requiresBridgeReload: true };
const profile = { browserId: 'browser-one' };
const connection = { browserId: profile.browserId, bootId: 'new-boot', epoch: 'new-epoch' };
const info = { id: ownId, version, enabled: true };
const status = { extensionId: ownId, runtimeCodeVersion: version, epoch: connection.epoch, protocol: 1 };
const inbox = { schemaVersion: 1, queueId: 'queue-one', revision: 3, pending: 0, requests: [{ private: 'omit' }] };
const plan = policy.liveVerificationPlan(profile, native, ownId, 'old-boot');

test('native receipt decisions retain stable identity, exact fingerprint and separate staged evidence', () => {
  for (const [value, valid, pending] of [
    [native, true, false], [staged, false, true],
    [{ ...staged, extensionId: otherId }, false, false],
    [{ ...native, reloadScope: 'browser' }, false, false],
    [{ ...staged, afterFingerprint: 'bad' }, false, false],
    [{ ...staged, requiresBridgeReload: false }, false, false],
    [{ ...native, action: 'reload' }, false, false], [undefined, false, false],
  ]) {
    assert.equal(Boolean(policy.validFileReceipt(value, ownId)), valid);
    assert.equal(Boolean(policy.stagedFileReceipt(value, ownId)), pending);
    assert.equal(Boolean(policy.acceptsFileReceipt(value, ownId, ownId)), valid || pending);
  }
  assert.equal(policy.stagedFileReceipt(staged, ownId, otherId), false);
  assert.ok(policy.validFileReceipt({ ...native, extensionId: otherId }));
  for (const action of ['update_files', 'update', 'reload', 'install', 'uninstall'])
    assert.equal(policy.ownUpdate({ ...native, action }, ownId), ['update_files', 'update', 'reload'].includes(action));
  assert.equal(policy.ownUpdate({ ...native, extensionId: otherId }, ownId), false);
});

test('reload continuation stops at dispatching and preserves unknown native operations', () => {
  for (const [phase, resumable] of [[undefined, true], ['opening', true], ['created', true], ['dispatching', false], ['dispatched', false], ['failed', false]]) {
    const result = { native: staged, ...(phase ? { runtimeReload: { phase } } : {}) };
    assert.equal(policy.canResumeReload(result, ownId), resumable);
    assert.equal(policy.incompleteReloadStatus(result, ownId), resumable ? 'awaiting_reload' : 'unknown');
    assert.equal(policy.canContinueOwnReload({ status: 'awaiting_reload', result }, ownId), resumable);
    assert.equal(policy.canContinueOwnReload({ status: 'unknown', result }, ownId), false);
    assert.equal(policy.blocksNativeReplay({ status: 'unknown', result }, ownId), !resumable);
    assert.equal(policy.blocksNativeReplay({ status: 'sent', result }, ownId), !resumable);
    assert.equal(policy.blocksNativeReplay({ status: 'completed', result }, ownId), false);
  }
  assert.equal(policy.blocksNativeReplay({ status: 'unknown', result: { native: { ...native, extensionId: otherId } } }, ownId), true);
  assert.equal(policy.previousNativeBoot('native:old-boot'), 'old-boot');
  assert.equal(policy.previousNativeBoot('native'), undefined);
  assert.equal(policy.previousNativeBoot(undefined), undefined);
  for (const [value, refresh] of [
    [{ native, verification: { live: 'pending' } }, true],
    [{ native, verification: { live: 'verified', runtimeCodeVersion: '0.2.0' } }, true],
    [{ native, verification: { live: 'verified', runtimeCodeVersion: version } }, false],
    [{ native: { ...native, extensionId: otherId }, verification: { live: 'not_rechecked' } }, true],
    [{ native: { ...native, extensionId: otherId, action: 'update' }, verification: { live: 'pending' } }, false],
    [undefined, false],
  ]) assert.equal(policy.fileRefreshRequired(value, ownId), refresh);
});

test('verification plans use binding and supplied connection observations before issuing any read', () => {
  assert.equal(policy.liveVerificationPlan({}, native, ownId).result.live, 'unbound');
  assert.equal(policy.liveVerificationPlan(profile, {}, ownId).result.live, 'not_requested');
  assert.equal(plan.action, 'verify-extension'); assert.equal(plan.own, true);
  for (const value of [undefined, {}, { bootId: 'old-boot' }])
    assert.equal(Boolean(policy.readyVerificationConnection(plan, value, 'old-boot')), false);
  assert.equal(Boolean(policy.readyVerificationConnection(plan, connection, 'old-boot')), true);
  const noBoot = policy.liveVerificationPlan(profile, native, ownId);
  assert.equal(Boolean(policy.readyVerificationConnection(noBoot, {}, undefined)), true);
  const absent = policy.liveVerificationPlan(profile, { ...native, uninstalled: true }, ownId, 'old-boot');
  assert.equal(absent.action, 'verify-absent'); assert.equal(absent.own, false);
  assert.equal(policy.liveVerificationPlan(profile, { extension: { extensionId: otherId } }, ownId).extensionId, otherId);
  assert.doesNotThrow(() => policy.validateVerificationConnection(true));
  assert.throws(() => policy.validateVerificationConnection(false), { code: 'BROWSER_RECONNECTED' });
  for (const [now, timeoutMs] of [[0, 10000], [19995, 5], [20000, 1], [30000, 1]]) {
    assert.deepEqual(policy.verificationReadRequest(profile.browserId, 'status', {}, 20000, now),
      { browserId: profile.browserId, operation: 'status', args: {}, principal: 'native-verifier', recordReceipt: false, timeoutMs });
  }
});

test('the runtime proof read names the verifier identically to the bridge and to the chat store', () => {
  assert.deepEqual(policy.runtimeInboxArgs(), { agentId: policy.runtimeVerifier });
  const request = policy.verificationReadRequest(profile.browserId, 'chat.inbox', policy.runtimeInboxArgs(), 20000, 0);
  assert.equal(request.principal, request.args.agentId);
  assert.equal(request.operation, 'chat.inbox');
  assert.equal(request.recordReceipt, false);
});

test('only an observed reload gets a real verification window, and it is never resumed', () => {
  for (const [phase, dispatched] of [[undefined, false], ['opening', false], ['created', false], ['dispatching', true],
    ['dispatched', true], ['dispatch_unknown', true]]) {
    const result = { native: staged, ...(phase ? { runtimeReload: { phase } } : {}) };
    assert.equal(policy.reloadWasDispatched(result), dispatched, String(phase));
    assert.equal(policy.recoveryVerificationMs(result, 5000), dispatched ? 5000 : 1, String(phase));
    // Observing a sent reload and sending it are separate decisions that never overlap.
    assert.equal(policy.canResumeReload(result, ownId), !dispatched, String(phase));
  }
  assert.equal(policy.reloadWasDispatched(undefined), false);
  assert.equal(policy.reloadWasDispatched({ native: staged }), false);
  assert.equal(policy.reloadWasDispatched({ runtimeReload: {} }), false);
  // An unrecognised phase is neither observed at length nor resumed.
  assert.equal(policy.recoveryVerificationMs({ native: staged, runtimeReload: { phase: 'unrecognised' } }, 5000), 1);
  assert.equal(policy.canResumeReload({ native: staged, runtimeReload: { phase: 'unrecognised' } }, ownId), false);
  assert.equal(policy.recoveryVerificationMs({ runtimeReload: { phase: 'dispatched' } }, 30000, 7), 30000);
  assert.equal(policy.recoveryVerificationMs({ native: staged }, 30000, 7), 7);
});

test('native continuation and payload plans admit only original proven stages', () => {
  for (const [operation, receipt, expected] of [
    ['extensions.native.update_files', { result: {} }, 'unknown'],
    ['extensions.native.update_files', { result: staged }, 'verify'],
    ['extensions.native.update', { result: {} }, 'verify'],
    ['extensions.native.update_files', { error: { code: 'FAILED' } }, 'error'],
  ]) assert.equal(policy.nativeReceiptPlan(operation, receipt, ownId), expected);
  for (const [prior, result, expected] of [[{}, { status: 'completed', result: native }, true],
    [{}, { status: 'awaiting_reload', result: staged }, true], [{}, { status: 'unknown', result: staged }, false],
    [{}, { status: 'completed' }, false], [undefined, { status: 'completed', result: native }, false]])
    assert.equal(Boolean(policy.canReconcileNativeStatus(prior, result)), expected);
  assert.deepEqual(policy.nativeFilePayload(true, ['Default'], ownId, profile.browserId, ownId), { fileScope: ['Default'], bridgeReload: true });
  assert.deepEqual(policy.nativeFilePayload(true, ['Default'], otherId, profile.browserId, ownId), { fileScope: ['Default'] });
  assert.deepEqual(policy.nativeFilePayload(true, ['Default'], ownId, undefined, ownId), { fileScope: ['Default'] });
  assert.deepEqual(policy.nativeFilePayload(false, ['Default'], ownId, profile.browserId, ownId), {});
  for (const action of ['update', 'reload', 'install', 'uninstall']) {
    assert.equal(policy.recordPreviousNativeBoot(action, ownId, ownId), ['update', 'reload'].includes(action));
    assert.equal(policy.recordPreviousNativeBoot(action, otherId, ownId), false);
  }
  assert.equal(policy.nativeUpdateResultPlan(true, staged, ownId, ownId), 'finalize-own');
  assert.equal(policy.nativeUpdateResultPlan(false, { ...native, extensionId: otherId }, otherId, ownId), 'verify');
  assert.throws(() => policy.nativeUpdateResultPlan(true, {}, ownId, ownId), { code: 'OUTCOME_UNKNOWN' });
  assert.doesNotThrow(() => policy.requireFinalizedOwnResult({ native }));
  assert.throws(() => policy.requireFinalizedOwnResult(undefined), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(Boolean(policy.shouldReconcileLateReceipt({ result: staged }, {})), true);
  assert.equal(Boolean(policy.shouldReconcileLateReceipt({ result: staged }, { native: staged })), false);
  assert.equal(Boolean(policy.shouldReconcileLateReceipt(undefined, {})), false);
});

test('metadata and uninstall verification retain exact mismatch evidence', () => {
  for (const listed of [[], { extensions: [] }, { value: [{ id: otherId }] }])
    assert.deepEqual(policy.verifyAbsentExtension(plan, listed),
      { nativeReceipt: true, live: 'verified', extensionId: ownId, absent: true, browserId: profile.browserId });
  assert.throws(() => policy.verifyAbsentExtension(plan, {}), { code: 'EXTENSION_VERIFY_INVALID' });
  assert.throws(() => policy.verifyAbsentExtension(plan, [info]), error =>
    error.code === 'EXTENSION_VERIFY_MISMATCH' && error.details.extensionId === ownId && error.details.actionMayHaveOccurred);
  assert.deepEqual(policy.verifyExtensionMetadata(plan, native, { extension: info }), { actual: info, expectedVersion: version });
  for (const patch of [{ id: otherId }, { version: '0.2.0' }, { enabled: false }])
    assert.throws(() => policy.verifyExtensionMetadata(plan, native, { ...info, ...patch }), error =>
      error.code === 'EXTENSION_VERIFY_MISMATCH' && error.details.expectedId === ownId && error.details.actionMayHaveOccurred);
  assert.deepEqual(policy.verifyExtensionMetadata(plan, { extension: { version, enabled: true } }, info), { actual: info, expectedVersion: version });
});

test('executing runtime and inbox proof bind code, identity, epoch and semantic schema', () => {
  assert.doesNotThrow(() => policy.validateExecutingRuntime(status, version, ownId, connection.epoch));
  for (const patch of [{ runtimeCodeVersion: '0.2.0' }, { extensionId: otherId }, { epoch: 'other' }, { protocol: 2 }])
    assert.throws(() => policy.validateExecutingRuntime({ ...status, ...patch }, version, ownId, connection.epoch), { code: 'EXTENSION_RUNTIME_MISMATCH' });
  assert.throws(() => policy.validateExecutingRuntime(status, undefined, ownId, connection.epoch), { code: 'EXTENSION_RUNTIME_MISMATCH' });
  for (const patch of [{ schemaVersion: 2 }, { queueId: '' }, { queueId: 'x'.repeat(129) }, { queueId: 'with space' },
    { revision: -1 }, { revision: 1.5 }, { pending: -1 }, { pending: Number.MAX_SAFE_INTEGER + 1 }])
    assert.throws(() => policy.verifiedRuntimeProof(status, { ...inbox, ...patch }, connection.epoch), { code: 'EXTENSION_RUNTIME_INVALID' });
  const runtime = policy.verifiedRuntimeProof(status, inbox, connection.epoch);
  assert.deepEqual(runtime, { runtimeCodeVersion: version, epoch: connection.epoch,
    chatInbox: { schemaVersion: 1, queueId: 'queue-one', revision: 3, pending: 0 } });
  assert.deepEqual(policy.verifiedLiveResult(plan, info, connection, 'old-boot', runtime),
    { nativeReceipt: true, live: 'verified', extension: info, browserId: profile.browserId, bootId: connection.bootId, previousBootId: 'old-boot', ...runtime });
  assert.deepEqual(policy.verifiedLiveResult({ ...plan, own: false }, info, connection, 'old-boot', runtime),
    { nativeReceipt: true, live: 'verified', extension: info, browserId: profile.browserId });
});

test('retry and pending decisions use supplied time and never mask foreign-extension mismatch', () => {
  const mismatch = { code: 'EXTENSION_VERIFY_MISMATCH' }, disconnected = { code: 'BROWSER_RECONNECTED' };
  for (const [own, error, action] of [[true, mismatch, 'retry'], [false, mismatch, 'throw'], [false, disconnected, 'retry']])
    assert.deepEqual(policy.verificationFailurePlan({ ...plan, own }, error), { action, error });
  for (const [now, expected] of [[0, { action: 'wait', delayMs: 200 }], [999, { action: 'wait', delayMs: 1 }],
    [1000, { action: 'stop' }], [1001, { action: 'stop' }]])
    assert.deepEqual(policy.verificationWaitPlan(1000, now), expected);
  for (const [boot, error, observed, reason] of [
    ['old-boot', undefined, { bootId: 'old-boot' }, 'EXTENSION_WORKER_NOT_RELOADED'],
    ['old-boot', undefined, connection, 'BROWSER_NOT_CONNECTED'],
    [undefined, undefined, undefined, 'BROWSER_NOT_CONNECTED'],
    ['old-boot', disconnected, connection, 'BROWSER_RECONNECTED'],
  ]) assert.equal(policy.pendingLiveResult(plan, boot, error, observed).reason, reason);
});

test('own finalization uses the durable reload checkpoint and confirms only a verified exact stage', () => {
  const input = { native: staged, verification: { live: 'pending' }, runtimeReload: { phase: 'opening' } };
  const current = { result: { runtimeReload: { phase: 'dispatching', previousBootId: 'durable-boot' } } };
  const prior = { connectionEpoch: 'native:prior-boot' };
  const durable = policy.ownFinalizationPlan(prior, current, input, { start: true, waitMs: 123 }, ownId);
  assert.equal(durable.result.runtimeReload, current.result.runtimeReload);
  assert.equal(durable.previousBootId, 'durable-boot'); assert.equal(durable.verificationWaitMs, 123);
  assert.equal(input.runtimeReload.phase, 'opening');
  const initial = policy.ownFinalizationPlan(prior, { result: {} }, input, { start: true, waitMs: 123 }, ownId);
  assert.equal(initial.previousBootId, 'prior-boot'); assert.equal(initial.verificationWaitMs, 1);
  assert.equal(policy.ownFinalizationPlan(prior, { result: {} }, input, { start: false, waitMs: 123 }, ownId).verificationWaitMs, 123);
  for (const [start, result, connected, expected] of [[true, input, true, true], [false, input, true, false],
    [true, input, false, false], [true, durable.result, true, false],
    [true, { ...input, verification: { live: 'verified' } }, true, false]])
    assert.equal(Boolean(policy.shouldStartOwnReload(start, result, connected, ownId)), expected);
  for (const [result, expected] of [
    [{ native }, { action: 'complete', confirm: false, cleanup: false }],
    [input, { action: 'await' }],
    [{ ...input, verification: { live: 'verified' } }, { action: 'complete', confirm: true, cleanup: true }],
    [{ native, runtimeReload: { phase: 'dispatched' }, verification: { live: 'verified' } }, { action: 'complete', confirm: false, cleanup: true }],
  ]) {
    assert.deepEqual(policy.ownCompletionPlan(result, ownId), expected);
    assert.equal(Boolean(policy.ownFinalizationRequired(result, ownId)), expected.cleanup || expected.action === 'await' || expected.confirm);
  }
  assert.doesNotThrow(() => policy.validateNativeConfirmation(native, staged, ownId));
  for (const receipt of [staged, { ...native, extensionId: otherId }, { ...native, afterFingerprint: 'c'.repeat(64) }])
    assert.throws(() => policy.validateNativeConfirmation(receipt, staged, ownId), error => error.code === 'OUTCOME_UNKNOWN' && error.details.outcomeUnknown);
});

test('confirmed external self reload is not duplicated', () => {
  const confirmed = { native: { ...native, reloadEvidence: { method: 'chrome-success-notification' } }, verification: { live: 'pending' } };
  assert.equal(policy.shouldStartOwnReload(true, confirmed, true, ownId), false);
  assert.deepEqual(policy.ownCompletionPlan(confirmed, ownId), { action: 'complete', confirm: false, cleanup: false });
});

test('restored native holds prefer the dispatched scope over receipt metadata', () => {
  for (const [command, expected] of [
    [{ fileScope: ['Default'] }, ['Default']],
    [{ fileScope: ['Default'], result: { fileScope: ['Default', 'Profile 1'] } }, ['Default']],
    [{ result: { fileScope: ['Profile 1'] } }, ['Profile 1']],
    [{ result: { native: { fileScope: ['Default'] } } }, ['Default']],
    [{ result: { native: {} } }, undefined],
  ]) assert.deepEqual(policy.holdFileScope(command), expected);
});

test('accepted own errors and fleet completeness retain unknown gates until runtime proof', () => {
  const error = { code: 'PACKAGE_CHANGED' }, partial = { native: staged };
  const unknown = policy.acceptedOwnError(partial, error, false, ownId);
  assert.equal(unknown.code, 'OUTCOME_UNKNOWN');
  assert.deepEqual(unknown.details, { cause: error.code, outcomeUnknown: true, actionMayHaveOccurred: true });
  assert.equal(policy.acceptedOwnError(partial, error, true, ownId), error);
  assert.equal(policy.acceptedOwnError({ native: { ...native, extensionId: otherId } }, error, false, ownId), error);
  for (const [profiles, complete] of [
    [[], true], [[{ status: 'completed' }], true], [[{ status: 'completed', verification: { live: 'verified' } }], true],
    [[{ status: 'completed', verification: { live: 'pending' } }], false], [[{ status: 'unknown' }], false],
  ]) assert.equal(policy.fleetManagementComplete(profiles), complete);
  for (const [profiles, count, complete] of [
    [[], 0, true], [[], 1, false], [[{ status: 'completed' }], 1, false],
    [[{ status: 'completed', result: { verification: { live: 'verified' } } }], 1, true],
    [[{ status: 'completed', result: { verification: { live: 'unbound' }, native } }], 1, false],
    [[{ status: 'unknown', result: { verification: { live: 'verified' } } }], 1, false],
  ]) assert.equal(policy.fleetUpdateComplete(profiles, count), complete);
});

test('only explicit matching no-dispatch evidence can close an outstanding native request', () => {
  const prior = { status: 'unknown', operation: 'extensions.native.install' };
  const missing = { status: 'unknown', requestId: 'worker-id', error: { code: 'REQUEST_NOT_FOUND' } };
  const proof = { ...missing, error: { ...missing.error, details: { dispatched: false } } };
  for (const [command, observed, live, expected] of [
    [prior, missing, false, 'confirm'],
    [prior, proof, false, 'close'],
    [{ ...prior, status: 'sent' }, proof, false, 'close'],
    [prior, proof, true, 'ignore'],
    [prior, { ...proof, requestId: 'other-id' }, false, 'ignore'],
    [prior, { ...proof, status: 'running' }, false, 'ignore'],
    [{ ...prior, status: 'completed' }, proof, false, 'ignore'],
    [{ ...prior, operation: 'extensions.native.disable' }, proof, false, 'ignore'],
    [{ ...prior, result: {} }, proof, false, 'ignore'],
    [{ ...prior, result: { fileScope: ['Default'] } }, proof, false, 'close'],
    [{ ...prior, result: { native: { action: 'install' }, fileScope: ['Default'] } }, proof, false, 'ignore'],
    [undefined, proof, false, 'ignore'],
  ]) assert.equal(policy.missingNativeStatusPlan(command, observed, 'worker-id', live), expected);
});

test('native admission reports the first uncertain request for this browser group', () => {
  const gate = { requestId: 'first', commandId: 'row-1' };
  const holds = [{ group: 'other', gate: { requestId: 'elsewhere' } },
    { group: 'browser', gate }, { group: 'browser', gate: { requestId: 'second' } }];
  for (const [group, expected] of [['browser', gate], ['missing', undefined]])
    assert.deepEqual(policy.nativeHoldBlocker(holds, group), expected);
});
