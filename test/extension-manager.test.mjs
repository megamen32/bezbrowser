import { FIRST_EXTENSION_ID } from '../src/own-extension.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { hostname, tmpdir, userInfo } from 'node:os';
import { createHash } from 'node:crypto';
import { runExtensionWorker as nativeWorker } from '../scripts/extension-worker.mjs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeExtensionProfiles, runExtensionWorker, createExtensionManager } from '../src/extension-manager.mjs';
import { discoveredProfileEntries } from '../src/extension-manager-policy.mjs';
import { createBrowserService } from '../src/browser.mjs';
import { LeaseStore, BrowserError } from '../src/leases.mjs';

const extensionId = 'a'.repeat(32);
const nativeResult = { extensionId, version: '1.0', enabled: true };
const profile = overrides => ({ id: 'fixture', expectedHost: 'browser-host', expectedUid: 1000,
  userDataDir: '/profiles/chrome', directory: 'Default', browser: 'chrome',
  executor: { command: process.execPath, args: [] }, ...overrides });

// Mirrors the extension's chat bridge: every chat operation needs a trusted agentId.
function trustedInbox(args) {
  if (typeof args?.agentId !== 'string' || !args.agentId.trim())
    throw new BrowserError('INVALID_ARGUMENT', 'trusted agentId must be a nonempty string of at most 256 characters.');
  return { schemaVersion: 1, queueId: 'fixture', revision: 0, pending: 0 };
}
class Bridge extends EventEmitter {
  constructor(ids = []) { super(); this.connections = new Map(ids.map(browserId => [browserId, { browserId, epoch: 'fixture' }])); }
  resolve(id) { if (!id && this.connections.size === 1) return [...this.connections.values()][0];
    const result = this.connections.get(id); if (!result) throw new BrowserError('BROWSER_NOT_CONNECTED', 'offline'); return result; }
  list() { return [...this.connections.values()]; }
  setLease() {}
  async command({ operation, args }) {
    if (operation === 'extensions.get') return { extension: { id: args.extensionId, version: '1.0', enabled: true } };
    if (operation === 'extensions.list') return { extensions: [{ id: extensionId }] };
    if (operation === 'tabs.list') return [{ tabId: 1 }];
    if (operation === 'status') return { extensionId: 'mhomnhlegnokooemahgpeambkjdcjcni',
      runtimeCodeVersion: '1.0', protocol: 1, epoch: this.connections.get('b1')?.epoch };
    if (operation === 'chat.inbox') return trustedInbox(args);
    return { ok: true };
  }
  async close() {}
}
function dir(t) { const path = mkdtempSync(join(tmpdir(), 'bez-native-manager-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path; }
function managerFixture(t, runWorker, profiles = [profile()], bridge = new Bridge(), options = {}) {
  const store = new LeaseStore(dir(t), options);
  const manager = createExtensionManager({ profiles, store, bridge, runWorker, profileOperation: (_ids, run) => Promise.resolve().then(run) });
  t.after(async () => { await manager.close(); store.close(); });
  return { manager, store, bridge };
}

test('native configuration identifies exact host/user/profile and treats executor arguments as literal', () => {
  assert.deepEqual(normalizeExtensionProfiles(), []);
  const p = profile({ executor: { command: process.execPath, args: ['a;$(echo unsafe)', 'with spaces'] } });
  assert.deepEqual(normalizeExtensionProfiles([p]), [p]);
  for (const invalid of [profile({ expectedUid: undefined }), profile({ expectedHost: '' }),
    profile({ directory: '../Default' }), profile({ userDataDir: 'relative' }), profile({ executor: { command: 'node', args: [] } })])
    assert.throws(() => normalizeExtensionProfiles([invalid]), TypeError);
  assert.throws(() => normalizeExtensionProfiles([profile(), profile()]), /unique/);
  assert.throws(() => normalizeExtensionProfiles([profile({ browserId: 'b' }), profile({ id: 'other', browserId: 'b' })]), /exactly one/);
});

test('direct browser and installed-extension control works with no native executor configured', async t => {
  const service = createBrowserService({ stateDir: dir(t), deviceKey: 'a'.repeat(64), bridge: new Bridge(['remote-browser']) });
  t.after(() => service.close());
  const profiles = await service.callTool('browser_profiles');
  assert.equal(profiles.localServerRequired, false);
  assert.equal(profiles.browsersWithoutNativeExecutor[0].browserId, 'remote-browser');
  assert.equal((await service.callTool('browser_extensions', { action: 'list' })).extensions[0].id, extensionId);
  await assert.rejects(service.callTool('browser_extensions', { action: 'install', source: '/package' }), { code: 'NATIVE_EXECUTOR_UNAVAILABLE' });
  assert.equal(new Set(service.toolDefinitions().map(tool=>tool.name)).size, service.toolDefinitions().length);
  for (const name of ['browser_snapshot', 'browser_highlight', 'browser_scroll', 'browser_selection',
    'browser_locator','browser_dom_snapshot','browser_files_upload','browser_webmcp','browser_chat'])
    assert.ok(service.toolDefinitions().some(tool => tool.name === name));
});

test('native install is idempotent per principal, including concurrent requests and changed arguments', async t => {
  let calls = 0;
  const { manager } = managerFixture(t, async () => { calls++; await delay(20); return nativeResult; });
  const args = { source: '/package', requestId: 'same' };
  const [first, second] = await Promise.all([manager.call('install', args, { principal: 'alice' }), manager.call('install', args, { principal: 'alice' })]);
  assert.deepEqual(first, second); assert.equal(calls, 1);
  assert.deepEqual(await manager.call('install', args, { principal: 'alice' }), first);
  await assert.rejects(manager.call('install', { ...args, source: '/different' }, { principal: 'alice' }), { code: 'IDEMPOTENCY_CONFLICT' });
  await manager.call('install', args, { principal: 'bob' }); assert.equal(calls, 2);
  assert.equal((await manager.call('status', { requestId: 'same' }, { principal: 'alice' })).status, 'completed');
  await assert.rejects(manager.call('status', {}, { principal: 'alice' }), { code: 'REQUEST_ID_REQUIRED' });
});

test('one selector installs in every matching profile and returns compact receipts', async t => {
  const profiles = [profile({ browserId: 'b0' }), profile({ id: 'carevio', browserId: 'b4', directory: 'Profile 4', label: 'Carevio' })];
  const { manager } = managerFixture(t, async () => nativeResult, profiles, new Bridge(['b0', 'b4']));
  const result = await manager.call('install', { profile: '*', source: '/package', requestId: 'all' });
  assert.equal(result.complete, true);
  assert.deepEqual(result.profiles.map(item => item.profile), ['Default', 'Profile 4']);
  assert.ok(result.profiles.every(item => item.extensionId === extensionId && Number.isInteger(item.ms)));
});

test('fleet_update fans out one durable update per configured profile and is idempotent', async t => {
  const calls = [];
  const profiles = [profile({ browserId: 'b1' }), profile({ id: 'sibling', browserId: 'b2', directory: 'Profile 1' })];
  const { manager } = managerFixture(t, async (_profile, request) => {
    calls.push(request.requestId);
    return nativeResult;
  }, profiles, new Bridge(['b1', 'b2']));
  const args = { action: 'fleet_update', extensionId, updateMode: 'restart', source: '/package', requestId: 'fleet' };
  const first = await manager.call('fleet_update', args, { principal: 'alice' });
  assert.equal(first.complete, true);
  assert.deepEqual(first.connected.sort(), ['fixture', 'sibling']);
  assert.equal(calls.length, 2);
  const second = await manager.call('fleet_update', args, { principal: 'alice' });
  assert.deepEqual(second, first);
  assert.equal(calls.length, 2);
});

test('fleet_update automatically connects a profile whose native update has no live browser', async t => {
  const calls = [];
  const profiles = [profile({ browserId: 'b1' }), profile({ id: 'offline', browserId: 'b2', directory: 'Profile 1' })];
  const bridge = new Bridge(['b1']);
  const { manager } = managerFixture(t, async (_profile, request) => {
    calls.push({ profileId: _profile.id, action: request.action, requestId: request.requestId });
    if (request.action === 'connect') bridge.connections.set('b2', { browserId: 'b2', epoch: 'connected' });
    return { ...nativeResult, action: request.action };
  }, profiles, bridge);
  const result = await manager.call('fleet_update', { profile: '*', extensionId, updateMode: 'restart', source: '/package', requestId: 'fleet-auto-connect' }, { principal: 'alice' });
  assert.equal(result.complete, true);
  assert.deepEqual(result.connected.sort(), ['fixture', 'offline']);
  const reconnect = result.profiles.find(item => item.profileId === 'offline').result.reconnect;
  assert.equal(reconnect.status, 'completed');
  assert.match(reconnect.requestId, /^fleet-auto-connect:offline:connect$/);
  assert.deepEqual(calls.map(item => item.action), ['update', 'update', 'bootstrap', 'connect']);
  assert.deepEqual(calls.map(item => item.profileId), ['fixture', 'offline', 'offline', 'offline']);
});

test('fleet_update retains offline native receipts without claiming fleet completion', async t => {
  const calls = [];
  const profiles = [profile({ browserId: 'b1' }), profile({ id: 'offline', browserId: 'b2', directory: 'Profile 1' })];
  const { manager } = managerFixture(t, async (_profile, request) => {
    calls.push(request.action); return { ...nativeResult, action: request.action };
  }, profiles, new Bridge(['b1']));
  const result = await manager.call('fleet_update', { extensionId, updateMode: 'restart', source: '/package', autoConnect: false, requestId: 'fleet-no-connect', verificationTimeoutMs: 1 }, { principal: 'alice' });
  assert.equal(result.complete, false);
  assert.deepEqual(result.connected, ['fixture']);
  assert.equal(result.pending.length, 1);
  assert.deepEqual(calls, ['update', 'update']);
});

test('fleet_update retries only a pre-dispatch failure and reports unknown outcomes without replay', async t => {
  let calls = 0;
  const profiles = [profile({ browserId: 'b1' }), profile({ id: 'unknown', browserId: 'b2', directory: 'Profile 1' })];
  const { manager } = managerFixture(t, async (profile, request) => {
    calls++;
    if (profile.id === 'fixture' && calls === 1)
      throw new BrowserError('EXECUTOR_UNAVAILABLE', 'temporary executor loss', { dispatched: false });
    if (profile.id === 'unknown')
      throw new BrowserError('OUTCOME_UNKNOWN', 'caller disconnected', { outcomeUnknown: true, actionMayHaveOccurred: true });
    return nativeResult;
  }, profiles, new Bridge(['b1', 'b2']));
  const result = await manager.call('fleet_update', { extensionId, updateMode: 'restart', source: '/package', requestId: 'fleet' }, { principal: 'alice' });
  assert.equal(result.complete, false);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.unknown, ['unknown']);
  assert.deepEqual(result.retryable, []);
  assert.equal(result.profiles.find(item => item.profileId === 'fixture').attempts, 2);
  assert.equal(calls, 3);
});

test('connect opens an exact native profile and verifies its existing extension', async t => {
  const profiles = [profile({ browserId: 'b1' })];
  const { manager } = managerFixture(t, async (_profile, request) => {
    assert.equal(request.action, 'connect');
    return { action: 'connect', extensionId, version: '1.0', enabled: true };
  }, profiles, new Bridge(['b1']));
  const result = await manager.call('connect', { extensionId, requestId: 'connect-profile' }, { principal: 'alice' });
  assert.equal(result.native.action, 'connect');
  assert.equal(result.verification.live, 'verified');
});

test('connect opens a sibling while its group lease remains intact; only a restarting install is blocked', async t => {
  let now = 10000; const calls = [];
  const profiles = [profile({ browserId: 'b1' }), profile({ id: 'sibling', browserId: 'b2', directory: 'Profile 4' })];
  const { manager, store } = managerFixture(t, async (p, request) => { calls.push([p.id, request.action]); return nativeResult; }, profiles, new Bridge(['b1', 'b2']), { now: () => now });
  const lease = store.acquire({ browserId: 'b1', tabId: 1, principal: 'bob' });
  const result = await manager.call('connect', { profileId: 'sibling', extensionId, requestId: 'connect-sibling', lifecycle: 'restart', updateMode: 'restart' }, { principal: 'alice' });
  assert.equal(result.verification.live, 'verified');
  assert.deepEqual(calls, [['sibling', 'connect']]);
  assert.deepEqual(store.owned('b1', 1, 'bob'), lease);
  await assert.rejects(manager.call('install', { profileId: 'sibling', source: '/package', lifecycle: 'restart', requestId: 'restart-sibling' }, { principal: 'alice' }), { code: 'PROFILE_IN_USE' });
  assert.equal(calls.length, 1);
  await manager.call('install', { profileId: 'sibling', source: '/package', requestId: 'install-sibling' }, { principal: 'alice' });
  assert.deepEqual(calls.at(-1), ['sibling', 'install']);
  assert.deepEqual(store.owned('b1', 1, 'bob'), lease);
  now++;
  assert.ok(store.check({ browserId: 'b1', tabId: 1, leaseId: lease.leaseId, principal: 'bob' }).expiresAt > lease.expiresAt);
});

test('supervised connect permits a target lease but restart still checks ownership and expiry', async t => {
  let now = 10000; const calls = [];
  const profiles = [profile({ browserId: 'b1', lifecycle: { mode: 'supervised' } })];
  const { manager, store } = managerFixture(t, async (_, request) => { calls.push(request.action); return nativeResult; }, profiles, new Bridge(['b1']), { now: () => now });
  const lease = store.acquire({ browserId: 'b1', tabId: 1, principal: 'bob' });
  const result = await manager.call('connect', { extensionId, requestId: 'connect-target' }, { principal: 'alice' });
  assert.equal(result.verification.live, 'verified');
  await assert.rejects(manager.call('update', { extensionId, updateMode: 'restart', requestId: 'blocked' }, { principal: 'alice' }), { code: 'PROFILE_IN_USE' });
  await manager.call('update', { extensionId, updateMode: 'restart', requestId: 'own' }, { principal: 'bob' });
  now = lease.expiresAt;
  await manager.call('update', { extensionId, updateMode: 'restart', requestId: 'expired' }, { principal: 'alice' });
  assert.deepEqual(calls, ['connect', 'update', 'update']);
});

test('bootstrap sync is a durable native action with live extension verification', async t => {
  const profiles = [profile({ browserId: 'b1' })];
  const { manager } = managerFixture(t, async (_profile, request) => {
    assert.equal(request.action, 'bootstrap');
    return { action: 'bootstrap', extensionId, version: '1.0', enabled: true, bootstrapRevision: 'rev-2' };
  }, profiles, new Bridge(['b1']));
  const result = await manager.call('bootstrap', { extensionId, updateMode: 'restart', source: '/package', requestId: 'bootstrap-profile' }, { principal: 'alice' });
  assert.equal(result.native.action, 'bootstrap');
  assert.equal(result.verification.live, 'verified');
});

test('a lost native response is reconciled from the durable worker receipt without mutation replay', async t => {
  const stateDir = dir(t); let store = new LeaseStore(stateDir); let mutations = 0, reads = 0;
  const worker = async (_profile, request) => {
    if (request.action === 'status') { reads++; return { status: 'completed', result: nativeResult }; }
    mutations++; throw new BrowserError('OUTCOME_UNKNOWN', 'transport lost', { outcomeUnknown: true });
  };
  const make = () => createExtensionManager({ profiles: [profile()], store, bridge: new Bridge(), runWorker: worker, profileOperation: (_ids, run) => Promise.resolve().then(run) });
  let manager = make();
  const args = { source: '/package', requestId: 'recoverable' };
  await assert.rejects(manager.call('install', args, { principal: 'alice' }), { code: 'OUTCOME_UNKNOWN' });
  await manager.close(); store.close(); store = new LeaseStore(stateDir); manager = make();
  t.after(async () => { await manager.close(); store.close(); });
  const recovered = await manager.call('install', args, { principal: 'alice' });
  assert.equal(recovered.recovered, true); assert.equal(recovered.native.extensionId, extensionId);
  assert.equal(mutations, 1); assert.equal(reads, 1);
  assert.equal(store.commandFind('recoverable', 'alice').status, 'completed');
});

test('reconciliation cannot overwrite another principal or ordinary browser command', t => {
  const store = new LeaseStore(dir(t)); t.after(() => store.close());
  store.commandStart({ id: 'native', requestId: 'n', principal: 'alice', browserId: 'b', operation: 'extensions.native.install' });
  assert.throws(() => store.commandReconcile('native', 'bob', {}), { code: 'COMMAND_NOT_FOUND' });
  store.commandStart({ id: 'ordinary', requestId: 'o', principal: 'alice', browserId: 'b', operation: 'evaluate' });
  assert.throws(() => store.commandReconcile('ordinary', 'alice', {}), { code: 'INVALID_RECONCILIATION' });
  store.commandReconcile('native', 'alice', { complete: true });
  store.commandReconcile('native', 'alice', { complete: false });
  assert.deepEqual(store.commandGet('native', 'alice').result, { complete: true });
});

test('native restart coordinates all sibling profiles despite different executor definitions', async t => {
  let calls = 0;
  const profiles = [profile({ browserId: 'b1' }), profile({ id: 'sibling', browserId: 'b2', directory: 'Profile 1',
    executor: { command: process.execPath, args: ['different-adapter'] } })];
  const { manager, store } = managerFixture(t, async () => { calls++; return nativeResult; }, profiles, new Bridge(['b1', 'b2']));
  store.acquire({ browserId: 'b2', tabId: 1, principal: 'bob' });
  const args = { profileId: 'fixture', source: '/package', lifecycle: 'restart', requestId: 'coordinated' };
  await assert.rejects(manager.call('install', args, { principal: 'alice' }), { code: 'PROFILE_IN_USE' });
  assert.equal(calls, 0);
  const result = await manager.call('install', { ...args, force: true }, { principal: 'alice' });
  assert.equal(result.verification.live, 'verified'); assert.equal(calls, 1);
});

test('live verification detects an enabled-state mismatch instead of declaring success', async t => {
  const { manager, store } = managerFixture(t, async () => ({ ...nativeResult, enabled: false }),
    [profile({ browserId: 'b' })], new Bridge(['b']));
  await assert.rejects(manager.call('update', { extensionId, requestId: 'disabled-update' }), { code: 'EXTENSION_VERIFY_MISMATCH' });
  assert.equal(store.commandFind('disabled-update', 'owner').status, 'failed');
});

const responder = "let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{const request=JSON.parse(input);setTimeout(()=>{process.stdout.write(JSON.stringify({ok:true,result:{action:request.action,requestId:request.requestId,literal:process.argv.at(-1)}}));},30);});";
test('executor uses JSON stdin and literal argv; accepted mutations survive caller cancellation', async () => {
  const controller = new AbortController(); const literal = '; $(touch never) \x60unsafe\x60 with spaces';
  const p = profile({ executor: { command: process.execPath, args: ['-e', responder, literal] } });
  const result = await runExtensionWorker(p, { action: 'install', requestId: 'once' }, {
    mutation: true, signal: controller.signal, onSpawn() { controller.abort(); },
  });
  assert.deepEqual(result, { action: 'install', requestId: 'once', literal });
  const before = new AbortController(); before.abort();
  await assert.rejects(runExtensionWorker(p, {}, { signal: before.signal, mutation: true }), error => error.code === 'ABORTED' && error.details.dispatched === false);
});

test('missing executor is undispatched and a malformed response after native dispatch is uncertain', async () => {
  await assert.rejects(runExtensionWorker(profile({ executor: { command: '/missing-bez-executor', args: [] } }), {}, { mutation: true }),
    error => error.code === 'EXECUTOR_UNAVAILABLE' && error.details.dispatched === false);
  await assert.rejects(runExtensionWorker(profile({ executor: { command: process.execPath, args: ['-e', "process.stdin.resume();process.stdin.on('end',()=>console.log('broken'))"] } }),
    { requestId: 'malformed' }, { mutation: true }), error => error.code === 'OUTCOME_UNKNOWN' && error.details.actionMayHaveOccurred === true);
});

test('transport deadline leaves accepted native work running for later status recovery', async t => {
  const marker = join(dir(t), 'completed');
  const script = "const fs=require('node:fs');process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>{fs.writeFileSync(process.argv[1],'done');process.stdout.write(JSON.stringify({ok:true,result:{done:true}}));},100));";
  const p = profile({ executor: { command: process.execPath, args: ['-e', script, marker] } });
  await assert.rejects(runExtensionWorker(p, { requestId: 'deadline' }, { mutation: true, timeoutMs: 40 }), { code: 'OUTCOME_UNKNOWN' });
  const deadline = Date.now() + 3000;
  while (!existsSync(marker) && Date.now() < deadline) await delay(20);
  assert.equal(readFileSync(marker, 'utf8'), 'done');
});

test('real service gates unbound native profiles sharing one Chrome data directory', async t => {
  const log = join(dir(t), 'events.jsonl');
  const worker = "const fs=require('node:fs');let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{const r=JSON.parse(s),p=process.argv[1];fs.appendFileSync(p,JSON.stringify({phase:'start',id:r.profile.id})+'\\n');setTimeout(()=>{fs.appendFileSync(p,JSON.stringify({phase:'end',id:r.profile.id})+'\\n');process.stdout.write(JSON.stringify({ok:true,result:{extensionId:'" + extensionId + "',version:'1.0',enabled:true}}));},40);});";
  const executor = { command: process.execPath, args: ['-e', worker, log] };
  const service = createBrowserService({ stateDir: dir(t), deviceKey: 'a'.repeat(64), bridge: new Bridge(),
    extensionProfiles: [profile({ executor }), profile({ id: 'sibling', directory: 'Profile 1', executor })] });
  t.after(() => service.close());
  await Promise.all(['fixture', 'sibling'].map(profileId => service.callTool('browser_extensions',
    { action: 'install', profileId, source: '/package', requestId: profileId }, { principal: 'alice' })));
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).map(e => e.phase), ['start', 'end', 'start', 'end']);
  await assert.rejects(service.callTool('browser_extensions', { action: 'list', profileId: 'fixture' }), { code: 'BROWSER_NOT_BOUND' });
});

