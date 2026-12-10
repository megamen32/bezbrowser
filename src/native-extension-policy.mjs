import path from 'node:path';
import { createHash } from 'node:crypto';
import Ajv from 'ajv';

export const NATIVE_INPUT_LIMIT = 64 * 1024;
export const NATIVE_OUTPUT_LIMIT = 256 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code, message) => Object.assign(new Error(message), { code });
const assert = (condition, code, message) => { if (!condition) throw fail(code, message); };
const hasOnly = (value, names) => object(value) && Object.keys(value).every(key => names.includes(key));
const nonempty = value => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const hash = value => createHash('sha256').update(value).digest('hex');
const within = (root, candidate) => { const rel = path.relative(root, candidate); return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)); };
const forbiddenOutputKey = /^(?:deviceKey|token|password|authorization|cookie|secret|bootstrap|env|argv)$/i;
function safeEnvelope(value, depth = 0) {
  if (depth > 32) return false;
  if (Array.isArray(value)) return value.every(item => safeEnvelope(item, depth + 1));
  if (!object(value)) return true;
  return Object.entries(value).every(([key, child]) => !forbiddenOutputKey.test(key) && safeEnvelope(child, depth + 1));
}

// Every observation is supplied by the adapter. This module reads no host,
// filesystem, clock, environment or process state.
export function createNativeExtensionPolicy({ ownExtensionId }) {
  const text = (maxLength = 256) => ({ type: 'string', minLength: 1, maxLength, pattern: '^[^\\u0000]+$' });
  const record = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
  const proofSchema = record({
    live: { const: 'verified' }, extension: record({ id: { const: ownExtensionId } }),
    browserId: text(), runtimeCodeVersion: text(64), previousBootId: text(), bootId: text(), epoch: text(),
    chatInbox: record({ schemaVersion: { const: 1 }, queueId: { ...text(128), pattern: '^[\\w.-]+$' },
      revision: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      pending: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }),
  });
  const schema = {
    type: 'object', additionalProperties: false,
    properties: { action: { enum: ['update_files', 'confirm_update_files', 'status'] }, profileId: text(200),
      requestId: text(), source: text(4096), runtimeProof: proofSchema,
      fileScope: { type: 'array', minItems: 1, maxItems: 64, uniqueItems: true, items: text(200) } },
    required: ['action', 'profileId', 'requestId'],
    oneOf: [
      { properties: { action: { const: 'update_files' } }, required: ['source'], not: { required: ['runtimeProof'] } },
      { properties: { action: { const: 'confirm_update_files' } }, required: ['runtimeProof'], not: { anyOf: [{ required: ['source'] }, { required: ['fileScope'] }] } },
      { properties: { action: { const: 'status' } }, not: { anyOf: [{ required: ['source'] }, { required: ['runtimeProof'] }, { required: ['fileScope'] }] } },
    ],
  };
  const validArguments = new Ajv({ strict: false }).compile(schema);
  const refusal = error => {
    const known = typeof error?.code === 'string' && /^(?:NATIVE_|HOST_MISMATCH|UID_MISMATCH)/.test(error.code);
    return { ok: false, error: { code: known ? error.code : 'NATIVE_REQUEST_REFUSED',
      message: known ? error.message : 'The configured native request could not be validated.' } };
  };
  const uncertain = (action, reason) => ({ ok: false, error: {
    code: action === 'status' ? 'NATIVE_STATUS_UNAVAILABLE' : 'OUTCOME_UNKNOWN',
    message: 'No valid native receipt was received; read status for the original requestId.',
    details: { outcomeUnknown: true, actionMayHaveOccurred: action !== 'status', reason },
  } });
  return {
    schema, refusal,
    configPath(filename) {
      assert(nonempty(filename) && path.isAbsolute(filename), 'NATIVE_CONFIG_INVALID', 'The protected configuration path must be absolute.');
    },
    configuredPath(filename) {
      assert(nonempty(filename) && path.isAbsolute(filename), 'NATIVE_CONFIG_INVALID', 'Configured paths must be absolute.');
    },
    pathTrust({ resolved, stat, uid, directory = false, privateMode = false, ownerOnly = false }) {
      assert((directory ? stat.isDirectory : stat.isFile) && (stat.uid === uid || (!ownerOnly && stat.uid === 0)) &&
        (stat.mode & (privateMode ? 0o077 : 0o022)) === 0,
      'NATIVE_PATH_UNTRUSTED', 'A configured path has unsafe ownership or permissions.');
      return resolved;
    },
    configFile(stat, uid) {
      assert(stat.isFile && stat.uid === uid && (stat.mode & 0o077) === 0 && stat.size <= NATIVE_INPUT_LIMIT,
        'NATIVE_CONFIG_UNPROTECTED', 'The native configuration must be a private regular file owned by the executor user.');
    },
    configHeader(config, { hostname, uid }) {
      assert(hasOnly(config, ['version', 'expectedHost', 'expectedUid', 'extensionId', 'nodePath', 'workerPath', 'sourceRoots', 'profiles']) &&
        config.version === 1 && config.extensionId === ownExtensionId,
      'NATIVE_CONFIG_INVALID', 'Expected the own-extension native configuration version 1.');
      assert(config.expectedHost === hostname, 'HOST_MISMATCH', 'The native child is on a different physical host.');
      assert(config.expectedUid === uid, 'UID_MISMATCH', 'The native child is running as a different OS user.');
    },
    workerMetadata(workerPath) {
      assert(path.basename(workerPath) === 'extension-worker.mjs' && path.basename(path.dirname(workerPath)) === 'scripts',
        'NATIVE_CONFIG_INVALID', 'The native child requires the packaged extension worker.');
      return { workerManifestPath: path.join(path.dirname(path.dirname(workerPath)), 'extension', 'manifest.json'),
        packagePath: path.join(path.dirname(path.dirname(workerPath)), 'package.json') };
    },
    metadataSize(stat) {
      assert(stat.size <= NATIVE_INPUT_LIMIT, 'NATIVE_CONFIG_INVALID', 'The pinned worker metadata exceeds the configured bound.');
    },
    workerIdentity(extensionId) {
      assert(extensionId === ownExtensionId, 'NATIVE_CONFIG_INVALID', 'The pinned worker belongs to a different extension.');
    },
    workerVersion(workerPackage) {
      const version = /^\d+\.\d+\.\d+$/.test(workerPackage.version ?? '') ? workerPackage.version.split('.').map(Number) : [];
      assert(workerPackage.name === 'bezbrowser-server-mcp' && version.length === 3 && version.every(Number.isSafeInteger) &&
        (version[0] > 0 || version[1] > 4 || (version[1] === 4 && version[2] >= 3)),
      'NATIVE_WORKER_VERSION_REFUSED', 'The pinned native worker requires Bezbrowser 0.4.3 or later.');
    },
    sourceRootInputs(roots) {
      assert(Array.isArray(roots) && roots.length > 0 && roots.length <= 16,
        'NATIVE_CONFIG_INVALID', 'Configure explicit managed release or staging roots.');
    },
    sourceRoots(roots, home) {
      assert(!roots.some(root => root === path.parse(root).root || root === home),
        'NATIVE_CONFIG_INVALID', 'Managed source roots must be dedicated release or staging directories.');
      return roots;
    },
    profileInputs(profiles) {
      assert(Array.isArray(profiles) && profiles.length > 0 && profiles.length <= 64,
        'NATIVE_CONFIG_INVALID', 'Configure the exact physical profiles managed by this child.');
    },
    profileInput(input) {
      assert(hasOnly(input, ['id', 'browserId', 'browser', 'executable', 'userDataDir', 'directory', 'stateDir']) &&
        nonempty(input.id) && input.id.length <= 200 && nonempty(input.browserId) && input.browserId.length <= 256 &&
        (!input.browser || ['chrome', 'chromium'].includes(input.browser)) &&
        nonempty(input.directory) && path.basename(input.directory) === input.directory && !['.', '..'].includes(input.directory),
      'NATIVE_CONFIG_INVALID', 'A configured physical profile is invalid.');
    },
    profileLocation(input, { userDataDir, profilePath }) {
      assert(path.dirname(profilePath) === userDataDir && path.basename(profilePath) === input.directory,
        'NATIVE_CONFIG_INVALID', 'A configured physical profile cannot alias another directory.');
    },
    bindProfile(input, { executable, userDataDir, profilePath, stateDir }, config, previous) {
      assert(!previous.some(item => item.profile.id === input.id || item.profilePath === profilePath || item.profile.browserId === input.browserId),
        'NATIVE_CONFIG_INVALID', 'Profile IDs, browser IDs and physical profiles must be unique.');
      return { profilePath, stateDir, profile: { id: input.id, browserId: input.browserId, browser: input.browser ?? 'chrome',
        executable, userDataDir, directory: input.directory, expectedHost: config.expectedHost, expectedUid: config.expectedUid } };
    },
    configuration({ nodePath, workerPath, sourceRoots, profileBindings, expectedHost, expectedUid }) {
      const profiles = new Map(profileBindings.map(value => [value.profile.id, { stateDir: value.stateDir, profile: value.profile,
        fileScope: profileBindings.filter(item => item.profile.userDataDir === value.profile.userDataDir).map(item => item.profile.directory).sort() }]));
      return { nodePath, workerPath, sourceRoots, profiles, expectedHost, expectedUid };
    },
    sourceAbsolute(source) {
      assert(path.isAbsolute(source), 'NATIVE_SOURCE_REFUSED', 'Use an absolute unpacked source in a configured managed root.');
    },
    sourceAncestors(config, resolved) {
      const root = config.sourceRoots.find(candidate => within(candidate, resolved));
      assert(root, 'NATIVE_SOURCE_REFUSED', 'The source is outside the configured managed roots.');
      const result = [];
      for (let current = resolved; ; current = path.dirname(current)) { result.push(current); if (current === root) return result; }
    },
    sourceManifestStat(stat) {
      assert(stat.isFile && stat.size <= NATIVE_INPUT_LIMIT, 'NATIVE_SOURCE_REFUSED', 'The source needs a regular bounded manifest.');
    },
    sourceIdentity(extensionId) {
      assert(extensionId === ownExtensionId, 'NATIVE_SOURCE_REFUSED', 'The source belongs to a different extension.');
    },
    receiptPath(binding, requestId) {
      const profile = binding.profile;
      const key = hash(JSON.stringify({ hostname: profile.expectedHost, profilePath: path.join(profile.userDataDir, profile.directory),
        uid: profile.expectedUid, userDataDir: profile.userDataDir }));
      return path.join(binding.stateDir, 'profiles', key, 'operations', hash(requestId), 'receipt.json');
    },
    receiptFile(stat, uid) {
      assert(stat.isFile && stat.uid === uid && (stat.mode & 0o077) === 0 && stat.size <= NATIVE_OUTPUT_LIMIT,
        'NATIVE_RECEIPT_REFUSED', 'The original native receipt is not a private bounded regular file.');
    },
    receiptMissing(error) {
      if (!error) return false;
      if (error.code === 'ENOENT') return true;
      throw error;
    },
    receiptIdentity(journal, binding, requestId) {
      assert(journal.action === 'update_files' && journal.requestId === requestId && journal.profile?.id === binding.profile.id &&
        journal.bridgeBrowserId === binding.profile.browserId && (journal.extensionId === undefined || journal.extensionId === ownExtensionId),
      'NATIVE_RECEIPT_REFUSED', 'The original receipt does not belong to this own-extension update lane.');
    },
    validateArguments(args) {
      assert(Buffer.byteLength(JSON.stringify(args) ?? '') <= NATIVE_INPUT_LIMIT && validArguments(args),
        'NATIVE_TOOL_INVALID_REQUEST', 'Only the documented native extension arguments and actions are allowed.');
    },
    request(args, config, { hostname, uid }) {
      assert(config.expectedHost === hostname && config.expectedUid === uid,
        'NATIVE_IDENTITY_CHANGED', 'The physical host or OS user no longer matches the child configuration.');
      const binding = config.profiles.get(args.profileId);
      assert(binding, 'NATIVE_PROFILE_REFUSED', 'The requested physical profile is not configured for this child.');
      let request = { version: 1, action: args.action, requestId: args.requestId, profile: binding.profile, stateDir: binding.stateDir };
      if (args.action === 'update_files') {
        const fileScope = args.fileScope ?? [binding.profile.directory];
        assert(fileScope.includes(binding.profile.directory) && fileScope.every(directory => binding.fileScope.includes(directory)),
          'NATIVE_SCOPE_REFUSED', 'The file scope must contain the selected profile and only configured siblings.');
        request = { ...request, extensionId: ownExtensionId, source: args.source, fileScope, bridgeReload: true, browserConnected: true };
        return { request, observation: { kind: 'source', source: args.source } };
      }
      if (args.action === 'confirm_update_files') {
        assert(args.runtimeProof.browserId === binding.profile.browserId && args.runtimeProof.bootId !== args.runtimeProof.previousBootId,
          'NATIVE_PROOF_REFUSED', 'The runtime proof must bind this browser and a new worker boot.');
        request = { ...request, extensionId: ownExtensionId, runtimeProof: args.runtimeProof };
      }
      return { request, observation: { kind: 'receipt', binding, requestId: args.requestId } };
    },
    callIdentity(request) {
      return { key: JSON.stringify([request.profile.id, request.requestId, request.action]), fingerprint: hash(JSON.stringify(request)) };
    },
    activeDecision(identity, { hasPrevious = false, previousFingerprint, activeCount }) {
      if (hasPrevious) {
        assert(previousFingerprint === identity.fingerprint, 'NATIVE_IDEMPOTENCY_CONFLICT', 'An active requestId has different native arguments.');
        return { kind: 'reuse' };
      }
      assert(activeCount < 8, 'NATIVE_BUSY', 'The native child is at its bounded operation limit.');
      return { kind: 'start' };
    },
    processError(action, started) {
      return started ? uncertain(action, 'worker-process') : refusal(fail('NATIVE_EXECUTION_FAILED', 'The pinned native worker could not start.'));
    },
    collectOutput(previous, chunk) {
      const bytes = previous.bytes + chunk.length;
      if (bytes > NATIVE_OUTPUT_LIMIT) return { bytes, tooLarge: true, chunks: [] };
      return { bytes, tooLarge: previous.tooLarge, chunks: previous.tooLarge ? previous.chunks : [...previous.chunks, chunk] };
    },
    workerEnvelope({ action, code, tooLarge, stdout }) {
      if (code !== 0 || tooLarge) return uncertain(action, tooLarge ? 'receipt-too-large' : 'worker-exited');
      try {
        const value = JSON.parse(stdout);
        const valid = value?.ok === true ? hasOnly(value, ['ok', 'result']) && object(value.result) :
          value?.ok === false && hasOnly(value, ['ok', 'error']) && object(value.error) &&
          typeof value.error.code === 'string' && typeof value.error.message === 'string' && value.error.code !== 'NATIVE_WORKER_FAILED';
        return valid && safeEnvelope(value) ? value : uncertain(action, 'invalid-receipt');
      } catch { return uncertain(action, 'invalid-receipt'); }
    },
  };
}
