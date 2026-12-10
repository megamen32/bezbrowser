import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import Ajv from 'ajv';
import { Server, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { extensionIdFromKey } from './extension-sources.mjs';
import bridgeManifest from '../extension/manifest.json' with { type: 'json' };

export const NATIVE_EXTENSION_TOOL = 'native_extension';
const ownExtensionId = extensionIdFromKey(bridgeManifest.key);
const INPUT_LIMIT = 64 * 1024;
const OUTPUT_LIMIT = 256 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code, message) => Object.assign(new Error(message), { code });
const assert = (condition, code, message) => { if (!condition) throw fail(code, message); };
const text = (maxLength = 256) => ({ type: 'string', minLength: 1, maxLength, pattern: '^[^\\u0000]+$' });
const record = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
const proofSchema = record({
  live: { const: 'verified' }, extension: record({ id: { const: ownExtensionId } }),
  browserId: text(), runtimeCodeVersion: text(64), previousBootId: text(), bootId: text(), epoch: text(),
  chatInbox: record({ schemaVersion: { const: 1 }, queueId: { ...text(128), pattern: '^[\\w.-]+$' },
    revision: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    pending: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }),
});
export const NATIVE_EXTENSION_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: { action: { enum: ['update_files', 'confirm_update_files', 'status'] }, profileId: text(200),
    requestId: text(), source: text(4096), runtimeProof: proofSchema,
    fileScope: { type: 'array', minItems: 1, maxItems: 64, uniqueItems: true, items: text(200) } },
  required: ['action', 'profileId', 'requestId'],
  oneOf: [
    { properties: { action: { const: 'update_files' } }, required: ['source'],
      not: { required: ['runtimeProof'] } },
    { properties: { action: { const: 'confirm_update_files' } }, required: ['runtimeProof'],
      not: { anyOf: [{ required: ['source'] }, { required: ['fileScope'] }] } },
    { properties: { action: { const: 'status' } },
      not: { anyOf: [{ required: ['source'] }, { required: ['runtimeProof'] }, { required: ['fileScope'] }] } },
  ],
};
const validateArguments = new Ajv({ strict: false }).compile(NATIVE_EXTENSION_SCHEMA);
const hasOnly = (value, names) => object(value) && Object.keys(value).every(key => names.includes(key));
const within = (root, candidate) => { const rel = path.relative(root, candidate); return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)); };
const nonempty = value => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const hash = value => createHash('sha256').update(value).digest('hex');

async function ownedPath(filename, { directory = false, privateMode = false, ownerOnly = false } = {}) {
  assert(nonempty(filename) && path.isAbsolute(filename), 'NATIVE_CONFIG_INVALID', 'Configured paths must be absolute.');
  const resolved = await fs.realpath(filename), stat = await fs.lstat(resolved);
  assert((directory ? stat.isDirectory() : stat.isFile()) &&
    (stat.uid === os.userInfo().uid || (!ownerOnly && stat.uid === 0)) &&
    (stat.mode & (privateMode ? 0o077 : 0o022)) === 0,
  'NATIVE_PATH_UNTRUSTED', 'A configured path has unsafe ownership or permissions.');
  return resolved;
}

