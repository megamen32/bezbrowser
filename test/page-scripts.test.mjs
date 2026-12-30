import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { PageScriptStore, scriptsFrameSupported } from '../src/page-scripts.mjs';
import { createBrowserService } from '../src/browser.mjs';
import { createPageScripts, deliveryPlan, scriptsForTab, armingChanged, registrations, relayId, fallbackExpression, fallbackWorldName, eventNames, planFallback, fallbackEntry } from '../extension/page-scripts.js';
import { scopeRequest, deliverable, eventAccepted, eventWorld, understandsScriptScope, leaseScope } from '../src/page-scripts.mjs';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { event } from './extension-fixtures.mjs';

test('saved scripts validate, persist, filter profiles, and delete', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-scripts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scripts = new PageScriptStore(dir);
  t.after(() => scripts.close());
  assert.throws(() => scripts.save({ name: 'Bad Name', code: '', matches: ['https://example.com/*'] }), { code: 'INVALID_SCRIPT_NAME' });
  assert.throws(() => scripts.save({ name: 'ok', code: '', matches: ['not a pattern'] }), /not a pattern/);
  for (const port of ['0', '65536', '99999'])
    assert.throws(() => scripts.save({ name: 'ok', code: '', matches: [`http://localhost:${port}/*`] }), { code: 'INVALID_MATCH_PATTERN' });
  assert.throws(() => scripts.save({ name: 'ok', code: 'x'.repeat(256 * 1024 + 1), matches: ['<all_urls>'] }), { code: 'SCRIPT_TOO_LARGE' });
  const saved = scripts.save({ name: 'watch.chat', code: 'bezbrowser.emit("ready", 1)', matches: ['https://*.example.com/*'], profiles: ['work'] });
  assert.equal(saved.script.name, 'watch.chat');
  assert.equal(saved.script.code, undefined);
  assert.equal(scripts.get('watch.chat').code.includes('emit'), true);
  assert.equal(scripts.forBrowser({ browserId: 'other', browserLabel: 'personal' }).length, 0);
  assert.equal(scripts.forBrowser({ browserId: 'id', browserLabel: 'work' }).length, 1);
  assert.equal(scripts.list()[0].bytes, Buffer.byteLength('bezbrowser.emit("ready", 1)'));
  assert.equal(scripts.save({ name: 'watch.chat', code: '2', matches: ['<all_urls>'] }).revision, 2);
  assert.deepEqual(scripts.delete('watch.chat'), { deleted: true, name: 'watch.chat', revision: 3 });
  assert.throws(() => scripts.get('watch.chat'), { code: 'SCRIPT_NOT_FOUND' });
});

test('script event log wakes waiters and webhook receives the event', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let received;
  const http = createServer((request, response) => {
    let body = ''; request.on('data', chunk => { body += chunk; });
    request.on('end', () => { received = JSON.parse(body); response.end('ok'); });
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => http.close(resolve)));
  const scripts = new PageScriptStore(dir);
  t.after(() => scripts.close());
  scripts.save({ name: 'watch', code: '', matches: ['<all_urls>'], webhook: `http://127.0.0.1:${http.address().port}/event` });
  const waiting = scripts.events({ since: 0, waitMs: 1000 });
  scripts.appendEvent({ browserId: 'browser', data: { script: 'watch', name: 'ready', data: { ok: true }, url: 'https://example.com', ts: 1 } });
  const result = await waiting;
  assert.equal(result.events[0].seq, 1);
  assert.equal(result.next, 1);
  for (let i = 0; i < 50 && !received; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(received.name, 'ready');
});

test('script events keep trusted identity and webhook retries are idempotent without redirects', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const scripts = new PageScriptStore(dir, { fetch: async (_url, options) => {
    calls.push(options); return { ok: calls.length > 1 };
  } });
  t.after(() => scripts.close());
  scripts.save({ name: 'watch', code: '', matches: ['<all_urls>'], webhook: 'https://example.test/hook' });
  const event = scripts.appendEvent({ browserId: 'real-browser', data: {
    script: 'watch', name: 'ready', data: 1, url: 'https://page.test/', ts: 2,
    seq: 9007199254740991, browserId: 'forged', ignored: true,
  } });
  assert.deepEqual(event, { script: 'watch', name: 'ready', data: 1, url: 'https://page.test/', ts: 2,
    seq: 1, browserId: 'real-browser', world: 'USER_SCRIPT' });
  for (let i = 0; i < 50 && calls.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers['Idempotency-Key'], 'real-browser:1');
  assert.equal(calls[1].headers['Idempotency-Key'], 'real-browser:1');
  assert.equal(calls[0].redirect, 'error');
});

