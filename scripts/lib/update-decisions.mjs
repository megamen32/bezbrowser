import path from 'node:path';
import { digest, extensionId, isInside, MANAGED_MARKER, PUBLIC_PATHS } from './install-utils.mjs';
import { DEFAULT_CHANNEL, compareVersions, githubAsset, updateErrorCode } from './update-policy.mjs';

const fail = code => { throw Object.assign(new Error(code), { code }); };
const assert = (condition, code) => { if (!condition) fail(code); };

export function validatePolicy(value) {
  assert(value?.enabled === true && ['central', 'client', 'local'].includes(value.role), 'AUTO_UPDATE_NOT_ENABLED');
  githubAsset(value.channel || DEFAULT_CHANNEL, true);
  assert(Array.isArray(value.profileIds) && value.profileIds.length <= 1000 && value.profileIds.every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)) && new Set(value.profileIds).size === value.profileIds.length, 'UPDATE_PROFILE_IDS_REQUIRED');
  assert(value.role !== 'client' || value.profileIds.length > 0, 'UPDATE_PROFILE_IDS_REQUIRED');
  const intervalSeconds = value.intervalSeconds ?? 900;
  assert(Number.isSafeInteger(intervalSeconds) && intervalSeconds >= 60 && intervalSeconds <= 86400, 'INVALID_UPDATE_INTERVAL');
  return { ...value, channel: value.channel || DEFAULT_CHANNEL, intervalSeconds };
}
export function nativeBindings(list, policy, { hostname, uid }) {
  const selected = policy.profileIds.map(id => list.profiles?.find(profile => profile.profileId === id));
  assert(selected.every(profile => profile && profile.host === hostname && profile.uid === uid &&
    profile.browserId && profile.nativeExecutorConfigured === true), 'UPDATE_PROFILE_HOST_MISMATCH');
  return selected.map(profile => ({ profileId: profile.profileId, nativeId: profile.nativeId ?? profile.profileId,
    browserId: profile.browserId, host: profile.host, uid: profile.uid, userDataDir: profile.userDataDir, directory: profile.directory }))
    .sort((a, b) => a.profileId.localeCompare(b.profileId));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export function runtimeServerReady(state, policy, version) {
  try { return state?.runtimeVerification === 1 && (policy.role !== 'client'
    ? compareVersions(state.runtimeCodeVersion, version) === 0 : compareVersions(state.runtimeCodeVersion, version) >= 0); }
  catch { return false; }
}
export function busy(state, policy, bindings) {
  const ids = new Set(bindings.map(profile => profile.browserId));
  return policy.role !== 'client' ? state.pendingCommands > 0 || state.profileGates?.length > 0 || state.leases?.length > 0
    : state.profileGates?.some(gate => gate.browserIds?.some(id => ids.has(id))) || state.leases?.some(lease => ids.has(lease.browserId));
}
export function runtimeComplete(result, version, binding, extensionId) {
  const proof = result?.verification;
  return proof?.live === 'verified' && proof.runtimeCodeVersion === version && proof.browserId === binding.browserId &&
    proof.extension?.id === extensionId && proof.chatInbox?.schemaVersion === 1 && /^[\w.-]{1,128}$/.test(proof.chatInbox.queueId ?? '') &&
    Number.isSafeInteger(proof.chatInbox.revision) && proof.chatInbox.revision >= 0 &&
    Number.isSafeInteger(proof.chatInbox.pending) && proof.chatInbox.pending >= 0 && typeof proof.bootId === 'string' &&
    proof.bootId.length > 0 && typeof proof.epoch === 'string' && proof.epoch.length > 0;
}
export function compactProof(proof) {
  return { live: proof.live, runtimeCodeVersion: proof.runtimeCodeVersion, browserId: proof.browserId,
    bootId: proof.bootId, epoch: proof.epoch, chatInbox: { schemaVersion: proof.chatInbox.schemaVersion,
      queueId: proof.chatInbox.queueId, revision: proof.chatInbox.revision, pending: proof.chatInbox.pending } };
}


export function validatePrivateJsonFile(stat, uid) {
  assert(stat.isFile && !stat.isSymbolicLink && stat.uid === uid && !(stat.mode & 0o077) && stat.size <= 1024 * 1024,
    'UPDATE_CONFIG_NOT_PRIVATE');
}
export const ignoreDirectorySyncError = error => ['EINVAL', 'ENOTSUP'].includes(error.code);
export function validateArchiveBytes(length, sha256, manifest, entriesLength) {
  assert(length === manifest.artifact.bytes && sha256 === manifest.artifact.sha256, 'UPDATE_CHECKSUM_MISMATCH');
  if (entriesLength !== undefined) assert(entriesLength > 0, 'EMPTY_UPDATE_ARCHIVE');
}
export function archiveEntryPlan(entry, version, directory) {
  const root = 'bezbrowser-' + version + '/';
  assert(entry.name.startsWith(root), 'UPDATE_ARCHIVE_ROOT_MISMATCH');
  const relative = entry.name.slice(root.length);
  if (!relative && entry.directory) return { action: 'skip' };
  assert(relative && !relative.split('/').some(part => ['.git', 'node_modules', 'bootstrap.json'].includes(part)), 'UPDATE_ARCHIVE_PRIVATE_FILE');
  assert(PUBLIC_PATHS.includes(relative.split('/')[0]), 'UPDATE_ARCHIVE_UNEXPECTED_FILE');
  const destination = path.join(directory, relative);
  assert(isInside(directory, destination), 'UPDATE_ARCHIVE_PATH');
  return entry.directory ? { action: 'mkdir', destination }
    : { action: 'write', destination, mode: entry.executable ? 0o700 : 0o600 };
}
export function validateSourceDigest(actual, expected) {
  assert(actual === expected, 'UPDATE_SOURCE_DIGEST_MISMATCH');
}
export function validateExtractedMetadata(pkg, extension, manifest, expectedExtensionId) {
  assert(pkg.version === manifest.version && extension.version === manifest.version, 'UPDATE_VERSION_BINDING_MISMATCH');
  assert(extensionId(extension) === expectedExtensionId, 'UPDATE_EXTENSION_ID_CHANGED');
}
export function validateCentralOrigin(auth) {
  assert(new URL(auth.publicUrl).origin === 'https://bezbrowser.bezrabotnyi.com', 'CENTRAL_ORIGIN_MISMATCH');
}
export function centralBootstrapPath(installed, config, policy) {
  if (policy.role === 'local') {
    const origin = localOrigin(config);
    assert(installed.receipt.serverUrl === origin.replace(/^http/, 'ws') + '/bridge' &&
      /^[a-f0-9]{64}$/i.test(config.deviceKey ?? ''), 'LOCAL_ENDPOINT_MISMATCH');
    assert(['auto', 'systemd', 'launchd'].includes(installed.receipt.service), 'LOCAL_MANAGED_SERVICE_REQUIRED');
    return path.join(installed.current, 'extension/bootstrap.json');
  }
  const origin = 'https://bezbrowser.bezrabotnyi.com';
  assert(config.publicUrl === origin && installed.receipt.serverUrl === 'wss://bezbrowser.bezrabotnyi.com/bridge', 'CENTRAL_BOOTSTRAP_MIGRATION_REQUIRED');
  assert(/^[a-f0-9]{64}$/i.test(config.deviceKey ?? ''), 'CENTRAL_BOOTSTRAP_MIGRATION_REQUIRED');
  if (policy.role === 'client') assert(config.serverUrl === origin + '/mcp' && installed.receipt.service === 'none', 'LOCAL_DAEMON_RETIREMENT_REQUIRED');
  return path.join(installed.current, 'extension/bootstrap.json');
}
export function validateCentralBootstrap(bootstrap, installed, config) {
  assert(bootstrap.serverUrl === installed.receipt.serverUrl && bootstrap.deviceKey === config.deviceKey, 'CENTRAL_BOOTSTRAP_MIGRATION_REQUIRED');
}
export function clientRetirementPlan(receipt, policy) {
  if (policy.role !== 'client') return { action: 'skip' };
  assert(receipt.service === 'none', 'LOCAL_DAEMON_RETIREMENT_REQUIRED');
  return { action: 'verify', retirementReceipt: policy.retirementReceipt || null };
}
export function validateRetirementPath(prefix, file) {
  assert(isInside(path.join(prefix, 'retirements'), file), 'INVALID_RETIREMENT_RECEIPT');
}
export function validateRetirementReceipt(retired, receipt, service) {
  assert(retired.format === 'bezbrowser.service-retirement.v1' && retired.prefix === receipt.prefix &&
    retired.status === 'completed' && retired.service?.label === service.label && retired.proof?.stopped === true &&
    retired.proof.disabled === true && retired.proof.definitionAbsent === true, 'LOCAL_DAEMON_RETIREMENT_REQUIRED');
}
export function validateAbsentServiceDefinition(error) {
  if (!error) fail('LOCAL_DAEMON_RETIREMENT_REQUIRED');
  if (error.code !== 'ENOENT') throw error;
}
export function retirementProbeCommands(service) {
  return service.type === 'launchd' ? [['launchctl', ['print', service.target]]]
    : [['systemctl', ['--user', 'is-active', service.label]], ['systemctl', ['--user', 'is-enabled', service.label]]];
}
export function validateRetirementProbes(service, results) {
  if (service.type === 'launchd') {
    const [result] = results;
    assert(!result.error && result.status !== 0 && /Could not find service|not found|No such process/i.test(result.stderr || ''),
      'LOCAL_DAEMON_RETIREMENT_UNCONFIRMED');
  } else {
    const [active, enabled] = results;
    assert(!active.error && [3, 4].includes(active.status) && /^(inactive|unknown)\s*$/.test(active.stdout || '') &&
      !enabled.error && enabled.status !== 0 && /^(disabled|not-found|masked)\s*$/.test(enabled.stdout || ''),
    'LOCAL_DAEMON_RETIREMENT_UNCONFIRMED');
  }
}
export function validateInstallationLink(stat, uid) {
  assert(stat.isSymbolicLink && stat.uid === uid, 'UPDATE_INSTALLATION_NOT_MANAGED');
}
export function validateInstallationTarget(prefix, current) {
  assert(isInside(path.join(prefix, 'releases'), current), 'UPDATE_INSTALLATION_NOT_MANAGED');
}
export function validateInstallationReceipt(prefix, current, receipt) {
  assert(receipt.managedBy === MANAGED_MARKER && receipt.prefix === prefix && receipt.release === current, 'UPDATE_INSTALLATION_NOT_MANAGED');
}
export function processIdentityResult(pid, stdout, error) {
  if (error) { if (error.code === 1) return null; throw error; }
  return stdout.trim() ? { pid, fingerprint: digest(stdout) } : null;
}
export function ownerIdentityPlan(owner) {
  return Number.isSafeInteger(owner?.pid) ? { action: 'observe', pid: owner.pid } : { action: 'absent' };
}
export const ownerIdentityMatches = (owner, observation) => observation?.fingerprint === owner.fingerprint;
export const journalAction = journal => !journal || journal.status === 'completed' ? 'select-release' : 'resume';
export function selectRelease(installed, journal, manifest, policy) {
  const order = compareVersions(installed.receipt.version, manifest.version);
  if (order > 0) return { action: 'return', result: { status: 'newer-installed', version: installed.receipt.version } };
  if (order === 0) {
    assert(installed.receipt.sourceSha256 === manifest.sourceDigest, 'UPDATE_VERSION_REUSED');
    if (journal?.status === 'completed' && journal.manifest.sourceDigest === manifest.sourceDigest)
      return { action: 'return', result: { status: 'current', version: manifest.version } };
  }
  return { action: 'prepare', probeCentralRuntime: policy.role === 'client' };
}
export function centralRuntimePlan(state, policy, version, phase) {
  if (runtimeServerReady(state, policy, version)) return { action: 'continue' };
  return { action: 'return', result: { status: phase === 'prepare' ? 'deferred' : 'pending',
    reason: phase === 'prepare' ? 'central-runtime-upgrade-required' : 'central-runtime-not-verified', version } };
}
export function createUpdateJournal(prefix, installed, manifest, policy, bindings) {
  const requestId = 'auto-' + digest(prefix + '\0' + manifest.sourceDigest + '\0' + JSON.stringify(bindings)).slice(0, 40);
  return { schemaVersion: 1, manifest, expectedCurrent: installed.current, role: policy.role, bindings,
    status: 'preparing', requestId, profiles: bindings.map(binding => ({ profileId: binding.profileId,
      requestId: requestId + ':' + binding.profileId, status: 'pending' })) };
}
export function validateJournalPolicy(journal, policy) {
  assert(journal.schemaVersion === 1 && journal.role === policy.role, 'UPDATE_JOURNAL_POLICY_CHANGED');
}
export function validateJournalBindings(journal, bindings) {
  assert(same(journal.bindings, bindings), 'UPDATE_PROFILE_BINDING_CHANGED');
}
export const stagingAction = journal => journal.release ? 'read-release' : 'stage';
export function browserAvailabilityPlan(state, policy, bindings) {
  return busy(state, policy, bindings) ? { action: 'return', result: { status: 'deferred', reason: 'browser-busy' } }
    : { action: 'continue' };
}
export function installationCommand(installed, policy, prefix, source) {
  return [installed.receipt.nodePath, [path.join(source, 'scripts/install.mjs'),
    '--prefix', prefix, '--config-dir', path.dirname(installed.receipt.configPath),
    '--server-url', installed.receipt.serverUrl, '--browser-label', installed.receipt.browserLabel,
    '--service', policy.role === 'client' ? 'none' : installed.receipt.service || 'auto']];
}
export function validateStageResult(staged, manifest, prefix) {
  assert(staged.sourceSha256 === manifest.sourceDigest && staged.staged === true &&
    isInside(path.join(prefix, 'releases'), staged.release), 'UPDATE_STAGE_MISMATCH');
}
export function validateStagePath(prefix, release) {
  assert(isInside(path.join(prefix, 'releases'), release), 'UPDATE_STAGE_MISMATCH');
}
export function validateStageReceipt(stagedReceipt, installed, journal, prefix, manifest, expectedExtensionId) {
  assert(stagedReceipt.managedBy === MANAGED_MARKER && stagedReceipt.prefix === prefix && stagedReceipt.release === journal.release &&
    stagedReceipt.version === manifest.version && stagedReceipt.sourceSha256 === manifest.sourceDigest &&
    stagedReceipt.extensionId === expectedExtensionId && installed.receipt.extensionId === expectedExtensionId, 'UPDATE_STAGE_MISMATCH');
}
export function validateStageDigest(actual, manifest) {
  assert(actual === manifest.sourceDigest, 'UPDATE_STAGE_MISMATCH');
}
export function activationPlan(observed, journal, manifest) {
  if (observed.current === journal.release) return { action: 'verify' };
  assert(observed.current === journal.expectedCurrent, 'UPDATE_CURRENT_CHANGED');
  return journal.status === 'activating'
    ? { action: 'return', result: { status: 'pending', reason: 'activation-outcome-unknown', version: manifest.version } }
    : { action: 'activate' };
}
export function activationCommand(installed, policy, prefix, journal) {
  return [installed.receipt.nodePath, [path.join(journal.release, 'scripts/service.mjs'), 'activate',
    '--prefix', prefix, '--release', journal.release, '--expected-current', journal.expectedCurrent,
    '--service', policy.role === 'client' ? 'none' : installed.receipt.service || 'auto']];
}
export function validateActivationResponse(activated) {
  assert(activated.activated === true, 'UPDATE_ACTIVATION_UNCONFIRMED');
}
export function validateActivationReadback(observed, journal, manifest) {
  assert(observed.current === journal.release && observed.receipt.sourceSha256 === manifest.sourceDigest, 'UPDATE_ACTIVATION_UNCONFIRMED');
}
export function advanceUpdateJournal(journal, event) {
  switch (event.type) {
    case 'source': return { ...journal, source: event.source, status: 'staging' };
    case 'staged': return { ...journal, release: event.release, status: 'staged' };
    case 'activating': return { ...journal, status: 'activating' };
    case 'verifying': return { ...journal, status: 'verifying-extensions' };
    case 'submitting': return { ...journal, profiles: journal.profiles.map(entry =>
      entry.status === 'completed' ? entry : { ...entry, status: 'submitting' }) };
    case 'completed': return { ...journal, status: 'completed', completedAt: event.completedAt };
    case 'failed': return { ...journal, lastError: updateErrorCode(event.error) };
    default: fail('INVALID_UPDATE_JOURNAL_EVENT');
  }
}
export function profileRecoveryRequests(journal) {
  return journal.profiles.flatMap((entry, index) => entry.status === 'completed' || entry.status === 'pending' ? []
    : [{ index, args: { action: 'status', profileId: entry.profileId, requestId: entry.requestId, verificationTimeoutMs: 10000 } }]);
}
export function recoverProfile(entry, status, version, binding, expectedExtensionId) {
  if (status.status === 'completed' && runtimeComplete(status.result, version, binding, expectedExtensionId))
    return { entry: { ...entry, status: 'completed', proof: compactProof(status.result.verification) }, uncertain: false };
  if (status.error?.code === 'REQUEST_NOT_FOUND' || status.status === 'awaiting_reload')
    return { entry: { ...entry, status: 'pending' }, uncertain: false };
  if (status.status === 'failed')
    return { entry: { ...entry, status: 'blocked', reason: updateErrorCode(status.error) }, uncertain: true };
  return { entry: { ...entry, status: 'unknown' }, uncertain: true };
}
export function replaceProfile(journal, index, entry) {
  return { ...journal, profiles: journal.profiles.map((value, position) => position === index ? entry : value) };
}
export function pendingUpdateResult(journal, version) {
  return { status: 'pending', version, profiles: journal.profiles.filter(entry => entry.status !== 'completed')
    .map(entry => ({ profileId: entry.profileId, status: entry.status })) };
}
export function fleetSubmissionPlan(journal, policy, expectedExtensionId) {
  if (journal.profiles.every(entry => entry.status === 'completed')) return { action: 'complete' };
  return { action: 'submit', args: { action: 'fleet_update', extensionId: expectedExtensionId,
    profileIds: policy.profileIds, source: path.join(journal.release, 'extension'), updateMode: 'files',
    autoConnect: false, requestId: journal.requestId, verificationTimeoutMs: 30000 } };
}
export function fleetProfile(entry, item, version, binding, expectedExtensionId) {
  const next = { ...entry, requestId: item?.requestId ?? item?.result?.requestId ?? entry.requestId };
  if (item?.status === 'completed' && runtimeComplete(item.result, version, binding, expectedExtensionId))
    return { ...next, status: 'completed', proof: compactProof(item.result.verification) };
  if (item?.status === 'pending' && item.attempts === 0 || item?.error?.details?.dispatched === false &&
      ['PROFILE_IN_USE', 'PROFILE_BUSY', 'NATIVE_BUSY'].includes(item.error.code))
    return { ...next, status: 'pending', reason: item?.error?.code || 'OFFLINE_PROFILE_SKIPPED' };
  return { ...next, status: item?.status === 'failed' ? 'blocked' : 'unknown',
    reason: item?.error?.code || item?.result?.verification?.reason || 'EXTENSION_NOT_VERIFIED' };
}
export function applyFleetResult(journal, fleet, version, bindings, expectedExtensionId) {
  return { ...journal, profiles: journal.profiles.map(entry => fleetProfile(entry,
    fleet.profiles?.find(value => value.profileId === entry.profileId), version,
    bindings.find(value => value.profileId === entry.profileId), expectedExtensionId)) };
}
export function completedUpdateResult(journal, manifest) {
  return { status: 'completed', version: manifest.version, sourceDigest: manifest.sourceDigest,
    profiles: journal.profiles.map(entry => entry.profileId) };
}
export const updateFailurePlan = error => error.code === 'PROFILE_OPERATION_IN_PROGRESS'
  ? { action: 'return', result: { status: 'busy' } } : { action: 'throw', error };
export function localOrigin(config) {
  assert(['127.0.0.1', '::1', 'localhost'].includes(config.host) && Number.isInteger(config.port) &&
    config.port > 0 && config.port <= 65535 && !config.autoUpdate?.authConfigPath, 'LOCAL_ENDPOINT_MISMATCH');
  const origin = `http://${config.host === '::1' ? '[::1]' : config.host}:${config.port}`;
  assert((config.publicUrl === undefined || config.publicUrl === origin) &&
    (config.serverUrl === undefined || config.serverUrl === origin + '/mcp') &&
    (config.bridgePath === undefined || config.bridgePath === '/bridge') &&
    (config.mcpPath === undefined || config.mcpPath === '/mcp'), 'LOCAL_ENDPOINT_MISMATCH');
  return origin;
}
export const authConfigurationPlan = (policy, config) => policy.role === 'local'
  ? { action: 'inline', config: { ...config, publicUrl: localOrigin(config) } } : policy.authConfigPath
  ? { action: 'read', path: policy.authConfigPath } : { action: 'inline', config };
export const ignoreMissingFile = error => error.code === 'ENOENT';
export function recoverJournalProfile(recovery, index, status, version, bindings, expectedExtensionId) {
  const entry = recovery.journal.profiles[index];
  const result = recoverProfile(entry, status, version, bindings.find(value => value.profileId === entry.profileId), expectedExtensionId);
  return { journal: replaceProfile(recovery.journal, index, result.entry), uncertain: recovery.uncertain || result.uncertain };
}
export function recoveryCompletionPlan(recovery, version) {
  return recovery.uncertain ? { action: 'return', result: pendingUpdateResult(recovery.journal, version) } : { action: 'continue' };
}
export function profileCompletionPlan(journal, version) {
  return journal.profiles.some(entry => entry.status !== 'completed')
    ? { action: 'return', result: pendingUpdateResult(journal, version) } : { action: 'complete' };
}
export function updateErrorPlan(journal, error) {
  const code = updateErrorCode(error);
  return { journal: journal ? advanceUpdateJournal(journal, { type: 'failed', error }) : journal,
    error: Object.assign(new Error(code), { code }) };
}
export function updaterCliPlan(action, args) {
  if (args.help) return { action: 'help', text: 'Usage: node scripts/auto-update.mjs check|schedule --prefix PATH' };
  assert(args.prefix, 'UPDATE_PREFIX_REQUIRED');
  assert(action === 'check' || action === 'schedule', 'INVALID_UPDATE_ACTION');
  return { action, prefix: args.prefix };
}