// Registration supplies this file, never a tool argument. It contains bindings,
// not the central service credential. Loading it performs no writes or probes.
export async function loadNativeExtensionConfig(filename) {
  assert(nonempty(filename) && path.isAbsolute(filename), 'NATIVE_CONFIG_INVALID', 'The protected configuration path must be absolute.');
  const rawStat = await fs.lstat(filename);
  assert(rawStat.isFile() && rawStat.uid === os.userInfo().uid && (rawStat.mode & 0o077) === 0 && rawStat.size <= INPUT_LIMIT,
    'NATIVE_CONFIG_UNPROTECTED', 'The native configuration must be a private regular file owned by the executor user.');
  await ownedPath(path.dirname(filename), { directory: true, privateMode: true, ownerOnly: true });
  const config = JSON.parse(await fs.readFile(filename, 'utf8'));
  assert(hasOnly(config, ['version', 'expectedHost', 'expectedUid', 'extensionId', 'nodePath', 'workerPath', 'sourceRoots', 'profiles']) &&
    config.version === 1 && config.extensionId === ownExtensionId,
  'NATIVE_CONFIG_INVALID', 'Expected the own-extension native configuration version 1.');
  assert(config.expectedHost === os.hostname(), 'HOST_MISMATCH', 'The native child is on a different physical host.');
  assert(config.expectedUid === os.userInfo().uid, 'UID_MISMATCH', 'The native child is running as a different OS user.');
  const nodePath = await ownedPath(config.nodePath);
  await fs.access(nodePath, fs.constants.X_OK);
  const workerPath = await ownedPath(config.workerPath);
  assert(path.basename(workerPath) === 'extension-worker.mjs' && path.basename(path.dirname(workerPath)) === 'scripts',
    'NATIVE_CONFIG_INVALID', 'The native child requires the packaged extension worker.');
  const workerManifestPath = path.join(path.dirname(path.dirname(workerPath)), 'extension', 'manifest.json');
  const packagePath = path.join(path.dirname(path.dirname(workerPath)), 'package.json');
  for (const filename of [workerManifestPath, packagePath]) {
    await ownedPath(filename);
    assert((await fs.stat(filename)).size <= INPUT_LIMIT, 'NATIVE_CONFIG_INVALID', 'The pinned worker metadata exceeds the configured bound.');
  }
  const workerManifest = JSON.parse(await fs.readFile(workerManifestPath, 'utf8'));
  assert(extensionIdFromKey(workerManifest.key) === ownExtensionId, 'NATIVE_CONFIG_INVALID', 'The pinned worker belongs to a different extension.');
  const workerPackage = JSON.parse(await fs.readFile(packagePath, 'utf8'));
  const version = /^\d+\.\d+\.\d+$/.test(workerPackage.version ?? '') ? workerPackage.version.split('.').map(Number) : [];
  assert(workerPackage.name === 'bezbrowser-server-mcp' && version.length === 3 && version.every(Number.isSafeInteger) &&
    (version[0] > 0 || version[1] > 4 || (version[1] === 4 && version[2] >= 3)),
  'NATIVE_WORKER_VERSION_REFUSED', 'The pinned native worker requires Bezbrowser 0.4.3 or later.');
  assert(Array.isArray(config.sourceRoots) && config.sourceRoots.length > 0 && config.sourceRoots.length <= 16,
    'NATIVE_CONFIG_INVALID', 'Configure explicit managed release or staging roots.');
  const sourceRoots = await Promise.all(config.sourceRoots.map(root => ownedPath(root, { directory: true })));
  assert(!sourceRoots.some(root => root === path.parse(root).root || root === os.homedir()),
    'NATIVE_CONFIG_INVALID', 'Managed source roots must be dedicated release or staging directories.');
  assert(Array.isArray(config.profiles) && config.profiles.length > 0 && config.profiles.length <= 64,
    'NATIVE_CONFIG_INVALID', 'Configure the exact physical profiles managed by this child.');
  const profiles = new Map(), physical = new Set(), browserIds = new Set();
  for (const input of config.profiles) {
    assert(hasOnly(input, ['id', 'browserId', 'browser', 'executable', 'userDataDir', 'directory', 'stateDir']) &&
      nonempty(input.id) && input.id.length <= 200 && nonempty(input.browserId) && input.browserId.length <= 256 &&
      (!input.browser || ['chrome', 'chromium'].includes(input.browser)) &&
      nonempty(input.directory) && path.basename(input.directory) === input.directory && !['.', '..'].includes(input.directory),
    'NATIVE_CONFIG_INVALID', 'A configured physical profile is invalid.');
    const userDataDir = await ownedPath(input.userDataDir, { directory: true, ownerOnly: true });
    const profilePath = await ownedPath(path.join(userDataDir, input.directory), { directory: true, ownerOnly: true });
    assert(path.dirname(profilePath) === userDataDir && path.basename(profilePath) === input.directory,
      'NATIVE_CONFIG_INVALID', 'A configured physical profile cannot alias another directory.');
    const stateDir = await ownedPath(input.stateDir, { directory: true, privateMode: true, ownerOnly: true });
    const executable = await ownedPath(input.executable);
    await fs.access(executable, fs.constants.X_OK);
    assert(!profiles.has(input.id) && !physical.has(profilePath) && !browserIds.has(input.browserId),
      'NATIVE_CONFIG_INVALID', 'Profile IDs, browser IDs and physical profiles must be unique.');
    physical.add(profilePath); browserIds.add(input.browserId);
    profiles.set(input.id, { stateDir, profile: { id: input.id, browserId: input.browserId, browser: input.browser ?? 'chrome',
      executable, userDataDir, directory: input.directory, expectedHost: config.expectedHost, expectedUid: config.expectedUid } });
  }
  for (const value of profiles.values()) {
    value.fileScope = [...profiles.values()].filter(item => item.profile.userDataDir === value.profile.userDataDir)
      .map(item => item.profile.directory).sort();
  }
  return { nodePath, workerPath, sourceRoots, profiles, expectedHost: config.expectedHost, expectedUid: config.expectedUid };
}

