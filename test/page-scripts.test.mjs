import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { PageScriptStore, scriptsFrameSupported } from '../src/page-scripts.mjs';
import { createBrowserService } from '../src/browser.mjs';
import { createPageScripts } from '../extension/page-scripts.js';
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
    seq: 1, browserId: 'real-browser' });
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
