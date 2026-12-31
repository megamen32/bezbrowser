import { BrowserError, fail } from './leases.mjs';

export function validFileReceipt(native, expectedId) {
  return native?.action === 'update_files' && /^[a-p]{32}$/.test(native.extensionId) &&
    (!expectedId || native.extensionId === expectedId) && native.reloadScope === 'extension' &&
    native.reloadEvidence && /^[0-9a-f]{64}$/.test(native.afterFingerprint ?? '');
}
export function stagedFileReceipt(native, bridgeExtensionId, expectedId = bridgeExtensionId) {
  return native?.action === 'update_files' && native.extensionId === bridgeExtensionId &&
    native.extensionId === expectedId && native.reloadScope === 'extension' &&
    native.requiresBridgeReload === true && /^[0-9a-f]{64}$/.test(native.afterFingerprint ?? '');
}
export const ownUpdate = (native, bridgeExtensionId) => native?.extensionId === bridgeExtensionId &&
  ['update_files', 'update', 'reload'].includes(native.action);
export const canResumeReload = (result, bridgeExtensionId) => ownUpdate(result?.native, bridgeExtensionId) &&
  (!result.runtimeReload || ['opening', 'created'].includes(result.runtimeReload.phase));
export const acceptsFileReceipt = (native, bridgeExtensionId, expectedId) =>
  validFileReceipt(native, expectedId) || stagedFileReceipt(native, bridgeExtensionId, expectedId);
export const previousNativeBoot = connectionEpoch => connectionEpoch?.startsWith('native:') ? connectionEpoch.slice(7) : undefined;
export function fileRefreshRequired(result, bridgeExtensionId) {
  const own = result?.native?.extensionId === bridgeExtensionId;
  return !((!own && result?.native?.action !== 'update_files') ||
    (!['pending', 'not_rechecked'].includes(result.verification?.live) &&
      !(own && result.verification?.runtimeCodeVersion !== result.native.version)));
}
export const ownFinalizationRequired = (result, bridgeExtensionId) =>
  stagedFileReceipt(result.native, bridgeExtensionId) || result.runtimeReload;
export const incompleteReloadStatus = (result, bridgeExtensionId) =>
  canResumeReload(result, bridgeExtensionId) ? 'awaiting_reload' : 'unknown';
export const canContinueOwnReload = (status, bridgeExtensionId) =>
  status.status === 'awaiting_reload' && canResumeReload(status.result, bridgeExtensionId);
export const blocksNativeReplay = (prior, bridgeExtensionId) =>
  (prior?.status === 'unknown' || prior?.status === 'sent') && !canResumeReload(prior.result, bridgeExtensionId);
// The reload command has left, or may have left: it is never issued again. From here the
// outcome is only observed, and observing means real bridge round trips, never a 1 ms window.
export const reloadWasDispatched = result => ['dispatching', 'dispatched', 'dispatch_unknown'].includes(result?.runtimeReload?.phase);
export const recoveryVerificationMs = (result, dispatchedMs, awaitingMs = 1) =>
  reloadWasDispatched(result) ? dispatchedMs : awaitingMs;
export function nativeReceiptPlan(operation, receipt, bridgeExtensionId) {
  if (!receipt.error && operation === 'extensions.native.update_files' && !acceptsFileReceipt(receipt.result, bridgeExtensionId))
    return 'unknown';
  return receipt.error ? 'error' : 'verify';
}
export const canReconcileNativeStatus = (prior, result) =>
  prior && ['completed', 'awaiting_reload'].includes(result?.status) && result.result !== undefined;
const workerMutations = new Set(['install', 'uninstall', 'update', 'update_files', 'reload', 'connect', 'bootstrap']
  .map(action => 'extensions.native.' + action));

export function missingNativeStatusPlan(prior, result, nativeRequestId, workerLive) {
  if (!prior || !['sent', 'unknown'].includes(prior.status) || !workerMutations.has(prior.operation)
      || (prior.result !== undefined && (typeof prior.result !== 'object' || prior.result === null ||
        Object.keys(prior.result).length === 0 || Object.keys(prior.result).some(key => key !== 'fileScope'))) || workerLive || result?.requestId !== nativeRequestId
      || result.status !== 'unknown' || result.error?.code !== 'REQUEST_NOT_FOUND') return 'ignore';
  return result.error.details?.dispatched === false ? 'close' : 'confirm';
}

export function nativeHoldBlocker(holds, group) {
  return holds.find(hold => hold.group === group)?.gate;
}

export function nativeFilePayload(fromFiles, fileScope, extensionId, browserId, bridgeExtensionId) {
  return fromFiles ? { fileScope, ...(extensionId === bridgeExtensionId && browserId ? { bridgeReload: true } : {}) } : {};
}
export const recordPreviousNativeBoot = (action, extensionId, bridgeExtensionId) =>
  ['update', 'reload'].includes(action) && extensionId === bridgeExtensionId;
