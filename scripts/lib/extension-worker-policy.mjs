import path from 'node:path';

const fail = (code, message, details) => Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
const require = (condition, code, message) => { if (!condition) throw fail(code, message); };
const validString = value => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const same = (left, right) => JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));
const profileIdentity = identity => ({ id: identity.id, hostname: identity.hostname, uid: identity.uid,
  userDataDir: identity.userDataDir, directory: identity.directory, path: identity.path,
  ...(identity.browserId ? { browserId: identity.browserId } : {}) });

export function journalInspectionPlan(journal, ownerAlive) {
  if (['completed', 'failed', 'unknown', 'awaiting_reload'].includes(journal.status)) return { action: 'return', journal };
  if (ownerAlive === undefined) return { action: 'inspect_owner' };
  if (ownerAlive) return { action: 'return', journal: { ...journal, status: 'running' } };
  return { action: 'return', journal: { ...journal, status: 'unknown', error: { code: 'OPERATION_OUTCOME_UNKNOWN',
    message: 'The original executor exited without a final receipt. Inspect this operation before issuing another mutation.',
    details: { outcomeUnknown: true, actionMayHaveOccurred: journal.shutdownStarted === true || Boolean(journal.fileUpdate?.backupPath) ||
      ['reloading-extension', 'installing-extension', 'uninstalling-extension', 'adopting-existing'].includes(journal.phase),
    phase: journal.phase, journalPath: journal.journalPath, importReceiptPath: journal.importReceiptPath } } } };
}

export function updatedExtensionRegistry({ registry, extensionId, prepared, request, entry, updatedAt }) {
  const remembered = registry.extensions[extensionId];
  if (request.action === 'adopt_existing') requireInitialAdoption(registry, extensionId);
  const adoption = request.action === 'adopt_existing' ? prepared.adoption :
    request.action === 'update_files' && remembered?.path === prepared.directory && remembered.managed === true ? remembered.adoption : undefined;
  return { ...registry, extensions: { ...registry.extensions, [extensionId]: {
    extensionId, source: request.source ?? remembered?.source, path: prepared.directory,
    identity: prepared.identity, provenance: prepared.provenance, managed: prepared.managed,
    ...(adoption ? { adoption } : {}), version: entry.version, enabled: entry.enabled, installType: entry.installType, updatedAt,
  } } };
}

export function requireInitialAdoption(registry, extensionId) {
  require(!Object.hasOwn(registry.extensions, extensionId), 'ADOPTION_PROVENANCE_EXISTS',
    'Initial adoption cannot replace an existing provenance record. Inspect the existing native registry.');
}

export function adoptedOwnerPlan({ target, identity, extensionId, bridgeExtensionId, remembered, receipt, inspected = false }) {
  const adoption = remembered?.adoption;
  if (extensionId !== bridgeExtensionId || remembered?.managed !== true || remembered.path !== target ||
      adoption?.kind !== 'adopted-existing' || adoption.extensionId !== extensionId || adoption.path !== target ||
      !validString(adoption.requestId) || adoption.requestId.length > 256 || !/^[0-9a-f]{64}$/.test(adoption.fingerprint ?? '') ||
      !same(adoption.profile, profileIdentity(identity))) return { action: 'refuse' };
  if (!inspected) return { action: 'read_receipt', requestId: adoption.requestId };
  if (receipt?.format !== 'bezbrowser.extension-worker.v1' || receipt.action !== 'adopt_existing' || receipt.status !== 'completed' ||
      receipt.requestId !== adoption.requestId || receipt.extensionId !== extensionId ||
      !same(profileIdentity(receipt.profile ?? {}), profileIdentity(identity)) ||
      receipt.result?.path !== target || receipt.result?.extensionId !== extensionId || receipt.result?.version !== adoption.version ||
      !same(receipt.result?.adoption, adoption)) return { action: 'refuse' };
  return { action: 'inspect_tree' };
}

