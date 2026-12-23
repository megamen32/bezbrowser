import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { startServer } from '../src/server.mjs';

const skip = !process.env.BEZBROWSER_CHROME && 'Set BEZBROWSER_CHROME to a full Chrome/Chromium build with extension support.';
const plainPage = '<!doctype html><meta charset="utf-8"><title>plain</title>';
// Navigates itself once the test releases the gate, so the next document starts with no lease at all.
const gatedPage = '<!doctype html><meta charset="utf-8"><title>gated</title><script>' +
  'if(!location.search.includes("hop=1"))fetch("/gate").then(()=>{location.href="/gated?hop=1"});</script>';

// One isolated server, Chromium with the extension, and a bezbrowser MCP client, per test.
async function startFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'bezbrowser-binding-gap-chrome-'));
  const gates = [];
  const web = createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture.test');
    if (url.pathname === '/gate') { gates.push(response); return; }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(url.pathname === '/gated' ? gatedPage : plainPage);
  });
  let runtime, chrome, chromeLog = '', spawnError;
  async function stopChrome() {
    if (!chrome || chrome.exitCode !== null || chrome.signalCode !== null) return;
    const exited = once(chrome, 'exit').catch(() => {});
    chrome.kill('SIGTERM');
    let timer;
    await Promise.race([exited, new Promise(done => { timer = setTimeout(done, 2000); })]);
    clearTimeout(timer);
    if (chrome.exitCode === null && chrome.signalCode === null) { chrome.kill('SIGKILL'); await exited; }
  }
  t.after(async () => {
    await stopChrome();
    if (runtime) await runtime.close();
    if (web.listening) await new Promise(done => { web.close(done); web.closeAllConnections(); });
    rmSync(directory, { recursive: true, force: true });
  });
  await new Promise((done, reject) => { web.once('error', reject); web.listen(0, '127.0.0.1', done); });
  const origin = 'http://127.0.0.1:' + web.address().port;
  const config = { host: '127.0.0.1', port: 0, stateDir: join(directory, 'state'), requestTimeoutMs: 15000,
    deviceKey: randomBytes(32).toString('hex'), bearerToken: randomBytes(32).toString('hex') };
  runtime = await startServer(config);
  const port = runtime.address.port;
  const extension = join(directory, 'extension');
  cpSync(resolve('extension'), extension, { recursive: true });
  writeFileSync(join(extension, 'bootstrap.json'), JSON.stringify({
    serverUrl: 'ws://127.0.0.1:' + port + '/bridge', deviceKey: config.deviceKey, browserLabel: 'binding-gap-integration',
  }), { mode: 0o600 });
  chrome = spawn(process.env.BEZBROWSER_CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + join(directory, 'profile'), '--disable-extensions-except=' + extension, '--load-extension=' + extension, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  chrome.stderr.on('data', chunk => { chromeLog = (chromeLog + chunk.toString()).slice(-16000); });
  chrome.on('error', error => { spawnError = error; });
  async function waitFor(fn, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (chrome.exitCode !== null || chrome.signalCode !== null) throw new Error('Chrome exited: ' + chromeLog);
      const value = await fn();
      if (value) return value;
      await new Promise(done => setTimeout(done, 50));
    }
    throw new Error('Timed out. Chrome log: ' + chromeLog);
  }
  await waitFor(() => runtime.service.bridge.list().length === 1);
  const browserId = runtime.service.bridge.list()[0].browserId;
  let requestId = 0;
  async function call(name, args = {}) {
    const response = await fetch('http://127.0.0.1:' + port + '/mcp', {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { authorization: 'Bearer ' + config.bearerToken, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call',
        'mcp-name': name, 'x-bezbrowser-client-id': 'binding-gap-agent' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method: 'tools/call', params: { name, arguments: { browserId, ...args },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } } }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const value = response.headers.get('content-type')?.includes('text/event-stream')
      ? (await response.text()).split('\n').filter(line => line.startsWith('data:'))
        .map(line => JSON.parse(line.slice(5))).find(message => Object.hasOwn(message, 'id'))
      : await response.json();
    assert.ok(value && !value.error, JSON.stringify(value));
    assert.ok(!value.result.isError, name + ': ' + JSON.stringify(value.result));
    return value.result.structuredContent;
  }
  return { call, waitFor, origin, gates, browserId };
}