test('extension registers sync and cached scripts and forwards user-script messages', async () => {
  const messages = event(); const sent = []; const registered = [];
  const storage = { pageScripts: { revision: 1, scripts: [{ name: 'cached', code: '1', matches: ['<all_urls>'], runAt: 'document_idle', allFrames: false }] } };
  const chrome = {
    runtime: { id: 'self', onUserScriptMessage: messages },
    storage: { local: { async get() { return storage; }, async set(value) { Object.assign(storage, value); } } },
    userScripts: {
      async getScripts() { return registered; }, async configureWorld(options) { assert.deepEqual(options, { messaging: true }); },
      async unregister({ ids }) { for (const id of ids) registered.splice(registered.findIndex(item => item.id === id), 1); },
      async register(items) { registered.push(...items); },
    },
  };
  const manager = createPageScripts({ chrome, send: frame => sent.push(frame) });
  await manager.start();
  assert.equal(registered[0].id, 'bz-cached');
  await manager.sync({ revision: 2, scripts: [{ name: 'live', code: '2', matches: ['https://example.com/*'], runAt: 'document_start', allFrames: true }] });
  assert.deepEqual(registered.map(item => item.id), ['bz-live']);
  messages.emit({ type: 'bezbrowser.scriptEvent', script: 'live', name: 'ready', data: { ok: true }, url: 'https://example.com', ts: 7 },
    { id: 'self', tab: { id: 8 }, frameId: 2 });
  assert.equal(sent[0].event, 'script');
  assert.equal(sent[0].data.tabId, 8);
  assert.equal(manager.status(), 'available');
  assert.match(registered[0].js[0].code, /^\(\(\)=>\{const bezbrowser=/);
  manager.dispose();
});

test('extension reports disabled when userScripts is unavailable', async () => {
  const manager = createPageScripts({ chrome: { runtime: { id: 'self' }, storage: { local: { async get() { return {}; }, async set() {} } } } });
  await manager.start();
  assert.equal(manager.status(), 'disabled');
});

test('extension clears CDP fallback when userScripts becomes available', async () => {
  const fallback = []; let available = false;
  const chrome = { runtime: { id: 'self' }, storage: { local: { async get() { return {}; }, async set() {} } },
    userScripts: { async getScripts() { if (!available) throw new Error('disabled'); return []; },
      async configureWorld() {}, async register() {} } };
  const manager = createPageScripts({ chrome, fallback: scripts => fallback.push(scripts) });
  await manager.sync({ revision: 1, scripts: [{ name: 'x', code: '1', matches: ['<all_urls>'] }] });
  available = true;
  await manager.sync({ revision: 2, scripts: [] });
  assert.deepEqual(fallback, [[{ name: 'x', code: '1', matches: ['<all_urls>'] }], []]);
});

test('service syncs profile-filtered scripts on connect and change, and exposes tools', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-script-service-'));
  const bridge = new EventEmitter(); const frames = [];
  const connection = { browserId: 'browser-1', browserLabel: 'work', epoch: 'epoch-1', userScripts: 'available', runtimeCodeVersion: '0.4.4' };
  bridge.list = () => [connection]; bridge.resolve = () => connection;
  bridge.send = (_connection, frame) => frames.push(frame);
  bridge.close = async () => {};
  const service = createBrowserService({ stateDir: dir, deviceKey: 'a'.repeat(64), bridge });
  t.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }); });
  bridge.emit('connected', connection);
  assert.equal(frames.at(-1).type, 'scripts');
  await service.callTool('browser_script_save', { name: 'work-only', code: '1', matches: ['<all_urls>'], profiles: ['work'] });
  assert.equal(frames.at(-1).scripts[0].name, 'work-only');
  assert.deepEqual((await service.callTool('browser_script_list'))[0].deliveredTo, []);
  bridge.emit('browserEvent', { browserId: 'browser-1', event: 'scripts.synced', data: {
    revision: 1, scripts: [{ name: 'work-only', revision: 1 }], userScripts: 'available' } });
  assert.equal((await service.callTool('browser_script_list'))[0].deliveredTo[0].userScripts, 'available');
  await service.callTool('browser_script_save', { name: 'work-only', code: 'changed', matches: ['<all_urls>'], profiles: ['work'] });
  assert.deepEqual((await service.callTool('browser_script_list'))[0].deliveredTo, []);
  bridge.emit('browserEvent', { browserId: 'browser-1', event: 'scripts.synced', data: {
    revision: 2, scripts: [{ name: 'work-only', revision: 2 }], userScripts: 'available' } });
  assert.equal((await service.callTool('browser_script_list'))[0].deliveredTo.length, 1);
  const waiting = service.callTool('browser_script_events', { since: 0, waitMs: 1000 });
  bridge.emit('browserEvent', { browserId: 'browser-1', event: 'script', data: { script: 'work-only', name: 'ready', ts: 1 } });
  assert.equal((await waiting).events[0].name, 'ready');
  await service.callTool('browser_script_save', { name: 'other', code: '2', matches: ['<all_urls>'], profiles: ['other-profile'] });
  bridge.emit('browserEvent', { browserId: 'browser-1', event: 'scripts.synced', data: {
    revision: 3, scripts: [{ name: 'work-only', revision: 2 }], userScripts: 'available' } });
  const listed = await service.callTool('browser_script_list');
  assert.equal(listed.find(script => script.name === 'work-only').deliveredTo.length, 1);
  assert.equal(listed.find(script => script.name === 'other').deliveredTo.length, 0);
  await service.callTool('browser_script_delete', { name: 'work-only' });
  assert.deepEqual(frames.at(-1).scripts, []);
});

test('scriptsFrameSupported table', () => {
  assert.deepEqual([undefined, null, {}, { runtimeCodeVersion: 7 }, { runtimeCodeVersion: '' }].map(scriptsFrameSupported),
    [false, false, false, false, false]);
  assert.deepEqual(['0.4.4', '0.5.0-beta'].map(version => scriptsFrameSupported({ runtimeCodeVersion: version })), [true, true]);
});