export function fileReloadPlan({ request, bridgeExtensionId, platform, family }) {
  // A closed profile has no bridge to reload through; on macOS the browser's own Reload control does it.
  const nativeReload = platform === 'darwin' && family === 'chrome';
  if (request.bridgeReload === true && !(nativeReload && request.browserConnected !== true)) {
    require(request.extensionId === bridgeExtensionId && request.browserConnected === true && validString(request.profile.browserId),
      'SELF_RELOAD_REQUIRED', 'A portable file stage requires the bound, connected own bridge extension.');
    return 'bridge';
  }
  require(nativeReload, 'EXTENSION_RELOAD_UNAVAILABLE',
    'Fast file update requires a running macOS Chrome profile or the connected own bridge extension.');
  return 'native';
}

// Chrome disables an unpacked extension that reloads while Developer mode is off. Only a setting that is
// known to be off stops the update; when the profile files do not say, the update goes on.
export function developerModePlan({ setting, platform, family, attempted = false, pressed = false, reason }) {
  if (setting !== false) return { action: 'continue' };
  if (!attempted && platform === 'darwin' && family === 'chrome') return { action: 'enable' };
  return { action: 'stop', code: 'DEVELOPER_MODE_OFF',
    details: { dispatched: pressed, outcomeUnknown: pressed, actionMayHaveOccurred: pressed },
    message: 'Developer mode is off in this Chrome profile, and Chrome would disable the extension on reload. '
      + 'No extension file was changed. Turn it on in chrome://extensions and repeat the update.'
      + (reason ? ' Turning it on automatically failed: ' + reason : '') };
}

export function fileConfirmationPlan({ stage, request, journal, profileId, bridgeExtensionId, lock, journalPath, entry, canonicalPath }) {
  if (stage === 'identity') {
    require(journal.action === 'update_files' && journal.requestId === request.requestId &&
      journal.extensionId === request.extensionId && journal.profile.id === profileId,
    'IDEMPOTENCY_CONFLICT', 'The file receipt belongs to a different operation or profile.');
    return journal.status === 'completed' ? { action: 'return', result: { ...journal.result, idempotentReplay: true } } : { action: 'confirm' };
  }
  if (stage === 'proof') {
    require(journal.status === 'awaiting_reload' && journal.fileUpdate?.awaitingReload === true,
      'OPERATION_OUTCOME_UNKNOWN', 'This operation has no definite file stage to confirm.');
    const proof = request.runtimeProof;
    require(proof?.live === 'verified' && proof.extension?.id === request.extensionId &&
      proof.browserId === journal.bridgeBrowserId && proof.runtimeCodeVersion === journal.result.version &&
      request.extensionId === bridgeExtensionId &&
      validString(proof.bootId) && validString(proof.previousBootId) && proof.bootId !== proof.previousBootId &&
      validString(proof.epoch) && proof.chatInbox?.schemaVersion === 1 && /^[\w.-]{1,128}$/.test(proof.chatInbox.queueId ?? '') &&
      Number.isSafeInteger(proof.chatInbox.revision) && proof.chatInbox.revision >= 0 &&
      Number.isSafeInteger(proof.chatInbox.pending) && proof.chatInbox.pending >= 0,
    'RUNTIME_PROOF_REQUIRED', 'Exact executing code, a new worker and a same-connection inbox proof are required.');
    return { action: 'inspect_lock' };
  }
  if (stage === 'lock') {
    require(lock.requestId === journal.requestId && lock.journalPath === journalPath &&
      lock.owner?.fingerprint === journal.owner.fingerprint, 'PROFILE_OPERATION_UNKNOWN', 'The native file gate changed.');
    return { action: 'inspect_files' };
  }
  if (stage === 'registration_read') {
    require(entry?.persistent && entry.enabled, 'PROFILE_CHANGED', 'The native extension registration changed before confirmation.');
    return { action: 'resolve_path', path: entry.path };
  }
  if (stage === 'registration') {
    require(entry?.persistent && entry.enabled && canonicalPath === journal.fileUpdate.target,
      'PROFILE_CHANGED', 'The native extension registration changed before confirmation.');
    return { action: 'complete' };
  }
  throw new TypeError('Unknown file confirmation stage');
}

export function confirmedFileJournal(journal, proof, finishedAt) {
  return { ...journal, fileUpdate: { ...journal.fileUpdate, awaitingReload: false, reloadConfirmed: true },
    result: { ...journal.result, requiresBridgeReload: false, reloadEvidence: {
      method: 'own-extension-runtime-proof', runtimeCodeVersion: proof.runtimeCodeVersion,
      previousBootId: proof.previousBootId, bootId: proof.bootId, epoch: proof.epoch,
      chatInbox: { schemaVersion: 1, queueId: proof.chatInbox.queueId, revision: proof.chatInbox.revision, pending: proof.chatInbox.pending },
    } }, status: 'completed', phase: 'completed', finishedAt };
}