test('a removal goes to the native executor in every profile, connected or not, beside foreign leases', async t => {
  const bridge = new Bridge(['b0']);
  bridge.command = async ({ operation }) => {
    assert.equal(operation, 'extensions.list');
    return { extensions: [] };
  };
  const requests = [];
  const profiles = [profile({ browserId: 'b0' }), profile({ id: 'offline', browserId: 'b1', directory: 'Profile 1' })];
  const { manager, store } = managerFixture(t, async (_profile, request) => {
    requests.push(request);
    return { action: 'uninstall', extensionId, enabled: false, installed: false, uninstalled: true };
  }, profiles, bridge);
  store.acquire({ browserId: 'b0', tabId: 7, principal: 'bob' });
  const result = await manager.call('uninstall', { profile: '*', extensionId, requestId: 'mac', verificationTimeoutMs: 1 }, { principal: 'alice' });
  assert.deepEqual(result.profiles.map(item => [item.status, item.enabled]), [['completed', false], ['completed', false]], JSON.stringify(result));
  assert.deepEqual(requests.map(request => [request.action, request.lifecycle]), [['uninstall', undefined], ['uninstall', undefined]]);
  await assert.rejects(manager.call('uninstall', { profileId: 'offline', extensionId, lifecycle: 'restart', requestId: 'close' }, { principal: 'alice' }),
    { code: 'PROFILE_IN_USE' });
});

