import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserError, fail } from './leases.mjs';
import { extensionIdFromKey, parseExtensionSource } from './extension-sources.mjs';
import { profileReceipt, resolveProfileTargets } from './extension-fast.mjs';
import { reloadOwnExtension, cleanupReloadTab } from './self-reload.mjs';
import manifest from '../extension/manifest.json' with { type: 'json' };

const bridgeExtensionId = extensionIdFromKey(manifest.key);
function validFileReceipt(native, expectedId) {
  return native?.action === 'update_files' && /^[a-p]{32}$/.test(native.extensionId) &&
    (!expectedId || native.extensionId === expectedId) && native.reloadScope === 'extension' &&
    native.reloadEvidence && /^[0-9a-f]{64}$/.test(native.afterFingerprint ?? '');
}
function stagedFileReceipt(native, expectedId = bridgeExtensionId) {
  return native?.action === 'update_files' && native.extensionId === bridgeExtensionId &&
    native.extensionId === expectedId && native.reloadScope === 'extension' &&
    native.requiresBridgeReload === true && /^[0-9a-f]{64}$/.test(native.afterFingerprint ?? '');
}
const ownUpdate = native => native?.extensionId === bridgeExtensionId && ['update_files', 'update', 'reload'].includes(native.action);
const canResumeReload = result => ownUpdate(result?.native) && (!result.runtimeReload || ['opening', 'created'].includes(result.runtimeReload.phase));
function fileUpdateRequested(args) {
  if (args.updateMode !== undefined && !['files', 'restart'].includes(args.updateMode))
    fail('INVALID_UPDATE_MODE', 'Choose updateMode files or restart.', { dispatched: false });
  if (args.updateMode === 'restart') return false;
  const local = args.source !== undefined && parseExtensionSource(args.source).kind === 'path';
  if (args.updateMode === 'files' && !local)
    fail('LOCAL_SOURCE_REQUIRED', 'A file update requires an unpacked directory, local ZIP or local CRX on the browser host.', { dispatched: false });
  return local;
}

const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const digest = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(stable(value))).digest('hex');
const validString = value => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const namespace = (principal, requestId) => digest(principal + '\0' + requestId);
const MAX_OUTPUT = 8 * 1024 * 1024;
const outcomeUnknown = error => Boolean(error?.details?.outcomeUnknown
  || ['OUTCOME_UNKNOWN', 'OPERATION_OUTCOME_UNKNOWN', 'OPERATION_IN_PROGRESS'].includes(error?.code));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const workerError = error => {
  const wrapped = new BrowserError(error?.code || 'NATIVE_EXECUTOR_ERROR',
    error?.message || 'Native operation failed.', { ...(error?.details ?? {}) });
  if (outcomeUnknown(wrapped)) wrapped.details.outcomeUnknown = true;
  return wrapped;
};