test('a legacy client without a runtime announcement keeps its connection and gets no scripts frame', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-script-legacy-'));
  const bridge = new EventEmitter(); const frames = [];
  const connection = { browserId: 'legacy-1', browserLabel: 'old', epoch: 'epoch-old', userScripts: 'available' };
  bridge.list = () => [connection]; bridge.resolve = () => connection;
  bridge.send = (_connection, frame) => frames.push(frame);
  bridge.close = async () => {};
  const service = createBrowserService({ stateDir: dir, deviceKey: 'a'.repeat(64), bridge });
  t.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }); });
  bridge.emit('connected', connection);
  assert.deepEqual(frames, [], 'no frame on connect');
  await service.callTool('browser_script_save', { name: 'silent', code: '1', matches: ['<all_urls>'], profiles: ['old'] });
  assert.deepEqual(frames, [], 'no frame on save either');
});

test('scopeRequest table', () => {
  assert.equal(scopeRequest(undefined), undefined);
  assert.equal(scopeRequest(null), undefined);
  assert.deepEqual(scopeRequest({ leaseId: 'L' }), { leaseId: 'L' });
  assert.deepEqual(scopeRequest({ tabId: 0 }), { tabId: 0 });
  assert.deepEqual(scopeRequest({ leaseId: 'L', tabId: 3 }), { leaseId: 'L', tabId: 3 });
  for (const bad of [{}, [], 'x', { tabId: -1 }, { tabId: 1.5 }, { leaseId: '' }])
    assert.throws(() => scopeRequest(bad), { code: 'INVALID_SCRIPT_SCOPE' });
});

test('deliverable table: profiles for unscoped, own browser and live lease for scoped', () => {
  const browser = { browserId: 'b1', browserLabel: 'work', runtimeCodeVersion: '0.7.0' };
  const base = { enabled: true, profiles: ['*'] };
  const cases = [
    [{ ...base }, true],
    [{ ...base, enabled: false }, false],
    [{ ...base, profiles: ['work'] }, true],
    [{ ...base, profiles: ['other'] }, false],
    [{ ...base, profiles: ['other'], scope: { browserId: 'b1', tabId: 4 } }, true],
    [{ ...base, scope: { browserId: 'b2', tabId: 4 } }, false],
    [{ ...base, scope: { browserId: 'b1', tabId: 4, leaseId: 'live' } }, true],
    [{ ...base, scope: { browserId: 'b1', tabId: 4, leaseId: 'gone' } }, false],
  ];
  for (const [script, expected] of cases)
    assert.equal(deliverable(script, browser, scope => scope.leaseId === 'live'), expected, JSON.stringify(script));
});

test('eventAccepted table', () => {
  const scoped = { scope: { browserId: 'b', tabId: 2 } };
  assert.equal(eventAccepted(undefined, { browserId: 'b', tabId: 9 }), true);
  assert.equal(eventAccepted({}, { browserId: 'b', tabId: 9 }), true);
  assert.equal(eventAccepted(scoped, { browserId: 'b', tabId: 2 }), true);
  assert.equal(eventAccepted(scoped, { browserId: 'b', tabId: 3 }), false);
  assert.equal(eventAccepted(scoped, { browserId: 'c', tabId: 2 }), false);
  assert.equal(eventAccepted(scoped, { browserId: 'b' }), false);
});

test('deliveryPlan sends scoped scripts to the per-tab CDP path even when userScripts is available', () => {
  const global = { name: 'g' }; const scoped = { name: 's', scope: { tabId: 1, browserId: 'b' } };
  assert.deepEqual(deliveryPlan([global, scoped], true), { register: [global], fallback: [scoped] });
  assert.deepEqual(deliveryPlan([global, scoped], false), { register: [], fallback: [global, scoped] });
});

test('scriptsForTab table', () => {
  const global = { name: 'g' }; const tab = { name: 't', scope: { tabId: 1 } };
  const lease = { name: 'l', scope: { tabId: 1, leaseId: 'A' } }; const other = { name: 'o', scope: { tabId: 2 } };
  const all = [global, tab, lease, other];
  const names = (tabId, held) => scriptsForTab(all, tabId, held, 100).map(script => script.name);
  assert.deepEqual(names(1, { leaseId: 'A', expiresAt: 200 }), ['g', 't', 'l']);
  assert.deepEqual(names(1, { leaseId: 'B', expiresAt: 200 }), ['g', 't']);
  assert.deepEqual(names(2, { leaseId: 'A', expiresAt: 200 }), ['g', 'o']);
  assert.deepEqual(names(1, { leaseId: 'A', expiresAt: 50 }), ['t']);
  assert.deepEqual(names(1, undefined), ['t']);
  assert.deepEqual(names(2, undefined), ['o']);
  assert.deepEqual(names(1, { leaseId: 'B', expiresAt: 50 }), ['t']);
});

test('scriptsForTab: unscoped and leaseId-scoped scripts still need a live lease', () => {
  const unscoped = { name: 'u' }; const leased = { name: 'l', scope: { tabId: 1, leaseId: 'A' } };
  const names = (held) => scriptsForTab([unscoped, leased], 1, held, 100).map(script => script.name);
  assert.deepEqual(names(undefined), []);
  assert.deepEqual(names({ leaseId: 'A', expiresAt: 100 }), []);
  assert.deepEqual(names({ leaseId: 'A', expiresAt: 101 }), ['u', 'l']);
});