async function resolveSource(config, source) {
  assert(path.isAbsolute(source), 'NATIVE_SOURCE_REFUSED', 'Use an absolute unpacked source in a configured managed root.');
  const resolved = await fs.realpath(source);
  const root = config.sourceRoots.find(candidate => within(candidate, resolved));
  assert(root, 'NATIVE_SOURCE_REFUSED', 'The source is outside the configured managed roots.');
  for (let current = resolved; ; current = path.dirname(current)) {
    await ownedPath(current, { directory: true });
    if (current === root) break;
  }
  const manifestPath = path.join(resolved, 'manifest.json'), stat = await fs.lstat(manifestPath);
  assert(stat.isFile() && stat.size <= INPUT_LIMIT, 'NATIVE_SOURCE_REFUSED', 'The source needs a regular bounded manifest.');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  assert(extensionIdFromKey(manifest.key) === ownExtensionId, 'NATIVE_SOURCE_REFUSED', 'The source belongs to a different extension.');
  return resolved;
}

async function assertOwnReceipt(binding, requestId) {
  const profile = binding.profile;
  // Match the native worker's stable physical key, without inspecting other
  // operations or browser data. Never expose a different tool's journal.
  const key = hash(JSON.stringify({ hostname: profile.expectedHost, profilePath: path.join(profile.userDataDir, profile.directory),
    uid: profile.expectedUid, userDataDir: profile.userDataDir }));
  const filename = path.join(binding.stateDir, 'profiles', key, 'operations', hash(requestId), 'receipt.json');
  let stat;
  try { stat = await fs.lstat(filename); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  assert(stat.isFile() && stat.uid === os.userInfo().uid && (stat.mode & 0o077) === 0 && stat.size <= OUTPUT_LIMIT,
    'NATIVE_RECEIPT_REFUSED', 'The original native receipt is not a private bounded regular file.');
  const journal = JSON.parse(await fs.readFile(filename, 'utf8'));
  assert(journal.action === 'update_files' && journal.requestId === requestId && journal.profile?.id === profile.id &&
    journal.bridgeBrowserId === profile.browserId && (journal.extensionId === undefined || journal.extensionId === ownExtensionId),
  'NATIVE_RECEIPT_REFUSED', 'The original receipt does not belong to this own-extension update lane.');
}

function refusal(error) {
  const known = typeof error?.code === 'string' && /^(?:NATIVE_|HOST_MISMATCH|UID_MISMATCH)/.test(error.code);
  return { ok: false, error: { code: known ? error.code : 'NATIVE_REQUEST_REFUSED',
    message: known ? error.message : 'The configured native request could not be validated.' } };
}
function uncertain(action, reason) {
  return { ok: false, error: { code: action === 'status' ? 'NATIVE_STATUS_UNAVAILABLE' : 'OUTCOME_UNKNOWN',
    message: 'No valid native receipt was received; read status for the original requestId.',
    details: { outcomeUnknown: true, actionMayHaveOccurred: action !== 'status', reason } } };
}
const forbiddenOutputKey = /^(?:deviceKey|token|password|authorization|cookie|secret|bootstrap|env|argv)$/i;
function safeEnvelope(value, depth = 0) {
  if (depth > 32) return false;
  if (Array.isArray(value)) return value.every(item => safeEnvelope(item, depth + 1));
  if (!object(value)) return true;
  return Object.entries(value).every(([key, child]) => !forbiddenOutputKey.test(key) && safeEnvelope(child, depth + 1));
}

// This subprocess is detached from the MCP process group. RPC cancellation and
// transport close never send it a signal. Its own durable journal is the source
// of truth after any lost response; there is deliberately no mutation retry.
async function executeWorker(config, request) {
  return new Promise(resolve => {
    let child, started = false, tooLarge = false, bytes = 0, chunks = [];
    const env = { HOME: os.homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', LANG: 'C', TMPDIR: os.tmpdir() };
    try { child = spawn(config.nodePath, [config.workerPath], { detached: true, stdio: ['pipe', 'pipe', 'pipe'], env }); }
    catch { resolve(refusal(fail('NATIVE_EXECUTION_FAILED', 'The pinned native worker could not start.'))); return; }
    child.once('spawn', () => { started = true; });
    child.once('error', () => resolve(started ? uncertain(request.action, 'worker-process') :
      refusal(fail('NATIVE_EXECUTION_FAILED', 'The pinned native worker could not start.'))));
    child.stderr.resume(); // Diagnostics are not a receipt and can contain environment details.
    child.stdin.on('error', () => {}); // A final worker envelope, if any, remains authoritative.
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > OUTPUT_LIMIT) { tooLarge = true; chunks = []; }
      else if (!tooLarge) chunks.push(chunk);
    });
    child.once('close', code => {
      if (code !== 0 || tooLarge) { resolve(uncertain(request.action, tooLarge ? 'receipt-too-large' : 'worker-exited')); return; }
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const valid = value?.ok === true ? hasOnly(value, ['ok', 'result']) && object(value.result) :
          value?.ok === false && hasOnly(value, ['ok', 'error']) && object(value.error) &&
          typeof value.error.code === 'string' && typeof value.error.message === 'string' && value.error.code !== 'NATIVE_WORKER_FAILED';
        if (!valid || !safeEnvelope(value)) { resolve(uncertain(request.action, 'invalid-receipt')); return; }
        resolve(value);
      } catch { resolve(uncertain(request.action, 'invalid-receipt')); }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

export function createNativeExtensionService(configOrLoader) {
  const active = new Map();
  async function call(args) {
    let request, config;
    try {
      assert(Buffer.byteLength(JSON.stringify(args) ?? '') <= INPUT_LIMIT && validateArguments(args),
        'NATIVE_TOOL_INVALID_REQUEST', 'Only the documented native extension arguments and actions are allowed.');
      config = typeof configOrLoader === 'function' ? await configOrLoader() : configOrLoader;
      assert(config.expectedHost === os.hostname() && config.expectedUid === os.userInfo().uid,
        'NATIVE_IDENTITY_CHANGED', 'The physical host or OS user no longer matches the child configuration.');
      const binding = config.profiles.get(args.profileId);
      assert(binding, 'NATIVE_PROFILE_REFUSED', 'The requested physical profile is not configured for this child.');
      request = { version: 1, action: args.action, requestId: args.requestId, profile: binding.profile, stateDir: binding.stateDir };
      if (args.action === 'update_files') {
        const fileScope = args.fileScope ?? [binding.profile.directory];
        assert(fileScope.includes(binding.profile.directory) && fileScope.every(directory => binding.fileScope.includes(directory)),
          'NATIVE_SCOPE_REFUSED', 'The file scope must contain the selected profile and only configured siblings.');
        request = { ...request, extensionId: ownExtensionId, source: await resolveSource(config, args.source),
          fileScope, bridgeReload: true, browserConnected: true };
      } else if (args.action === 'confirm_update_files') {
        assert(args.runtimeProof.browserId === binding.profile.browserId && args.runtimeProof.bootId !== args.runtimeProof.previousBootId,
          'NATIVE_PROOF_REFUSED', 'The runtime proof must bind this browser and a new worker boot.');
        request = { ...request, extensionId: ownExtensionId, runtimeProof: args.runtimeProof };
      }
      if (args.action !== 'update_files') await assertOwnReceipt(binding, args.requestId);
    } catch (error) { return refusal(error); }
    const key = JSON.stringify([args.profileId, args.requestId, args.action]);
    const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const previous = active.get(key);
    if (previous) return previous.fingerprint === fingerprint ? previous.promise :
      refusal(fail('NATIVE_IDEMPOTENCY_CONFLICT', 'An active requestId has different native arguments.'));
    if (active.size >= 8) return refusal(fail('NATIVE_BUSY', 'The native child is at its bounded operation limit.'));
    const promise = executeWorker(config, request);
    active.set(key, { fingerprint, promise });
    try { return await promise; } finally { if (active.get(key)?.promise === promise) active.delete(key); }
  }
  return { call, async drain() { await Promise.allSettled([...active.values()].map(item => item.promise)); } };
}

export function createNativeExtensionServer(service) {
  const server = new Server({ name: 'bezbrowser-native-extension', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({ tools: [{ name: NATIVE_EXTENSION_TOOL,
    description: 'Stage this host’s own Bezbrowser extension files, confirm exact runtime proof, or read the original native receipt. Never restarts a browser.',
    inputSchema: NATIVE_EXTENSION_SCHEMA, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }] }));
  server.setRequestHandler('tools/call', async request => {
    if (request.params.name !== NATIVE_EXTENSION_TOOL) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown native extension tool.');
    // Deliberately do not forward the RPC cancellation signal to accepted work.
    const envelope = await service.call(request.params.arguments ?? {});
    // Delivery of a native refusal/unknown receipt succeeded. Keep its explicit
    // ok:false as data: MCP isError would discard that receipt at the Hub facade.
    return { content: [{ type: 'text', text: JSON.stringify(envelope) }], structuredContent: envelope, isError: false };
  });
  return server;
}

export async function runNativeExtensionStdio({ configPath, input = process.stdin, output = process.stdout } = {}) {
  await loadNativeExtensionConfig(configPath);
  // An atomic protected-config replacement and the managed current symlink are
  // observed on the next call. Each accepted worker keeps its resolved paths.
  const service = createNativeExtensionService(() => loadNativeExtensionConfig(configPath));
  const handle = serveStdio(() => createNativeExtensionServer(service), {
    transport: new StdioServerTransport(input, output, { maxBufferSize: INPUT_LIMIT }),
    onerror: () => {}, // Never mirror client input, credentials or worker diagnostics to stdout/stderr.
  });
  return { async close() { await handle.close(); await service.drain(); } };
}
