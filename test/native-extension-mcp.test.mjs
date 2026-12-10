import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { loadNativeExtensionConfig, createNativeExtensionService, NATIVE_EXTENSION_TOOL } from '../src/native-extension-mcp.mjs';
import { verifyProfileBinding } from '../scripts/extension-worker.mjs';
import { extensionIdFromKey } from '../src/extension-sources.mjs';
import bridgeManifest from '../extension/manifest.json' with { type: 'json' };

const workerPath = fileURLToPath(new URL('../scripts/extension-worker.mjs', import.meta.url));
const childPath = fileURLToPath(new URL('../scripts/native-extension-mcp.mjs', import.meta.url));
const ownId = extensionIdFromKey(bridgeManifest.key);
const sha = value => createHash('sha256').update(value).digest('hex');

async function fixture(t, { largeSource = false } = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-native-mcp-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // Keep runtime ownership and permissions inside this fixture, independent
  // of the host Node and the test runner's umask.
  const pinnedNode = path.join(root, 'node');
  await fs.copyFile(process.execPath, pinnedNode, fs.constants.COPYFILE_FICLONE);
  await fs.chmod(pinnedNode, 0o700);
  const userDataDir = path.join(root, 'browser'), stateDir = path.join(root, 'state');
  await fs.mkdir(stateDir, { mode: 0o700 });
  for (const dir of ['Default', 'Profile 4']) await fs.mkdir(path.join(userDataDir, dir), { recursive: true, mode: 0o700 });
  const executable = path.join(root, 'version-browser');
  await fs.writeFile(executable, '#!/bin/sh\nprintf "Google Chrome 157.0.0.0\\n"\n', { mode: 0o700 });
  const profiles = ['Default', 'Profile 4'].map((directory, i) => ({ id: 'native-' + i, browserId: 'bound-browser-' + i,
    browser: 'chrome', executable, userDataDir, directory, stateDir }));
  const binding = await verifyProfileBinding({ ...profiles[0], expectedHost: os.hostname(), expectedUid: os.userInfo().uid });
  const profileRoot = path.join(stateDir, 'profiles', binding.key), target = path.join(profileRoot, 'installed');
  const sourceRoot = path.join(root, 'releases'), source = path.join(sourceRoot, 'next', 'extension');
  await fs.mkdir(target, { recursive: true, mode: 0o700 }); await fs.mkdir(source, { recursive: true, mode: 0o700 });
  const manifest = { name: 'Own bridge fixture', manifest_version: 3, version: '1.0', key: bridgeManifest.key,
    background: { service_worker: 'worker.js' } };
  for (const dir of [target, source]) await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
  await fs.writeFile(path.join(target, 'worker.js'), 'const generation = 1;', { mode: 0o600 });
  await fs.writeFile(path.join(target, 'bootstrap.json'), '{"testBootstrap":"kept"}', { mode: 0o600 });
  await fs.writeFile(path.join(source, 'worker.js'), 'const generation = 2;' + (largeSource ? '\n//' + 'x'.repeat(8 * 1024 * 1024) : ''),
    { mode: 0o600 });
  await fs.writeFile(path.join(source, 'bootstrap.json'), '{"testBootstrap":"source-must-not-replace"}', { mode: 0o600 });
  const preferences = JSON.stringify({ extensions: { settings: { [ownId]: { location: 4, creation_flags: 38, path: target } } } });
  for (const profile of profiles) await fs.writeFile(path.join(userDataDir, profile.directory, 'Preferences'), preferences, { mode: 0o600 });
  await fs.writeFile(path.join(profileRoot, 'extensions.json'), JSON.stringify({ extensions: { [ownId]: { path: target, managed: true } } }), { mode: 0o600 });
  const configPath = path.join(root, 'native.json');
  const config = { version: 1, expectedHost: os.hostname(), expectedUid: os.userInfo().uid, extensionId: ownId,
    nodePath: pinnedNode, workerPath, sourceRoots: [sourceRoot], profiles };
  await fs.writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const service = createNativeExtensionService(() => loadNativeExtensionConfig(configPath));
  const args = { action: 'update_files', profileId: profiles[0].id, requestId: 'native-mcp-operation', source,
    fileScope: ['Default', 'Profile 4'] };
  const journalPath = path.join(profileRoot, 'operations', sha(args.requestId), 'receipt.json');
  const proof = { live: 'verified', extension: { id: ownId }, browserId: profiles[0].browserId, runtimeCodeVersion: '1.0',
    previousBootId: 'old-boot', bootId: 'new-boot', epoch: 'new-epoch',
    chatInbox: { schemaVersion: 1, queueId: 'existing-queue', revision: 3, pending: 0 } };
  return { root, config, configPath, sourceRoot, source, target, profiles, stateDir, service, args, journalPath, preferences, proof };
}

