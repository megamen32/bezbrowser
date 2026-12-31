import test from 'node:test';
import assert from 'node:assert/strict';
import { journalInspectionPlan, updatedExtensionRegistry, requireInitialAdoption, adoptedOwnerPlan, fileReloadPlan, developerModePlan, fileConfirmationPlan,
  confirmedFileJournal, mutationRequestIdentity, existingInstallPlan, uninstallPlan, mutationCompletion, mutationInitiallyUncertain, mutationFinalError,
  adoptionReceiptFailure, nativeRequestPlan, restartGuardPlan, missingReceiptPlan } from '../scripts/lib/extension-worker-policy.mjs';
});

  confirmedFileJournal, mutationRequestIdentity, existingInstallPlan, describesExtension, uninstallPlan, mutationCompletion, mutationInitiallyUncertain, mutationFinalError,
  adoptionReceiptFailure, nativeRequestPlan, restartGuardPlan } from '../scripts/lib/extension-worker-policy.mjs';

const id = 'a'.repeat(32);
const identity = { id: 'p', hostname: 'host', uid: 501, userDataDir: '/profiles', directory: 'Default', path: '/profiles/Default', browserId: 'b' };
const adoption = { kind: 'adopted-existing', requestId: 'adopt', extensionId: id, path: '/extension',
  fingerprint: 'f'.repeat(64), version: '0.4.4', profile: identity };
const journal = { action: 'update_files', requestId: 'r', extensionId: id, profile: identity, status: 'awaiting_reload',
  fileUpdate: { awaitingReload: true, target: '/extension' }, result: { version: '0.4.4', requiresBridgeReload: true },
  bridgeBrowserId: 'b', owner: { fingerprint: 'owner' } };
const proof = { live: 'verified', extension: { id }, browserId: 'b', runtimeCodeVersion: '0.4.4', bootId: 'new', previousBootId: 'old',
  epoch: 'epoch', chatInbox: { schemaVersion: 1, queueId: 'inbox', revision: 3, pending: 0 } };
const request = { version: 1, action: 'update_files', requestId: 'r', extensionId: id, profile: identity, runtimeProof: proof };

test('native journal only inspects an owner for nonterminal work and retains uncertain adoption', () => {
  for (const status of ['completed', 'failed', 'unknown', 'awaiting_reload']) {
    const input = { status };
    assert.deepEqual(journalInspectionPlan(input), { action: 'return', journal: input });
  }
  assert.equal(journalInspectionPlan({ status: 'running' }).action, 'inspect_owner');
  assert.equal(journalInspectionPlan({ status: 'running' }, true).journal.status, 'running');
  for (const [phase, uncertain] of [['preparing', false], ['adopting-existing', true], ['reloading-extension', true]]) {
    const result = journalInspectionPlan({ status: 'running', phase }, false).journal;
    assert.equal(result.status, 'unknown'); assert.equal(result.error.details.actionMayHaveOccurred, uncertain);
  }
});

test('registry projects only valid initial adoption or the same managed file update', () => {
  const prepared = { directory: '/extension', managed: true, adoption };
  const entry = { version: '0.4.4', enabled: true, installType: 'development' };
  for (const [action, remembered, expected] of [['adopt_existing', undefined, adoption],
    ['update_files', { managed: true, path: '/extension', adoption }, adoption],
    ['update_files', { managed: true, path: '/other', adoption }, undefined], ['reload', { adoption }, undefined]]) {
    const registry = { version: 1, extensions: remembered ? { [id]: remembered } : {} };
    const before = structuredClone(registry);
    const result = updatedExtensionRegistry({ registry, extensionId: id, prepared, request: { action }, entry, updatedAt: 'time' });
    assert.deepEqual(result.extensions[id].adoption, expected); assert.equal(result.extensions[id].updatedAt, 'time');
    assert.deepEqual(registry, before);
  }
  assert.throws(() => updatedExtensionRegistry({ registry: { extensions: { [id]: {} } }, extensionId: id, prepared,
    request: { action: 'adopt_existing' }, entry }), { code: 'ADOPTION_PROVENANCE_EXISTS' });
});

test('initial adoption refuses every existing provenance entry', () => {
  assert.equal(requireInitialAdoption({ extensions: {} }, id), undefined);
  for (const value of [null, {}, { managed: false }])
    assert.throws(() => requireInitialAdoption({ extensions: { [id]: value } }, id), { code: 'ADOPTION_PROVENANCE_EXISTS' });
});