test('an executor that could remove only with a restart is not restarted unasked', async t => {
  const bridge = new Bridge(['b']);
  bridge.command = async () => { throw new Error('unexpected'); };
  const { manager } = managerFixture(t, async () => {
    throw Object.assign(new Error('needs a restart'), { code: 'UNINSTALL_NEEDS_RESTART', details: { dispatched: false } });
  }, [profile({ browserId: 'b' })], bridge);
  await assert.rejects(manager.call('uninstall', { extensionId, requestId: 'refused' }), error =>
    error.code === 'UNINSTALL_NEEDS_RESTART' && error.details.dispatched === false);
});

test('connected enable and disable use one durable request and bridge dispatch', async t => {
  const bridge = new Bridge(['b']);
  const operations = [];
  bridge.command = async ({ operation, args }) => {
    operations.push({ operation, args });
    if (operation === 'extensions.get') return { extension: { id: extensionId, version: '1.0', enabled: true } };
    return { extensionId, version: '1.0', enabled: args.enabled };
  };
  const { manager, store } = managerFixture(t, async () => {
    throw new Error('No native step belongs to these actions.');
  }, [profile({ browserId: 'b' })], bridge);
  for (const [action, expected] of [['enable', true], ['disable', false]]) {
    const args = { action, extensionId, requestId: `connected-${action}` };
    const [first, second] = await Promise.all([manager.call(action, args, { principal: 'alice' }), manager.call(action, args, { principal: 'alice' })]);
    assert.deepEqual(first, second);
    assert.equal(first.enabled, expected);
    assert.equal(operations.filter(item => item.operation === 'extensions.enable').length, action === 'enable' ? 1 : 2);
    const replay = await manager.call(action, args, { principal: 'alice' });
    assert.deepEqual(replay, first);
  }
  assert.equal(store.commandFind('connected-enable', 'alice').status, 'completed');
  assert.equal(store.commandFind('connected-disable', 'alice').status, 'completed');
});

test('a compact multi-profile retry reshapes a previously full stored result', async t => {
  let calls = 0;
  const profiles = [profile({ browserId: 'b0' }), profile({ id: 'sibling', browserId: 'b1', directory: 'Profile 1' })];
  const { manager } = managerFixture(t, async () => { calls++; return nativeResult; }, profiles, new Bridge(['b0', 'b1']));
  await manager.call('install', { profileId: 'fixture', source: '/package', requestId: 'multi:fixture' });
  const result = await manager.call('install', { profile: '*', source: '/package', requestId: 'multi' });
  const fixtureReceipt = result.profiles.find(item => item.profile === 'Default');
  assert.ok(fixtureReceipt);
  assert.equal(fixtureReceipt.native, undefined);
  assert.equal(typeof fixtureReceipt.ms, 'number');
  assert.equal(calls, 2);
});

async function within(promise, timeoutMs = 3000) {
  const timer = new AbortController();
  try {
    return await Promise.race([promise, delay(timeoutMs, undefined, { signal: timer.signal }).then(() => {
      throw new Error('Expected operation did not settle within ' + timeoutMs + 'ms');
    })]);
  } finally { timer.abort(); }
}
async function waitUntil(check, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= until) throw new Error('Expected fixture state did not appear');
    await delay(10);
  }
}