test('native child refuses foreign profiles, argv, lifecycle and unexposed actions before execution', async t => {
  const f = await fixture(t);
  for (const [args, code] of [
    [{ ...f.args, profileId: 'some-other-profile' }, 'NATIVE_PROFILE_REFUSED'],
    [{ ...f.args, argv: ['-e', 'process.exit()'] }, 'NATIVE_TOOL_INVALID_REQUEST'],
    [{ ...f.args, profile: f.profiles[1] }, 'NATIVE_TOOL_INVALID_REQUEST'],
    [{ ...f.args, stateDir: '/elsewhere' }, 'NATIVE_TOOL_INVALID_REQUEST'],
    [{ ...f.args, extensionId: 'a'.repeat(32) }, 'NATIVE_TOOL_INVALID_REQUEST'],
    [{ ...f.args, lifecycle: 'restart' }, 'NATIVE_TOOL_INVALID_REQUEST'],
    [{ ...f.args, env: { NODE_OPTIONS: '--eval=42' } }, 'NATIVE_TOOL_INVALID_REQUEST'],
    ...['install', 'uninstall', 'reload', 'bootstrap', 'adopt_existing', 'probe'].map(action => [{ ...f.args, action }, 'NATIVE_TOOL_INVALID_REQUEST']),
  ]) assert.equal((await f.service.call(args)).error?.code, code, JSON.stringify({ args, code }));
  await assert.rejects(fs.access(f.journalPath), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(f.target, 'worker.js'), 'utf8'), 'const generation = 1;');
});

test('managed sources reject foreign paths, symlink escapes, URLs and non-own identities', async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, 'outside'); await fs.mkdir(outside, { mode: 0o700 });
  await fs.writeFile(path.join(outside, 'manifest.json'), JSON.stringify(bridgeManifest), { mode: 0o600 });
  const escape = path.join(f.sourceRoot, 'escape'); await fs.symlink(outside, escape);
  for (const source of [outside, escape, 'https://example.test/source.zip', '../relative']) {
    const result = await f.service.call({ ...f.args, source });
    assert.equal(result.error?.code, 'NATIVE_SOURCE_REFUSED', JSON.stringify(result));
  }
  await fs.writeFile(path.join(f.source, 'manifest.json'), JSON.stringify({ ...bridgeManifest, key: Buffer.from('foreign-key').toString('base64') }),
    { mode: 0o600 });
  assert.equal((await f.service.call(f.args)).error?.code, 'NATIVE_SOURCE_REFUSED');
  await assert.rejects(fs.access(f.journalPath), { code: 'ENOENT' });
});

test('protected configuration pins host, UID and allowed physical file scope', async t => {
  const f = await fixture(t);
  for (const fileScope of [['Default', 'Profile 4', 'Foreign'], ['Profile 4']]) {
    assert.equal((await f.service.call({ ...f.args, fileScope })).error?.code, 'NATIVE_SCOPE_REFUSED');
  }
  for (const [patch, code] of [[{ expectedHost: 'another-host' }, 'HOST_MISMATCH'],
    [{ expectedUid: os.userInfo().uid + 1 }, 'UID_MISMATCH']]) {
    await fs.writeFile(f.configPath, JSON.stringify({ ...f.config, ...patch }), { mode: 0o600 });
    await assert.rejects(loadNativeExtensionConfig(f.configPath), { code });
  }
  await fs.writeFile(f.configPath, JSON.stringify(f.config), { mode: 0o600 });
  await fs.chmod(f.configPath, 0o644);
  await assert.rejects(loadNativeExtensionConfig(f.configPath), { code: 'NATIVE_CONFIG_UNPROTECTED' });
  await fs.chmod(f.configPath, 0o600);
  const alias = path.join(f.root, 'alias.json'); await fs.symlink(f.configPath, alias);
  await assert.rejects(loadNativeExtensionConfig(alias), { code: 'NATIVE_CONFIG_UNPROTECTED' });
});

