import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { connectHub, executeNative } from '../scripts/gptadmin-native-executor.mjs';
import { extensionId } from '../scripts/lib/install-utils.mjs';
import { createExtensionManager } from '../src/extension-manager.mjs';
import { LeaseStore } from '../src/leases.mjs';
import manifest from '../extension/manifest.json' with { type: 'json' };

const OWN_ID = extensionId(manifest);
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-gptadmin-executor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const profile = { id: 'chrome-default', browserId: 'native-browser', expectedHost: 'physical-mac', expectedUid: 501,
    userDataDir: '/Users/native/Chrome', directory: 'Default', executable: '/Applications/Chrome.app/Contents/MacOS/Chrome' };
  const stateDir = '/Users/native/.local/state/bezbrowser-native';
  const token = 'dedicated-test-token-1234567890';
  const config = { schemaVersion: 1, endpoint: 'https://hub.example.invalid/mcp', target: 'mcp:shell:physical-mac:bezbrowser-native-extension',
    authFile: path.join(dir, 'auth'), journalDir: path.join(dir, 'journal'), profiles: [{ profile, stateDir }] };
  const configFile = path.join(dir, 'config.json');
  await fs.writeFile(config.authFile, token + '\n', { mode: 0o600 });
  const saveConfig = () => fs.writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
  await saveConfig();
  const identity = { id: profile.id, browserId: profile.browserId, hostname: profile.expectedHost, uid: profile.expectedUid,
    userDataDir: profile.userDataDir, directory: profile.directory, executable: profile.executable };
  const proof = { live: 'verified', extension: { id: OWN_ID }, browserId: profile.browserId, runtimeCodeVersion: '0.4.4',
    previousBootId: 'old-worker', bootId: 'new-worker', epoch: 'new-connection',
    chatInbox: { schemaVersion: 1, queueId: 'native.queue', revision: 3, pending: 0 } };
  const stage = { action: 'update_files', requestId: 'operation-1', profile: identity, extensionId: OWN_ID, version: '0.4.4',
    reloadScope: 'extension', afterFingerprint: 'a'.repeat(64), requiresBridgeReload: true };
  const completed = { ...stage, requiresBridgeReload: false, reloadEvidence: { method: 'own-extension-runtime-proof',
    runtimeCodeVersion: proof.runtimeCodeVersion, previousBootId: proof.previousBootId, bootId: proof.bootId, epoch: proof.epoch,
    chatInbox: { ...proof.chatInbox } } };
  const request = action => ({ version: 1, action, requestId: 'operation-1', profile, stateDir,
    ...(action === 'update_files' ? { extensionId: OWN_ID, source: '/Users/native/releases/0.4.4/extension',
      bridgeReload: true, browserConnected: true, updateMode: 'files', fileScope: ['Default'] }
      : action === 'confirm_update_files' ? { extensionId: OWN_ID, runtimeProof: structuredClone(proof) } : {}) });
  const status = (state, result) => ({ status: state, requestId: stage.requestId, profile: identity,
    ...(result ? { result } : {}), ...(state === 'unknown' ? { error: { code: 'REQUEST_NOT_FOUND', message: 'No durable receipt yet.' } } : {}) });
  const envelope = result => ({ ok: true, result });
  const child = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: false });
  let handler = async wire => envelope(wire.action === 'status' ? status('awaiting_reload', stage) : wire.action === 'confirm_update_files' ? completed : stage);
  const calls = [];
  const connect = async () => ({ callTool: async (tool, options) => {
    assert.equal(tool.name, 'exec'); assert.equal(tool.arguments.call.target, config.target);
    assert.equal(tool.arguments.call.tool, 'native_extension'); assert.ok(options.timeout >= 1000);
    assert.equal(tool.arguments.code, undefined);
    const wire = structuredClone(tool.arguments.call.args); calls.push(wire);
    return { structuredContent: { calls: 1, status: 'completed', result: child(await handler(wire)) } };
  }, close: async () => {} });
  const invoke = (value, seam = connect) => executeNative(configFile, typeof value === 'string' ? value : JSON.stringify(value), { connect: seam });
  const journal = async () => {
    const files = await fs.readdir(config.journalDir);
    return JSON.parse(await fs.readFile(path.join(config.journalDir, files.find(name => name.endsWith('.json'))), 'utf8'));
  };
  return { dir, config, configFile, profile, identity, stateDir, token, proof, stage, completed, request, status, envelope, child,
    calls, connect, invoke, saveConfig, journal, handle: value => { handler = value; } };
}