test('a real native child outliving its deadline keeps every sibling profile gated until its late receipt', { timeout: 10000 }, async t => {
  const work = mkdtempSync(join(tmpdir(), 'bez-native-deadline-')), started = join(work, 'started'), release = join(work, 'release'), terminal = join(work, 'terminal');
  const script = String.raw`
    const fs = require('node:fs');
    let input = ''; process.stdin.on('data', c => input += c);
    process.stdin.on('end', () => {
      const request = JSON.parse(input), [started, release, terminal] = process.argv.slice(1);
      const result = { extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', version: '1.0', enabled: true };
      if (request.action === 'status') {
        process.stdout.write(JSON.stringify({ ok: true, result: fs.existsSync(terminal)
          ? { status: 'completed', result } : { status: 'working' } }));
        return;
      }
      fs.writeFileSync(started, String(process.pid));
      const interval = setInterval(() => {
        if (!fs.existsSync(release)) return;
        clearInterval(interval);
        fs.writeFileSync(terminal, 'complete');
        process.stdout.write(JSON.stringify({ ok: true, result }));
      }, 10);
      setTimeout(() => { if (!fs.existsSync(release)) fs.writeFileSync(release, 'cleanup'); }, 7000).unref();
    });`;
  const executor = { command: process.execPath, args: ['-e', script, started, release, terminal] };
  const bridge = new Bridge(['b1', 'b2']);
  let tabReads = 0, claimed = false;
  const command = bridge.command.bind(bridge);
  bridge.command = args => { if (args.operation === 'tabs.list') tabReads++; return command(args); };
  const service = createBrowserService({ stateDir: dir(t), deviceKey: 'a'.repeat(64), bridge,
    extensionProfiles: [profile({ browserId: 'b1', executor }), profile({ id: 'sibling', browserId: 'b2', directory: 'Profile 1', executor })] });
  t.after(async () => {
    try { writeFileSync(release, 'cleanup'); await waitUntil(() => existsSync(terminal)); }
    finally { await service.close(); rmSync(work, { recursive: true, force: true }); }
  });
  await assert.rejects(service.callTool('browser_extensions',
    { action: 'install', profileId: 'fixture', source: '/package', requestId: 'deadline-gate', timeoutMs: 250 }, { principal: 'alice' }),
  error => error.code === 'OUTCOME_UNKNOWN' && error.details.outcomeUnknown === true);
  await waitUntil(() => existsSync(started));
  assert.doesNotThrow(() => process.kill(Number(readFileSync(started, 'utf8')), 0), 'accepted worker must still be alive');
  assert.equal(service.store.commandFind('deadline-gate', 'alice').status, 'unknown');
  const claim = service.callTool('browser_tab_claim', { browserId: 'b2', tabId: 1 }, { principal: 'bob' })
    .then(result => { claimed = true; return result; });
  await delay(80);
  assert.equal(claimed, false);
  assert.equal(tabReads, 0, 'sibling tab claim must not reach the bridge while Chrome may restart');
  writeFileSync(release, 'finish');
  const lease = await within(claim);
  assert.equal(lease.browserId, 'b2');
  assert.equal(service.store.commandFind('deadline-gate', 'alice').status, 'completed');
  assert.equal(service.store.commandFind('deadline-gate', 'alice').result.recovered, true);
});

test('native profile gates bound leased calls and claims without late dispatch', { timeout: 10000 }, async t => {
  const work = mkdtempSync(join(tmpdir(), 'bez-native-gate-')), started = join(work, 'started'), release = join(work, 'release'), terminal = join(work, 'terminal');
  const script = String.raw`
    const fs = require('node:fs');
    let input = ''; process.stdin.on('data', chunk => input += chunk);
    process.stdin.on('end', () => {
      const [started, release, terminal] = process.argv.slice(1);
      fs.writeFileSync(started, 'started');
      const interval = setInterval(() => {
        if (!fs.existsSync(release)) return;
        clearInterval(interval);
        fs.writeFileSync(terminal, 'complete');
        process.stdout.write(JSON.stringify({ ok: true, result: { done: true } }));
        process.exit(0);
      }, 10);
    });`;
  const executor = { command: process.execPath, args: ['-e', script, started, release, terminal] };
  const bridge = new Bridge(['b1', 'b2']);
  const claimDispatches = [];
  const command = bridge.command.bind(bridge);
  bridge.command = request => {
    if (request.operation === 'tabs.list' && request.browserId === 'b1') claimDispatches.push(request);
    return command(request);
  };
  const service = createBrowserService({ stateDir: dir(t), deviceKey: 'a'.repeat(64), bridge,
    extensionProfiles: [profile({ browserId: 'b1', executor }), profile({ id: 'sibling', browserId: 'b2', directory: 'Profile 1', executor })] });
  t.after(async () => {
    try { writeFileSync(release, 'cleanup'); await waitUntil(() => existsSync(terminal)); }
    finally { await service.close(); rmSync(work, { recursive: true, force: true }); }
  });
  const lease = await service.callTool('browser_tab_claim', { browserId: 'b2', tabId: 1 }, { principal: 'alice' });
  const native = service.callTool('browser_extensions',
    { action: 'install', profileId: 'fixture', source: '/package', requestId: 'profile-gate', timeoutMs: 1000 }, { principal: 'alice' });
  await waitUntil(() => existsSync(started));
  const receipt = service.store.commandFind('profile-gate', 'alice');
  const status = await service.callTool('browser_status');
  const gate = status.profileGates.find(item => item.commandId === receipt.commandId);
  assert.deepEqual(gate.browserIds, ['b1', 'b2']);
  assert.equal(gate.operation, 'extensions.native.install');
  assert.equal(gate.profileId, 'fixture');
  assert.equal(gate.since, receipt.createdAt);
  const busy = await within(service.callTool('browser_evaluate',
    { browserId: 'b2', tabId: 1, leaseId: lease.leaseId, expression: '42', timeoutMs: 40 }, { principal: 'alice' })
    .then(() => null, error => error), 500);
  assert.equal(busy.code, 'PROFILE_BUSY');
  assert.equal(busy.details.dispatched, false);
  assert.equal(busy.details.commandId, receipt.commandId);
  assert.equal(busy.details.operation, 'extensions.native.install');
  const claimBusy = await within(service.callTool('browser_tab_claim',
    { browserId: 'b1', tabId: 1, timeoutMs: 40 }, { principal: 'bob' })
    .then(() => null, error => error), 500);
  assert.equal(claimBusy.code, 'PROFILE_BUSY');
  assert.equal(claimBusy.details.dispatched, false);
  assert.equal(claimBusy.details.commandId, receipt.commandId);
  assert.equal(service.store.list('b1').length, 0);
  const controller = new AbortController();
  const cancelled = service.callTool('browser_tab_claim',
    { browserId: 'b1', tabId: 1, timeoutMs: 500 }, { principal: 'bob', signal: controller.signal })
    .then(() => null, error => error);
  controller.abort();
  const aborted = await within(cancelled, 500);
  assert.equal(aborted.code, 'ABORTED');
  assert.equal(aborted.details.dispatched, false);
  writeFileSync(release, 'finish');
  await native;
  await delay(20);
  assert.equal(claimDispatches.length, 0, 'expired claims must not dispatch when the native gate releases');
  assert.equal(service.store.list('b1').length, 0, 'expired claims must not acquire a late lease');
  const nextClaim = await within(service.callTool('browser_tab_claim',
    { browserId: 'b1', tabId: 1, timeoutMs: 500 }, { principal: 'bob' }));
  assert.ok(nextClaim.leaseId);
  const next = await within(service.callTool('browser_evaluate',
    { browserId: 'b2', tabId: 1, leaseId: lease.leaseId, expression: '43', timeoutMs: 500 }, { principal: 'alice' }));
  assert.deepEqual(next, { ok: true });
});

test('claims recheck tab verification before acquiring a lease', async t => {
  for (const reason of ['deadline', 'abort']) await t.test(reason, async t => {
    const bridge = new Bridge(['b1']), controller = new AbortController();
    bridge.command = async () => {
      if (reason === 'deadline') await delay(30);
      else controller.abort();
      return [{ tabId: 1 }];
    };
    const service = createBrowserService({ stateDir: dir(t), deviceKey: 'a'.repeat(64), bridge });
    t.after(() => service.close());
    await assert.rejects(service.callTool('browser_tab_claim',
      { browserId: 'b1', tabId: 1, timeoutMs: reason === 'deadline' ? 10 : 1000 },
      { principal: 'alice', signal: controller.signal }), error =>
      error.code === (reason === 'deadline' ? 'PROFILE_BUSY' : 'ABORTED') && error.details.dispatched === false);
    assert.equal(service.store.list('b1').length, 0);
  });
});

test('SQLite restart closes a sent native command without a worker receipt or admission', { timeout: 10000 }, async t => {
  const work = dir(t), stateDir = join(work, 'server'), workerState = join(work, 'worker'), userDataDir = join(work, 'chrome');
  const executable = join(work, 'chrome-version');
  mkdirSync(join(userDataDir, 'Default'), { recursive: true });
  mkdirSync(join(userDataDir, 'Profile 1'));
  writeFileSync(join(userDataDir, 'Default', 'Preferences'), '{}');
  writeFileSync(join(userDataDir, 'Profile 1', 'Preferences'), '{}');
  writeFileSync(join(userDataDir, 'Local State'), '{}');
  writeFileSync(executable, '#!/bin/sh\nprintf "Google Chrome 157.0.0.0\\n"\n', { mode: 0o700 });
  const workerUrl = new URL('../scripts/extension-worker.mjs', import.meta.url).href;
  const script = `
    let input = ''; process.stdin.on('data', chunk => input += chunk);
    process.stdin.on('end', async () => {
      const request = JSON.parse(input);
      const result = request.action === 'status'
        ? await (await import(${JSON.stringify(workerUrl)})).runExtensionWorker(request)
        : request.source === 'simulate-loss'
          ? { ok: false, error: { code: 'OUTCOME_UNKNOWN', message: 'Simulated lost dispatch' } }
          : { ok: true, result: ${JSON.stringify(nativeResult)} };
      process.stdout.write(JSON.stringify(result));
    });
  `;
  const executor = { command: process.execPath, args: ['-e', script] };
  const first = profile({ browserId: 'b1', expectedHost: hostname(), expectedUid: userInfo().uid, userDataDir,
    executable, stateDir: workerState, executor });
  const sibling = { ...first, id: 'sibling', browserId: 'b2', directory: 'Profile 1' };
  const disk = new LeaseStore(stateDir);
  disk.commandStart({ id: 'sent-command', requestId: 'no-journal', requestHash: 'not-replayed', principal: 'alice',
    browserId: 'b1', operation: 'extensions.native.install', connectionEpoch: 'native' });
  assert.equal(disk.commandFind('no-journal', 'alice').status, 'sent');
  disk.close();
  const service = createBrowserService({ stateDir, deviceKey: 'a'.repeat(64), bridge: new Bridge(['b1', 'b2']),
    extensionProfiles: [first, sibling] });
  t.after(() => service.close());
  const call = (action, args) => service.callTool('browser_extensions', { action, ...args }, { principal: 'alice' });
  // Wait on a normal sibling command, not on status: startup itself must unlock it.
  assert.equal((await service.callTool('browser_tab_claim', { browserId: 'b2', tabId: 1 }, { principal: 'alice' })).browserId, 'b2');
  assert.deepEqual((await service.callTool('browser_status')).profileGates, []);
  const closed = await call('status', { profileId: 'fixture', requestId: 'no-journal', recoverStale: true });
  assert.equal(closed.status, 'failed');
  assert.equal(closed.error.code, 'REQUEST_NOT_FOUND');
  assert.equal(closed.error.details.dispatched, false);
  assert.equal((await call('install', { profileId: 'sibling', source: '/package', requestId: 'next', verificationTimeoutMs: 1 }))
    .native.extensionId, extensionId);
  const nativeId = createHash('sha256').update('alice\0no-journal').digest('hex');
  const late = await nativeWorker({ version: 1, action: 'install', requestId: nativeId,
    profile: first, stateDir: workerState, source: '/package' });
  assert.equal(late.error.code, 'REQUEST_NOT_FOUND');
  assert.equal(late.error.details.dispatched, false);

  const manual = { profileId: 'fixture', requestId: 'explicit-recovery' };
  await assert.rejects(call('install', { ...manual, source: 'simulate-loss' }), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(service.store.commandFind(manual.requestId, 'alice').status, 'unknown');
  const recovered = await call('status', { ...manual, recoverStale: true });
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.error.details.dispatched, false);
  assert.deepEqual((await service.callTool('browser_status')).profileGates, []);
});