test('independent Profile 4 accepts only itself with seven configured siblings; shared targets require their actual scope', async t => {
  const f = await fixture(t), selected = f.config.profiles[1];
  for (const number of [1, 2, 3, 5, 6, 7]) {
    const directory = 'Profile ' + number;
    await fs.mkdir(path.join(selected.userDataDir, directory), { mode: 0o700 });
    await fs.writeFile(path.join(selected.userDataDir, directory, 'Preferences'), f.preferences, { mode: 0o600 });
    f.config.profiles.push({ ...selected, id: 'sibling-' + number, browserId: 'sibling-browser-' + number, directory });
  }
  const binding = await verifyProfileBinding({ ...selected, expectedHost: f.config.expectedHost, expectedUid: f.config.expectedUid });
  const profileRoot = path.join(selected.stateDir, 'profiles', binding.key), target = path.join(profileRoot, 'installed');
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  await fs.cp(f.target, target, { recursive: true });
  await fs.writeFile(path.join(selected.userDataDir, selected.directory, 'Preferences'), JSON.stringify({
    extensions: { settings: { [ownId]: { location: 4, creation_flags: 38, path: target } } },
  }), { mode: 0o600 });
  await fs.writeFile(path.join(profileRoot, 'extensions.json'), JSON.stringify({ extensions: { [ownId]: { path: target, managed: true } } }), { mode: 0o600 });
  await fs.writeFile(f.configPath, JSON.stringify(f.config), { mode: 0o600 });
  const independent = await f.service.call({ ...f.args, profileId: selected.id, fileScope: ['Profile 4'] });
  assert.equal(independent.ok, true, JSON.stringify(independent));
  assert.equal(independent.result.requiresBridgeReload, true);
  assert.match(await fs.readFile(path.join(target, 'worker.js'), 'utf8'), /^const generation = 2;/);
  assert.equal(await fs.readFile(path.join(f.target, 'worker.js'), 'utf8'), 'const generation = 1;');

  const shared = await fixture(t);
  const refused = await shared.service.call({ ...shared.args, fileScope: ['Default'] });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'SHARED_EXTENSION_DIRECTORY', JSON.stringify(refused));
  assert.equal(await fs.readFile(path.join(shared.target, 'worker.js'), 'utf8'), 'const generation = 1;');
  const complete = await shared.service.call({ ...shared.args, requestId: 'shared-complete-scope' });
  assert.equal(complete.ok, true, JSON.stringify(complete));
  assert.equal(complete.result.requiresBridgeReload, true);
});

test('real native worker stages only own files and same requestId status/confirmation retains the original journal', async t => {
  const f = await fixture(t);
  const staged = await f.service.call(f.args);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  assert.equal(staged.result.requiresBridgeReload, true);
  assert.equal(staged.result.extensionId, ownId);
  assert.equal(staged.result.requestId, f.args.requestId);
  assert.equal(staged.result.profile.id, f.args.profileId);
  assert.equal(staged.result.profile.hostname, os.hostname());
  assert.equal(staged.result.profile.uid, os.userInfo().uid);
  assert.equal(staged.result.journalPath, f.journalPath);
  assert.equal(await fs.readFile(path.join(f.target, 'bootstrap.json'), 'utf8'), '{"testBootstrap":"kept"}');
  for (const profile of f.profiles) assert.equal(await fs.readFile(path.join(profile.userDataDir, profile.directory, 'Preferences'), 'utf8'), f.preferences);
  const statusArgs = { action: 'status', profileId: f.args.profileId, requestId: f.args.requestId };
  const waiting = await f.service.call(statusArgs);
  assert.equal(waiting.result.status, 'awaiting_reload');
  assert.equal(waiting.result.result.requiresBridgeReload, true);
  const confirmed = await f.service.call({ ...statusArgs, action: 'confirm_update_files', runtimeProof: f.proof });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  assert.equal(confirmed.result.requiresBridgeReload, false);
  assert.equal(confirmed.result.journalPath, f.journalPath);
  const terminal = await f.service.call(statusArgs);
  assert.equal(terminal.result.status, 'completed');
  assert.deepEqual(terminal.result.result, confirmed.result);
  const journal = JSON.parse(await fs.readFile(f.journalPath, 'utf8'));
  assert.equal(journal.bridgeBrowserId, f.profiles[0].browserId);
  assert.equal(journal.action, 'update_files');
  assert.deepEqual(journal.signalledPids, []);
  assert.equal(journal.shutdownStarted, undefined);
});