test('registrations: USER_SCRIPT stays one item, MAIN gets a relay sharing a private channel', () => {
  const base = { name: 'n', code: 'X', matches: ['<all_urls>'], excludeMatches: [], runAt: 'document_idle', allFrames: false };
  const [plain] = registrations(base, 'chan');
  assert.deepEqual([plain.id, plain.world, plain.runAt], ['bz-n', 'USER_SCRIPT', 'document_idle']);
  assert.equal(registrations(base, 'chan').length, 1);
  const [relay, main] = registrations({ ...base, world: 'MAIN' }, 'chan-1');
  assert.deepEqual([relay.id, relay.world, relay.runAt], [relayId('n'), 'USER_SCRIPT', 'document_start']);
  assert.deepEqual([main.id, main.world, main.runAt], ['bz-n', 'MAIN', 'document_idle']);
  assert.match(relay.js[0].code, /addEventListener\("chan-1"/);
  assert.match(main.js[0].code, /"chan-1"/);
  assert.doesNotMatch(main.js[0].code, /chrome\.runtime/);
  assert.ok(relay.id.startsWith('bz-') && !/^bz-[a-z0-9._-]+$/.test(relay.id), 'relay id cannot collide with a script id');
});

test('MAIN prelude and relay carry an emit through a page event to chrome.runtime', () => {
  const [relay, main] = registrations({ name: 'n', code: 'bezbrowser.emit("hi",{a:1})', matches: ['<all_urls>'], world: 'MAIN' }, 'chan');
  const listeners = {}; const sent = [];
  class CustomEvent { constructor(type, init) { this.type = type; this.detail = init.detail; } }
  const document = { addEventListener: (type, fn) => { listeners[type] = fn; } };
  const EventTarget = { prototype: { dispatchEvent(event) { listeners[event.type]?.(event); } } };
  const context = vm.createContext({ document, EventTarget, CustomEvent, JSON, Date, location: { href: 'https://chat.test/' },
    chrome: { runtime: { sendMessage: message => sent.push(message) } } });
  vm.runInContext(relay.js[0].code, context);
  vm.runInContext(main.js[0].code, context);
  assert.deepEqual(sent.map(({ type, script, name, data, url }) => ({ type, script, name, data, url })),
    [{ type: 'bezbrowser.scriptEvent', script: 'n', name: 'hi', data: { a: 1 }, url: 'https://chat.test/' }]);
});

test('CDP-path prelude queues emits until the binding exists', async () => {
  const calls = []; const timers = [];
  const context = vm.createContext({ JSON, Date, location: { href: 'https://chat.test/' }, window: {}, setTimeout: fn => timers.push(fn) });
  context.globalThis = context; context.window = context; context.top = context;
  vm.runInContext(`var window=globalThis;`, context);
  vm.runInContext(fallbackExpression({ name: 'n', code: 'bezbrowser.emit("a",1)', matches: ['<all_urls>'] }).replace('location.href', '"https://chat.test/"'), context);
  assert.equal(calls.length, 0);
  context['__bezbrowserEmit:n'] = payload => calls.push(JSON.parse(payload));
  timers.shift()();
  assert.deepEqual(calls.map(call => [call.name, call.data]), [['a', 1]]);
});

function recipeContext() {
  const emitted = [], timers = [], sockets = [];
  class FakeSocket { constructor(url) { this.url = url; this.listeners = []; sockets.push(this); }
    addEventListener(type, fn) { if (type === 'message') this.listeners.push(fn); }
    receive(data) { for (const fn of this.listeners) fn({ data }); } }
  const context = vm.createContext({ URL, TextDecoder, Date, String, Object, JSON, Array, Set, Map, location: { href: 'https://chatgpt.com/c/x' },
    bezbrowser: { emit: (name, data) => emitted.push([name, data]) }, WebSocket: FakeSocket,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: id => { if (timers[id - 1]) timers[id - 1].fn = null; } });
  context.globalThis = context;
  const env = { context, emitted, timers, sockets, fetchImpl: null, snapshot: () => JSON.parse(JSON.stringify(emitted)),
    fire: () => { for (const timer of timers.splice(0)) timer.fn?.(); } };
  context.fetch = (...args) => env.fetchImpl(...args);
  return env;
}

function loadRecipe(env) {
  if (!env.loaded) vm.runInContext(readFileSync(new URL('../docs/recipes/chatgpt-network.js', import.meta.url), 'utf8'), env.context);
  env.loaded = true; return env;
}

async function runRecipe(chunks, { status = 200, url = '/backend-api/f/conversation', method = 'POST', abort = false, env = recipeContext() } = {}) {
  const encoder = new TextEncoder();
  env.fetchImpl = async () => new Response(new ReadableStream({ start(controller) {
    for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
    if (abort) setTimeout(() => controller.error(new DOMException('BodyStreamBuffer was aborted', 'AbortError')), 5); else controller.close(); } }), { status });
  loadRecipe(env);
  const response = await env.context.fetch(url, { method });
  const pageText = await response.text().catch(() => '');
  for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, abort ? 2 : 0));
  return { emitted: env.snapshot(), pageText, env };
}

const turnComplete = id => JSON.stringify([{ type: 'message', topic_id: 'conversations',
  payload: { type: 'conversation-turn-complete', payload: { conversation_id: id, current_message_id: 'm' } } }]);