test('SQLite restart restores an uncertain native gate and status bypasses it without replay or false unlock', { timeout: 10000 }, async t => {
  const work = dir(t), journal = join(work, 'worker-status.json'), mutations = join(work, 'mutations');
  const script = String.raw`
    const fs = require('node:fs');
    let input = ''; process.stdin.on('data', c => input += c);
    process.stdin.on('end', () => {
      const request = JSON.parse(input), [journal, mutations] = process.argv.slice(1);
      if (request.action === 'status') {
        process.stdout.write(JSON.stringify({ ok: true, result: JSON.parse(fs.readFileSync(journal, 'utf8')) }));
        return;
      }
      fs.appendFileSync(mutations, request.requestId + '\n');
      fs.writeFileSync(journal, JSON.stringify({ status: 'working' }));
      process.stdout.write(JSON.stringify({ ok: false, error: { code: 'NATIVE_RECOVERY_REQUIRED',
        message: 'The worker still owns recovery.', details: { outcomeUnknown: true } } }));
    });`;
  const executor = { command: process.execPath, args: ['-e', script, journal, mutations] };
  const stateDir = dir(t);
  const profiles = [profile({ browserId: 'b1', executor }), profile({ id: 'sibling', browserId: 'b2', directory: 'Profile 1', executor })];
  const make = () => createBrowserService({ stateDir, deviceKey: 'a'.repeat(64), bridge: new Bridge(['b1', 'b2']), extensionProfiles: profiles });
  let service = make();
  t.after(() => service.close());
  const args = { action: 'install', profileId: 'fixture', source: '/package', requestId: 'restart-gate' };
  await assert.rejects(service.callTool('browser_extensions', args, { principal: 'alice' }),
    error => error.code === 'NATIVE_RECOVERY_REQUIRED' && error.details.outcomeUnknown === true);
  const original = service.store.commandFind(args.requestId, 'alice');
  assert.equal(original.status, 'unknown');
  const queued = service.callTool('browser_extensions', { ...args, requestId: 'queued' }, { principal: 'alice' })
    .then(() => ({ unexpected: true }), error => error);
  await within(service.close(), 1000);
  const busy = await queued;
  assert.equal(busy.code, 'PROFILE_BUSY');
  assert.equal(busy.details.requestId, args.requestId);
  assert.equal(busy.details.commandId, original.commandId);
  assert.equal(readFileSync(mutations, 'utf8').trim().split('\n').length, 1);
  service = make();
  let claimed = false;
  const claim = service.callTool('browser_tab_claim', { browserId: 'b2', tabId: 1 }, { principal: 'bob' })
    .then(result => { claimed = true; return result; });
  await delay(50);
  assert.equal(claimed, false, 'a restored native receipt must reserve the gate before the first tab command');
  await assert.rejects(within(service.callTool('browser_extensions', args, { principal: 'alice' }), 1000),
    error => error.code === 'OUTCOME_UNKNOWN' && error.details.commandId === original.commandId);
  writeFileSync(journal, JSON.stringify({ status: 'failed', error: { code: 'NATIVE_RECOVERY_REQUIRED',
    message: 'Recovery remains active.', details: { outcomeUnknown: true } } }));
  const uncertain = await within(service.callTool('browser_extensions',
    { action: 'status', profileId: 'fixture', requestId: args.requestId }, { principal: 'alice' }), 1000);
  assert.equal(uncertain.status, 'unknown');
  assert.equal(service.store.commandFind(args.requestId, 'alice').status, 'unknown');
  await delay(50);
  assert.equal(claimed, false, 'ok:false or failed with outcomeUnknown must not release a profile');
  writeFileSync(journal, JSON.stringify({ status: 'completed', result: nativeResult }));
  const recovered = await within(service.callTool('browser_extensions',
    { action: 'status', profileId: 'fixture', requestId: args.requestId }, { principal: 'alice' }), 1000);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.commandId, original.commandId);
  assert.equal((await within(claim)).browserId, 'b2');
  assert.deepEqual(await service.callTool('browser_extensions', args, { principal: 'alice' }), recovered.result);
  assert.equal(readFileSync(mutations, 'utf8').trim().split('\n').length, 1, 'recovery must never dispatch the mutation again');
});

const fileReceipt = (id = extensionId) => ({ ...nativeResult, action: 'update_files', extensionId: id,
  reloadScope: 'extension', afterFingerprint: 'b'.repeat(64), reloadEvidence: { method: 'fixture' } });

test('local sources select extension-only updates, with a trusted per-host fleet scope', async t => {
  const profiles = [profile({ browserId: 'b1' }), profile({ id: 'sibling', browserId: 'b2', directory: 'Profile 1' })];
  const requests = [];
  const { manager } = managerFixture(t, async (_, request) => { requests.push(request); return fileReceipt(); }, profiles, new Bridge(['b1','b2']));
  const args = { extensionId, source: 'file:///package.zip', requestId: 'files-fleet' };
  assert.equal((await manager.call('fleet_update', args)).complete, true);
  assert.equal((await manager.call('fleet_update', args)).complete, true);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.action, 'update_files');
    assert.deepEqual(request.fileScope, ['Default', 'Profile 1']);
  }
  await manager.call('update', { ...args, profileId: 'fixture', requestId: 'single', fileScope: ['other-profile'] });
  assert.deepEqual(requests.at(-1).fileScope, ['Default']);
  await assert.rejects(manager.call('update', { profileId: 'fixture', extensionId, updateMode: 'files' }), { code: 'LOCAL_SOURCE_REQUIRED' });
});

test('a matching manifest alone cannot verify a live bezbrowser file update', async t => {
  const id = 'mhomnhlegnokooemahgpeambkjdcjcni';
  const bridge = new Bridge(['b1']);
  bridge.connections.get('b1').bootId = 'old';
  let reboot = false;
  const { manager } = managerFixture(t, async () => {
    if (reboot) bridge.connections.set('b1', { browserId: 'b1', bootId: 'fresh' });
    return fileReceipt(id);
  }, [profile({ browserId: 'b1' })], bridge);
  const args = { extensionId: id, source: '/dir', verificationTimeoutMs: 1, requestId: 'stale', autoReload: false };
  const stale = await manager.call('fleet_update', args);
  assert.equal(stale.complete, false);
  assert.deepEqual(stale.pending, ['fixture']);
  assert.equal(stale.profiles[0].result.verification.reason, 'EXTENSION_WORKER_NOT_RELOADED');
  bridge.connections.get('b1').bootId = 'now-connected';
  assert.equal((await manager.call('status', { requestId: 'stale:fixture' })).result.verification.bootId, 'now-connected');
  assert.equal((await manager.call('fleet_update', args)).complete, true);
  reboot = true;
  const fresh = await manager.call('update', { ...args, requestId: 'fresh' });
  assert.equal(fresh.verification.live, 'verified');
  assert.equal(fresh.verification.previousBootId, 'now-connected');
  assert.equal(fresh.verification.bootId, 'fresh');
});

test('a restarted service restores an unknown native lock only across its file scope', async t => {
  const store = new LeaseStore(dir(t));
  t.after(() => store.close());
  store.commandStart({ id: 'command-scoped', requestId: 'scoped-unknown', requestHash: 'hash', principal: 'owner',
    browserId: 'b1', operation: 'extensions.native.update_files', fileScope: ['Default'] });
  store.commandFinish('command-scoped', { fileScope: ['Default'] },
    new BrowserError('OUTCOME_UNKNOWN', 'native result lost', { outcomeUnknown: true }));
  const scopedProfiles = [profile({ browserId: 'b1' }), profile({ id: 'other', directory: 'Profile 1', browserId: 'b2' })];
  let reserved;
  const manager = createExtensionManager({ profiles: scopedProfiles, store, bridge: new Bridge(), runWorker: async () => ({ status: 'unknown' }),
    profileOperation: ids => { reserved = ids; return Promise.resolve(); } });
  t.after(() => manager.close());
  console.log('DEBUG RESERVED', reserved, store.commandOutstandingNative());
  assert.ok(reserved.includes('b1'));
  assert.equal(reserved.includes('b2'), false);
});