test('proof identity and status cannot confirm or expose a different native lane', async t => {
  const f = await fixture(t);
  const confirm = { action: 'confirm_update_files', profileId: f.args.profileId, requestId: f.args.requestId, runtimeProof: f.proof };
  for (const proof of [{ ...f.proof, browserId: 'foreign-browser' }, { ...f.proof, bootId: f.proof.previousBootId }]) {
    assert.equal((await f.service.call({ ...confirm, runtimeProof: proof })).error?.code, 'NATIVE_PROOF_REFUSED');
  }
  assert.equal((await f.service.call({ ...confirm, runtimeProof: { ...f.proof, extension: { id: 'a'.repeat(32) } } })).error?.code,
    'NATIVE_TOOL_INVALID_REQUEST');
  assert.equal((await f.service.call({ ...confirm, runtimeProof: { ...f.proof, ignoredToken: 'fixture-only' } })).error?.code,
    'NATIVE_TOOL_INVALID_REQUEST');
  const missing = await f.service.call({ action: 'status', profileId: f.args.profileId, requestId: 'never-admitted' });
  assert.equal(missing.ok, true); assert.equal(missing.result.status, 'unknown');
  assert.equal(missing.result.error.code, 'REQUEST_NOT_FOUND');
  await f.service.call(f.args);
  const journal = JSON.parse(await fs.readFile(f.journalPath, 'utf8'));
  await fs.writeFile(f.journalPath, JSON.stringify({ ...journal, action: 'install' }), { mode: 0o600 });
  assert.equal((await f.service.call({ action: 'status', profileId: f.args.profileId, requestId: f.args.requestId })).error?.code,
    'NATIVE_RECEIPT_REFUSED');
});

function stdio(configPath) {
  const child = spawn(process.execPath, [childPath, '--config', configPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = [], pending = new Map(); let buffer = '', stderr = '', nextId = 0;
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      const response = JSON.parse(line); messages.push(response);
      const waiter = pending.get(response.id); if (waiter) { pending.delete(response.id); waiter.resolve(response); }
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      for (const waiter of pending.values()) waiter.reject(new Error('stdio child exited before response: ' + stderr));
      pending.clear(); resolve({ code, signal, stderr });
    });
  });
  const send = message => child.stdin.write(JSON.stringify(message) + '\n');
  return { child, messages, exit, send,
    request(method, params) {
      const id = ++nextId;
      const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      send({ jsonrpc: '2.0', id, method, params });
      return result;
    },
  };
}
async function initialize(client) {
  const result = await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'native-child-contract-test', version: '1' } });
  assert.equal(result.error, undefined, JSON.stringify(result));
  client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

test('SDK stdio lists one narrow tool and preserves the exact native structured envelope', { timeout: 10000 }, async t => {
  const f = await fixture(t), client = stdio(f.configPath);
  t.after(() => client.child.kill());
  await initialize(client);
  const listed = await client.request('tools/list', {});
  assert.deepEqual(listed.result.tools.map(tool => tool.name), [NATIVE_EXTENSION_TOOL]);
  const response = await client.request('tools/call', { name: NATIVE_EXTENSION_TOOL,
    arguments: { action: 'status', profileId: f.args.profileId, requestId: 'missing-over-stdio' } });
  const envelope = response.result.structuredContent;
  assert.equal(envelope.ok, true); assert.equal(envelope.result.status, 'unknown');
  assert.deepEqual(JSON.parse(response.result.content[0].text), envelope);
  assert.equal(response.result.isError, false);
  const invalid = await client.request('tools/call', { name: NATIVE_EXTENSION_TOOL, arguments: { ...f.args, action: 'reload' } });
  assert.equal(invalid.result.structuredContent.error.code, 'NATIVE_TOOL_INVALID_REQUEST');
  assert.equal(invalid.result.structuredContent.ok, false);
  assert.equal(invalid.result.isError, false);
  const unknownTool = await client.request('tools/call', { name: 'shell_exec', arguments: {} });
  assert.equal(unknownTool.error.code, -32602);
  assert.equal(unknownTool.result, undefined);
  const brokenWorker = await workerFixture(f.root, 'stdio-lost-receipt',
    'for await (const chunk of process.stdin) {}\nprocess.stdout.write("not-a-native-receipt");\n');
  await fs.writeFile(f.configPath, JSON.stringify({ ...f.config,
    workerPath: path.join(brokenWorker, 'scripts', 'extension-worker.mjs') }), { mode: 0o600 });
  const uncertain = await client.request('tools/call', { name: NATIVE_EXTENSION_TOOL, arguments: f.args });
  assert.equal(uncertain.result.isError, false);
  assert.equal(uncertain.result.structuredContent.ok, false);
  assert.equal(uncertain.result.structuredContent.error.code, 'OUTCOME_UNKNOWN');
  assert.equal(uncertain.result.structuredContent.error.details.outcomeUnknown, true);
  assert.equal(uncertain.result.structuredContent.error.details.actionMayHaveOccurred, true);
  client.child.stdin.end();
  const exit = await client.exit;
  assert.equal(exit.code, 0, exit.stderr); assert.equal(exit.stderr, '');
});