export const restartRequested = request => request.lifecycle === 'restart' || request.updateMode === 'restart';

// Chrome lets no extension remove another one without a click. Only the machine that runs the browser can say
// whether its open Chrome can be asked instead, and a restart is never chosen for the caller.
export function uninstallPlan({ platform, family, request, installed }) {
  if (restartRequested(request)) return { action: 'restart' };
  if (!installed) return { action: 'absent' };
  if (family === 'chrome' && platform === 'darwin') return { action: 'mac-ui' };
  if (family === 'chrome' && platform === 'linux') return { action: 'linux-ui' };
  return { action: 'stop', code: 'UNINSTALL_NEEDS_RESTART', next_action: 'lifecycle:"restart"',
    message: 'This browser removes an extension only with a restart, so nothing was removed. '
      + 'Repeat with lifecycle:"restart" and confirmRestart:true: that closes and reopens every window of this browser.' };
}

// After a removal Chrome keeps a record under the same ID until it quits: empty, or with ping dates only.
export const describesExtension = record => record.path !== undefined || record.manifest !== undefined || record.location !== undefined;

// Loading a folder whose extension is already registered from another folder moves the registration there
// and keeps the extension's data. A package file is unpacked into a new folder each time, so for it the
// version decides.
export function existingInstallPlan({ previous, version, managed, samePath, own }) {
  if (!previous) return { action: 'load' };
  // An extension that Chrome holds only until it quits is loaded again, so that it stays.
  const settled = previous.enabled && previous.persistent;
  if (settled && previous.version === version && (previous.loadedVersion ?? version) === version && (managed || samePath))
    return { action: 'keep', message: 'This version is already installed, so nothing was loaded. If its files changed without a new version, use action update.' };
  const stop = message => ({ action: 'stop', code: 'EXTENSION_ALREADY_INSTALLED', next_action: 'update', message });
  if (own) return stop('BezBrowser itself is moved to another version with action update, which keeps its connection settings.');
  if (previous.installType !== 'development') return stop('This extension ID is already installed from the Web Store or by a policy.');
  if (samePath && settled) return stop('This folder is already installed in the profile. Use action update to reload its files.');
  return { action: 'load' };
}

export function mutationRequestIdentity(request, binding) {
  return { action: request.action, source: request.source, extensionId: request.extensionId,
    ...(request.confirmRestart === true ? { confirmRestart: true } : {}),
    ...(request.action === 'adopt_existing' ? { expectedPath: request.expectedPath,
      expectedVersion: request.expectedVersion, expectedFingerprint: request.expectedFingerprint } : {}),
    ...(request.action === 'install' && restartRequested(request) ? { installLifecycle: 'restart' } : {}),
    ...(request.action === 'uninstall' && restartRequested(request) ? { uninstallLifecycle: 'restart' } : {}),
    ...(request.action === 'update_files' ? { fileScope: [...new Set(request.fileScope ?? [binding.identity.directory])].sort(),
      ...(request.bridgeReload === true ? { bridgeReload: true, bridgeBrowserId: request.profile.browserId } : {}) } : {}),
    binding: { ...binding.identity, browserVersion: undefined }, launchArgs: binding.launchArgs, env: binding.env, lifecycle: binding.lifecycle };
}

export function mutationCompletion(journal, result, finishedAt) {
  return result.requiresBridgeReload === true ? { ...journal, status: 'awaiting_reload', result } :
    { ...journal, status: 'completed', phase: 'completed', finishedAt, result };
}

export function mutationInitiallyUncertain(error, journal) {
  return error.code === 'OPERATION_OUTCOME_UNKNOWN' || error.launchMayHaveStarted === true ||
    journal.fileUpdate?.reloadConfirmed === true || journal.fileUpdate?.awaitingReload === true || journal.adoptionWriteStarted === true;
}