test('a restarted service restores an unknown native lock only across its file scope', async t => {
  const store = new LeaseStore(dir(t));
  t.after(() => store.close());
  store.commandStart({ id: 'command-scoped', requestId: 'scoped-unknown', requestHash: 'hash', principal: 'owner',
    browserId: 'b1', operation: 'extensions.native.update_files', fileScope: ['Default'] });
  store.commandFinish('command-scoped', { fileScope: ['Default'] },
    new BrowserError('OUTCOME_UNKNOWN', 'native result lost', { outcomeUnknown: true }));
  const scopedProfiles = [profile({ browserId: 'b1' }), profile({ id: 'other', directory: 'Profile 1', browserId: 'b2' })];
  let reserved;
  const manager = createExtensionManager({ profiles: scopedProfiles, store, bridge: new Bridge(), runWorker: async () => ({ status: 'unknown' }),
    profileOperation: ids => { reserved = ids; return Promise.resolve(); } });
  t.after(() => manager.close());
  console.log('DEBUG RESERVED', reserved, store.commandOutstandingNative());
  assert.ok(reserved.includes('b1'));
  assert.equal(reserved.includes('b2'), false);
});

test('a disconnected own update with executor-confirmed reload completes pending without a second reload', async t => {
  const bridge = new Bridge(); bridge.calls = [];
  bridge.command = async request => { bridge.calls.push(request); throw new BrowserError('CHROME_ERROR', 'disconnected'); };
  const confirmed = { ...fileReceipt(selfId), action: 'update_files', version: selfVersion,
    reloadEvidence: { method: 'chrome-success-notification' } };
  const { manager } = managerFixture(t, async () => {
    bridge.connections.set('b1', { browserId: 'b1', bootId: 'brief', epoch: 'brief-epoch' });
    bridge.connections.delete('b1');
    return confirmed;
  }, [profile({ browserId: 'b1' })], bridge);
  const result = await manager.call('update', { extensionId: selfId, source: '/new.zip', requestId: 'external-reload', verificationTimeoutMs: 1 });
  assert.equal(result.verification.live, 'pending');
  assert.equal(bridge.calls.some(call => call.operation === 'tabs.create'), false);
});

test('a single file update can run while a different profile is in use', async t => {
  const profiles = [profile({ browserId: 'b1' }), profile({ id: 'busy', directory: 'Profile 1', browserId: 'b2' })];
  const { manager, store } = managerFixture(t, async () => fileReceipt(), profiles, new Bridge(['b1', 'b2']));
  store.acquire({ browserId: 'b2', tabId: 7, principal: 'other-agent' });
  const args = { extensionId, profileId: 'fixture', source: '/new.zip', requestId: 'independent' };
  assert.equal((await manager.call('update', args)).verification.live, 'verified');
  await assert.rejects(manager.call('update', { ...args, profileId: 'busy', requestId: 'busy' }), { code: 'PROFILE_IN_USE' });
});

test('a file fleet with autoConnect disabled skips offline profiles without opening Chrome', async t => {
  const calls = [];
  const profiles = [profile({ browserId: 'b1' }), profile({ id: 'offline', directory: 'Profile 1', browserId: 'b2' })];
  const { manager } = managerFixture(t, async (_, request) => { calls.push(request.action); return fileReceipt(); }, profiles, new Bridge(['b1']));
  const result = await manager.call('fleet_update', { extensionId, source: '/new.zip', requestId: 'quiet', autoConnect: false });
  assert.deepEqual(result.connected, ['fixture']);
  assert.deepEqual(result.pending, ['offline']);
  assert.equal(result.complete, false);
  assert.deepEqual(calls, ['update_files']);
});

test('a locked macOS session stops native file dispatch for its remaining profiles', async t => {
  const profiles = [profile({ browserId: 'b1' }), profile({ id: 'other', directory: 'Profile 1', browserId: 'b2' })];
  let calls = 0;
  const { manager } = managerFixture(t, async () => {
    calls++;
    throw new BrowserError('MACOS_SESSION_LOCKED', 'Unlock the Mac.', { dispatched: false });
  }, profiles);
  const result = await manager.call('fleet_update', { extensionId, source: '/package', requestId: 'locked' });
  assert.equal(result.complete, false);
  assert.equal(calls, 1);
  assert.deepEqual(result.failed, ['fixture', 'other']);
  assert.equal(result.profiles[1].attempts, 0);
});

const selfId = 'mhomnhlegnokooemahgpeambkjdcjcni';
const selfVersion = '0.4.3';
const selfNative = (action = 'update_files', id = selfId) => ({ ...fileReceipt(id), action, version: selfVersion });
const inboxProof = { schemaVersion: 1, queueId: 'queue-fixture', revision: 3, pending: 0, total: 0, requests: [] };
function runtimeBridge({ version = selfVersion, inbox = inboxProof, switchEpoch = false, id = selfId } = {}) {
  const bridge = new Bridge(['b1']);
  bridge.connections.set('b1', { browserId: 'b1', bootId: 'old', epoch: 'old-epoch' });
  bridge.calls = [];
  bridge.command = async request => {
    bridge.calls.push(request);
    if (request.operation === 'extensions.get') return { id: id, version: selfVersion, enabled: true };
    if (request.operation === 'status') return { extensionId: id, runtimeCodeVersion: version,
      extensionVersion: selfVersion, epoch: bridge.resolve('b1').epoch, protocol: 1 };
    if (request.operation === 'chat.inbox') {
      trustedInbox(request.args);
      if (inbox instanceof Error) throw inbox;
      if (switchEpoch) bridge.connections.set('b1', { browserId: 'b1', bootId: 'another', epoch: 'another-epoch' });
      return inbox;
    }
    return { ok: true };
  };
  return bridge;
}
function selfManager(t, bridge, action = 'update_files') {
  return managerFixture(t, async (_, request) => {
    if (request.action === 'status') return { status: 'completed', result: selfNative(action) };
    bridge.connections.set('b1', { browserId: 'b1', bootId: 'new', epoch: 'new-epoch' });
    return selfNative(action);
  }, [profile({ browserId: 'b1' })], bridge);
}

test('self update rejects a new manifest and boot with stale executed code', async t => {
  const bridge = runtimeBridge({ version: '0.2.0' });
  const { manager } = selfManager(t, bridge);
  const result = await manager.call('fleet_update', { extensionId: selfId, source: '/package',
    requestId: 'stale-runtime', verificationTimeoutMs: 1, autoReload: false });
  assert.equal(result.complete, false);
  assert.equal(result.profiles[0].result.verification.live, 'pending');
  assert.equal(result.profiles[0].result.verification.reason, 'EXTENSION_RUNTIME_MISMATCH');
});

test('self update requires semantic inbox proof on the same connection', async t => {
  for (const options of [{ inbox: new BrowserError('UNKNOWN_OPERATION', 'old executor') },
    { inbox: { schemaVersion: 1, queueId: '', revision: -1, pending: 0 } },
    { switchEpoch: true }]) {
    const bridge = runtimeBridge(options), { manager } = selfManager(t, bridge);
    const result = await manager.call('update', { extensionId: selfId, source: '/package',
      requestId: 'semantic-proof', verificationTimeoutMs: 1, autoReload: false });
    assert.equal(result.verification.live, 'pending');
  }
});

test('self update records only bounded runtime and semantic proof after one connection agrees', async t => {
  const bridge = runtimeBridge();
  const { manager } = selfManager(t, bridge);
  const result = await manager.call('update', { extensionId: selfId, source: '/package',
    requestId: 'runtime-proved', verificationTimeoutMs: 1 });
  assert.equal(result.verification.live, 'verified');
  assert.equal(result.verification.runtimeCodeVersion, selfVersion);
  assert.deepEqual(result.verification.chatInbox, { schemaVersion: 1, queueId: 'queue-fixture', revision: 3, pending: 0 });
  assert.equal(result.verification.epoch, 'new-epoch');
  assert.equal(bridge.calls.filter(call => call.operation === 'status').length, 1);
  assert.equal(bridge.calls.filter(call => call.operation === 'chat.inbox').length, 1);
  assert.ok(bridge.calls.every(call => call.recordReceipt === false), 'read-only verification stores no inbox request metadata');
});

test('compact update receipts retain pending live verification', async t => {
  const bridge = runtimeBridge({ version: '0.2.0' }), { manager } = selfManager(t, bridge);
  const result = await manager.call('update', { profile: 'fixture', extensionId: selfId, source: '/package',
    requestId: 'compact-runtime', verificationTimeoutMs: 1, autoReload: false });
  assert.equal(result.verification.live, 'pending');
  assert.equal(result.verification.reason, 'EXTENSION_RUNTIME_MISMATCH');
  const again = await manager.call('update', { profile: 'fixture', extensionId: selfId, source: '/package',
    requestId: 'compact-runtime', verificationTimeoutMs: 1, autoReload: false });
  assert.equal(again.verification.live, 'pending');
});