test('modern MCP stdio exposes the same native envelope without a task wrapper', { timeout: 10000 }, async t => {
  const f = await fixture(t), client = stdio(f.configPath);
  t.after(() => client.child.kill());
  const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {} };
  const discovery = await client.request('server/discover', { _meta });
  assert.equal(discovery.error, undefined, JSON.stringify(discovery));
  assert.ok(discovery.result.capabilities.tools);
  const result = await client.request('tools/call', { _meta, name: NATIVE_EXTENSION_TOOL,
    arguments: { action: 'status', profileId: f.args.profileId, requestId: 'modern-status' } });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.result.resultType, 'complete');
  assert.equal(result.result.structuredContent.ok, true);
  assert.equal(result.result.structuredContent.result.status, 'unknown');
  assert.deepEqual(JSON.parse(result.result.content[0].text), result.result.structuredContent);
  const invalid = await client.request('tools/call', { _meta, name: NATIVE_EXTENSION_TOOL, arguments: { ...f.args, action: 'reload' } });
  assert.equal(invalid.result.resultType, 'complete');
  assert.equal(invalid.result.isError, false);
  assert.equal(invalid.result.structuredContent.ok, false);
  assert.equal(invalid.result.structuredContent.error.code, 'NATIVE_TOOL_INVALID_REQUEST');
  client.child.stdin.end();
  const exit = await client.exit;
  assert.equal(exit.code, 0, exit.stderr); assert.equal(exit.stderr, '');
});

test('accepted real worker survives RPC cancellation and stdio loss; recovery reads only original native status', { timeout: 15000 }, async t => {
  const f = await fixture(t, { largeSource: true }), client = stdio(f.configPath);
  t.after(() => client.child.kill());
  await initialize(client);
  client.send({ jsonrpc: '2.0', id: 100, method: 'tools/call', params: { name: NATIVE_EXTENSION_TOOL, arguments: f.args } });
  const deadline = Date.now() + 5000;
  let journal;
  while (Date.now() < deadline) {
    try { journal = JSON.parse(await fs.readFile(f.journalPath, 'utf8')); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await delay(5);
  }
  assert.ok(journal, 'native journal must precede deliberate transport loss');
  assert.equal(client.messages.some(message => message.id === 100), false, 'the tool reply must still be outstanding');
  client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 100, reason: 'fixture caller disconnected' } });
  client.child.stdin.end();
  const exited = await client.exit;
  assert.equal(exited.code, 0, exited.stderr); assert.equal(exited.stderr, '');
  const status = await f.service.call({ action: 'status', profileId: f.args.profileId, requestId: f.args.requestId });
  assert.equal(status.ok, true, JSON.stringify(status));
  assert.equal(status.result.status, 'awaiting_reload');
  assert.equal(status.result.result.requiresBridgeReload, true);
  assert.equal(status.result.journalPath, f.journalPath);
  const after = JSON.parse(await fs.readFile(f.journalPath, 'utf8'));
  assert.equal(after.owner.pid, journal.owner.pid);
  assert.equal(after.startedAt, journal.startedAt);
  assert.equal(after.requestHash, journal.requestHash);
  assert.deepEqual(await fs.readdir(path.dirname(path.dirname(f.journalPath))), [sha(f.args.requestId)]);
  assert.match(await fs.readFile(path.join(f.target, 'worker.js'), 'utf8'), /^const generation = 2;/);
});

async function workerFixture(root, label, script) {
  const release = path.join(root, 'worker-releases', label);
  await fs.mkdir(path.join(release, 'scripts'), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(release, 'extension'), { mode: 0o700 });
  await fs.writeFile(path.join(release, 'scripts', 'extension-worker.mjs'), script, { mode: 0o600 });
  await fs.writeFile(path.join(release, 'extension', 'manifest.json'), JSON.stringify(bridgeManifest), { mode: 0o600 });
  await fs.writeFile(path.join(release, 'package.json'), JSON.stringify({ name: 'bezbrowser-server-mcp', version: '0.4.3' }), { mode: 0o600 });
  return release;
}