test('one file stage uses the fixed narrow tool and replays its durable receipt', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.invoke(f.request('update_files')), f.envelope(f.stage));
  assert.deepEqual(f.calls, [{ action: 'update_files', profileId: f.profile.id, requestId: 'operation-1',
    source: '/Users/native/releases/0.4.4/extension', fileScope: ['Default'] }]);
  assert.equal((await f.invoke(f.request('update_files'))).ok, true); assert.equal(f.calls.length, 1);
  const journal = await f.journal(); assert.equal(journal.stages.update_files.phase, 'completed');
  assert.equal(journal.stages.update_files.requestHash.length, 64);
  const raw = JSON.stringify(journal);
  for (const secret of [f.token, f.config.endpoint, f.config.authFile, '"source"', '"stateDir"']) assert.ok(!raw.includes(secret));
});

test('existing manager nativeId mapping reaches the wrapper without renaming physical identity', async t => {
  const f = await fixture(t), bridge = new EventEmitter();
  bridge.list = () => []; bridge.resolve = () => { throw new Error('offline fixture'); };
  const central = { ...f.profile, id: 'm1-chrome-default', nativeId: f.profile.id, stateDir: f.stateDir,
    executor: { command: process.execPath, args: [] } };
  const store = new LeaseStore(path.join(f.dir, 'manager-state'));
  const manager = createExtensionManager({ profiles: [central], store, bridge,
    profileOperation: (_ids, action) => action(), runWorker: async (_configured, request) => {
      assert.equal(request.profile.id, f.profile.id); assert.equal(request.profile.nativeId, undefined);
      assert.equal(request.profile.executor, undefined); assert.equal(request.stateDir, f.stateDir);
      const response = await f.invoke(request);
      if (!response.ok) throw Object.assign(new Error(response.error.message), response.error);
      return response.result;
    } });
  f.handle(async wire => f.envelope({ ...f.status('unknown'), requestId: wire.requestId }));
  try {
    const result = await manager.call('status', { profileId: central.id, requestId: 'original-native-update' }, { principal: 'daemon' });
    assert.equal(result.profileId, central.id); assert.equal(result.profile.id, f.profile.id);
    assert.equal(f.calls[0].profileId, 'chrome-default'); assert.equal(f.calls[0].action, 'status');
  } finally { await manager.close(); store.close(); }
});

test('accepted then lost never repeats the mutation when native status has no receipt yet', async t => {
  const f = await fixture(t); let accepted = 0;
  f.handle(async wire => {
    if (wire.action === 'update_files') { accepted++; throw new Error('lost ' + f.config.endpoint + ' Bearer ' + f.token); }
    return f.envelope(f.status('unknown'));
  });
  for (let i = 0; i < 3; i++) {
    const value = await f.invoke(f.request('update_files'));
    assert.equal(value.error.code, 'OUTCOME_UNKNOWN'); assert.ok(!JSON.stringify(value).includes(f.token));
  }
  assert.equal(accepted, 1); assert.deepEqual(f.calls.map(value => value.action), ['update_files', 'status', 'status']);
  f.handle(async () => f.envelope(f.status('awaiting_reload', f.stage)));
  assert.deepEqual(await f.invoke(f.request('update_files')), f.envelope(f.stage));
  assert.equal(accepted, 1);
});