test('restart fleets cannot claim completion without a bound live runtime proof', async t => {
  const bridge = runtimeBridge({ version: '0.2.0' }), { manager } = selfManager(t, bridge, 'update');
  const result = await manager.call('fleet_update', { extensionId: selfId, source: '/package', updateMode: 'restart',
    requestId: 'restart-runtime', verificationTimeoutMs: 1, autoReload: false });
  assert.equal(result.complete, false);
  const unbound = managerFixture(t, async () => selfNative('update'));
  const other = await unbound.manager.call('fleet_update', { extensionId: selfId, source: '/package',
    updateMode: 'restart', requestId: 'unbound-runtime', verificationTimeoutMs: 1 });
  assert.equal(other.complete, false);
});

function reloadBridge({ lost = false, id = selfId } = {}) {
  const bridge = runtimeBridge({ version: '0.2.0', id });
  const base = bridge.command;
  bridge.reloads = bridge.creates = bridge.closes = 0;
  bridge.runtimeVersion = '0.2.0';
  bridge.command = async request => {
    if (request.operation === 'status') return { extensionId: id, runtimeCodeVersion: bridge.runtimeVersion,
      extensionVersion: selfVersion, epoch: bridge.resolve('b1').epoch, protocol: 1 };
    if (request.operation === 'tabs.create') {
      bridge.creates++; bridge.ownTab = { tabId: 42, url: request.args.url };
      return bridge.ownTab;
    }
    if (request.operation === 'evaluate') {
      if (request.args.expression.includes('chrome.runtime.reload()')) {
        bridge.reloads++;
        assert.equal(bridge.checkpoint().runtimeReload.phase, 'dispatching');
        if (lost) throw new BrowserError('OUTCOME_UNKNOWN', 'response lost', { outcomeUnknown: true });
        bridge.connections.set('b1', { browserId: 'b1', bootId: 'reloaded', epoch: 'reloaded-epoch' });
        bridge.runtimeVersion = selfVersion;
        bridge.store.revokeBrowser('b1');
      }
      return { result: { value: true } };
    }
    if (request.operation === 'tabs.list') return [{ tabId: 7, url: 'https://user.example/' }, ...(bridge.ownTab ? [bridge.ownTab] : [])];
    if (request.operation === 'tabs.close') {
      assert.equal(request.args.tabId, 42);
      assert.ok(request.lease.leaseId);
      bridge.closes++; bridge.ownTab = undefined;
      return { tabId: 42, closed: true };
    }
    return base(request);
  };
  return bridge;
}
test('own stale code self reloads once after durable checkpoint and closes only its leased options tab', async t => {
  const bridge = reloadBridge(), { manager, store } = selfManager(t, bridge);
  bridge.store = store; bridge.checkpoint = () => store.commandFind('one-reload', 'owner').result;
  const args = { extensionId: selfId, source: '/package', requestId: 'one-reload', verificationTimeoutMs: 1 };
  const result = await manager.call('update', args);
  assert.equal(result.verification.live, 'verified');
  assert.equal(result.runtimeReload.cleanup, 'closed');
  assert.deepEqual([bridge.creates, bridge.reloads, bridge.closes], [1, 1, 1]);
  await manager.call('update', args);
  assert.deepEqual([bridge.creates, bridge.reloads, bridge.closes], [1, 1, 1]);
});
test('unknown self reload retains its gate and status recovers by proof without another reload', async t => {
  const bridge = reloadBridge({ lost: true }), { manager, store } = selfManager(t, bridge);
  bridge.store = store; bridge.checkpoint = () => store.commandFind('lost-reload', 'owner').result;
  const args = { extensionId: selfId, source: '/package', requestId: 'lost-reload', verificationTimeoutMs: 1 };
  await assert.rejects(manager.call('update', args), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(store.commandFind(args.requestId, 'owner').status, 'unknown');
  assert.equal((await manager.call('status', { requestId: args.requestId, verificationTimeoutMs: 1 })).status, 'unknown');
  assert.equal(bridge.reloads, 1);
  bridge.connections.set('b1', { browserId: 'b1', bootId: 'later-reloaded', epoch: 'later-epoch' });
  bridge.runtimeVersion = selfVersion; store.revokeBrowser('b1');
  const recovered = await manager.call('status', { requestId: args.requestId, verificationTimeoutMs: 1 });
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.result.verification.runtimeCodeVersion, selfVersion);
  assert.deepEqual([bridge.creates, bridge.reloads, bridge.closes], [1, 1, 1]);
});

for (const id of [selfId, FIRST_EXTENSION_ID]) test(`portable self update of ${id} preserves native identity and confirms the stage only after runtime proof`, async t => {
  const bridge = reloadBridge({ id }), calls = [];
  const staged = { ...selfNative('update_files', id), requiresBridgeReload: true, reloadEvidence: undefined };
  const configured = profile({ id: 'm1-chrome-default', nativeId: 'chrome-default', browserId: 'b1' });
  const { manager, store } = managerFixture(t, async (_, request) => {
    calls.push(request);
    assert.equal(request.profile.id, 'chrome-default');
    assert.equal(request.profile.nativeId, undefined);
    if (request.action === 'confirm_update_files') {
      assert.equal(request.runtimeProof.runtimeCodeVersion, selfVersion);
      assert.equal(request.runtimeProof.bootId, 'reloaded');
      assert.equal(store.commandFind('portable-runtime', 'owner').result.runtimeReload.phase, 'dispatched');
      return { ...selfNative('update_files', id), requiresBridgeReload: false };
    }
    assert.equal(request.bridgeReload, true);
    return staged;
  }, [configured], bridge);
  bridge.store = store; bridge.checkpoint = () => store.commandFind('portable-runtime', 'owner').result;
  const result = await manager.call('update', { profileId: configured.id, extensionId: id,
    source: '/local-host/release/extension', requestId: 'portable-runtime', verificationTimeoutMs: 1 });
  assert.equal(result.profileId, 'm1-chrome-default');
  assert.equal(result.verification.live, 'verified');
  assert.equal(result.native.requiresBridgeReload, false);
  assert.deepEqual(calls.map(value => value.action), ['update_files', 'confirm_update_files']);
  assert.equal(calls[0].source, '/local-host/release/extension');
  assert.deepEqual([bridge.creates, bridge.reloads, bridge.closes], [1, 1, 1]);
  assert.throws(() => normalizeExtensionProfiles([profile({ nativeId: '../native' })]), /nativeId/);
});

test('a rejected native confirmation preserves the accepted update checkpoint and unknown gate', async t => {
  const bridge = reloadBridge();
  const staged = { ...selfNative(), requiresBridgeReload: true, reloadEvidence: undefined };
  let confirmations = 0;
  const { manager, store } = managerFixture(t, async (_, request, options) => {
    if (request.action === 'confirm_update_files') { confirmations++; throw new BrowserError('PACKAGE_CHANGED', 'The staged files changed.'); }
    if (request.action === 'status') return { status: 'awaiting_reload', result: staged };
    options.onTerminal?.({ result: staged });
    return staged;
  }, [profile({ browserId: 'b1' })], bridge);
  bridge.store = store; bridge.checkpoint = () => store.commandFind('changed-stage', 'owner').result;
  const args = { extensionId: selfId, source: '/local-host/release/extension', requestId: 'changed-stage', verificationTimeoutMs: 1 };
  await assert.rejects(manager.call('update', args), { code: 'OUTCOME_UNKNOWN' });
  const saved = store.commandFind(args.requestId, 'owner');
  assert.equal(saved.status, 'unknown');
  assert.equal(saved.result.native.requiresBridgeReload, true);
  assert.equal(saved.result.runtimeReload.phase, 'dispatched');
  assert.equal(saved.error.details.cause, 'PACKAGE_CHANGED');
  assert.equal(bridge.reloads, 1);
  assert.equal(confirmations, 1);
});

// A bridge that answers only after a few milliseconds and, like the real one, loses a
// response that arrives after the request deadline. The worker answers like the native
// worker does after a file stage: awaiting a runtime reload until it is confirmed.
function observedReload(t, { lost = false, latencyMs = 4, executor } = {}) {
  const bridge = reloadBridge({ lost });
  const staged = { ...selfNative(), requiresBridgeReload: true, reloadEvidence: undefined };
  const base = bridge.command;
  bridge.command = async request => {
    await delay(latencyMs);
    if (request.timeoutMs !== undefined && request.timeoutMs < latencyMs)
      throw new BrowserError('OUTCOME_UNKNOWN', 'The response arrived after the deadline.', { outcomeUnknown: true });
    return base(request);
  };
  const worker = async (_, request) => {
    if (request.action === 'status') return { status: 'awaiting_reload', result: staged };
    if (request.action === 'confirm_update_files') return { ...selfNative(), requiresBridgeReload: false };
    return staged;
  };
  const bridgeFor = (service) => { bridge.store = service.store; bridge.checkpoint = () => service.store.commandFind('observed-reload', 'owner').result; };
  const { manager, store } = managerFixture(t, worker, [profile({ browserId: 'b1' })], bridge);
  bridgeFor({ store });
  return { bridge, worker, bridgeFor, manager, store };
}
const observedArgs = { extensionId: selfId, source: '/package', requestId: 'observed-reload', verificationTimeoutMs: 1 };
const replacementWorker = (bridge, store) => {
  bridge.connections.set('b1', { browserId: 'b1', bootId: 'later-reloaded', epoch: 'later-epoch' });
  bridge.runtimeVersion = selfVersion; store.revokeBrowser('b1');
};