test('one live stdio child observes protected config switch and later current advancement', { timeout: 10000 }, async t => {
  const f = await fixture(t), client = stdio(f.configPath);
  t.after(() => client.child.kill());
  await initialize(client);
  const request = () => client.request('tools/call', { name: NATIVE_EXTENSION_TOOL,
    arguments: { action: 'status', profileId: f.args.profileId, requestId: 'native-switch' } });
  const initial = await request();
  assert.equal(initial.result.structuredContent.result.status, 'unknown');
  const releases = [];
  for (const label of ['first', 'second']) {
    const script = `import { runExtensionWorker } from ${JSON.stringify(new URL('../scripts/extension-worker.mjs', import.meta.url).href)};
let input = ''; for await (const chunk of process.stdin) input += chunk;
const value = await runExtensionWorker(JSON.parse(input));
if (value.ok) value.result.workerGeneration = ${JSON.stringify(label)};
process.stdout.write(JSON.stringify(value) + '\\n');\n`;
    releases.push(await workerFixture(f.root, label, script));
  }
  const current = path.join(f.root, 'worker-current');
  await fs.symlink(releases[0], current);
  const nextConfig = path.join(f.root, 'native-next.json');
  await fs.writeFile(nextConfig, JSON.stringify({ ...f.config, workerPath: path.join(current, 'scripts', 'extension-worker.mjs') }), { mode: 0o600 });
  await fs.rename(nextConfig, f.configPath);
  const first = await request();
  assert.equal(first.result.structuredContent.result.workerGeneration, 'first');
  await fs.symlink(releases[1], current + '-next'); await fs.rename(current + '-next', current);
  const second = await request();
  assert.equal(second.result.structuredContent.result.workerGeneration, 'second');
  assert.equal(second.result.structuredContent.result.requestId, 'native-switch');
  client.child.stdin.end();
  const exit = await client.exit;
  assert.equal(exit.code, 0, exit.stderr); assert.equal(exit.stderr, '');
});

test('oversized, diagnostic-contaminated and secret-bearing native output stays unknown without echoing diagnostics', async t => {
  const f = await fixture(t);
  const scripts = [
    `process.stdout.write('x'.repeat(300 * 1024));`,
    `process.stdout.write('debug-line\\n' + JSON.stringify({ok:true,result:{status:'completed'}}));`,
    `process.stdout.write(JSON.stringify({ok:true,result:{deviceKey:'fixture-secret'}}));`,
    `process.stderr.write('fixture-stderr-secret'); process.exitCode = 1;`,
    `process.stdout.write(JSON.stringify({ok:false,error:{code:'NATIVE_WORKER_FAILED',message:'fixture-exception-secret'}}));`,
  ];
  for (const [index, script] of scripts.entries()) {
    const release = await workerFixture(f.root, 'invalid-' + index,
      `for await (const chunk of process.stdin) {}\n${script}\n`);
    await fs.writeFile(f.configPath, JSON.stringify({ ...f.config, workerPath: path.join(release, 'scripts', 'extension-worker.mjs') }), { mode: 0o600 });
    const result = await f.service.call({ ...f.args, requestId: 'invalid-output-' + index });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'OUTCOME_UNKNOWN', JSON.stringify(result));
    assert.equal(result.error.details.actionMayHaveOccurred, true);
    assert.doesNotMatch(JSON.stringify(result), /fixture-|debug-line/);
  }
  const status = await f.service.call({ action: 'status', profileId: f.args.profileId, requestId: f.args.requestId });
  assert.equal(status.error.code, 'NATIVE_STATUS_UNAVAILABLE');
  assert.equal(status.error.details.actionMayHaveOccurred, false);
  const old = await workerFixture(f.root, 'old-worker', 'throw new Error("must never start");');
  await fs.writeFile(path.join(old, 'package.json'), JSON.stringify({ name: 'bezbrowser-server-mcp', version: '0.4.2' }), { mode: 0o600 });
  await fs.writeFile(f.configPath, JSON.stringify({ ...f.config, workerPath: path.join(old, 'scripts', 'extension-worker.mjs') }), { mode: 0o600 });
  assert.equal((await f.service.call(f.args)).error.code, 'NATIVE_WORKER_VERSION_REFUSED');
});