// Hides the CDP emit binding of one script in the page, as during the gap after a lease change.
const hideBinding = name => `(()=>{const k=${JSON.stringify('__bezbrowserEmit:' + name)};window.__held=window[k];delete window[k];return typeof window[k]})()`;
const restoreBinding = name => `(()=>{window[${JSON.stringify('__bezbrowserEmit:' + name)}]=window.__held;return true})()`;

test('a tab-scoped MAIN script keeps emits queued while its binding is missing for over 5 s, then delivers them and reports overflow',
  { skip, timeout: 90000 }, async t => {
    const f = await startFixture(t);
    const tab = await f.call('browser_tabs', { action: 'create', url: f.origin + '/', sessionId: 'gap' });
    const own = { tabId: tab.lease.tabId, leaseId: tab.lease.leaseId };
    const evaluate = async expression => (await f.call('browser_evaluate', { ...own, expression, awaitPromise: true })).result.value;
    await f.call('browser_script_save', { name: 'gap-probe', world: 'MAIN', matches: [f.origin + '/*'], runAt: 'document_start',
      scope: { tabId: own.tabId }, code: 'window.fire=(from,count)=>{for(let i=0;i<count;i++)bezbrowser.emit("tick",{n:from+i})};' });
    await f.waitFor(() => evaluate('typeof window.fire === "function"'));

    assert.equal(await evaluate(hideBinding('gap-probe')), 'undefined');
    assert.equal(await evaluate('window.fire(0, 5) || true'), true);
    await new Promise(done => setTimeout(done, 5500));
    assert.equal(await evaluate(restoreBinding('gap-probe')), true);
    const first = await collect(f, 'gap-probe', 0, events => events.filter(event => event.name === 'tick').length >= 5);
    assert.deepEqual(first.filter(event => event.name === 'tick').map(event => [event.data.n, event.tabId]),
      [0, 1, 2, 3, 4].map(n => [n, own.tabId]), 'events queued for 5+ s arrive once the binding returns, in order');

    const cursor = first.at(-1).seq;
    assert.equal(await evaluate(hideBinding('gap-probe')), 'undefined');
    assert.equal(await evaluate('window.fire(100, 205) || true'), true);
    assert.equal(await evaluate(restoreBinding('gap-probe')), true);
    const second = await collect(f, 'gap-probe', cursor, events => events.some(event => event.name === 'bezbrowser.dropped'));
    const ticks = second.filter(event => event.name === 'tick');
    assert.deepEqual([ticks.length, ticks[0].data.n, ticks.at(-1).data.n], [200, 100, 299], 'the first 200 are kept');
    const dropped = second.find(event => event.name === 'bezbrowser.dropped');
    assert.deepEqual([dropped.data.count, dropped.tabId], [5, own.tabId], 'overflow is reported once with its count');
  });

test('a tab-scoped script keeps emitting after its tab loses its lease, on the next document', { skip, timeout: 90000 }, async t => {
  const f = await startFixture(t);
  const tab = await f.call('browser_tabs', { action: 'create', url: f.origin + '/gated', sessionId: 'unleased' });
  const own = { tabId: tab.lease.tabId, leaseId: tab.lease.leaseId };
  await f.call('browser_script_save', { name: 'hop-probe', world: 'MAIN', matches: [f.origin + '/*'], runAt: 'document_start',
    scope: { tabId: own.tabId }, code: 'bezbrowser.emit("loaded",{href:location.search});' });
  await f.waitFor(() => f.gates.length === 1);
  // A saved script arms a tab on its next action; this one proves the script is armed before the lease goes.
  await f.call('browser_evaluate', { ...own, expression: '1' });
  await collect(f, 'hop-probe', 0, events => events.some(event => event.name === 'loaded' && event.data.href === ''));
  await f.call('browser_tab_release', { tabId: own.tabId, leaseId: own.leaseId });
  f.gates.shift().end('ok');
  const loaded = await collect(f, 'hop-probe', 0, events => events.some(event => event.name === 'loaded' && event.data.href === '?hop=1'));
  const hop = loaded.find(event => event.name === 'loaded' && event.data.href === '?hop=1');
  assert.deepEqual([hop.tabId, hop.world], [own.tabId, 'MAIN'], 'the next document reports its tab without any lease');
});

// Polls browser_script_events until the predicate holds over the events since `since`.
async function collect(f, script, since, done) {
  let cursor = since; const seen = [];
  await f.waitFor(async () => {
    const result = await f.call('browser_script_events', { script, since: cursor, waitMs: 1000 });
    seen.push(...result.events); cursor = result.next;
    return done(seen) && true;
  }, 20000);
  return seen;
}