test('a later invocation recovers the original durable result after response loss', async t => {
  const f = await fixture(t);
  f.handle(async () => { throw new Error('connection closed after native admission'); });
  assert.equal((await f.invoke(f.request('update_files'))).error.code, 'OUTCOME_UNKNOWN');
  assert.equal((await f.journal()).stages.update_files.phase, 'unknown');
  f.handle(async () => f.envelope(f.status('completed', f.completed)));
  assert.deepEqual(await f.invoke(f.request('update_files')), f.envelope(f.completed));
  assert.deepEqual(f.calls.map(value => value.action), ['update_files', 'status']);
});

test('lost status transport cannot turn an uncertain mutation into a definite failure', async t => {
  const f = await fixture(t);
  f.handle(async () => { throw new Error('transport failed ' + f.config.endpoint + ' ' + f.token); });
  await f.invoke(f.request('update_files'));
  const result = await f.invoke(f.request('update_files'));
  assert.equal(result.error.code, 'OUTCOME_UNKNOWN'); assert.equal(result.error.details.outcomeUnknown, true);
  assert.ok(!JSON.stringify(result).includes(f.token));
});

test('accepted mutation remains unknown when final and unknown receipt writes both fail', async t => {
  const f = await fixture(t); let failedWrites = 0;
  const rename = fs.rename.bind(fs);
  f.handle(async () => {
    t.mock.method(fs, 'rename', async (from, to) => {
      if (path.dirname(to) === f.config.journalDir && to.endsWith('.json')) {
        failedWrites++;
        throw Object.assign(new Error('protected receipt ' + f.token), { code: 'EACCES' });
      }
      return rename(from, to);
    });
    return f.envelope(f.stage);
  });
  const result = await f.invoke(f.request('update_files'));
  assert.equal(result.error.code, 'OUTCOME_UNKNOWN'); assert.equal(result.error.details.outcomeUnknown, true);
  assert.equal(failedWrites, 2); assert.equal(f.calls.length, 1);
  assert.equal((await f.journal()).stages.update_files.phase, 'dispatching');
  assert.ok(!JSON.stringify(result).includes(f.token));
});

test('changed target or payload binding cannot dispatch the same operation again', async t => {
  const f = await fixture(t);
  await f.invoke(f.request('update_files'));
  const changed = f.request('update_files'); changed.source = '/Users/native/releases/other/extension';
  assert.equal((await f.invoke(changed)).error.details.outcomeUnknown, true);
  f.config.target = 'mcp:shell:other-mac:bezbrowser-native-extension'; await f.saveConfig();
  assert.equal((await f.invoke(f.request('update_files'))).error.details.outcomeUnknown, true);
  assert.equal(f.calls.length, 1);
});

test('status without a local record reserves that request for recovery, not a fresh send', async t => {
  const f = await fixture(t); f.handle(async () => f.envelope(f.status('unknown')));
  assert.equal((await f.invoke(f.request('status'))).result.status, 'unknown');
  assert.equal((await f.invoke(f.request('update_files'))).error.code, 'OUTCOME_UNKNOWN');
  assert.deepEqual(f.calls.map(value => value.action), ['status', 'status']);
});

test('stage and confirm share requestId but only completed native proof settles uncertain confirm', async t => {
  const f = await fixture(t);
  await f.invoke(f.request('update_files'));
  f.handle(async wire => {
    if (wire.action === 'confirm_update_files') throw new Error('accepted confirmation, reply lost');
    return f.envelope(f.status('awaiting_reload', f.stage));
  });
  assert.equal((await f.invoke(f.request('confirm_update_files'))).error.code, 'OUTCOME_UNKNOWN');
  assert.equal((await f.invoke(f.request('confirm_update_files'))).error.code, 'OUTCOME_UNKNOWN');
  const freshObservation = f.request('confirm_update_files'); freshObservation.runtimeProof.chatInbox.revision = 8;
  f.handle(async () => f.envelope(f.status('completed', f.completed)));
  assert.deepEqual(await f.invoke(freshObservation), f.envelope(f.completed));
  assert.deepEqual(f.calls.map(value => value.action), ['update_files', 'confirm_update_files', 'status', 'status']);
  assert.equal((await f.journal()).stages.confirm_update_files.phase, 'completed');
});