export function mutationFinalError(error, journal) {
  if (journal.fileUpdate?.reloadConfirmed && error.code !== 'OPERATION_OUTCOME_UNKNOWN') return fail('OPERATION_OUTCOME_UNKNOWN',
    'The extension reload was confirmed, but its native receipt could not be finalized.', { cause: error.code, ...journal.fileUpdate });
  if (journal.adoptionWriteStarted && error.code !== 'OPERATION_OUTCOME_UNKNOWN') return fail('OPERATION_OUTCOME_UNKNOWN',
    'Adoption metadata may have been written, but its final receipt could not be confirmed.', { cause: error.code });
  return error;
}

export function adoptionReceiptFailure(journal, uncertain, receiptError) {
  if (!journal.adoptionWriteStarted || !uncertain) throw receiptError;
  return { ...journal.error.details, finalReceiptDurable: false, receiptErrorCode: String(receiptError.code || 'NATIVE_RECEIPT_WRITE_FAILED') };
}

export function nativeRequestPlan(request, { platform, guiChild, actions, mutationActions }) {
  require(request !== null && typeof request === 'object' && !Array.isArray(request) && request.version === 1 && actions.includes(request.action),
    'INVALID_REQUEST', 'Expected worker protocol version 1 and a supported action.');
  if (request.extensionId !== undefined) require(/^[a-p]{32}$/.test(request.extensionId), 'INVALID_EXTENSION_ID', 'extensionId must contain 32 letters a-p.');
  if (['update', 'update_files', 'confirm_update_files', 'reload', 'connect', 'bootstrap', 'uninstall', 'adoption_probe', 'adopt_existing'].includes(request.action))
    require(/^[a-p]{32}$/.test(request.extensionId || ''), 'EXTENSION_ID_REQUIRED', 'An installed extensionId is required.');
  if (mutationActions.includes(request.action) || ['status', 'confirm_update_files'].includes(request.action))
    require(typeof request.requestId === 'string' && request.requestId.length > 0 && request.requestId.length <= 256,
      'REQUEST_ID_REQUIRED', 'A stable requestId of at most 256 characters is required.');
  if (request.action === 'update_files' && request.fileScope !== undefined)
    require(Array.isArray(request.fileScope) && request.fileScope.length > 0 && request.fileScope.every(value => validString(value) && path.basename(value) === value && value !== '..' && value !== '.'),
      'INVALID_FILE_SCOPE', 'Use physical Chrome profile directory names in fileScope.');
  return { binding: { requireIdentity: request.action !== 'probe',
    verifyExecutable: !['bootstrap', 'confirm_update_files', 'adoption_probe', 'adopt_existing'].includes(request.action) &&
      !(request.action === 'update_files' && (platform === 'darwin' || request.bridgeReload === true)) },
  gui: platform === 'darwin' && mutationActions.includes(request.action) && request.action !== 'adopt_existing' &&
    !(request.action === 'update_files' && request.bridgeReload === true && request.browserConnected === true) && guiChild !== '1' };
}

// Chrome runs one process per user-data directory. Closing that process closes the
// windows of every profile it hosts, so a restart lifecycle touching a shared,
// running browser needs the caller's explicit confirmation.
export function restartGuardPlan({ confirmRestart = false, browserRunning = false, peerDirectories = [], targetDirectory }) {
  if (!browserRunning || confirmRestart === true || peerDirectories.length === 0) return { kind: 'proceed' };
  const peers = [...peerDirectories].sort();
  return { kind: 'refuse', code: 'RESTART_CONFIRMATION_REQUIRED',
    message: 'Restarting the browser to mutate profile "' + targetDirectory + '" would close the whole shared browser process, '
      + 'including every open window of the other profiles of the same user-data directory: ' + peers.join(', ') + '. '
      + 'Repeat with confirmRestart:true, or leave the restart out: install without lifecycle and a files update keep the browser open.',
    details: { peerProfiles: peers, restartScope: 'browser', dispatched: false } };
}

// The operation slot is either a directory claimed by a mutation or an
// exclusive, empty file that prevents a late mutation from claiming it.
export function missingReceiptPlan({ entry, uid, guiReserved, confirmNotDispatched }) {
  if (entry?.isDirectory()) return 'read-journal';
  if (entry?.isFile() && entry.uid === uid && entry.size === 0) return 'not-dispatched';
  if (guiReserved) return 'unknown';
  return !entry && confirmNotDispatched === true ? 'reserve-absence' : 'unknown';
}