/** Executor definitions are owner configuration, never shell text supplied by a tool call. */
export function normalizeExtensionProfiles(input = []) {
  if (!Array.isArray(input)) throw new TypeError('extensionProfiles must be an array');
  const ids = new Set(); const browserIds = new Set();
  return input.map(item => {
    if (!item || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(item.id || '') || ids.has(item.id))
      throw new TypeError('Native profile IDs must be unique nonempty identifiers');
    ids.add(item.id);
    if (item.nativeId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(item.nativeId))
      throw new TypeError('nativeId must be a nonempty native profile identifier');
    if (item.browserId !== undefined) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(item.browserId) || browserIds.has(item.browserId))
        throw new TypeError('A browserId may bind to exactly one native profile');
      browserIds.add(item.browserId);
    }
    if (!validString(item.expectedHost) || !Number.isSafeInteger(item.expectedUid) || item.expectedUid < 0)
      throw new TypeError('Native profiles require a verified expectedHost and expectedUid');
    if (!validString(item.userDataDir) || !isAbsolute(item.userDataDir))
      throw new TypeError('Native profiles require an absolute userDataDir on the browser host');
    if (!validString(item.directory) || item.directory === '.' || item.directory === '..' || /[\\/]/.test(item.directory))
      throw new TypeError('Native profile directory must be one direct child name');
    const executor = item.executor;
    if (!executor || !validString(executor.command) || !isAbsolute(executor.command)
      || !Array.isArray(executor.args) || executor.args.some(arg => typeof arg !== 'string' || arg.includes('\0')))
      throw new TypeError('A native executor requires an absolute command and literal args');
    if (executor.env !== undefined && (!executor.env || typeof executor.env !== 'object' || Array.isArray(executor.env)
      || Object.entries(executor.env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0'))))
      throw new TypeError('Executor env must contain string environment entries');
    if (executor.timeoutMs !== undefined && (!Number.isSafeInteger(executor.timeoutMs) || executor.timeoutMs < 1000))
      throw new TypeError('Executor timeoutMs must be an integer of at least 1000');
    if (item.stateDir !== undefined && (!validString(item.stateDir) || !isAbsolute(item.stateDir)))
      throw new TypeError('Native stateDir must be an absolute path on the browser host');
    return structuredClone(item);
  });
}

/** One JSON request over stdin. Aborting an HTTP client cannot kill an accepted profile mutation. */
export function runExtensionWorker(profile, request, { signal, mutation = false, timeoutMs, onSpawn, onTerminal } = {}) {
  if (signal?.aborted) return Promise.reject(new BrowserError('ABORTED', 'Cancelled before native dispatch.', { dispatched: false }));
  const executor = profile.executor;
  const deadline = timeoutMs ?? executor.timeoutMs ?? (mutation ? 15 * 60 * 1000 : 60000);
  if (!Number.isSafeInteger(deadline) || deadline < 1) return Promise.reject(new BrowserError('INVALID_TIMEOUT', 'timeoutMs must be a positive integer.', { dispatched: false }));
  return new Promise((resolve, reject) => {
    let child, timer, settled = false, dispatched = false, stdout = '', stderr = '', outputBytes = 0;
    const finish = (error, result) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(result);
    };
    const terminal = receipt => {
      // A receipt can arrive after the caller's deadline. It has a separate
      // lifetime from the caller promise and must still reach its profile gate.
      try { onTerminal?.(receipt); } catch {}
    };
    const unknown = message => new BrowserError('OUTCOME_UNKNOWN', message,
      { outcomeUnknown: true, actionMayHaveOccurred: dispatched, nativeRequestId: request.requestId });
    const abort = () => {
      if (mutation && dispatched) return;
      child?.kill('SIGTERM');
      finish(new BrowserError('ABORTED', 'Cancelled before a profile mutation was dispatched.', { dispatched: false }));
    };
    try {
      child = spawn(executor.command, executor.args, {
        stdio: ['pipe', 'pipe', 'pipe'], shell: false,
        env: { ...process.env, ...(executor.env ?? {}) },
      });
    } catch (error) {
      finish(new BrowserError('EXECUTOR_UNAVAILABLE', error.message, { dispatched: false })); return;
    }
    child.once('spawn', () => {
      if (settled) return;
      if (signal?.aborted) { abort(); return; }
      dispatched = true;
      child.stdin.end(JSON.stringify(request));
      onSpawn?.(child);
    });
    child.once('error', error => finish(mutation && dispatched ? unknown('Native executor failed after dispatch.')
      : new BrowserError('EXECUTOR_UNAVAILABLE', error.message, { dispatched: false })));
    child.stdin.on('error', error => finish(mutation && dispatched
      ? unknown('Native request delivery was interrupted. Read the operation status before retrying.')
      : new BrowserError('EXECUTOR_UNAVAILABLE', error.message, { dispatched: false })));
    child.stdout.on('data', chunk => {
      outputBytes += chunk.length;
      if (outputBytes <= MAX_OUTPUT) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-16384); });
    child.once('close', (code, signalName) => {
      if (outputBytes > MAX_OUTPUT) {
        finish(mutation ? unknown('Native response exceeded the output budget; read its durable operation status.')
          : new BrowserError('EXECUTOR_OUTPUT_LIMIT', 'Native response exceeded the output budget.')); return;
      }
      let body;
      try { body = JSON.parse(stdout.trim()); }
      catch {
        const diagnostic = stderr.replace(/(Bearer\s+|(?:token|password|secret|deviceKey)\s*[=:]\s*)[^\s"']+/gi, '$1[redacted]').slice(-2000);
        finish(mutation && dispatched ? unknown('Native executor exited without a complete receipt. Read operation status before retrying.')
          : new BrowserError('EXECUTOR_RESPONSE_INVALID', 'Native executor did not return JSON.', { exitCode: code, signal: signalName, diagnostic })); return;
      }
      if (body?.ok === false && body.error) {
        const details = { ...(body.error.details ?? {}) };
        if (['OPERATION_OUTCOME_UNKNOWN', 'OPERATION_IN_PROGRESS', 'OUTCOME_UNKNOWN'].includes(body.error.code)) {
          details.outcomeUnknown = true;
          details.actionMayHaveOccurred ??= dispatched;
        }
        const error = workerError({ ...body.error, details });
        if (!outcomeUnknown(error)) terminal({ error });
        finish(error); return;
      }
      if (body?.ok !== true || !Object.hasOwn(body, 'result') || code !== 0) {
        finish(mutation && dispatched ? unknown('Native executor returned an incomplete result.')
          : new BrowserError('EXECUTOR_RESPONSE_INVALID', 'Expected a successful native receipt.', { exitCode: code })); return;
      }
      terminal({ result: body.result });
      finish(undefined, body.result);
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    timer = setTimeout(() => {
      if (!mutation || !dispatched) child.kill('SIGTERM');
      // An accepted mutation may finish after the transport deadline. Its worker
      // journal is authoritative; do not kill it or dispatch it again.
      finish(mutation && dispatched ? unknown('Native execution exceeded the waiting deadline. Inspect the same operation.')
        : new BrowserError('EXECUTOR_TIMEOUT', 'Native execution did not finish before its deadline.', { dispatched: false }));
    }, deadline);
    timer.unref?.();
  });
}

export function createExtensionManager({ profiles = [], store, bridge, profileOperation, runWorker = runExtensionWorker }) {
  const configured = normalizeExtensionProfiles(profiles);
  const byId = new Map(configured.map(profile => [profile.id, profile]));
  const flights = new Map();
  const holds = new Map();
  const statusReads = new Map();
  const selfFinalizations = new Map();
  const recoveryAbort = new AbortController();
  let closing = false;
  const nativeProfile = profile => {
    const { executor, stateDir, nativeId, ...native } = profile;
    return { ...native, id: nativeId ?? native.id };
  };
  const groupKey = profile => digest({ host: profile.expectedHost, uid: profile.expectedUid, userDataDir: profile.userDataDir });
  function selectMany(args) {
    const selector = args.profile !== undefined ? args.profile :
      args.profileIds !== undefined ? args.profileIds :
        args.profileId !== undefined ? [args.profileId] :
          args.browserId !== undefined ? [args.browserId] : undefined;
    if (selector !== undefined) {
      let selected;
      try { selected = resolveProfileTargets(configured, selector); }
      catch (error) {
        fail('NATIVE_PROFILE_REQUIRED', error.message, { profileIds: configured.map(item => item.id), dispatched: false });
      }
      if (args.profileId !== undefined && selected.length === 1 && selected[0].id !== args.profileId)
        fail('PROFILE_IDENTITY_MISMATCH', 'profileId and profile identify different profiles.', { dispatched: false });
      if (args.browserId !== undefined && selected.length === 1 && selected[0].browserId !== args.browserId)
        fail('PROFILE_IDENTITY_MISMATCH', 'browserId and profile identify different profiles.', { dispatched: false });
      if (!selected.length) fail('NATIVE_PROFILE_REQUIRED', 'Choose a configured native profile.', { profileIds: configured.map(item => item.id), dispatched: false });
      return selected;
    }
    if (configured.length === 1) return configured;
    fail(configured.length ? 'NATIVE_PROFILE_REQUIRED' : 'NATIVE_EXECUTOR_UNAVAILABLE',
      configured.length ? 'Choose a configured profile by profile, profileId, or browserId.' : 'This MCP has no native executor configured. Direct browser and installed-extension commands remain available.',
      { profileIds: configured.map(item => item.id), dispatched: false });
  }
  function select(args) {
    const selected = selectMany(args);
    if (selected.length !== 1) fail('NATIVE_PROFILE_REQUIRED', 'This operation requires one profile. Use one profile selector or a supported multi-profile action.',
      { profileIds: selected.map(item => item.id), dispatched: false });
    return selected[0];
  }
  function affected(profile, directories) {
    const group = groupKey(profile);
    return configured.filter(item => groupKey(item) === group && item.browserId && (!directories || directories.includes(item.directory))).map(item => item.browserId);
  }
  function connected(browserId) {
    if (!browserId) return undefined;
    try { return bridge.resolve(browserId); } catch { return undefined; }
  }
  function descriptors() {
    const mapped = new Set(configured.map(item => item.browserId).filter(Boolean));
    return {
      profiles: configured.map(profile => ({
        profileId: profile.id, ...(profile.browserId ? { browserId: profile.browserId } : {}),
        ...(profile.nativeId ? { nativeId: profile.nativeId } : {}),
        host: profile.expectedHost, uid: profile.expectedUid, browser: profile.browser ?? 'chrome',
        userDataDir: profile.userDataDir, directory: profile.directory,
        nativeExecutorConfigured: true, browserConnected: Boolean(connected(profile.browserId)),
        restartScope: 'browser', fileUpdateScope: 'extension', lifecycle: profile.lifecycle?.mode ?? 'ordinary',
      })),
      browsersWithoutNativeExecutor: bridge.list().filter(browser => !mapped.has(browser.browserId)).map(browser => ({
        browserId: browser.browserId, browserLabel: browser.browserLabel, nativeExecutorConfigured: false,
      })),
      localServerRequired: false,
    };
  }
  const requestFor = (profile, action, requestId, extras = {}) => ({
    version: 1, action, requestId, profile: nativeProfile(profile),
    ...(profile.stateDir ? { stateDir: profile.stateDir } : {}), ...extras,
  });
  function priorError(prior) {
    throw new BrowserError(prior.error?.code || 'OUTCOME_UNKNOWN', prior.error?.message || 'The operation has no confirmed result.',
      { ...(prior.error?.details ?? {}), commandId: prior.commandId, status: prior.status });
  }
  const operationKey = (principal, requestId) => principal + '\0' + requestId;
  function releaseHold(prior) {
    const key = operationKey(prior.principal, prior.requestId);
    const hold = holds.get(key);
    if (!hold || hold.commandId !== prior.commandId) return;
    holds.delete(key);
    hold.resolve();
  }
  function terminalStatus(profile, prior, requestId) {
    if (!prior || !['completed', 'failed'].includes(prior.status) || outcomeUnknown(prior.error)) return;
    releaseHold(prior);
    return { profileId: profile.id, commandId: prior.commandId, requestId, status: prior.status,
      ...(prior.status === 'completed' ? { result: prior.result } : { error: prior.error }) };
  }
  function compactStoredResult(profile, result, createdAt) {
    if (result && result.profile && Object.hasOwn(result, 'ms') && !result.native) {
      return profileReceipt(profile, result, Date.now() - result.ms);
    }
    return profileReceipt(profile, result, createdAt ?? Date.now());
  }
  async function refreshFileResult(profile, prior, waitMs) {
    const result = prior.result;
    const own = result?.native?.extensionId === bridgeExtensionId;
    if ((!own && result?.native?.action !== 'update_files') ||
        (!['pending', 'not_rechecked'].includes(result.verification?.live) &&
          !(own && result.verification?.runtimeCodeVersion !== result.native.version)) ||
        !connected(profile.browserId)) return result;
    const previousBootId = result.verification.previousBootId ?? (prior.connectionEpoch?.startsWith('native:') ? prior.connectionEpoch.slice(7) : undefined);
    const verification = await verifyLive(profile, result.native, waitMs, previousBootId);
    if (verification.live === 'verified') {
      store.commandVerifyNative(prior.commandId, prior.principal, { ...result, verification });
    }
    return { ...result, verification };
  }
  async function reconcileReceipt(profile, prior, receipt) {
    if (closing) return;
    const current = store.commandFind(prior.requestId, prior.principal);
    const existing = terminalStatus(profile, current, prior.requestId);
    if (existing) return existing;
    if (!current || current.commandId !== prior.commandId) return;
    if (!receipt.error && prior.operation === 'extensions.native.update_files' && !validFileReceipt(receipt.result) && !stagedFileReceipt(receipt.result))
      return { profileId: profile.id, requestId: prior.requestId, commandId: prior.commandId, status: 'unknown' };
    if (receipt.error) {
      store.commandReconcile(prior.commandId, prior.principal, undefined, workerError(receipt.error));
    } else {
      let reconciled = { ...current.result, profileId: profile.id, ...(profile.browserId ? { browserId: profile.browserId } : {}),
        commandId: prior.commandId, requestId: prior.requestId, native: receipt.result,
        verification: await verifyLive(profile, receipt.result, 1,
          prior.connectionEpoch?.startsWith('native:') ? prior.connectionEpoch.slice(7) : undefined), recovered: true };
      if (stagedFileReceipt(receipt.result) || reconciled.runtimeReload) {
        const progressed = await finishOwnResult(profile, current, reconciled, { waitMs: 1 });
        if (!progressed) return { profileId: profile.id, requestId: prior.requestId, commandId: prior.commandId,
          status: canResumeReload(reconciled) ? 'awaiting_reload' : 'unknown', result: reconciled };
        reconciled = progressed;
      }
      store.commandReconcile(prior.commandId, prior.principal, reconciled);
    }
    return terminalStatus(profile, store.commandFind(prior.requestId, prior.principal), prior.requestId);
  }
  function retainHold(profile, prior) {
    const key = operationKey(prior.principal, prior.requestId);
    let hold = holds.get(key);
    if (hold) return hold;
    hold = { ...deferred(), commandId: prior.commandId };
    holds.set(key, hold);
    // Recovery never enters profileOperation: it must be able to release the
    // very gate being held. A missing/uncertain receipt is never an unlock.
    void (async () => {
      let waitMs = 1000;
      while (!closing && holds.get(key) === hold) {
        await delay(waitMs, undefined, { signal: recoveryAbort.signal, ref: false });
        if (closing || holds.get(key) !== hold) return;
        try { await nativeStatus(profile, prior.requestId, prior.principal, { timeoutMs: 5000 }); } catch {}
        waitMs = Math.min(waitMs * 2, 10000);
      }
    })().catch(() => {});
    return hold;
  }
  async function nativeStatus(profile, requestId, principal, context = {}) {
    if (closing) fail('SERVER_CLOSING', 'The server is closing.', { dispatched: false });
    const prior = store.commandFind(requestId, principal);
    if (prior && (!prior.operation.startsWith('extensions.native.') || prior.browserId !== (profile.browserId ?? 'profile:' + profile.id)))
      fail('IDEMPOTENCY_CONFLICT', 'This requestId belongs to a different operation.', { commandId: prior.commandId });
    const existing = terminalStatus(profile, prior, requestId);
    if (existing) {
      if (existing.status === 'completed') existing.result = await refreshFileResult(profile, prior, context.verificationTimeoutMs ?? 1);
      return existing;
    }
    const key = operationKey(principal, requestId);
    if (statusReads.has(key)) return statusReads.get(key);
    const read = (async () => {
      const signal = context.signal ? AbortSignal.any([context.signal, recoveryAbort.signal]) : recoveryAbort.signal;
      const statusRequest = requestFor(profile, 'status', namespace(principal, requestId),
        context.recoverStale ? { recoverStale: true } : {});
      const result = await runWorker(profile, statusRequest, { signal, timeoutMs: context.timeoutMs });
      if (closing) fail('SERVER_CLOSING', 'The server is closing.', { dispatched: false });
      // A late direct receipt may have reconciled the command during this read.
      const latest = prior && store.commandFind(requestId, principal);
      const completed = terminalStatus(profile, latest, requestId);
      if (completed) return completed;
      if (prior && ['completed', 'awaiting_reload'].includes(result?.status) && result.result !== undefined)
        return reconcileReceipt(profile, prior, { result: result.result });
      if (prior && result?.status === 'failed') {
        const reconciled = await reconcileReceipt(profile, prior, { error: workerError(result.error) });
        if (reconciled) return reconciled;
        return { profileId: profile.id, commandId: prior.commandId, requestId,
          status: 'unknown', error: store.commandFind(requestId, principal)?.error };
      }
      return { profileId: profile.id, ...(prior ? { commandId: prior.commandId } : {}), requestId, ...result };
    })();
    statusReads.set(key, read);
    try { return await read; }
    finally { if (statusReads.get(key) === read) statusReads.delete(key); }
  }
  // Reserve gates synchronously, before the service can accept a tab command.
  // The durable command principal is also the namespace for worker recovery.
  for (const prior of store.commandOutstandingNative()) {
    const profile = configured.find(item => prior.browserId === (item.browserId ?? 'profile:' + item.id));
    if (!profile) continue;
    const hold = retainHold(profile, prior);
    void profileOperation([...affected(profile), 'native:' + groupKey(profile)], () => hold.promise, { gate: {
      commandId: prior.commandId, operation: prior.operation, profileId: profile.id, since: prior.createdAt,
    } }).catch(() => {});
  }
  async function verifyLive(profile, native, timeoutMs = 30000, previousBootId) {
    if (!profile.browserId) return { nativeReceipt: true, live: 'unbound', reason: 'No browserId is bound to this native profile.' };
    const extensionId = native.extensionId ?? native.extension?.id ?? native.extension?.extensionId;
    if (!extensionId) return { nativeReceipt: true, live: 'not_requested' };
    const own = extensionId === bridgeExtensionId && native.action !== 'uninstall' && native.uninstalled !== true;
    const requireBoot = own && ['update_files', 'update', 'reload'].includes(native.action) && previousBootId;
    const deadline = Date.now() + timeoutMs;
    let lastError;
    do {
      const connection = connected(profile.browserId);
      if (connection && (!requireBoot || (connection.bootId && connection.bootId !== previousBootId))) {
        const sameConnection = () => connected(profile.browserId) === connection;
        const read = async (operation, args = {}) => {
          if (!sameConnection()) throw new BrowserError('BROWSER_RECONNECTED', 'The extension worker changed during verification.');
          const value = await bridge.command({ browserId: profile.browserId, operation, args, principal: 'native-verifier',
            recordReceipt: false, timeoutMs: Math.min(10000, Math.max(1, deadline - Date.now())) });
          if (!sameConnection()) throw new BrowserError('BROWSER_RECONNECTED', 'The extension worker changed during verification.');
          return value;
        };
        try {
          if (native.action === 'uninstall' || native.uninstalled === true) {
            const listed = await read('extensions.list');
            const extensions = Array.isArray(listed) ? listed : listed.extensions ?? listed.value;
            if (!Array.isArray(extensions)) fail('EXTENSION_VERIFY_INVALID', 'The browser returned an invalid extension list.');
            if (extensions.some(extension => extension.id === extensionId))
              fail('EXTENSION_VERIFY_MISMATCH', 'The connected profile still reports the uninstalled extension.', { extensionId, actionMayHaveOccurred: true });
            return { nativeReceipt: true, live: 'verified', extensionId, absent: true, browserId: profile.browserId };
          }
          const info = await read('extensions.get', { extensionId });
          const actual = info.extension ?? info;
          const expectedVersion = native.version ?? native.extension?.version;
          const expectedEnabled = native.enabled ?? native.extension?.enabled;
          if (actual.id !== extensionId || (expectedVersion !== undefined && actual.version !== expectedVersion)
            || (expectedEnabled !== undefined && actual.enabled !== expectedEnabled))
            fail('EXTENSION_VERIFY_MISMATCH', 'The connected profile reports a different extension ID, version or enabled state.', { expectedId: extensionId, actualId: actual.id, expectedVersion, actualVersion: actual.version, expectedEnabled, actualEnabled: actual.enabled, actionMayHaveOccurred: true });
          let runtime;
          if (own) {
            const status = await read('status');
            if (typeof expectedVersion !== 'string' || status?.runtimeCodeVersion !== expectedVersion ||
                status.extensionId !== extensionId || status.epoch !== connection.epoch || status.protocol !== 1)
              throw new BrowserError('EXTENSION_RUNTIME_MISMATCH', 'The executing extension code does not match the installed release.');
            const inbox = await read('chat.inbox');
            if (inbox?.schemaVersion !== 1 || typeof inbox.queueId !== 'string' || !/^[\w.-]{1,128}$/.test(inbox.queueId) ||
                !Number.isSafeInteger(inbox.revision) || inbox.revision < 0 || !Number.isSafeInteger(inbox.pending) || inbox.pending < 0)
              throw new BrowserError('EXTENSION_RUNTIME_INVALID', 'The executing chat inbox returned an incompatible response.');
            runtime = { runtimeCodeVersion: status.runtimeCodeVersion, epoch: connection.epoch,
              chatInbox: { schemaVersion: 1, queueId: inbox.queueId, revision: inbox.revision, pending: inbox.pending } };
          }
          return { nativeReceipt: true, live: 'verified', extension: actual, browserId: profile.browserId,
            ...(own ? { bootId: connection.bootId, ...(previousBootId ? { previousBootId } : {}), ...runtime } : {}) };
        } catch (error) {
          if (!own && error.code === 'EXTENSION_VERIFY_MISMATCH') throw error;
          lastError = error;
        }
      }
      if (Date.now() < deadline) await delay(Math.min(200, deadline - Date.now()));
    } while (Date.now() < deadline);
    return { nativeReceipt: true, live: 'pending', browserId: profile.browserId,
      ...(previousBootId ? { previousBootId } : {}),
      reason: lastError?.code || (previousBootId && connected(profile.browserId)?.bootId === previousBootId
        ? 'EXTENSION_WORKER_NOT_RELOADED' : 'BROWSER_NOT_CONNECTED') };
  }
  async function finishOwnResult(profile, prior, input, { start = false, waitMs = 30000 } = {}) {
    const key = prior.commandId;
    if (selfFinalizations.has(key)) return selfFinalizations.get(key);
    const finish = (async () => {
      // Re-read the last durable checkpoint. Status and a late worker receipt
      // may race, but only one continuation can own this command at a time.
      const current = store.commandFind(prior.requestId, prior.principal);
      const result = { ...input, ...(current.result?.runtimeReload ? { runtimeReload: current.result.runtimeReload } : {}) };
      const save = async () => { store.commandCheckpointNative(key, prior.principal, result); };
      const previousBootId = result.runtimeReload?.previousBootId ??
        (prior.connectionEpoch?.startsWith('native:') ? prior.connectionEpoch.slice(7) : undefined);
      result.verification = await verifyLive(profile, result.native, start && canResumeReload(result) ? 1 : waitMs, previousBootId);
      await save();
      if (start && canResumeReload(result) && connected(profile.browserId) && result.verification.live !== 'verified') {
        await reloadOwnExtension({ bridge, store, profile, extensionId: bridgeExtensionId,
          principal: prior.principal, result, save });
        result.verification = await verifyLive(profile, result.native, waitMs, result.runtimeReload.previousBootId);
        await save();
      }
      if (stagedFileReceipt(result.native) || result.runtimeReload) {
        if (result.verification.live !== 'verified') return undefined;
        if (stagedFileReceipt(result.native)) {
          const confirmed = await runWorker(profile, requestFor(profile, 'confirm_update_files', namespace(prior.principal, prior.requestId),
            { extensionId: bridgeExtensionId, runtimeProof: result.verification }), { mutation: true });
          if (!validFileReceipt(confirmed, bridgeExtensionId) || confirmed.afterFingerprint !== result.native.afterFingerprint)
            fail('OUTCOME_UNKNOWN', 'The native runtime confirmation has no matching file receipt.', { outcomeUnknown: true });
          result.native = confirmed; await save();
        }
        await cleanupReloadTab({ bridge, store, profile, principal: prior.principal, result, save });
      }
      return result;
    })();
    selfFinalizations.set(key, finish);
    try { return await finish; }
    finally { if (selfFinalizations.get(key) === finish) selfFinalizations.delete(key); }
  }
  async function ensureConnected(profile, extensionId, context, requestId) {
    if (!profile.browserId) fail('BROWSER_NOT_BOUND', 'This native profile has no browserId binding.', { dispatched: false });
    const connection = connected(profile.browserId);
    if (!connection) fail('BROWSER_NOT_CONNECTED', 'The selected profile did not connect after opening.', { dispatched: false });
    return connection;
  }
  async function manageConnected(action, args, profile, context, requestHash) {
    const startedAt = Date.now();
    const requestId = args.requestId ?? context.requestId ?? randomUUID();
    const connection = await ensureConnected(profile, args.extensionId, context, requestId);
    const operation = action === 'uninstall' ? 'extensions.uninstall' : 'extensions.enable';
    const command = bridge.command({ browserId: connection.browserId, operation,
      args: { extensionId: args.extensionId, ...(operation === 'extensions.enable' ? { enabled: action === 'enable' } : {}) },
      principal: context.principal || 'owner', requestId, requestHash, recordReceipt: false, timeoutMs: args.timeoutMs });
    let confirmationError;
    if (action === 'uninstall' && process.platform === 'darwin') {
      await delay(50);
      try {
        const request = requestFor(profile, 'confirm_uninstall', namespace(context.principal || 'owner', requestId), { extensionId: args.extensionId });
        await runWorker(profile, request, { mutation: true, timeoutMs: Math.min(args.timeoutMs ?? 15000, 15000) });
      } catch (error) { confirmationError = error; }
    }
    let result;
    try { result = await command; }
    catch (error) {
      if (confirmationError) throw confirmationError;
      throw error;
    }
    let remaining = false;
    if (action === 'uninstall') {
      remaining = await bridge.command({ browserId: connection.browserId, operation: 'extensions.get',
        args: { extensionId: args.extensionId }, principal: context.principal || 'owner', requestId: requestId + ':verify', recordReceipt: false, timeoutMs: args.timeoutMs })
        .then(() => true, error => /not found|does not exist|No extension/i.test(error?.message ?? '') ? false : true);
      if (remaining) fail('EXTENSION_VERIFY_MISMATCH', 'Chrome still reports the extension after uninstall.', { extensionId: args.extensionId });
    }
    if (confirmationError && action === 'uninstall' && remaining) throw confirmationError;
    return profileReceipt(profile, action === 'uninstall' ? { ...result, uninstalled: true, extensionId: args.extensionId } : result, startedAt);
  }
  async function connectedReadback(action, args, profile, prior, principal) {
    const connection = connected(profile.browserId);
    if (!connection) return { status: 'unknown' };
    const requestId = `${prior.requestId}:readback`;
    const requestHash = digest({ browserId: connection.browserId, action: 'readback', extensionId: args.extensionId });
    try {
      if (action === 'uninstall') {
        const listed = await bridge.command({ browserId: connection.browserId, operation: 'extensions.list', args: {},
          principal: 'native-verifier', requestId, requestHash, recordReceipt: false, timeoutMs: 10000 });
        const extensions = Array.isArray(listed) ? listed : listed.extensions ?? listed.value;
        if (!Array.isArray(extensions)) return { status: 'unknown' };
        if (extensions.some(extension => extension.id === args.extensionId)) return { status: 'unknown' };
        const result = profileReceipt(profile, { extensionId: args.extensionId, uninstalled: true }, Date.now());
        store.commandReconcile(prior.commandId, principal, result);
        return terminalStatus(profile, store.commandFind(prior.requestId, principal), prior.requestId);
      }
      const current = await bridge.command({ browserId: connection.browserId, operation: 'extensions.get',
        args: { extensionId: args.extensionId }, principal: 'native-verifier', requestId, requestHash, recordReceipt: false, timeoutMs: 10000 });
      const extension = current.extension ?? current;
      const enabled = action === 'enable';
      if (extension.id !== args.extensionId || extension.enabled !== enabled) return { status: 'unknown' };
      const result = profileReceipt(profile, { extensionId: extension.id, version: extension.version, enabled }, Date.now());
      store.commandReconcile(prior.commandId, principal, result);
      return terminalStatus(profile, store.commandFind(prior.requestId, principal), prior.requestId);
    } catch { return { status: 'unknown' }; }
  }
  async function multiCall(action, args, context, selected) {
    const requestId = args.requestId ?? context.requestId ?? randomUUID();
    const profiles = [];
    for (const profile of selected) {
      const childRequestId = `${requestId}:${profile.id}`;
      try {
        const result = await call(action, { ...args, profile: undefined, profileIds: undefined,
          profileId: profile.id, browserId: undefined, compactReceipt: true, requestId: childRequestId }, { ...context, requestId: childRequestId });
        profiles.push({ ...result, status: 'completed' });
      } catch (error) {
        profiles.push({ profile: profile.name ?? profile.profileName ?? profile.directory ?? profile.id,
          status: outcomeUnknown(error) ? 'unknown' : 'failed', error: { code: error.code || 'NATIVE_EXECUTOR_ERROR', message: error.message } });
      }
    }
    return { action, requestId, profiles, complete: profiles.every(item => item.status === 'completed' && (!item.verification || item.verification.live === 'verified')) };
  }
  async function fleetUpdate(args, context) {
    const principal = context.principal || 'owner';
    const requestId = args.requestId ?? context.requestId ?? randomUUID();
    if (typeof requestId !== 'string' || !requestId || requestId.length > 200)
      fail('INVALID_REQUEST_ID', 'requestId must be a nonempty string of at most 200 characters.');
    if (!args.extensionId) fail('EXTENSION_REQUIRED', 'fleet_update requires an extensionId.');
    const selector = args.profile !== undefined ? args.profile : args.profileIds;
    let selected;
    if (selector === undefined) selected = configured;
    else {
      try { selected = resolveProfileTargets(configured, selector); }
      catch (error) { fail('NATIVE_PROFILE_REQUIRED', error.message, { profileIds: configured.map(profile => profile.id) }); }
    }
    if (!selected.length) fail('NATIVE_PROFILE_REQUIRED', 'fleet_update requires at least one configured native profile.', { profileIds: configured.map(profile => profile.id) });
    const fromFiles = fileUpdateRequested(args);
    const retryable = error => error?.details?.dispatched === false && !outcomeUnknown(error)
      && (!fromFiles || ['PROFILE_BUSY', 'NATIVE_BUSY', 'EXECUTOR_UNAVAILABLE', 'NATIVE_EXECUTOR_UNAVAILABLE'].includes(error.code));
    const autoConnect = args.autoConnect !== false;
    const childRequestId = (profile, attempt) => {
      const suffix = attempt ? `${profile.id}:retry-${attempt}` : profile.id;
      const value = `${requestId}:${suffix}`;
      if (value.length > 256) fail('INVALID_REQUEST_ID', 'The fleet requestId and profile ID produce a child requestId longer than 256 characters.');
      return value;
    };
    const reconnectRequestId = (profile, attempt) => {
      const value = `${childRequestId(profile, attempt)}:connect`;
      if (value.length > 256) fail('INVALID_REQUEST_ID', 'The fleet requestId and profile ID produce a reconnect requestId longer than 256 characters.');
      return value;
    };
    async function reconnectPending(profile, result, attempt) {
      if (fromFiles || !autoConnect || !profile.browserId || result?.verification?.live !== 'pending') return result;
      const requestId = reconnectRequestId(profile, attempt);
      let bootstrap;
      if (args.source !== undefined) {
        const bootstrapRequestId = `${requestId}:bootstrap`;
        try {
          const synced = await call('bootstrap', {
            ...args, profile: undefined, profileIds: undefined, browserId: undefined,
            profileId: profile.id, requestId: bootstrapRequestId,
            verificationTimeoutMs: 1,
          }, { ...context, principal });
          bootstrap = { status: 'completed', requestId: bootstrapRequestId, result: synced };
        } catch (error) {
          bootstrap = { status: 'failed', requestId: bootstrapRequestId, error: {
            code: error.code || 'NATIVE_EXECUTOR_ERROR', message: error.message,
            ...(error.details ? { details: error.details } : {}),
          } };
        }
      }
      try {
        const reconnect = await call('connect', {
          ...args, profile: undefined, profileIds: undefined, browserId: undefined,
          profileId: profile.id, requestId,
          verificationTimeoutMs: args.verificationTimeoutMs ?? 30000,
        }, { ...context, principal });
        return { ...result, reconnect: { status: 'completed', requestId, result: reconnect, ...(bootstrap ? { bootstrap } : {}) }, verification: reconnect.verification };
      } catch (error) {
        return { ...result, reconnect: { status: 'failed', requestId, ...(bootstrap ? { bootstrap } : {}), error: {
          code: error.code || 'NATIVE_EXECUTOR_ERROR', message: error.message,
          ...(error.details ? { details: error.details } : {}),
        } } };
      }
    }
    const profiles = [];
    const lockedGroups = new Set();
    for (const profile of selected) {
      const firstRequest = childRequestId(profile, 0);
      if (fromFiles && lockedGroups.has(groupKey(profile)) && !store.commandFind(firstRequest, principal)) {
        profiles.push({ profileId: profile.id, status: 'failed', attempts: 0, requestId: firstRequest, retryable: false,
          error: { code: 'MACOS_SESSION_LOCKED', message: 'Unlock the Mac to reload extensions in this profile.',
            details: { dispatched: false } } });
        continue;
      }
      let attempt = 0;
      let lastError;
      while (attempt < 8) {
        const request = childRequestId(profile, attempt);
        const prior = store.commandFind(request, principal);
        if (fromFiles && !autoConnect && !prior && profile.browserId && !connected(profile.browserId)) {
          profiles.push({ profileId: profile.id, status: 'pending', attempts: 0, requestId: request,
            result: { verification: { live: 'pending', reason: 'OFFLINE_PROFILE_SKIPPED' } } });
          break;
        }
        if (!fromFiles && prior?.status === 'completed') {
          profiles.push({ profileId: profile.id, status: 'completed', attempts: attempt + 1, result: prior.result });
          lastError = undefined;
          break;
        }
        if ((prior?.status === 'unknown' || prior?.status === 'sent') &&
            !canResumeReload(prior.result)) {
          profiles.push({ profileId: profile.id, status: 'unknown', attempts: attempt + 1, requestId: request,
            error: prior.error ?? { code: 'OUTCOME_UNKNOWN', message: 'The native operation has no terminal receipt.', details: { outcomeUnknown: true } } });
          lastError = undefined;
          break;
        }
        try {
          const update = await call('update', {
            ...args, profile: undefined, profileIds: undefined, profileId: profile.id, requestId: request,
            verificationTimeoutMs: args.verificationTimeoutMs ?? 5000,
          }, { ...context, principal,
            fileScope: selected.filter(item => groupKey(item) === groupKey(profile)).map(item => item.directory).sort() });
          const result = await reconnectPending(profile, update, attempt);
          profiles.push({ profileId: profile.id, status: 'completed', attempts: attempt + 1, result });
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error;
          if (!retryable(error)) break;
          attempt++;
          continue;
        }
      }
      if (lastError) {
        if (fromFiles && lastError.code === 'MACOS_SESSION_LOCKED') lockedGroups.add(groupKey(profile));
        profiles.push({ profileId: profile.id, status: outcomeUnknown(lastError) ? 'unknown' : 'failed', attempts: Math.min(attempt + 1, 8),
          requestId: childRequestId(profile, Math.min(attempt, 7)), error: {
            code: lastError.code || 'NATIVE_EXECUTOR_ERROR', message: lastError.message,
            ...(lastError.details ? { details: lastError.details } : {}),
          }, retryable: retryable(lastError) });
      }
    }
    return {
      action: 'fleet_update', requestId, profiles,
      complete: profiles.length === selected.length && profiles.every(profile =>
        profile.status === 'completed' && profile.result?.verification?.live === 'verified'),
      connected: profiles.filter(profile => profile.result?.verification?.live === 'verified').map(profile => profile.profileId),
      pending: profiles.filter(profile => profile.result?.verification?.live === 'pending').map(profile => profile.profileId),
      failed: profiles.filter(profile => profile.status === 'failed').map(profile => profile.profileId),
      unknown: profiles.filter(profile => profile.status === 'unknown').map(profile => profile.profileId),
      retryable: profiles.filter(profile => profile.retryable).map(profile => profile.profileId),
    };
  }
  async function call(action, args, context = {}) {
    if (closing) fail('SERVER_CLOSING', 'The server is closing.', { dispatched: false });
    if (action === 'fleet_update') return fleetUpdate(args, context);
    const compactReceipt = args.profile !== undefined || args.profileIds !== undefined || args.compactReceipt === true;
    const selected = selectMany(args);
    if (selected.length > 1) return multiCall(action, args, context, selected);
    const profile = selected[0];
    args = { ...args, profileId: profile.id, profile: undefined, profileIds: undefined, compactReceipt };
    const principal = context.principal || 'owner';
    const requestId = args.requestId ?? context.requestId ?? randomUUID();
    if (typeof requestId !== 'string' || !requestId || requestId.length > 256) fail('INVALID_REQUEST_ID', 'requestId must be a nonempty string of at most 256 characters.');
    if (action === 'status') {
      if (!args.requestId) fail('REQUEST_ID_REQUIRED', 'status requires the original requestId.');
      return nativeStatus(profile, requestId, principal, { ...context, timeoutMs: args.timeoutMs, verificationTimeoutMs: args.verificationTimeoutMs, recoverStale: args.recoverStale === true });
    }
    if (action === 'probe') {
      const result = await runWorker(profile, requestFor(profile, 'probe', namespace(principal, requestId)),
        { signal: context.signal, timeoutMs: args.timeoutMs });
      return { profileId: profile.id, ...(profile.browserId ? { browserId: profile.browserId } : {}), ...result };
    }
    let connectedMutation;
    if (['enable', 'disable'].includes(action) ||
        (action === 'uninstall' && args.lifecycle !== 'restart' && args.updateMode !== 'restart')) {
      if (!args.extensionId) fail('EXTENSION_REQUIRED', action + ' requires an extensionId.', { dispatched: false });
      if (!profile.browserId) fail('BROWSER_NOT_BOUND', 'This native profile has no browserId binding.', { dispatched: false });
      if (!connected(profile.browserId)) {
        await call('connect', { profileId: profile.id, extensionId: args.extensionId,
          requestId: (args.requestId ?? randomUUID()) + ':connect', verificationTimeoutMs: 15000 }, context);
      }
      const connectedPayload = requestFor(profile, action, namespace(principal, requestId), {
        extensionId: args.extensionId,
        ...(action === 'enable' || action === 'disable' ? { enabled: action === 'enable' } : {}),
      });
      connectedMutation = { requestHash: digest({ payload: connectedPayload, executor: profile.executor, force: args.force === true }),
        payload: connectedPayload };
    }
    if (!connectedMutation && !['install', 'update', 'reload', 'connect', 'bootstrap', 'uninstall'].includes(action)) fail('INVALID_ACTION', 'Unsupported native extension action.');
    if (closing) fail('SERVER_CLOSING', 'The server is closing.', { dispatched: false });
    if (action === 'install' && args.source === undefined) fail('SOURCE_REQUIRED', 'install requires an unpacked path, package URL/path, Web Store ID/link, or query.', { dispatched: false });
    if (action !== 'install' && !args.extensionId) fail('EXTENSION_REQUIRED', action + ' requires an extensionId.', { dispatched: false });
    const fromFiles = !connectedMutation && action === 'update' && fileUpdateRequested(args);
    const payload = connectedMutation?.payload ?? requestFor(profile, fromFiles ? 'update_files' : action, namespace(principal, requestId), {
      ...(fromFiles ? { fileScope: context.fileScope ?? [profile.directory],
        ...(args.extensionId === bridgeExtensionId && profile.browserId ? { bridgeReload: true } : {}) } : {}),
      ...(args.source !== undefined ? { source: args.source } : {}),
      ...(args.extensionId ? { extensionId: args.extensionId } : {}),
      ...(profile.browserId ? { browserConnected: Boolean(connected(profile.browserId)) } : {}),
      ...(args.lifecycle ? { lifecycle: args.lifecycle } : {}),
      ...(args.updateMode ? { updateMode: args.updateMode } : {}),
    });
    const requestHash = connectedMutation?.requestHash ?? digest({ payload: { ...payload, browserConnected: undefined }, executor: profile.executor, force: args.force === true });
    const flightKey = principal + '\0' + requestId;
    const flight = flights.get(flightKey);
    if (flight) {
      if (flight.requestHash !== requestHash) fail('IDEMPOTENCY_CONFLICT', 'This requestId is already in use with different arguments.');
      return flight.promise;
    }
    // Repeating the original request is a status read, not a mutation queue
    // entry. Queuing it behind its own uncertain operation would deadlock.
    if (holds.has(flightKey)) {
      const prior = store.commandFind(requestId, principal);
      if (prior?.requestHash !== requestHash) fail('IDEMPOTENCY_CONFLICT', 'This requestId was used for different arguments.', { commandId: prior?.commandId });
      const status = connectedMutation
        ? await connectedReadback(action, args, profile, prior, principal)
        : await nativeStatus(profile, requestId, principal, { ...context, timeoutMs: args.timeoutMs });
      if (status.status === 'completed') return compactReceipt
        ? compactStoredResult(profile, status.result, prior?.createdAt) : status.result;
      if (status.status === 'awaiting_reload' && canResumeReload(status.result)) {
        const resumed = await finishOwnResult(profile, prior, status.result, { start: true, waitMs: args.verificationTimeoutMs ?? 30000 });
        if (resumed) {
          store.commandReconcile(prior.commandId, principal, resumed); releaseHold(prior);
          return compactReceipt ? compactStoredResult(profile, resumed, prior.createdAt) : resumed;
        }
      }
      if (status.status === 'failed') priorError(store.commandFind(requestId, principal));
      fail('OUTCOME_UNKNOWN', 'The original native operation has no terminal receipt. Inspect its status; it was not dispatched again.',
        { commandId: prior.commandId, requestId, nativeStatus: status.status, outcomeUnknown: true });
    }
    const browserIds = affected(profile, payload.fileScope);
    const gate = { operation: 'extensions.native.' + payload.action, profileId: profile.id, since: Date.now() };
    const execute = async () => {
      if (closing) fail('SERVER_CLOSING', 'The server is closing.', { dispatched: false });
      if (context.signal?.aborted) fail('ABORTED', 'Cancelled before native dispatch.', { dispatched: false });
      const prior = store.commandFind(requestId, principal);
      if (prior) {
        if (prior.requestHash !== requestHash) fail('IDEMPOTENCY_CONFLICT', 'This requestId was used for different arguments.', { commandId: prior.commandId });
        if (prior.status === 'completed') {
          const result = connectedMutation ? prior.result : await refreshFileResult(profile, prior, args.verificationTimeoutMs ?? 1);
          return compactReceipt ? compactStoredResult(profile, result, prior.createdAt) : result;
        }
        if (prior.status === 'unknown' || prior.status === 'sent') {
          const status = connectedMutation
            ? await connectedReadback(action, args, profile, prior, principal)
            : await nativeStatus(profile, requestId, principal, context);
          if (status.status === 'completed') return compactReceipt
            ? compactStoredResult(profile, status.result, prior.createdAt) : status.result;
          if (status.status === 'failed') priorError(store.commandFind(requestId, principal));
          retainHold(profile, prior);
          fail('OUTCOME_UNKNOWN', 'The original native operation has no terminal receipt. Inspect its status; it was not dispatched again.',
            { commandId: prior.commandId, nativeStatus: status.status, outcomeUnknown: true });
        }
        priorError(prior);
      }
      const foreignLeases = browserIds.flatMap(browserId => store.list(browserId).filter(lease => !store.owned(browserId, lease.tabId, principal)));
      if (foreignLeases.length && !args.force) fail('PROFILE_IN_USE', 'This browser has leases owned by another agent. Wait, coordinate, or explicitly use force:true for this extension operation.',
        { affectedBrowserIds: browserIds, leaseCount: foreignLeases.length, expiresAt: Math.max(...foreignLeases.map(lease => lease.expiresAt)), dispatched: false });
      const commandId = randomUUID();
      gate.commandId = commandId;
      const previousBootId = ['update', 'reload'].includes(action) && args.extensionId === bridgeExtensionId ? connected(profile.browserId)?.bootId : undefined;
      store.commandStart({ id: commandId, requestId, requestHash, principal, browserId: profile.browserId ?? 'profile:' + profile.id,
        operation: 'extensions.native.' + payload.action, taskId: context.taskId, connectionEpoch: previousBootId ? 'native:' + previousBootId : 'native' });
      gate.since = store.commandFind(requestId, principal).createdAt;
      let lateReceipt;
      const onTerminal = receipt => {
        lateReceipt = receipt;
        if (!closing && holds.has(flightKey)) void reconcileReceipt(profile, store.commandFind(requestId, principal), receipt).catch(() => {});
      };
      try {
        const startedAt = Date.now();
        if (connectedMutation) {
          const result = await manageConnected(action, { ...args, requestId }, profile, context, requestHash);
          store.commandFinish(commandId, result);
          return result;
        }
        const native = await runWorker(profile, payload, { signal: context.signal, mutation: true, timeoutMs: args.timeoutMs, onTerminal });
        if (fromFiles && !validFileReceipt(native, args.extensionId) && !stagedFileReceipt(native, args.extensionId))
          fail('OUTCOME_UNKNOWN', 'The native worker did not return a file-update reload receipt.', { outcomeUnknown: true, actionMayHaveOccurred: true });
        let result = { profileId: profile.id, ...(profile.browserId ? { browserId: profile.browserId } : {}), commandId, requestId, native };
        if (ownUpdate(native)) {
          store.commandCheckpointNative(commandId, principal, result);
          result = await finishOwnResult(profile, store.commandFind(requestId, principal), result,
            { start: args.autoReload !== false, waitMs: args.verificationTimeoutMs ?? 30000 });
          if (!result) fail('OUTCOME_UNKNOWN', 'The own-extension reload has no confirmed runtime proof.', { outcomeUnknown: true, actionMayHaveOccurred: true });
        } else result.verification = await verifyLive(profile, native, args.verificationTimeoutMs ?? 30000, previousBootId);
        store.commandFinish(commandId, result);
        return args.compactReceipt ? profileReceipt(profile, result, startedAt) : result;
      } catch (error) {
        const partial = store.commandFind(requestId, principal)?.result;
        let wrapped = workerError(error);
        if (ownUpdate(partial?.native) && !outcomeUnknown(wrapped))
          wrapped = new BrowserError('OUTCOME_UNKNOWN', 'The accepted own-extension update requires reconciliation before the profile gate can be released.',
            { cause: wrapped.code, outcomeUnknown: true, actionMayHaveOccurred: true });
        wrapped.details = { ...wrapped.details, commandId, requestId, profileId: profile.id };
        store.commandFinish(commandId, partial, wrapped);
        if (outcomeUnknown(wrapped)) {
          const prior = store.commandFind(requestId, principal);
          retainHold(profile, prior);
          if (lateReceipt && !partial?.native)
            await reconcileReceipt(profile, prior, lateReceipt).catch(() => {});
        }
        throw wrapped;
      }
    };
    const response = deferred();
    const entry = { requestHash, promise: response.promise, reject: response.reject, started: false };
    flights.set(flightKey, entry);
    // Only the response is subject to the caller deadline. The gate stays held
    // until native completion, including after transport loss.
    void profileOperation([...browserIds, 'native:' + groupKey(profile)], async () => {
      entry.started = true;
      try { response.resolve(await execute()); }
      catch (error) { response.reject(error); }
      finally {
        const hold = holds.get(flightKey);
        if (hold) await hold.promise;
      }
    }, { gate }).catch(response.reject);
    try { return await response.promise; }
    finally { if (flights.get(flightKey) === entry) flights.delete(flightKey); }
  }
  return { call, descriptors, affected, select,
    async close() {
      closing = true;
      recoveryAbort.abort();
      for (const entry of flights.values()) if (!entry.started)
        entry.reject(new BrowserError('SERVER_CLOSING', 'The server is closing.', { dispatched: false }));
      // Unknown holds deliberately remain locked. Waiting for them here would
      // deadlock shutdown; releasing them could admit a queued browser command.
      await Promise.allSettled([...flights.values()].map(entry => entry.promise));
    } };
}