export function nativeUpdateResultPlan(fromFiles, native, expectedId, bridgeExtensionId) {
  if (fromFiles && !acceptsFileReceipt(native, bridgeExtensionId, expectedId))
    fail('OUTCOME_UNKNOWN', 'The native worker did not return a file-update reload receipt.', { outcomeUnknown: true, actionMayHaveOccurred: true });
  return ownUpdate(native, bridgeExtensionId) ? 'finalize-own' : 'verify';
}
export function requireFinalizedOwnResult(result) {
  if (!result) fail('OUTCOME_UNKNOWN', 'The own-extension reload has no confirmed runtime proof.', { outcomeUnknown: true, actionMayHaveOccurred: true });
}
export const shouldReconcileLateReceipt = (lateReceipt, partial) => lateReceipt && !partial?.native;

export function liveVerificationPlan(profile, native, bridgeExtensionId, previousBootId) {
  if (!profile.browserId) return { action: 'return', result: { nativeReceipt: true, live: 'unbound', reason: 'No browserId is bound to this native profile.' } };
  const extensionId = native.extensionId ?? native.extension?.id ?? native.extension?.extensionId;
  if (!extensionId) return { action: 'return', result: { nativeReceipt: true, live: 'not_requested' } };
  const uninstall = native.action === 'uninstall' || native.uninstalled === true;
  const own = extensionId === bridgeExtensionId && !uninstall;
  return { action: uninstall ? 'verify-absent' : 'verify-extension', browserId: profile.browserId, extensionId, own,
    requireBoot: own && ['update_files', 'update', 'reload'].includes(native.action) && previousBootId };
}
export const readyVerificationConnection = (plan, connection, previousBootId) =>
  connection && (!plan.requireBoot || (connection.bootId && connection.bootId !== previousBootId));
export function validateVerificationConnection(sameConnection) {
  if (!sameConnection) throw new BrowserError('BROWSER_RECONNECTED', 'The extension worker changed during verification.');
}
// The extension's chat bridge refuses every chat operation that carries no trusted agentId.
export const runtimeVerifier = 'native-verifier';
export const runtimeInboxArgs = () => ({ agentId: runtimeVerifier });
export function verificationReadRequest(browserId, operation, args, deadline, now) {
  return { browserId, operation, args, principal: runtimeVerifier, recordReceipt: false,
    timeoutMs: Math.min(10000, Math.max(1, deadline - now)) };
}
export function verifyAbsentExtension(plan, listed) {
  const extensions = Array.isArray(listed) ? listed : listed.extensions ?? listed.value;
  if (!Array.isArray(extensions)) fail('EXTENSION_VERIFY_INVALID', 'The browser returned an invalid extension list.');
  if (extensions.some(extension => extension.id === plan.extensionId))
    fail('EXTENSION_VERIFY_MISMATCH', 'The connected profile still reports the uninstalled extension.',
      { extensionId: plan.extensionId, actionMayHaveOccurred: true });
  return { nativeReceipt: true, live: 'verified', extensionId: plan.extensionId, absent: true, browserId: plan.browserId };
}
export function verifyExtensionMetadata(plan, native, info) {
  const actual = info.extension ?? info;
  const expectedVersion = native.version ?? native.extension?.version;
  const expectedEnabled = native.enabled ?? native.extension?.enabled;
  if (actual.id !== plan.extensionId || (expectedVersion !== undefined && actual.version !== expectedVersion)
    || (expectedEnabled !== undefined && actual.enabled !== expectedEnabled))
    fail('EXTENSION_VERIFY_MISMATCH', 'The connected profile reports a different extension ID, version or enabled state.',
      { expectedId: plan.extensionId, actualId: actual.id, expectedVersion, actualVersion: actual.version,
        expectedEnabled, actualEnabled: actual.enabled, actionMayHaveOccurred: true });
  return { actual, expectedVersion };
}
export function validateExecutingRuntime(status, expectedVersion, extensionId, epoch) {
  if (typeof expectedVersion !== 'string' || status?.runtimeCodeVersion !== expectedVersion ||
      status.extensionId !== extensionId || status.epoch !== epoch || status.protocol !== 1)
    throw new BrowserError('EXTENSION_RUNTIME_MISMATCH', 'The executing extension code does not match the installed release.');
}
export function verifiedRuntimeProof(status, inbox, epoch) {
  if (inbox?.schemaVersion !== 1 || typeof inbox.queueId !== 'string' || !/^[\w.-]{1,128}$/.test(inbox.queueId) ||
      !Number.isSafeInteger(inbox.revision) || inbox.revision < 0 || !Number.isSafeInteger(inbox.pending) || inbox.pending < 0)
    throw new BrowserError('EXTENSION_RUNTIME_INVALID', 'The executing chat inbox returned an incompatible response.');
  return { runtimeCodeVersion: status.runtimeCodeVersion, epoch,
    chatInbox: { schemaVersion: 1, queueId: inbox.queueId, revision: inbox.revision, pending: inbox.pending } };
}
export function verifiedLiveResult(plan, actual, connection, previousBootId, runtime) {
  return { nativeReceipt: true, live: 'verified', extension: actual, browserId: plan.browserId,
    ...(plan.own ? { bootId: connection.bootId, ...(previousBootId ? { previousBootId } : {}), ...runtime } : {}) };
}
export const verificationFailurePlan = (plan, error) => !plan.own && error.code === 'EXTENSION_VERIFY_MISMATCH'
  ? { action: 'throw', error } : { action: 'retry', error };