test('chatgpt recipe: live ChatGPT aborts its own stream; the end comes from the page WebSocket turn-complete', async () => {
  const env = loadRecipe(recipeContext());
  const socket = new env.context.WebSocket('wss://ws.chatgpt.com/p10/ws/user/u');
  const { emitted } = await runRecipe(['data: {"conversation_id":"live","v":1}\n'], { abort: true, env });
  assert.deepEqual(emitted.map(([name, data]) => [name, data.conversationId, data.reason]),
    [['conversation', 'live', undefined], ['stream_end', 'live', 'aborted']], 'an aborted stream is not the end of the answer');
  socket.receive(turnComplete('someone-else'));
  socket.receive('not json');
  assert.equal(env.snapshot().length, 2, 'turn-complete of a chat this tab did not start is ignored');
  socket.receive(turnComplete('live'));
  assert.deepEqual(env.snapshot().at(-1), ['done', { conversationId: 'live', reason: 'turn_complete' }]);
  env.fire(); socket.receive(turnComplete('live'));
  assert.equal(env.snapshot().filter(([name]) => name === 'done').length, 1, 'one done per answer');
});

test('chatgpt recipe: without a WebSocket signal an aborted stream still ends, marked uncertain (fail open)', async () => {
  const env = recipeContext();
  await runRecipe(['data: {"conversation_id":"quiet"}\n'], { abort: true, env });
  assert.equal(env.timers.at(-1).ms, 15000);
  env.fire();
  assert.deepEqual(env.snapshot().at(-1), ['done', { conversationId: 'quiet', reason: 'aborted', status: 200, uncertain: true }]);
});

test('chatgpt recipe: turn-complete before the stream ends wins and the stream adds no second done', async () => {
  const env = loadRecipe(recipeContext());
  const socket = new env.context.WebSocket('wss://ws.chatgpt.com/x');
  env.fetchImpl = async () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('data: {"conversation_id":"early"}\n'));
    setImmediate(() => { socket.receive(turnComplete('early')); controller.enqueue(new TextEncoder().encode('data: [DONE]\n')); controller.close(); }); } }));
  await (await env.context.fetch('/backend-api/f/conversation', { method: 'POST' })).text();
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(env.snapshot().filter(([name]) => name === 'done'), [['done', { conversationId: 'early', reason: 'turn_complete' }]]);
});

test('chatgpt recipe: every answer in the same chat gets its own done; an old fallback timer cannot end a later answer', async () => {
  const env = loadRecipe(recipeContext());
  const socket = new env.context.WebSocket('wss://ws.chatgpt.com/x');
  await runRecipe(['data: {"conversation_id":"same"}\n', 'data: [DONE]\n'], { env });
  await runRecipe(['data: {"conversation_id":"same"}\n', 'data: [DONE]\n'], { env });
  assert.equal(env.snapshot().filter(([name]) => name === 'done').length, 2, 'a follow-up message in the same chat is a new answer');
  await runRecipe(['data: {"conversation_id":"same"}\n'], { abort: true, env });
  const oldTimer = env.timers.splice(0);
  await runRecipe(['data: {"conversation_id":"same"}\n'], { abort: true, env });
  socket.receive(turnComplete('same'));
  for (const timer of oldTimer) timer.fn?.();
  const dones = env.snapshot().filter(([name]) => name === 'done').map(([, data]) => data.reason);
  assert.deepEqual(dones, ['done', 'done', 'turn_complete', 'aborted'], 'turn-complete ends the latest open answer; the older one ends by its own timer');
  env.fire();
  assert.equal(env.snapshot().filter(([name]) => name === 'done').length, 4);
});

test('chatgpt recipe: stream_end is reported even when turn-complete came first', async () => {
  const env = loadRecipe(recipeContext());
  const socket = new env.context.WebSocket('wss://ws.chatgpt.com/x');
  env.fetchImpl = async () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('data: {"conversation_id":"first"}\n'));
    setTimeout(() => { socket.receive(turnComplete('first')); setTimeout(() => controller.error(new DOMException('aborted', 'AbortError')), 2); }, 2); } }));
  await (await env.context.fetch('/backend-api/f/conversation', { method: 'POST' })).text().catch(() => {});
  for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.deepEqual(env.snapshot().map(([name, data]) => [name, data.reason]), [['conversation', undefined], ['done', 'turn_complete'], ['stream_end', 'aborted']]);
  assert.equal(env.timers.length, 0, 'no fallback timer for an answer that already ended');
});

test('chatgpt recipe: wsTurnEvents table', () => {
  const env = recipeContext();
  vm.runInContext(readFileSync(new URL('../docs/recipes/chatgpt-network.js', import.meta.url), 'utf8'), env.context);
  const parse = env.context.__bezbrowserChatgptNetworkWsTurns;
  assert.deepEqual(JSON.parse(JSON.stringify([turnComplete('a'), JSON.stringify({ type: 'message', topic_id: 'conversations', payload: { type: 'conversation-turn-complete', payload: { conversation_id: 'b' } } }),
    JSON.stringify([{ type: 'message', topic_id: 'conversations', payload: { type: 'conversation-created', payload: { conversation_id: 'c' } } }]),
    JSON.stringify([{ type: 'message', topic_id: 'other', payload: { type: 'conversation-turn-complete', payload: { conversation_id: 'd' } } }]),
    '{"type":"reply"}', 'garbage', ''].map(text => parse(text)))), [['a'], ['b'], [], [], [], [], []]);
});