test('a completed confirmation also updates the earlier stage receipt', async t => {
  const f = await fixture(t);
  await f.invoke(f.request('update_files')); await f.invoke(f.request('confirm_update_files'));
  const result = await f.invoke(f.request('update_files'));
  assert.equal(result.result.requiresBridgeReload, false);
  assert.equal(f.calls.length, 2);
});

test('completed status with a different original runtime proof stays unknown', async t => {
  const f = await fixture(t); await f.invoke(f.request('update_files'));
  f.handle(async () => { throw new Error('lost confirmation'); });
  await f.invoke(f.request('confirm_update_files'));
  const changed = structuredClone(f.completed); changed.reloadEvidence.bootId = 'some-other-worker';
  f.handle(async () => f.envelope(f.status('completed', changed)));
  const result = await f.invoke(f.request('status'));
  assert.equal(result.error?.code, 'OUTCOME_UNKNOWN');
  assert.notEqual((await f.journal()).stages.confirm_update_files.phase, 'completed');
});

test('actual-shaped manager proof is validated and projected to the child schema', async t => {
  const f = await fixture(t); await f.invoke(f.request('update_files'));
  const request = f.request('confirm_update_files');
  request.runtimeProof.nativeReceipt = true;
  Object.assign(request.runtimeProof.extension, { name: 'Bezbrowser', version: '0.4.4', enabled: true,
    installType: 'development', permissions: ['debugger', 'tabs'], hostPermissions: ['<all_urls>'] });
  assert.equal((await f.invoke(request)).ok, true);
  assert.deepEqual(f.calls[1].runtimeProof, f.proof);
  assert.deepEqual(Object.keys(f.calls[1]).sort(), ['action', 'profileId', 'requestId', 'runtimeProof']);
});

test('installed MCP SDK carries the actual manager proof through strict exec and child schemas', async t => {
  const f = await fixture(t), observed = [];
  const proofSchema = z.object({ live: z.literal('verified'), extension: z.object({ id: z.literal(OWN_ID) }).strict(),
    browserId: z.string(), runtimeCodeVersion: z.string(), previousBootId: z.string(), bootId: z.string(), epoch: z.string(),
    chatInbox: z.object({ schemaVersion: z.literal(1), queueId: z.string(), revision: z.number(), pending: z.number() }).strict() }).strict();
  const connect = async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = new McpServer({ name: 'gptadmin-contract-fixture', version: '1' });
    server.registerTool('exec', { inputSchema: z.object({ call: z.object({ target: z.literal(f.config.target), tool: z.literal('native_extension'),
      args: z.object({ action: z.enum(['update_files', 'confirm_update_files', 'status']), profileId: z.literal(f.profile.id), requestId: z.string(),
        source: z.string().optional(), fileScope: z.array(z.string()).optional(), runtimeProof: proofSchema.optional() }).strict() }).strict(),
      max_calls: z.literal(1), max_output_bytes: z.number(), timeout_ms: z.number() }).strict() }, async ({ call }) => {
      observed.push(call.args);
      const envelope = f.envelope(call.args.action === 'confirm_update_files' ? f.completed : f.stage);
      const result = { calls: 1, status: 'completed', result: f.child(envelope) };
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    });
    await server.connect(serverTransport);
    const client = new Client({ name: 'wrapper-contract-test', version: '1' });
    await client.connect(clientTransport); t.after(() => server.close());
    return client;
  };
  assert.equal((await f.invoke(f.request('update_files'), connect)).ok, true);
  const request = f.request('confirm_update_files');
  request.runtimeProof.nativeReceipt = true;
  Object.assign(request.runtimeProof.extension, { name: 'Bezbrowser', version: '0.4.4', enabled: true, installType: 'development', permissions: ['debugger'] });
  assert.equal((await f.invoke(request, connect)).ok, true);
  assert.deepEqual(observed[1].runtimeProof, f.proof);
});