export const verificationWaitPlan = (deadline, now) => now < deadline
  ? { action: 'wait', delayMs: Math.min(200, deadline - now) } : { action: 'stop' };
export function pendingLiveResult(plan, previousBootId, lastError, connection) {
  return { nativeReceipt: true, live: 'pending', browserId: plan.browserId,
    ...(previousBootId ? { previousBootId } : {}),
    reason: lastError?.code || (previousBootId && connection?.bootId === previousBootId
      ? 'EXTENSION_WORKER_NOT_RELOADED' : 'BROWSER_NOT_CONNECTED') };
}

export function ownFinalizationPlan(prior, current, input, { start, waitMs }, bridgeExtensionId) {
  const result = { ...input, ...(current.result?.runtimeReload ? { runtimeReload: current.result.runtimeReload } : {}) };
  return { result, previousBootId: result.runtimeReload?.previousBootId ?? previousNativeBoot(prior.connectionEpoch),
    verificationWaitMs: start && canResumeReload(result, bridgeExtensionId) ? 1 : waitMs };
}
export const shouldStartOwnReload = (start, result, connected, bridgeExtensionId) =>
  start && canResumeReload(result, bridgeExtensionId) && connected && result.verification.live !== 'verified' &&
  !(result.native?.reloadEvidence && !result.verification?.previousBootId);
export const holdFileScope = prior => prior.fileScope ?? prior.result?.fileScope ?? prior.result?.native?.fileScope;
export function ownCompletionPlan(result, bridgeExtensionId) {
  if (!ownFinalizationRequired(result, bridgeExtensionId)) return { action: 'complete', confirm: false, cleanup: false };
  if (result.verification.live !== 'verified' &&
      !(result.native?.reloadEvidence && !result.verification?.previousBootId)) return { action: 'await' };
  return { action: 'complete', confirm: Boolean(stagedFileReceipt(result.native, bridgeExtensionId)), cleanup: true };
}
export function validateNativeConfirmation(confirmed, native, bridgeExtensionId) {
  if (!validFileReceipt(confirmed, bridgeExtensionId) || confirmed.afterFingerprint !== native.afterFingerprint)
    fail('OUTCOME_UNKNOWN', 'The native runtime confirmation has no matching file receipt.', { outcomeUnknown: true });
}
export function acceptedOwnError(partial, error, isUnknown, bridgeExtensionId) {
  return ownUpdate(partial?.native, bridgeExtensionId) && !isUnknown
    ? new BrowserError('OUTCOME_UNKNOWN', 'The accepted own-extension update requires reconciliation before the profile gate can be released.',
      { cause: error.code, outcomeUnknown: true, actionMayHaveOccurred: true }) : error;
}
export const fleetManagementComplete = profiles => profiles.every(item =>
  item.status === 'completed' && (!item.verification || item.verification.live === 'verified'));
export const fleetUpdateComplete = (profiles, selectedCount) => profiles.length === selectedCount &&
  profiles.every(profile => profile.status === 'completed' && profile.result?.verification?.live === 'verified');
// An install or removal through the open Chrome uses a tab of its own and leaves every leased tab as it is.
export function leaseGuardDecision({ action, restart = false, affectedBrowserIds, foreignLeases, force }) {
  if (action === 'connect' || (['install', 'uninstall'].includes(action) && !restart) || force || !foreignLeases.length) return { allow: true };
  return { allow: false, code: 'PROFILE_IN_USE', details: { affectedBrowserIds,
    leaseCount: foreignLeases.length, expiresAt: Math.max(...foreignLeases.map(lease => lease.expiresAt)), dispatched: false } };
}

// A fresh Local State scan reports more Chrome profiles than the executor has
// registered. Configured entries keep their bindings; every other profile of a
// configured user-data directory is reported as discovered and unregistered.
export function discoveredProfileEntries({ discovered, configured }) {
  const known = new Set(configured.map(profile => JSON.stringify([profile.userDataDir, profile.directory])));
  return discovered.filter(entry => !known.has(JSON.stringify([entry.userDataDir, entry.directory])))
    .map(entry => ({ profileId: entry.directory, directory: entry.directory, userDataDir: entry.userDataDir,
      ...(entry.name ? { name: entry.name } : {}), browserConnected: false, nativeExecutorConfigured: false,
      restartScope: 'browser', fileUpdateScope: 'extension', discovered: true }));
}