test('chatgpt recipe: conversation id once, done reason, page keeps its body, split chunks', async () => {
  const { emitted, pageText } = await runRecipe(['data: {"type":"resume_conversation_token","conver', 'sation_id":"abc"}\n\n',
    'data: {"conversation_id":"abc","v":1}\n\n', 'data: {"type":"message_stream_complete","conversation_id":"abc"}\n\n', 'data: [DONE]\n\n']);
  assert.deepEqual(emitted.map(([name, data]) => [name, data.conversationId, data.reason]),
    [['conversation', 'abc', undefined], ['done', 'abc', 'done']]);
  assert.match(pageText, /\[DONE\]$/m);
  const partial = await runRecipe(['data: {"conversation_id":"p"}\n', 'data: {"type":"message_stream_complete"}\n']);
  assert.deepEqual(partial.emitted.at(-1), ['done', { conversationId: 'p', reason: 'message_stream_complete', status: 200 }]);
  const cut = await runRecipe(['data: {"conversation_id":"q"}\n']);
  assert.equal(cut.emitted.at(-1)[1].reason, 'stream_end');
  assert.deepEqual((await runRecipe([], { status: 429 })).emitted, [['error', { status: 429, attempt: 1, waitMs: 2000 }]]);
  assert.deepEqual((await runRecipe(['data: {"conversation_id":"z"}\n'], { method: 'GET' })).emitted, []);
  assert.deepEqual((await runRecipe(['data: {"conversation_id":"z"}\n'], { url: '/backend-api/conversations' })).emitted, []);
  assert.equal((await runRecipe(['data: {"conversation_id":"z"}\n'], { url: '/backend-api/conversation' })).emitted[0][1].conversationId, 'z');
});

test('chatgpt recipe: pause429 table — 2 s doubling per consecutive 429, capped at 60 s', () => {
  const env = recipeContext();
  const pause = loadRecipe(env).context.__bezbrowserChatgptNetworkPause429;
  assert.equal(typeof pause, 'function', 'the pure pause function is exposed for tests');
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 12].map(pause), [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
});

test('chatgpt recipe: every repeated 429 asks for a longer pause before the next read attempt; any other response resets it', async () => {
  const env = recipeContext();
  const errors = [];
  for (let attempt = 1; attempt <= 7; attempt++) {
    const { emitted } = await runRecipe([], { status: 429, env });
    assert.deepEqual(emitted.filter(([name]) => name !== 'error'), [], 'a 429 read emits nothing else');
    errors.push(emitted.at(-1)[1]);
  }
  assert.deepEqual(errors, [
    { status: 429, attempt: 1, waitMs: 2000 }, { status: 429, attempt: 2, waitMs: 4000 },
    { status: 429, attempt: 3, waitMs: 8000 }, { status: 429, attempt: 4, waitMs: 16000 },
    { status: 429, attempt: 5, waitMs: 32000 }, { status: 429, attempt: 6, waitMs: 60000 },
    { status: 429, attempt: 7, waitMs: 60000 },
  ], 'the pause before the next read attempt grows up to the 60 s cap');
  await runRecipe(['data: {"conversation_id":"ok"}\n', 'data: [DONE]\n'], { env });
  const afterSuccess = await runRecipe([], { status: 429, env });
  assert.deepEqual(afterSuccess.emitted.at(-1), ['error', { status: 429, attempt: 1, waitMs: 2000 }], 'a non-429 response resets the pause');
  const other = await runRecipe([], { status: 401, env });
  assert.deepEqual(other.emitted.at(-1), ['error', { status: 401 }], 'another error keeps the plain shape');
  const afterOther = await runRecipe([], { status: 429, env });
  assert.deepEqual(afterOther.emitted.at(-1), ['error', { status: 429, attempt: 1, waitMs: 2000 }], 'a non-429 error also resets the pause');
});

test('service resolves script scope: tab scope pins the browser, unknown lease is refused with a clear error', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-script-scope-'));
  const bridge = new EventEmitter(); const frames = [];
  const connection = { browserId: 'browser-1', browserLabel: 'work', epoch: 'epoch-1', userScripts: 'available', runtimeCodeVersion: '0.7.0' };
  bridge.list = () => [connection]; bridge.resolve = () => connection;
  bridge.send = (_connection, frame) => frames.push(frame);
  bridge.close = async () => {};
  const service = createBrowserService({ stateDir: dir, deviceKey: 'a'.repeat(64), bridge });
  t.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }); });
  const saved = await service.callTool('browser_script_save', { name: 'tab', code: '1', matches: ['<all_urls>'], world: 'MAIN', scope: { tabId: 5 } });
  assert.deepEqual([saved.script.world, saved.script.scope, saved.armed], ['MAIN', { browserId: 'browser-1', tabId: 5 }, undefined]);
  assert.deepEqual(frames.at(-1).scripts.map(script => [script.name, script.world, script.scope]), [['tab', 'MAIN', { browserId: 'browser-1', tabId: 5 }]]);
  await assert.rejects(service.callTool('browser_script_save', { name: 'lease', code: '1', matches: ['<all_urls>'], scope: { leaseId: 'nope' } }),
    { code: 'LEASE_REQUIRED' });
  assert.equal((await service.callTool('browser_script_list')).length, 1);
});

test('eventWorld and fallbackWorldName tables', () => {
  assert.deepEqual([['MAIN', 'USER_SCRIPT'], ['USER_SCRIPT', 'MAIN'], ['USER_SCRIPT', 'USER_SCRIPT'], [undefined, 'USER_SCRIPT'], ['bogus', undefined], [undefined, undefined]]
    .map(([reported, saved]) => eventWorld(reported, saved)), ['MAIN', 'MAIN', 'USER_SCRIPT', 'USER_SCRIPT', undefined, undefined]);
  assert.deepEqual([{}, { world: 'MAIN' }, { scope: { tabId: 1 } }, { scope: { tabId: 1 }, world: 'USER_SCRIPT' }, { scope: { tabId: 1 }, world: 'MAIN' }]
    .map(fallbackWorldName), [undefined, undefined, 'bezbrowser-scripts', 'bezbrowser-scripts', undefined]);
});