test('adopted ownership requires native profile and the exact completed adoption receipt', () => {
  const options = { target: '/extension', identity, extensionId: id, bridgeExtensionId: id,
    remembered: { managed: true, path: '/extension', adoption } };
  const receipt = { format: 'bezbrowser.extension-worker.v1', action: 'adopt_existing', status: 'completed', requestId: 'adopt',
    extensionId: id, profile: identity, result: { path: '/extension', extensionId: id, version: '0.4.4', adoption } };
  assert.deepEqual(adoptedOwnerPlan(options), { action: 'read_receipt', requestId: 'adopt' });
  assert.deepEqual(adoptedOwnerPlan({ ...options, receipt, inspected: true }), { action: 'inspect_tree' });
  for (const altered of [{ target: '/other' }, { identity: { ...identity, uid: 502 } },
    { extensionId: 'b'.repeat(32) }, { remembered: { ...options.remembered, managed: false } },
    { receipt: { ...receipt, status: 'unknown' }, inspected: true }, { receipt: null, inspected: true }])
    assert.equal(adoptedOwnerPlan({ ...options, ...altered }).action, 'refuse');
});

test('file reload selects only a connected own bridge or native Mac Chrome', () => {
  assert.equal(fileReloadPlan({ request, bridgeExtensionId: id, platform: 'darwin', family: 'chrome' }), 'native');
  assert.equal(fileReloadPlan({ request: { ...request, bridgeReload: true, browserConnected: true }, bridgeExtensionId: id, platform: 'linux' }), 'bridge');
  for (const altered of [{ browserConnected: false }, { extensionId: 'b'.repeat(32) }, { profile: {} }])
    assert.throws(() => fileReloadPlan({ request: { ...request, bridgeReload: true, browserConnected: true, ...altered }, bridgeExtensionId: id }), { code: 'SELF_RELOAD_REQUIRED' });
  assert.throws(() => fileReloadPlan({ request, bridgeExtensionId: id, platform: 'linux', family: 'chrome' }), { code: 'EXTENSION_RELOAD_UNAVAILABLE' });
  const closed = { ...request, bridgeReload: true, browserConnected: false };
  assert.equal(fileReloadPlan({ request: closed, bridgeExtensionId: id, platform: 'darwin', family: 'chrome' }), 'native');
  assert.throws(() => fileReloadPlan({ request: closed, bridgeExtensionId: id, platform: 'linux', family: 'chrome' }), { code: 'SELF_RELOAD_REQUIRED' });
});

test('an update goes on unless Developer mode is known to be off, and only Mac Chrome may turn it on, once', () => {
  const mac = { platform: 'darwin', family: 'chrome' };
  for (const [input, action] of [[{ ...mac, setting: true }, 'continue'], [{ ...mac, setting: undefined }, 'continue'],
    [{ ...mac, setting: false }, 'enable'], [{ ...mac, setting: false, attempted: true }, 'stop'], [{ ...mac, setting: true, attempted: true }, 'continue'],
    [{ platform: 'linux', family: 'chrome', setting: false }, 'stop'], [{ platform: 'darwin', family: 'edge', setting: false }, 'stop']])
    assert.equal(developerModePlan(input).action, action, JSON.stringify(input));
  const stop = developerModePlan({ ...mac, setting: false, attempted: true, reason: 'The Mac is locked.' });
  assert.equal(stop.details.actionMayHaveOccurred, false);
  assert.deepEqual(developerModePlan({ ...mac, setting: false, attempted: true, pressed: true }).details,
    { dispatched: true, outcomeUnknown: true, actionMayHaveOccurred: true });
  assert.equal(stop.code, 'DEVELOPER_MODE_OFF');
  assert.match(stop.message, /chrome:\/\/extensions.*The Mac is locked\./);
});

