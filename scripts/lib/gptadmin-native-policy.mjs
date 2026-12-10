import path from 'node:path';
import { createHash } from 'node:crypto';

export const GPTADMIN_NATIVE_MAX_REQUEST = 1024 * 1024;
export const GPTADMIN_NATIVE_MAX_REPLY = 256 * 1024;
const digest = value => createHash('sha256').update(value).digest('hex');

// Admission and durable state transitions depend only on supplied observations.
export function createGptadminNativePolicy({ ownExtensionId }) {
  const OWN_ID = ownExtensionId, MAX_REQUEST = GPTADMIN_NATIVE_MAX_REQUEST, MAX_REPLY = GPTADMIN_NATIVE_MAX_REPLY;
  const actions = new Set(['update_files', 'confirm_update_files', 'status']);
  const unknownCodes = new Set(['OUTCOME_UNKNOWN', 'OPERATION_OUTCOME_UNKNOWN', 'OPERATION_IN_PROGRESS', 'PROFILE_OPERATION_UNKNOWN', 'PROFILE_OPERATION_IN_PROGRESS']);
  const publicCodes = new Set(['INVALID_REQUEST', 'NATIVE_EXECUTOR_CONFIG_INVALID', 'NATIVE_EXECUTOR_BINDING_MISMATCH',
    'IDEMPOTENCY_CONFLICT', 'HOST_MISMATCH', 'UID_MISMATCH', 'REQUEST_NOT_FOUND', 'RUNTIME_PROOF_REQUIRED', 'NATIVE_SOURCE_REFUSED', 'NATIVE_OPERATION_FAILED']);
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const text = (value, limit = 256) => typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\0\r\n]/.test(value);
  const absolute = value => text(value, 4096) && path.isAbsolute(value) && path.normalize(value) === value;
  const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value);
  const stable = value => JSON.stringify(sort(value));
  function sort(value) {
    if (Array.isArray(value)) return value.map(sort);
    return object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value;
  }
  function assert(condition, code = 'INVALID_REQUEST', unknown = false) {
    if (!condition) throw Object.assign(new Error(code), { code, unknown });
  }
  function failure(code = 'OUTCOME_UNKNOWN', unknown = true) {
    return { ok: false, error: { code: unknown ? 'OUTCOME_UNKNOWN' : publicCodes.has(code) ? code : 'NATIVE_OPERATION_FAILED',
      message: unknown ? 'The original native operation has no confirmed result. Read its status; it was not repeated.' : 'The native executor rejected the request.',
      details: { outcomeUnknown: unknown, actionMayHaveOccurred: unknown } } };
  }
  function nativeFailure(error) {
    return failure(error?.code, Boolean(error?.details?.outcomeUnknown || unknownCodes.has(error?.code)));
  }
  function validateConfig(config) {
    assert(object(config) && config.schemaVersion === 1 && absolute(config.authFile) && absolute(config.journalDir), 'NATIVE_EXECUTOR_CONFIG_INVALID');
    const endpoint = new URL(config.endpoint);
    assert(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash,
      'NATIVE_EXECUTOR_CONFIG_INVALID');
    assert(text(config.target) && /^[A-Za-z0-9_.:-]+$/.test(config.target) && !config.target.startsWith('shell:'), 'NATIVE_EXECUTOR_CONFIG_INVALID');
    assert(Array.isArray(config.profiles) && config.profiles.length > 0 && config.profiles.length <= 1000, 'NATIVE_EXECUTOR_CONFIG_INVALID');
    const ids = new Set();
    for (const binding of config.profiles) {
      const p = binding?.profile;
      assert(object(p) && identifier(p.id) && !ids.has(p.id) && text(p.expectedHost) && Number.isSafeInteger(p.expectedUid) && p.expectedUid >= 0 &&
        absolute(p.userDataDir) && text(p.directory) && !/[\\/]/.test(p.directory) && !['.', '..'].includes(p.directory) &&
        identifier(p.browserId) && absolute(binding.stateDir), 'NATIVE_EXECUTOR_CONFIG_INVALID');
      ids.add(p.id);
    }
    const timeoutMs = config.timeoutMs ?? 60000;
    assert(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 120000, 'NATIVE_EXECUTOR_CONFIG_INVALID');
    return { ...config, endpoint: endpoint.href, timeoutMs };
  }
  function inbox(value) {
    return object(value) && value.schemaVersion === 1 && /^[\w.-]{1,128}$/.test(value.queueId ?? '') &&
      Number.isSafeInteger(value.revision) && value.revision >= 0 && Number.isSafeInteger(value.pending) && value.pending >= 0;
  }
  function projectProof(value, profile) {
    assert(value?.live === 'verified' && value.extension?.id === OWN_ID && value.browserId === profile.browserId &&
      text(value.runtimeCodeVersion, 64) && text(value.previousBootId) && text(value.bootId) && value.bootId !== value.previousBootId &&
      text(value.epoch) && inbox(value.chatInbox));
    assert((value.nativeReceipt === undefined || value.nativeReceipt === true) &&
      (value.extension.enabled === undefined || value.extension.enabled === true) &&
      (value.extension.version === undefined || value.extension.version === value.runtimeCodeVersion));
    return { live: 'verified', extension: { id: OWN_ID }, browserId: profile.browserId, runtimeCodeVersion: value.runtimeCodeVersion,
      previousBootId: value.previousBootId, bootId: value.bootId, epoch: value.epoch,
      chatInbox: { schemaVersion: 1, queueId: value.chatInbox.queueId, revision: value.chatInbox.revision, pending: value.chatInbox.pending } };
  }
  function mapRequest(request, config) {
    assert(object(request) && request.version === 1 && actions.has(request.action) && identifier(request.requestId));
    const binding = config.profiles.find(value => value.profile.id === request.profile?.id);
    assert(binding && stable(binding.profile) === stable(request.profile) && binding.stateDir === request.stateDir, 'NATIVE_EXECUTOR_BINDING_MISMATCH');
    const allowed = ['version', 'action', 'requestId', 'profile', 'stateDir', ...(request.action === 'update_files'
      ? ['source', 'extensionId', 'fileScope', 'bridgeReload', 'browserConnected', 'updateMode']
      : request.action === 'confirm_update_files' ? ['extensionId', 'runtimeProof'] : ['recoverStale'])];
    assert(Object.keys(request).every(key => allowed.includes(key)));
    const wire = { action: request.action, profileId: binding.profile.id, requestId: request.requestId };
    if (request.action !== 'status') assert(request.extensionId === OWN_ID);
    if (request.action === 'update_files') {
      assert(absolute(request.source) && request.bridgeReload === true && request.browserConnected === true &&
        (request.updateMode === undefined || request.updateMode === 'files'));
      const scope = request.fileScope ?? [binding.profile.directory];
      const allowedScope = config.profiles.filter(value => value.profile.userDataDir === binding.profile.userDataDir &&
        value.profile.expectedHost === binding.profile.expectedHost && value.profile.expectedUid === binding.profile.expectedUid).map(value => value.profile.directory);
      assert(Array.isArray(scope) && scope.length > 0 && scope.length <= 1000 && scope.includes(binding.profile.directory) &&
        new Set(scope).size === scope.length && scope.every(value => allowedScope.includes(value)));
      Object.assign(wire, { source: request.source, fileScope: [...scope].sort() });
    } else if (request.action === 'confirm_update_files') wire.runtimeProof = projectProof(request.runtimeProof, binding.profile);
    else assert(request.recoverStale !== true);
    return { binding, wire };
  }
  function matchingProfile(value, expected) {
    return object(value) && value.id === expected.id && value.hostname === expected.expectedHost && value.uid === expected.expectedUid &&
      value.browserId === expected.browserId && value.userDataDir === expected.userDataDir && value.directory === expected.directory;
  }
  function finalReceipt(value, proof) {
    const evidence = value?.reloadEvidence;
    if (value?.requiresBridgeReload !== false || evidence?.method !== 'own-extension-runtime-proof' || evidence.runtimeCodeVersion !== value.version ||
      !text(evidence.previousBootId) || !text(evidence.bootId) || evidence.previousBootId === evidence.bootId || !text(evidence.epoch) || !inbox(evidence.chatInbox)) return false;
    return !proof || ['runtimeCodeVersion', 'previousBootId', 'bootId', 'epoch'].every(key => evidence[key] === proof[key]) &&
      evidence.chatInbox.queueId === proof.chatInbox.queueId;
  }
  function receipt(value, request, binding) {
    return object(value) && value.action === 'update_files' && value.requestId === request.requestId && value.extensionId === OWN_ID &&
      matchingProfile(value.profile, binding.profile) && value.reloadScope === 'extension' && text(value.version, 64) &&
      /^[0-9a-f]{64}$/.test(value.afterFingerprint ?? '') && (value.requiresBridgeReload === true || finalReceipt(value));
  }
  function unwrapHub(result) {
    const hub = result?.structuredContent;
    assert(object(hub) && hub.status === 'completed' && Object.hasOwn(hub, 'result'), 'OUTCOME_UNKNOWN', true);
    const child = hub.result;
    // These are the two documented facade boundaries, not a recursive text search.
    const value = typeof child?.ok === 'boolean' ? child : child?.structuredContent;
    assert(object(value) && typeof value.ok === 'boolean' && (value.ok ? object(value.result) : object(value.error)), 'OUTCOME_UNKNOWN', true);
    assert(!(result.isError === true && value.ok) && !(child?.isError === true && value.ok), 'OUTCOME_UNKNOWN', true);
    return value;
  }

  function validateResponse(raw, payload, { request, binding, token, endpoint }) {
    const native = unwrapHub(raw);
    if (!native.ok) return nativeFailure(native.error);
    const serialized = JSON.stringify(native);
    assert(Buffer.byteLength(serialized) <= MAX_REPLY && !serialized.includes(token) && !serialized.includes(endpoint), 'OUTCOME_UNKNOWN', true);
    const value = native.result;
    if (payload.action === 'status') {
      assert(matchingProfile(value.profile, binding.profile) && value.requestId === request.requestId &&
        ['unknown', 'running', 'awaiting_reload', 'completed', 'failed'].includes(value.status), 'OUTCOME_UNKNOWN', true);
      if (['completed', 'awaiting_reload'].includes(value.status)) assert(receipt(value.result, request, binding) &&
        (value.status !== 'completed' || finalReceipt(value.result)), 'OUTCOME_UNKNOWN', true);
      return value.error ? { ...native, result: { ...value, error: nativeFailure(value.error).error } } : native;
    }
    assert(receipt(value, request, binding) && (payload.action !== 'confirm_update_files' || finalReceipt(value, payload.runtimeProof)), 'OUTCOME_UNKNOWN', true);
    return native;
  }
  function plan({ request, wire, binding, bindingHash, journal: previous }) {
    let journal;
    if (previous) {
      assert(previous.format === 'bezbrowser.gptadmin-native.v1' && previous.bindingHash === bindingHash && previous.requestId === request.requestId &&
        previous.profileId === binding.profile.id && object(previous.stages), 'IDEMPOTENCY_CONFLICT', true);
      journal = structuredClone(previous);
    } else journal = { format: 'bezbrowser.gptadmin-native.v1', bindingHash, requestId: request.requestId,
      profileId: binding.profile.id, recoveryOnly: request.action === 'status', stages: {} };
    if (wire.action === 'status') return { kind: 'reconcile', journal, reserve: true, persist: true };
    const stage = journal.stages[wire.action], requestHash = digest(stable(wire));
    if (stage) {
      // Later inbox observations may differ after an already accepted confirmation.
      if (wire.action !== 'confirm_update_files') assert(stage.requestHash === requestHash, 'IDEMPOTENCY_CONFLICT', true);
      return stage.phase === 'completed' ? { kind: 'return', journal, response: stage.response } : { kind: 'reconcile', journal };
    }
    if (journal.recoveryOnly) return { kind: 'reconcile', journal };
    journal.stages[wire.action] = { requestHash, phase: 'dispatching', ...(wire.runtimeProof ? { proof: wire.runtimeProof } : {}) };
    return { kind: 'dispatch', journal, reserve: true, persist: true };
  }
  function reconcile(previous, action, status) {
    const journal = structuredClone(previous), value = status.ok ? status.result : null;
    if (value && ['completed', 'awaiting_reload'].includes(value.status)) {
      const confirmed = value.status === 'completed' && finalReceipt(value.result, journal.stages.confirm_update_files?.proof);
      if (value.status === 'completed' && journal.stages.confirm_update_files && !confirmed)
        return { journal, persist: false, response: failure() };
      if (journal.stages.update_files) Object.assign(journal.stages.update_files, { phase: 'completed', response: { ok: true, result: value.result } });
      if (confirmed && journal.stages.confirm_update_files) Object.assign(journal.stages.confirm_update_files, { phase: 'completed', response: { ok: true, result: value.result } });
      return { journal, persist: true, response: action === 'status' ? status : action === 'update_files' || confirmed ? { ok: true, result: value.result } : failure() };
    }
    if (value?.status === 'failed' && !value.error?.details?.outcomeUnknown) {
      const response = nativeFailure(value.error);
      for (const stage of Object.values(journal.stages)) if (stage.phase !== 'completed') Object.assign(stage, { phase: 'completed', response });
      return { journal, persist: true, response: action === 'status' ? status : response };
    }
    return { journal, persist: false, response: action === 'status' ? status : failure() };
  }
  function applyResponse(previous, action, response) {
    const journal = structuredClone(previous);
    if (action === 'confirm_update_files' && response.ok && journal.stages.update_files)
      Object.assign(journal.stages.update_files, { phase: 'completed', response });
    Object.assign(journal.stages[action], response.ok || !response.error.details.outcomeUnknown
      ? { phase: 'completed', response } : { phase: 'unknown' });
    return { journal, response };
  }
  return {
    validateConfig, mapRequest, failure, validateResponse, plan, reconcile, applyResponse,
    assertAbsolute(filename) { assert(absolute(filename), 'NATIVE_EXECUTOR_CONFIG_INVALID'); },
    privateStat(stat, uid, limit) {
      assert(stat.isFile && !stat.isSymbolicLink && stat.uid === uid && !(stat.mode & 0o077) && stat.size <= limit,
        'NATIVE_EXECUTOR_CONFIG_INVALID');
    },
    privateRealpath(filename, resolved) { assert(resolved === filename, 'NATIVE_EXECUTOR_CONFIG_INVALID'); },
    token(input) {
      const token = input.trim();
      assert(token.length >= 16 && /^[\x21-\x7e]+$/.test(token), 'NATIVE_EXECUTOR_CONFIG_INVALID');
      return token;
    },
    parseInput(input) {
      assert(typeof input === 'string' && Buffer.byteLength(input) <= MAX_REQUEST);
      return JSON.parse(input);
    },
    inputSize(size) { assert(size <= MAX_REQUEST); },
    processIdentity(pid, { stdout, error }) {
      if (error) { if (error.code === 1) return null; throw error; }
      return stdout.trim() ? { pid, fingerprint: digest(stdout) } : null;
    },
    ownerPid(owner) { return Number.isSafeInteger(owner?.pid) ? owner.pid : null; },
    ownerMatches(owner, observed) { return Number.isSafeInteger(owner?.pid) && observed?.fingerprint === owner.fingerprint; },
    ignoreDirectorySyncError(error) { return ['EINVAL', 'ENOTSUP'].includes(error.code); },
    parseJournal({ text, error }) {
      if (error) { if (error.code === 'ENOENT') return undefined; throw error; }
      return JSON.parse(text);
    },
    journalLocation(config, binding, request) {
      const key = digest(binding.profile.id + '\0' + request.requestId);
      return { key, filename: path.join(config.journalDir, key + '.json'),
        bindingHash: digest(stable({ endpoint: config.endpoint, authFile: config.authFile, target: config.target, tool: 'native_extension', binding })) };
    },
    markUnknown(previous, action) {
      const journal = structuredClone(previous); journal.stages[action].phase = 'unknown'; return journal;
    },
    errorResponse(error, dispatchReserved = false) {
      return failure(error?.code, Boolean(dispatchReserved || error?.unknown || unknownCodes.has(error?.code) || !publicCodes.has(error?.code)));
    },
    cliConfigPath(argv) { assert(argv.length === 4 && argv[2] === '--config', 'NATIVE_EXECUTOR_CONFIG_INVALID'); return argv[3]; },
    cliFailure(error) { return failure(error?.code, Boolean(error?.unknown)); },
  };
}