test('CDP-path prelude keeps 200 emits across a missing binding, backs off to 2 s, counts overflow and reports it', () => {
  const calls = []; const timers = [];
  const context = vm.createContext({ JSON, Date, location: { href: 'https://chat.test/' }, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  context.globalThis = context; vm.runInContext('var window=globalThis; var top=globalThis;', context);
  vm.runInContext(fallbackExpression({ name: 'n', code: 'for(let i=0;i<205;i++)bezbrowser.emit("e",i)', matches: ['<all_urls>'] }), context);
  const delays = [];
  for (let i = 0; i < 500; i++) {
    assert.equal(timers.length, 1, 'one pending retry at a time');
    const next = timers.shift(); delays.push(next.ms); next.fn();
  }
  assert.equal(Math.max(...delays), 2000, 'retries back off up to 2 s');
  assert.equal(Math.min(...delays), 50);
  assert.equal(timers.length, 1, 'no cutoff: retries continue while the binding is missing');
  context['__bezbrowserEmit:n'] = payload => calls.push(JSON.parse(payload));
  timers.shift().fn();
  assert.equal(calls.length, 201);
  assert.deepEqual(calls.slice(0, 2).map(call => [call.name, call.data]), [['e', 0], ['e', 1]]);
  assert.equal(calls[199].data, 199);
  assert.deepEqual([calls[200].name, calls[200].data.count], ['bezbrowser.dropped', 5]);
  assert.equal(timers.length, 0, 'nothing left to retry');
});

test('older extension runtimes never receive scoped or MAIN scripts', () => {
  assert.deepEqual([undefined, '', '0.6.0', '0.6.9-beta', '0.7.0', '0.10.1', '1.0.0', 'x.y'].map(version => understandsScriptScope({ runtimeCodeVersion: version })),
    [false, false, false, false, true, true, true, false]);
  const old = { browserId: 'b1', browserLabel: 'work', runtimeCodeVersion: '0.6.0' };
  assert.equal(deliverable({ enabled: true, profiles: ['*'] }, old), true);
  assert.equal(deliverable({ enabled: true, profiles: ['*'], world: 'MAIN' }, old), false);
  assert.equal(deliverable({ enabled: true, profiles: ['*'], scope: { browserId: 'b1', tabId: 1 } }, old), false);
});

test('bindingScriptEvent table: only known script bindings with a named event and a bounded payload', async () => {
  const { bindingScriptEvent } = await import('../extension/page-scripts.js');
  const payload = data => JSON.stringify({ name: 'conversation', data, url: 'https://c/', ts: 1, world: 'MAIN' });
  const runs = new Map([['run:7', 'adhoc']]);
  const ctx = { tabId: 4, frameId: 'F', fallbackNames: ['saved'], runs };
  assert.deepEqual(JSON.parse(JSON.stringify([
    [{ name: '__bezbrowserEmit:saved', payload: payload(1) }, ctx],
    [{ name: '__bezbrowserEmit:run:7', payload: payload(2) }, { ...ctx, frameId: undefined }],
    [{ name: '__bezbrowserEmit:other', payload: payload(3) }, ctx],
    [{ name: 'somethingElse', payload: payload(4) }, ctx],
    [{ name: '__bezbrowserEmit:saved', payload: 'x'.repeat(64 * 1024 + 1) }, ctx],
    [{ name: '__bezbrowserEmit:saved', payload: '{bad' }, ctx],
    [{ name: '__bezbrowserEmit:saved', payload: JSON.stringify({ data: 1 }) }, ctx],
    [{ name: '__bezbrowserEmit:saved', payload: JSON.stringify({ name: 'e', world: 'BOGUS' }) }, { tabId: undefined, fallbackNames: ['saved'] }],
    [undefined, ctx],
  ].map(([params, context]) => bindingScriptEvent(params, context) ?? null))), [
    { script: 'saved', name: 'conversation', data: 1, url: 'https://c/', ts: 1, world: 'MAIN', tabId: 4, frameId: 'F' },
    { script: 'adhoc', name: 'conversation', data: 2, url: 'https://c/', ts: 1, world: 'MAIN', tabId: 4 },
    null, null, null, null, null,
    { script: 'saved', name: 'e' },
    null,
  ]);
});

test('scriptRunPlan binds emits to this command and wraps the code', async () => {
  const { scriptRunPlan } = await import('../extension/page-scripts.js');
  const plan = scriptRunPlan('probe', 'c1', 'return 1');
  assert.deepEqual([plan.identity, plan.binding], ['run:c1', '__bezbrowserEmit:run:c1']);
  assert.ok(plan.expression.startsWith('(()=>{const bezbrowser=Object.freeze({script:"probe"'));
  assert.ok(plan.expression.endsWith('return 1\n})()'));
});

test('deliverable: tab-scoped scripts need no lease, leaseId-scoped ones need the lease to be live', () => {
  const conn = { browserId: 'b1', browserLabel: 'work', runtimeCodeVersion: '0.8.4' };
  const base = { enabled: true, profiles: ['*'], matches: ['<all_urls>'] };
  const cases = [
    [{ ...base, scope: { browserId: 'b1', tabId: 1 } }, () => false, true],
    [{ ...base, scope: { browserId: 'b2', tabId: 1 } }, () => false, false],
    [{ ...base, scope: { browserId: 'b1', tabId: 1, leaseId: 'L' } }, () => false, false],
    [{ ...base, scope: { browserId: 'b1', tabId: 1, leaseId: 'L' } }, () => true, true],
    [{ ...base, enabled: false, scope: { browserId: 'b1', tabId: 1 } }, () => true, false],
  ];
  for (const [script, live, expected] of cases) assert.equal(deliverable(script, conn, live), expected, JSON.stringify(script.scope));
});

test('armingChanged: a lease change re-arms a tab only when its set of armed scripts changes', () => {
  const scripts = [{ name: 'g' }, { name: 't', scope: { tabId: 1 } }, { name: 'l', scope: { tabId: 1, leaseId: 'A' } }];
  const live = (leaseId, expiresAt = 200) => ({ leaseId, expiresAt });
  const cases = [
    [live('A'), live('B'), true, 'leaseId script of A is no longer armed'],
    [live('A'), { leaseId: 'A', expiresAt: 0 }, true, 'expiry disarms the leaseId and unscoped scripts'],
    [live('B'), live('B', 300), false, 'renewal keeps the same armed set'],
    [{ leaseId: 'B', expiresAt: 50 }, { leaseId: 'C', expiresAt: 0 }, false, 'tab-scoped only: no leaseId or unscoped script'],
  ];
  for (const [before, after, expected, name] of cases) assert.equal(armingChanged(scripts, 1, before, after, 100), expected, name);
  assert.equal(armingChanged([{ name: 't', scope: { tabId: 1 } }], 1, live('A'), { leaseId: 'B', expiresAt: 0 }, 100), false);
});

test('leaseScope table: a leaseId names the live lease the caller holds; with a tabId the scope pins the tab, not the lease', () => {
  const row = { lease_id: 'L', principal: 'p', browser_id: 'b', tab_id: 3 };
  const cases = [
    [{ leaseId: 'L' }, row, 'p', { leaseId: 'L', browserId: 'b', tabId: 3 }],
    [{ leaseId: 'L', tabId: 3 }, row, 'p', { browserId: 'b', tabId: 3 }],
    [{ leaseId: 'L', tabId: 4 }, row, 'p', 'LEASE_REQUIRED'],
    [{ leaseId: 'L' }, row, 'other', 'LEASE_REQUIRED'],
    [{ leaseId: 'L', tabId: 3 }, undefined, 'p', 'LEASE_REQUIRED'],
    [{ leaseId: 'L', tabId: 3 }, { ...row, principal: 'other' }, 'p', 'LEASE_REQUIRED'],
  ];
  for (const [requested, lease, principal, expected] of cases) {
    if (typeof expected === 'string') assert.throws(() => leaseScope(requested, lease, principal), { code: expected }, JSON.stringify(requested));
    else assert.deepEqual(leaseScope(requested, lease, principal), expected, JSON.stringify(requested));
  }
});

test('eventNames table: a script still saved for a tab keeps its name for that tab whatever its lease', () => {
  const scripts = [
    { name: 'unscoped' },
    { name: 'tab', scope: { browserId: 'b', tabId: 1 } },
    { name: 'lease', scope: { browserId: 'b', tabId: 1, leaseId: 'L' } },
    { name: 'other', scope: { browserId: 'b', tabId: 2 } },
  ];
  assert.deepEqual(eventNames(scripts, 1), ['unscoped', 'tab', 'lease']);
  assert.deepEqual(eventNames(scripts, 2), ['unscoped', 'other']);
  assert.deepEqual(eventNames([], 1), []);
  assert.deepEqual(eventNames(undefined, 1), []);
});

test('planFallback table: keep a registration whose script and expression are unchanged, add and remove the rest', () => {
  const kept = { identifier: 'i1', name: 'a', expression: 'x', worldName: undefined, evaluated: true };
  const cases = [
    [[], [{ name: 'a', expression: 'x' }], { keep: [], remove: [], add: [{ name: 'a', expression: 'x' }] }],
    [[kept], [{ name: 'a', expression: 'x' }], { keep: [kept], remove: [], add: [] }],
    [[kept], [], { keep: [], remove: [kept], add: [] }],
    [[kept], [{ name: 'a', expression: 'y' }], { keep: [], remove: [kept], add: [{ name: 'a', expression: 'y' }] }],
    [[kept], [{ name: 'a', expression: 'x', worldName: 'w' }], { keep: [], remove: [kept], add: [{ name: 'a', expression: 'x', worldName: 'w' }] }],
  ];
  for (const [existing, wanted, expected] of cases) assert.deepEqual(planFallback(existing, wanted), expected, JSON.stringify(wanted));
});

test('fallbackEntry keys a registration by name, world and the exact expression the page would get', () => {
  const script = { name: 'e', code: 'bezbrowser.emit("a",1)', matches: ['<all_urls>'], scope: { browserId: 'b', tabId: 1 }, world: 'MAIN' };
  const entry = fallbackEntry(script);
  assert.deepEqual([entry.name, entry.worldName, entry.script], ['e', undefined, script]);
  assert.equal(entry.expression, fallbackExpression(script));
  assert.equal(fallbackEntry({ ...script, world: 'USER_SCRIPT' }).worldName, 'bezbrowser-scripts');
});