test('file confirmation validates all stages without consuming or modifying observations', () => {
  const base = { request, journal, profileId: 'p', bridgeExtensionId: id };
  assert.equal(fileConfirmationPlan({ ...base, stage: 'identity' }).action, 'confirm');
  assert.equal(fileConfirmationPlan({ ...base, stage: 'identity', journal: { ...journal, status: 'completed' } }).result.idempotentReplay, true);
  assert.throws(() => fileConfirmationPlan({ ...base, stage: 'identity', profileId: 'other' }), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.equal(fileConfirmationPlan({ ...base, stage: 'proof' }).action, 'inspect_lock');
  for (const changed of [{ bootId: 'old' }, { runtimeCodeVersion: '0.4.3' }, { epoch: '' }, { browserId: 'other' },
    { chatInbox: { ...proof.chatInbox, revision: -1 } }, { chatInbox: { ...proof.chatInbox, pending: 0.1 } }])
    assert.throws(() => fileConfirmationPlan({ ...base, stage: 'proof', request: { ...request, runtimeProof: { ...proof, ...changed } } }), { code: 'RUNTIME_PROOF_REQUIRED' });
  assert.throws(() => fileConfirmationPlan({ ...base, stage: 'proof', journal: { ...journal, status: 'unknown' } }), { code: 'OPERATION_OUTCOME_UNKNOWN' });
  assert.equal(fileConfirmationPlan({ ...base, stage: 'lock', journalPath: '/receipt', lock: { requestId: 'r', journalPath: '/receipt', owner: journal.owner } }).action, 'inspect_files');
  assert.throws(() => fileConfirmationPlan({ ...base, stage: 'lock', lock: {} }), { code: 'PROFILE_OPERATION_UNKNOWN' });
  assert.deepEqual(fileConfirmationPlan({ ...base, stage: 'registration_read', entry: { persistent: true, enabled: true, path: '/extension' } }), { action: 'resolve_path', path: '/extension' });
  assert.throws(() => fileConfirmationPlan({ ...base, stage: 'registration_read', entry: { persistent: true, enabled: false } }), { code: 'PROFILE_CHANGED' });
  assert.equal(fileConfirmationPlan({ ...base, stage: 'registration', entry: { persistent: true, enabled: true }, canonicalPath: '/extension' }).action, 'complete');
  for (const changed of [{ entry: { persistent: false, enabled: true } }, { canonicalPath: '/other' }])
    assert.throws(() => fileConfirmationPlan({ ...base, stage: 'registration', entry: { persistent: true, enabled: true }, canonicalPath: '/extension', ...changed }), { code: 'PROFILE_CHANGED' });
  assert.throws(() => fileConfirmationPlan({ ...base, stage: 'invalid' }), TypeError);
});

test('confirmed file journal retains original fields and supplied completion time', () => {
  const before = structuredClone(journal), result = confirmedFileJournal(journal, proof, 'time');
  assert.equal(result.finishedAt, 'time'); assert.equal(result.status, 'completed');
  assert.deepEqual(result.fileUpdate, { awaitingReload: false, target: '/extension', reloadConfirmed: true });
  assert.equal(result.result.requiresBridgeReload, false); assert.deepEqual(result.result.reloadEvidence.chatInbox, proof.chatInbox);
  assert.deepEqual(journal, before);
});

test('mutation identity binds adoption pins and physical file scope and omits observed browser version', () => {
  const binding = { identity: { ...identity, browserVersion: '100' }, env: {}, lifecycle: {} };
  const data = mutationRequestIdentity({ ...request, fileScope: ['Profile 1', 'Default', 'Default'], bridgeReload: true }, binding);
  assert.deepEqual(data.fileScope, ['Default', 'Profile 1']); assert.equal(data.bridgeBrowserId, 'b');
  assert.equal(data.binding.browserVersion, undefined);
  for (const action of ['update_files', 'adopt_existing']) {
    const result = mutationRequestIdentity({ ...request, action, expectedPath: '/x', expectedVersion: 'v', expectedFingerprint: 'hash' }, binding);
    assert.equal(Object.hasOwn(result, 'expectedPath'), action === 'adopt_existing');
  }
  assert.equal(mutationRequestIdentity({ action: 'install', lifecycle: 'ui' }, binding).installLifecycle, undefined);
  assert.equal(mutationRequestIdentity({ action: 'install' }, binding).installLifecycle, undefined);
  assert.equal(mutationRequestIdentity({ action: 'install', lifecycle: 'restart' }, binding).installLifecycle, 'restart');
  assert.equal(mutationRequestIdentity({ action: 'install', lifecycle: 'ui', updateMode: 'restart' }, binding).installLifecycle, 'restart');
});

test('an install keeps, moves or refuses an extension that is already registered', () => {
  const previous = { version: '1.0.0', enabled: true, persistent: true, installType: 'development' };
  const plan = change => existingInstallPlan({ previous, version: '1.0.0', managed: false, samePath: true, own: false, ...change });
  for (const [change, action] of [
    [{ previous: undefined }, 'load'], [{}, 'keep'], [{ samePath: false }, 'load'], [{ samePath: false, managed: true }, 'keep'],
    [{ samePath: false, managed: true, version: '2.0.0' }, 'load'], [{ version: '2.0.0' }, 'stop'],
    [{ previous: { ...previous, enabled: false } }, 'load'], [{ previous: { ...previous, persistent: false } }, 'load'], [{ samePath: false, own: true }, 'stop'],
    [{ samePath: false, previous: { ...previous, installType: 'normal' } }, 'stop'],
  ]) assert.equal(plan(change).action, action, JSON.stringify(change));
  assert.equal(plan({ version: '2.0.0' }).next_action, 'update');
  // The folder was edited to 2.0.0 while Chrome still runs 1.0.0 from it.
  const edited = { ...previous, version: '2.0.0', loadedVersion: '1.0.0' };
  assert.equal(plan({ previous: edited, version: '2.0.0' }).next_action, 'update');
  assert.equal(plan({ previous: edited, version: '2.0.0', managed: true, samePath: false }).action, 'load');
  assert.equal(plan({ previous: edited, managed: true, samePath: false }).action, 'load');
  for (const change of [{}, { managed: true }, { previous: { ...previous, loadedVersion: '1.0.0' } }])
    assert.match(plan(change).message, /nothing was loaded.*action update/);
});

test('mutation completion keeps staged files nonterminal until runtime confirmation', () => {
  for (const [requiresBridgeReload, status] of [[true, 'awaiting_reload'], [false, 'completed']]) {
    const result = mutationCompletion({ phase: 'awaiting-runtime-reload' }, { requiresBridgeReload }, 'time');
    assert.equal(result.status, status); assert.equal(result.finishedAt, requiresBridgeReload ? undefined : 'time');
  }
});

test('mutation uncertainty retains all known possibly-effectful stages', () => {
  for (const state of [{ fileUpdate: { awaitingReload: true } }, { fileUpdate: { reloadConfirmed: true } }, { adoptionWriteStarted: true }])
    assert.equal(mutationInitiallyUncertain({}, state), true);
  for (const error of [{ code: 'OPERATION_OUTCOME_UNKNOWN' }, { launchMayHaveStarted: true }])
    assert.equal(mutationInitiallyUncertain(error, {}), true);
  assert.equal(mutationInitiallyUncertain({}, {}), false);
});

test('final error cannot downgrade an accepted reload or adoption to a definite failure', () => {
  const error = { code: 'IO_ERROR' };
  assert.equal(mutationFinalError(error, {}), error);
  for (const state of [{ fileUpdate: { reloadConfirmed: true } }, { adoptionWriteStarted: true }]) {
    const result = mutationFinalError(error, state);
    assert.equal(result.code, 'OPERATION_OUTCOME_UNKNOWN'); assert.equal(result.details.cause, 'IO_ERROR');
  }
  const unknown = { code: 'OPERATION_OUTCOME_UNKNOWN' };
  assert.equal(mutationFinalError(unknown, { adoptionWriteStarted: true }), unknown);
});

test('adoption receipt write failure keeps a non-durable unknown result', () => {
  const error = { code: 'EIO' }, state = { adoptionWriteStarted: true, error: { details: { outcomeUnknown: true } } };
  assert.deepEqual(adoptionReceiptFailure(state, true, error), { outcomeUnknown: true, finalReceiptDurable: false, receiptErrorCode: 'EIO' });
  for (const [journal, uncertain] of [[{}, true], [state, false]])
    assert.throws(() => adoptionReceiptFailure(journal, uncertain, error), observed => observed === error);
});

test('native request plan isolates GUI and executable effects from validated actions', () => {
  const context = { platform: 'darwin', actions: ['update_files', 'adopt_existing', 'confirm_update_files', 'probe'],
    mutationActions: ['update_files', 'adopt_existing'] };
  for (const [input, gui, verifyExecutable] of [[request, true, false], [{ ...request, bridgeReload: true, browserConnected: true }, false, false],
    [{ ...request, action: 'adopt_existing' }, false, false], [{ ...request, action: 'confirm_update_files' }, false, false],
    [{ version: 1, action: 'probe' }, false, true]]) {
    const result = nativeRequestPlan(input, context); assert.equal(result.gui, gui); assert.equal(result.binding.verifyExecutable, verifyExecutable);
  }
  assert.equal(nativeRequestPlan(request, { ...context, guiChild: '1' }).gui, false);
  // A closed profile is reloaded in the open Chrome, which only the signed-in user's session may do.
  for (const [browserConnected, gui] of [[true, false], [false, true]])
    assert.equal(nativeRequestPlan({ ...request, action: 'update_files', bridgeReload: true, browserConnected }, context).gui, gui);
  assert.equal(nativeRequestPlan(request, { ...context, platform: 'linux' }).binding.verifyExecutable, true);
  for (const [input, code] of [[null, 'INVALID_REQUEST'], [{ ...request, extensionId: 'bad' }, 'INVALID_EXTENSION_ID'],
    [{ ...request, extensionId: undefined }, 'EXTENSION_ID_REQUIRED'], [{ ...request, requestId: '' }, 'REQUEST_ID_REQUIRED'],
    [{ ...request, fileScope: ['../Default'] }, 'INVALID_FILE_SCOPE']])
    assert.throws(() => nativeRequestPlan(input, context), { code });
});

test('a restart of a shared browser process is refused without explicit confirmRestart', () => {
  // Browser closed: the restart lifecycle kills nothing, so no confirmation is needed.
  assert.deepEqual(restartGuardPlan({ browserRunning: false, peerDirectories: ['Profile 2'], targetDirectory: 'Default' }), { kind: 'proceed' });
  // The target is the only profile of the browser process.
  assert.deepEqual(restartGuardPlan({ browserRunning: true, peerDirectories: [], targetDirectory: 'Default' }), { kind: 'proceed' });
  // Explicit confirmation always proceeds.
  assert.deepEqual(restartGuardPlan({ browserRunning: true, peerDirectories: ['Profile 2'], targetDirectory: 'Default', confirmRestart: true }), { kind: 'proceed' });
  const refusal = restartGuardPlan({ browserRunning: true, peerDirectories: ['Profile 2', 'Profile 3'], targetDirectory: 'Default' });
  assert.equal(refusal.kind, 'refuse');
  assert.equal(refusal.code, 'RESTART_CONFIRMATION_REQUIRED');
  assert.ok(refusal.message.includes('Profile 2') && refusal.message.includes('Profile 3') && refusal.message.includes('Default'));
  assert.deepEqual(refusal.details.peerProfiles, ['Profile 2', 'Profile 3']);
  assert.equal(refusal.details.restartScope, 'browser');
  assert.equal(refusal.details.dispatched, false);
});

test('confirmRestart binds the durable mutation identity', () => {
  const binding = { identity, launchArgs: [], env: {}, lifecycle: {} };
  const base = { version: 1, action: 'reload', requestId: 'r', extensionId: id, profile: identity };
  assert.deepEqual(mutationRequestIdentity(base, binding), mutationRequestIdentity({ ...base }, binding));
  assert.notDeepEqual(mutationRequestIdentity({ ...base, confirmRestart: true }, binding), mutationRequestIdentity(base, binding));
});

test('a removal never turns into a restart by itself', () => {
  const plan = change => uninstallPlan({ platform: 'darwin', family: 'chrome', request: {}, installed: true, ...change }).action;
  assert.equal(plan(), 'ui');
  assert.equal(plan({ request: { lifecycle: 'ui' } }), 'ui');
  for (const other of [{ platform: 'linux' }, { platform: 'win32' }, { family: 'chromium' }]) {
    assert.equal(plan(other), 'stop');
    assert.equal(plan({ ...other, installed: false }), 'absent');
    assert.equal(plan({ ...other, request: { lifecycle: 'restart' } }), 'restart');
  }
  assert.equal(plan({ request: { updateMode: 'restart' } }), 'restart');
});

test('an absent journal is definitive only in an exclusively reserved operation slot', () => {
  const file = { isDirectory: () => false, isFile: () => true, uid: 501, size: 0 };
  const dir = { isDirectory: () => true };
  for (const [entry, guiReserved, confirmNotDispatched, expected] of [
    [null, false, false, 'unknown'],
    [null, false, true, 'reserve-absence'],
    [dir, false, true, 'read-journal'],
    [null, true, true, 'unknown'],
    [file, false, false, 'not-dispatched'],
    [file, true, true, 'unknown'],
    [{ ...file, uid: 1000 }, false, true, 'unknown'],
    [{ ...file, size: 1 }, false, true, 'unknown'],
  ]) assert.equal(missingReceiptPlan({ entry, uid: 501, guiReserved, confirmNotDispatched }), expected);
});

test('only a record with a path, a manifest or an install location describes an extension', () => {
  for (const [record, expected] of [
    [{}, false], [{ lastpingday: '1' }, false], [{ disable_reasons: [], lastpingday: '1' }, false], [{ active_bit: false, allowlist: 1 }, false],
    [{ path: '/package' }, true], [{ manifest: { version: '1.0' } }, true], [{ location: 4 }, true], [{ location: 0 }, true],
  ]) assert.equal(describesExtension(record), expected, JSON.stringify(record));
});
