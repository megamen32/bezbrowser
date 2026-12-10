import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { Server, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { extensionIdFromKey } from './extension-sources.mjs';
import { createNativeExtensionPolicy, NATIVE_INPUT_LIMIT } from './native-extension-policy.mjs';
import bridgeManifest from '../extension/manifest.json' with { type: 'json' };

export const NATIVE_EXTENSION_TOOL = 'native_extension';
const policy = createNativeExtensionPolicy({ ownExtensionId: extensionIdFromKey(bridgeManifest.key) });
const INPUT_LIMIT = NATIVE_INPUT_LIMIT;
export const NATIVE_EXTENSION_SCHEMA = policy.schema;
const statFacts = stat => ({ isFile: stat.isFile(), isDirectory: stat.isDirectory(), uid: stat.uid, mode: stat.mode, size: stat.size });

async function ownedPath(filename, options = {}) {
  policy.configuredPath(filename);
  const resolved = await fs.realpath(filename), stat = await fs.lstat(resolved);
  return policy.pathTrust({ resolved, stat: statFacts(stat), uid: os.userInfo().uid, ...options });
}

// Registration supplies this file, never a tool argument. Read each observation,
// apply its admission policy, then continue only along the admitted path.
export async function loadNativeExtensionConfig(filename) {
  policy.configPath(filename);
  policy.configFile(statFacts(await fs.lstat(filename)), os.userInfo().uid);
  await ownedPath(path.dirname(filename), { directory: true, privateMode: true, ownerOnly: true });
  const config = JSON.parse(await fs.readFile(filename, 'utf8'));
  policy.configHeader(config, { hostname: os.hostname(), uid: os.userInfo().uid });
  const nodePath = await ownedPath(config.nodePath);
  await fs.access(nodePath, fs.constants.X_OK);
  const workerPath = await ownedPath(config.workerPath);
  const { workerManifestPath, packagePath } = policy.workerMetadata(workerPath);
  for (const metadataPath of [workerManifestPath, packagePath]) {
    await ownedPath(metadataPath);
    policy.metadataSize(await fs.stat(metadataPath));
  }
  const workerManifest = JSON.parse(await fs.readFile(workerManifestPath, 'utf8'));
  policy.workerIdentity(extensionIdFromKey(workerManifest.key));
  policy.workerVersion(JSON.parse(await fs.readFile(packagePath, 'utf8')));
  policy.sourceRootInputs(config.sourceRoots);
  const sourceRoots = policy.sourceRoots(await Promise.all(config.sourceRoots.map(root => ownedPath(root, { directory: true }))), os.homedir());
  policy.profileInputs(config.profiles);
  const profileBindings = [];
  for (const input of config.profiles) {
    policy.profileInput(input);
    const userDataDir = await ownedPath(input.userDataDir, { directory: true, ownerOnly: true });
    const profilePath = await ownedPath(path.join(userDataDir, input.directory), { directory: true, ownerOnly: true });
    policy.profileLocation(input, { userDataDir, profilePath });
    const stateDir = await ownedPath(input.stateDir, { directory: true, privateMode: true, ownerOnly: true });
    const executable = await ownedPath(input.executable);
    await fs.access(executable, fs.constants.X_OK);
    profileBindings.push(policy.bindProfile(input, { executable, userDataDir, profilePath, stateDir }, config, profileBindings));
  }
  return policy.configuration({ nodePath, workerPath, sourceRoots, profileBindings, expectedHost: config.expectedHost, expectedUid: config.expectedUid });
}

async function resolveSource(config, source) {
  policy.sourceAbsolute(source);
  const resolved = await fs.realpath(source);
  for (const directory of policy.sourceAncestors(config, resolved)) await ownedPath(directory, { directory: true });
  const manifestPath = path.join(resolved, 'manifest.json');
  policy.sourceManifestStat(statFacts(await fs.lstat(manifestPath)));
  policy.sourceIdentity(extensionIdFromKey(JSON.parse(await fs.readFile(manifestPath, 'utf8')).key));
  return resolved;
}

async function assertOwnReceipt(binding, requestId) {
  const filename = policy.receiptPath(binding, requestId);
  const observed = await fs.lstat(filename).then(stat => ({ stat }), error => ({ error }));
  if (policy.receiptMissing(observed.error)) return;
  policy.receiptFile(statFacts(observed.stat), os.userInfo().uid);
  policy.receiptIdentity(JSON.parse(await fs.readFile(filename, 'utf8')), binding, requestId);
}

// Accepted workers remain detached from the MCP process group. Transport loss
// never sends a signal; only their original durable receipts settle the result.
async function executeWorker(config, request) {
  return new Promise(resolve => {
    let child, started = false, output = { bytes: 0, tooLarge: false, chunks: [] };
    const env = { HOME: os.homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', LANG: 'C', TMPDIR: os.tmpdir() };
    try { child = spawn(config.nodePath, [config.workerPath], { detached: true, stdio: ['pipe', 'pipe', 'pipe'], env }); }
    catch { resolve(policy.processError(request.action, false)); return; }
    child.once('spawn', () => { started = true; });
    child.once('error', () => resolve(policy.processError(request.action, started)));
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => { output = policy.collectOutput(output, chunk); });
    child.once('close', code => resolve(policy.workerEnvelope({ action: request.action, code,
      tooLarge: output.tooLarge, stdout: Buffer.concat(output.chunks).toString('utf8') })));
    child.stdin.end(JSON.stringify(request));
  });
}

export function createNativeExtensionService(configOrLoader) {
  const active = new Map();
  const observations = {
    async source(plan, config) { return { ...plan.request, source: await resolveSource(config, plan.observation.source) }; },
    async receipt(plan) { await assertOwnReceipt(plan.observation.binding, plan.observation.requestId); return plan.request; },
  };
  async function call(args) {
    let request, config, identity, previous, decision;
    try {
      policy.validateArguments(args);
      config = typeof configOrLoader === 'function' ? await configOrLoader() : configOrLoader;
      const plan = policy.request(args, config, { hostname: os.hostname(), uid: os.userInfo().uid });
      request = await observations[plan.observation.kind](plan, config);
      identity = policy.callIdentity(request);
      previous = active.get(identity.key);
      decision = policy.activeDecision(identity, { hasPrevious: Boolean(previous), previousFingerprint: previous?.fingerprint, activeCount: active.size });
    } catch (error) { return policy.refusal(error); }
    const effects = {
      reuse: () => previous.promise,
      async start() {
        const promise = executeWorker(config, request);
        active.set(identity.key, { fingerprint: identity.fingerprint, promise });
        try { return await promise; } finally { if (active.get(identity.key)?.promise === promise) active.delete(identity.key); }
      },
    };
    return effects[decision.kind]();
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