test('a sent self reload is never sent again while the previous worker is still there', { timeout: 10000 }, async t => {
  const { bridge, manager, store } = observedReload(t, { lost: true });
  await assert.rejects(manager.call('update', observedArgs), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(store.commandFind(observedArgs.requestId, 'owner').result.runtimeReload.phase, 'dispatch_unknown');
  const short = { requestId: observedArgs.requestId, verificationTimeoutMs: 30 };
  for (let attempt = 0; attempt < 3; attempt++) assert.equal((await manager.call('status', short)).status, 'unknown');
  await assert.rejects(manager.call('update', observedArgs), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(store.commandFind(observedArgs.requestId, 'owner').status, 'unknown');
  assert.deepEqual([bridge.creates, bridge.reloads, bridge.closes], [1, 1, 0]);
});

for (const [label, lost, phase] of [['lost response', true, 'dispatch_unknown'], ['confirmed response', false, 'dispatched']]) {
  test('a sent self reload with a ' + label + ' is completed by observation alone once the replacement worker answers', { timeout: 10000 }, async t => {
    const { bridge, manager, store } = observedReload(t, { lost });
    await assert.rejects(manager.call('update', observedArgs), { code: 'OUTCOME_UNKNOWN' });
    assert.equal(store.commandFind(observedArgs.requestId, 'owner').result.runtimeReload.phase, phase);
    assert.equal(store.commandFind(observedArgs.requestId, 'owner').status, 'unknown');
    if (!lost) { bridge.connections.set('b1', { browserId: 'b1', bootId: 'old', epoch: 'old-epoch' }); bridge.runtimeVersion = '0.2.0'; }
    assert.equal((await manager.call('status', { requestId: observedArgs.requestId, verificationTimeoutMs: 30 })).status, 'unknown',
      'a window shorter than the bridge round trips proves nothing');
    replacementWorker(bridge, store);
    const recovered = await manager.call('status', { requestId: observedArgs.requestId });
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.result.verification.live, 'verified');
    assert.equal(recovered.result.verification.runtimeCodeVersion, selfVersion);
    assert.equal(recovered.result.verification.bootId, 'later-reloaded');
    assert.deepEqual(recovered.result.verification.chatInbox, { schemaVersion: 1, queueId: 'queue-fixture', revision: 3, pending: 0 });
    assert.equal(recovered.result.native.requiresBridgeReload, false);
    assert.equal(recovered.result.runtimeReload.cleanup, 'closed');
    assert.equal(store.commandFind(observedArgs.requestId, 'owner').status, 'completed');
    const replay = await manager.call('update', observedArgs);
    assert.equal(replay.verification.live, 'verified');
    assert.deepEqual([bridge.creates, bridge.reloads, bridge.closes], [1, 1, 1], 'one create, one reload, one close in total');
  });
}

test('a restarted service lifts the host gate of a sent self reload by observation once the replacement worker answers', { timeout: 20000 }, async t => {
  const stateDir = dir(t), mutations = join(dir(t), 'mutations');
  const script = String.raw`
    const fs = require('node:fs');
    let input = ''; process.stdin.on('data', c => input += c);
    process.stdin.on('end', () => {
      const request = JSON.parse(input), [mutations] = process.argv.slice(1);
      const id = 'mhomnhlegnokooemahgpeambkjdcjcni';
      const receipt = staged => ({ action: 'update_files', extensionId: id, version: '0.4.3', enabled: true, persistent: true,
        reloadScope: 'extension', afterFingerprint: 'b'.repeat(64),
        ...(staged ? { requiresBridgeReload: true } : { reloadEvidence: { method: 'fixture' } }) });
      if (request.action === 'update_files') fs.appendFileSync(mutations, request.requestId + '\n');
      process.stdout.write(JSON.stringify({ ok: true, result: request.action === 'confirm_update_files' ? receipt(false)
        : request.action === 'status' ? { status: 'awaiting_reload', result: receipt(true) } : receipt(true) }));
    });`;
  const fixture = observedReload(t, { lost: true });
  const executor = { command: process.execPath, args: ['-e', script, mutations] };
  const profiles = [profile({ browserId: 'b1', executor }), profile({ id: 'sibling', browserId: 'b2', directory: 'Profile 1', executor })];
  fixture.bridge.connections.set('b2', { browserId: 'b2', bootId: 'sibling', epoch: 'sibling-epoch' });
  const make = () => { const service = createBrowserService({ stateDir, deviceKey: 'a'.repeat(64), bridge: fixture.bridge, extensionProfiles: profiles });
    fixture.bridgeFor(service); return service; };
  // Tab 7 is the user's tab in the fixture; the updater's own options tab is closed during cleanup.
  const claimOn = (service, browserId) => service.callTool('browser_tab_claim', { browserId, tabId: 7 }, { principal: 'bob' })
    .then(lease => { assert.equal(lease.browserId, browserId); return 'claimed'; }, error => error.code);
  let service = make();
  const args = { action: 'update', profileId: 'fixture', extensionId: selfId, source: '/package', requestId: 'observed-reload', verificationTimeoutMs: 1 };
  await assert.rejects(service.callTool('browser_extensions', args, { principal: 'owner' }), { code: 'OUTCOME_UNKNOWN' });
  assert.equal(service.store.commandFind(args.requestId, 'owner').status, 'unknown');
  // While the request is alive the gate covers the directories of the file update.
  let claim = claimOn(service, 'b1');
  await delay(50);
  assert.equal(await Promise.race([claim, delay(1).then(() => 'queued')]), 'queued', 'the sent reload keeps the updated profile gated');
  await service.close();
  service = make();
  // After a restart the restored hold covers every profile of the host.
  claim = claimOn(service, 'b2');
  await delay(50);
  assert.equal(await Promise.race([claim, delay(1).then(() => 'queued')]), 'queued', 'a restart restores the gate before the first tab command');
  replacementWorker(fixture.bridge, service.store);
  assert.equal(await within(claim, 15000), 'claimed', 'recovery releases the gate by observation, without an operator');
  assert.equal(service.store.commandFind(args.requestId, 'owner').status, 'completed');
  assert.deepEqual([fixture.bridge.creates, fixture.bridge.reloads, fixture.bridge.closes], [1, 1, 1]);
  assert.equal(readFileSync(mutations, 'utf8').trim().split('\n').length, 1, 'recovery never stages the files again');
  await service.close();
});


test('discovered profiles extend the configured list without overriding bindings', () => {
  const configured = [profile({ id: 'fixture', directory: 'Default', userDataDir: '/profiles/chrome' })];
  const discovered = [{ directory: 'Default', userDataDir: '/profiles/chrome', name: 'Default' },
    { directory: 'Profile 7', userDataDir: '/profiles/chrome', name: 'Work 7' },
    { directory: 'Default', userDataDir: '/profiles/other', name: 'Other root' }];
  const entries = discoveredProfileEntries({ discovered, configured });
  assert.deepEqual(entries.map(entry => [entry.profileId, entry.directory, entry.nativeExecutorConfigured, entry.discovered, entry.name]),
    [['Profile 7', 'Profile 7', false, true, 'Work 7'], ['Default', 'Default', false, true, 'Other root']]);
  assert.ok(entries.every(entry => entry.browserConnected === false && entry.restartScope === 'browser'
    && entry.userDataDir !== undefined));
});

test('browser_profiles re-scans the live user-data directory on every list call', async t => {
  const userDataDir = join(dir(t), 'Chrome');
  mkdirSync(join(userDataDir, 'Default'), { recursive: true });
  const writeLocalState = infoCache => writeFileSync(join(userDataDir, 'Local State'),
    JSON.stringify({ profile: { info_cache: infoCache } }));
  writeLocalState({ Default: { name: 'Default' } });
  const service = createBrowserService({ stateDir: dir(t), deviceKey: 'a'.repeat(64), bridge: new Bridge(),
    extensionProfiles: [profile({ userDataDir, directory: 'Default', browserId: 'b7' })] });
  t.after(() => service.close());
  assert.deepEqual((await service.callTool('browser_profiles')).profiles.map(item => item.profileId), ['fixture']);
  // A numbered profile created after the executor registered, exactly as Chrome records it in Local State.
  mkdirSync(join(userDataDir, 'Profile 7'));
  writeLocalState({ Default: { name: 'Default' }, 'Profile 7': { name: 'Work 7' } });
  const after = await service.callTool('browser_profiles');
  const discovered = after.profiles.find(item => item.directory === 'Profile 7');
  assert.ok(discovered, 'a profile created after registration must appear on the next list call');
  assert.equal(discovered.name, 'Work 7');
  assert.equal(discovered.userDataDir, userDataDir);
  assert.equal(discovered.nativeExecutorConfigured, false);
  assert.equal(discovered.browserConnected, false);
  assert.equal(discovered.discovered, true);
  assert.equal(after.profiles.find(item => item.profileId === 'fixture').nativeExecutorConfigured, true);
});

test('install forwards confirmRestart to the native restart-lifecycle request', async t => {
  const requests = [];
  const { manager } = managerFixture(t, async (_profile, request) => { requests.push(request); return nativeResult; },
    [profile({ browserId: 'b1' }), profile({ id: 'sibling', browserId: 'b2', directory: 'Profile 1' })]);
  await manager.call('install', { profileId: 'fixture', source: '/package', requestId: 'guarded', confirmRestart: true });
  assert.equal(requests[0].confirmRestart, true);
  await manager.call('install', { profileId: 'fixture', source: '/package', requestId: 'unguarded' });
  assert.equal('confirmRestart' in requests[1], false);
});