test('installed HTTP client sends static auth once and disables redirect and auth retry', async () => {
  const token = 'isolated-sdk-test-token-123456';
  const endpoint = 'https://hub.example.invalid/mcp';
  const sent = [];
  const fetch = async (url, init) => {
    assert.equal(String(url), endpoint); assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + token);
    if (init.method === 'GET') return new Response('', { status: 405 });
    const message = JSON.parse(init.body); sent.push(message.method);
    if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id,
      result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } });
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
    assert.equal(message.method, 'tools/call');
    return new Response('private transport error', { status: 401 });
  };
  const client = await connectHub({ endpoint, timeoutMs: 2000 }, token, { fetch });
  try { await assert.rejects(client.callTool({ name: 'exec', arguments: { call: { target: 'fixed', tool: 'native_extension', args: {} } } }, { timeout: 2000 })); }
  finally { await client.close(); }
  assert.equal(sent.filter(method => method === 'tools/call').length, 1);
});

test('contradictory manager metadata is rejected before projection and dispatch', async t => {
  const f = await fixture(t);
  const request = f.request('confirm_update_files'); request.runtimeProof.nativeReceipt = false;
  assert.equal((await f.invoke(request)).ok, false); assert.equal(f.calls.length, 0);
  request.runtimeProof.nativeReceipt = true; request.runtimeProof.extension.enabled = false;
  assert.equal((await f.invoke(request)).ok, false); assert.equal(f.calls.length, 0);
});

test('wrong profile, host, uid, requestId or incomplete native result never becomes success', async t => {
  for (const mutate of [value => { value.profile.id = 'other'; }, value => { value.profile.hostname = 'other'; },
    value => { value.profile.uid++; }, value => { value.requestId = 'other'; }, value => { delete value.afterFingerprint; }]) {
    const f = await fixture(t), result = structuredClone(f.stage); mutate(result); f.handle(async () => f.envelope(result));
    assert.equal((await f.invoke(f.request('update_files'))).error.code, 'OUTCOME_UNKNOWN');
  }
});

test('partial, malformed and unstructured Hub output is unknown, without searching text', async t => {
  const outputs = [
    { structuredContent: { calls: 1, status: 'failed', error: { code: 'forbidden', message: 'A nested MCP invocation was refused.' } } },
    { structuredContent: { status: 'running', handle: 'not-a-native-receipt' } },
    { structuredContent: { status: 'completed', result: { complete: false, source: 'content-handle' } } },
    { structuredContent: { status: 'completed', result: { content: [{ type: 'text', text: '{"ok":true}' }] } } },
    { structuredContent: { status: 'completed', result: { ok: true, result: 'malformed' } } },
  ];
  for (const output of outputs) {
    const f = await fixture(t);
    const connect = async () => ({ callTool: async () => output, close: async () => {} });
    assert.equal((await f.invoke(f.request('update_files'), connect)).error.code, 'OUTCOME_UNKNOWN');
  }
});

test('documented facade-unwrapped worker envelope is also accepted', async t => {
  const f = await fixture(t);
  const connect = async () => ({ callTool: async () => ({ structuredContent: { status: 'completed', result: f.envelope(f.stage) } }), close: async () => {} });
  assert.equal((await f.invoke(f.request('update_files'), connect)).ok, true);
});

test('native error strings, URLs and auth values never enter returned errors or journal', async t => {
  const f = await fixture(t);
  f.handle(async () => ({ ok: false, error: { code: 'OPERATION_OUTCOME_UNKNOWN', message: f.config.endpoint + ' Bearer ' + f.token,
    details: { outcomeUnknown: true, authorization: f.token, url: f.config.endpoint } } }));
  const value = await f.invoke(f.request('update_files')), saved = await f.journal();
  assert.equal(value.error.code, 'OUTCOME_UNKNOWN');
  for (const text of [JSON.stringify(value), JSON.stringify(saved)]) {
    assert.ok(!text.includes(f.token)); assert.ok(!text.includes(f.config.endpoint)); assert.ok(!text.includes('authorization'));
  }
});

test('known child refusal crosses the facade as native outcome data, not a failed MCP call', async t => {
  const f = await fixture(t); let calls = 0;
  const refusal = { ok: false, error: { code: 'NATIVE_SOURCE_REFUSED', message: 'Managed source admission refused.' } };
  const connect = async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = new McpServer({ name: 'facade-native-refusal-contract', version: '1' });
    server.registerTool('exec', { inputSchema: z.object({ call: z.object({ target: z.literal(f.config.target), tool: z.literal('native_extension'),
      args: z.object({ action: z.literal('update_files'), profileId: z.string(), requestId: z.string(), source: z.string(), fileScope: z.array(z.string()) }).strict() }).strict(),
      max_calls: z.literal(1), max_output_bytes: z.number(), timeout_ms: z.number() }).strict() }, async () => {
      calls++;
      const child = f.child(refusal);
      // GPTAdmin marks any failed nested MCP tool invocation as status=failed.
      // These projected fields match the captured facade failure boundary;
      // absence of a native result cannot be repaired by parsing error text.
      const result = child.isError ? { calls: 1, status: 'failed' } : { calls: 1, status: 'completed', result: child };
      return { isError: child.isError, content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    });
    await server.connect(serverTransport);
    const client = new Client({ name: 'native-refusal-contract-test', version: '1' });
    await client.connect(clientTransport); t.after(() => server.close());
    return client;
  };
  const result = await f.invoke(f.request('update_files'), connect);
  assert.equal(result.ok, false); assert.equal(result.error.details.outcomeUnknown, false);
  assert.equal(result.error.code, 'NATIVE_SOURCE_REFUSED');
  assert.equal((await f.journal()).stages.update_files.phase, 'completed');
  assert.deepEqual(await f.invoke(f.request('update_files'), connect), result);
  assert.equal(calls, 1);
});

test('a native success containing auth material is refused without persisting it', async t => {
  const f = await fixture(t); f.handle(async () => f.envelope({ ...f.stage, diagnostic: f.token }));
  assert.equal((await f.invoke(f.request('update_files'))).error.code, 'OUTCOME_UNKNOWN');
  assert.ok(!JSON.stringify(await f.journal()).includes(f.token));
});

test('private config, exact profile and action limits reject before network dispatch', async t => {
  const f = await fixture(t);
  const wrong = f.request('update_files'); wrong.profile = { ...wrong.profile, expectedUid: 0 };
  assert.equal((await f.invoke(wrong)).ok, false);
  assert.equal((await f.invoke({ ...f.request('update_files'), action: 'reload' })).ok, false);
  assert.equal((await f.invoke({ ...f.request('status'), recoverStale: true })).ok, false);
  await fs.chmod(f.configFile, 0o644);
  assert.equal((await f.invoke(f.request('update_files'))).ok, false);
  assert.equal(f.calls.length, 0);
});

test('concurrent copies dispatch one mutation and leave the other uncertain', async t => {
  const f = await fixture(t); let release;
  const gate = new Promise(resolve => { release = resolve; });
  f.handle(async () => { await gate; return f.envelope(f.stage); });
  const first = f.invoke(f.request('update_files'));
  while (!f.calls.length) await new Promise(resolve => setImmediate(resolve));
  const second = await f.invoke(f.request('update_files'));
  assert.equal(second.error.code, 'OUTCOME_UNKNOWN'); release();
  assert.equal((await first).ok, true); assert.equal(f.calls.length, 1);
});

test('CLI emits exactly one safe JSON worker envelope for malformed input', async () => {
  const script = new URL('../scripts/gptadmin-native-executor.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(script), '--config', '/missing/config'], { input: '{malformed', encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0);
  const lines = result.stdout.trim().split('\n'); assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).ok, false);
});
