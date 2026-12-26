// Shared fixture for the real-Chromium page-script boundary tests: one isolated server, Chromium with
// the extension, a fixture web server and a bezbrowser MCP client, all under a unique tempdir.
import { mkdtempSync, cpSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { startServer } from '../src/server.mjs';

export const chromeSkip = !process.env.BEZBROWSER_CHROME && 'Set BEZBROWSER_CHROME to a full Chrome/Chromium build with extension support.';
export const plainPage = '<!doctype html><meta charset="utf-8"><title>plain</title>';

// Chrome's helper processes write into the profile for a moment after the browser is gone. rmSync retries only the
// folder it stumbled over, not the files that appeared above it, so the whole removal is repeated.
export async function removeProfile(directory) {
  for (let left = 30; ; left -= 1) {
    try { return rmSync(directory, { recursive: true, force: true }); } catch (error) { if (left <= 0) throw error; }
    await new Promise(done => setTimeout(done, 100));
  }
}

const displayBinary = '/usr/bin/Xvfb';
export const windowedSkip = chromeSkip || (existsSync(displayBinary) ? false : 'Needs ' + displayBinary);
// Xvfb picks a free display number itself and writes it to descriptor 3 when it is ready.
async function startDisplay() {
  const child = spawn(displayBinary, ['-displayfd', '3', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
  const failed = async (event, signal) => { const [reason] = await once(child, event, { signal }); throw new Error('Xvfb did not start: ' + reason); };
  const waiting = new AbortController();
  const limit = AbortSignal.any([waiting.signal, AbortSignal.timeout(10_000)]);
  const waits = [once(child.stdio[3], 'data', { signal: limit }), failed('exit', limit)];
  waits.forEach(wait => wait.catch(() => {}));
  let number;
  try { [number] = await Promise.race(waits); } catch (error) { child.kill('SIGKILL'); throw error; } finally { waiting.abort(); }
  return { process: child, name: ':' + number.toString().trim() };
}

export async function startFixture(t, { label = 'page-scripts-chrome', pages = { '/': plainPage }, otherExtensions = [], windowed = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'bezbrowser-' + label + '-'));
  const web = createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture.test');
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(pages[url.pathname] ?? plainPage);
  });
  let runtime, chrome, display, chromeLog = '', spawnError;
  async function stopChrome() {
    if (!chrome || chrome.exitCode !== null || chrome.signalCode !== null) return;
    const exited = once(chrome, 'exit').catch(() => {});
    chrome.kill('SIGTERM');
    let timer;
    await Promise.race([exited, new Promise(done => { timer = setTimeout(done, 2000); })]);
    clearTimeout(timer);
    if (chrome.exitCode === null && chrome.signalCode === null) { chrome.kill('SIGKILL'); await exited; }
    // Helper processes may outlive the browser and still write into its profile.
    try { process.kill(-chrome.pid, 'SIGKILL'); } catch {}
  }
  t.after(async () => {
    await stopChrome();
    display?.process.kill('SIGKILL');
    if (runtime) await runtime.close();
    if (web.listening) await new Promise(done => { web.close(done); web.closeAllConnections(); });
    await removeProfile(directory);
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
    serverUrl: 'ws://127.0.0.1:' + port + '/bridge', deviceKey: config.deviceKey, browserLabel: label,
  }), { mode: 0o600 });
  const extensions = [extension, ...otherExtensions].join(',');
  // Headless Chrome calls every tab visible; only a windowed one has real background tabs.
  if (windowed) display = await startDisplay();
  chrome = spawn(process.env.BEZBROWSER_CHROME, [
    ...(windowed ? [] : ['--headless=new']), '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + join(directory, 'profile'), '--disable-extensions-except=' + extensions, '--load-extension=' + extensions, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], detached: true, ...(windowed ? { env: { ...process.env, DISPLAY: display.name } } : {}) });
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
  // Returns the raw JSON-RPC result; `client` selects the MCP client id (a distinct client of the same credential).
  async function callRaw(name, args = {}, { client = label + '-agent', browser = true } = {}) {
    const response = await fetch('http://127.0.0.1:' + port + '/mcp', {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { authorization: 'Bearer ' + config.bearerToken, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call',
        'mcp-name': name, 'x-bezbrowser-client-id': client },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method: 'tools/call', params: { name, arguments: { ...(browser ? { browserId } : {}), ...args },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } } }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const value = response.headers.get('content-type')?.includes('text/event-stream')
      ? (await response.text()).split('\n').filter(line => line.startsWith('data:'))
        .map(line => JSON.parse(line.slice(5))).find(message => Object.hasOwn(message, 'id'))
      : await response.json();
    assert.ok(value && !value.error, JSON.stringify(value));
    return value.result;
  }
  // `browser: false` for tools that take no browserId (the saved-script tools).
  async function call(name, args = {}, options) {
    const result = await callRaw(name, args, options);
    assert.ok(!result.isError, name + ': ' + JSON.stringify(result));
    return result.structuredContent;
  }
  return { call, callRaw, waitFor, origin, browserId, chromeLog: () => chromeLog };
}

// Polls browser_script_events until the predicate holds over the events since `since`.
export async function collect(f, script, since, done) {
  let cursor = since; const seen = [];
  await f.waitFor(async () => {
    const result = await f.call('browser_script_events', { script, since: cursor, waitMs: 1000 });
    seen.push(...result.events); cursor = result.next;
    return done(seen) && true;
  }, 20000);
  return seen;
}

// Reads every event of one script since `since`, waiting briefly for stragglers.
export async function readAll(f, script, since = 0, quietMs = 1500) {
  const seen = []; let cursor = since;
  for (;;) {
    const result = await f.call('browser_script_events', { script, since: cursor, waitMs: quietMs });
    seen.push(...result.events); cursor = result.next;
    if (!result.events.length) return seen;
  }
}

// Pure: walks tick events in delivery order. Each tick must follow the previous one by exactly 1; a skipped
// number is allowed only when bezbrowser.dropped reported at least that many; a number that goes back
// (a second instance of the script starting again) is never allowed.
export function tickProblems(events) {
  const problems = []; let expected = null; let budget = 0;
  for (const event of events) {
    if (event.name === 'bezbrowser.dropped') { budget += event.data.count; continue; }
    if (event.name !== 'tick') continue;
    const n = event.data.n;
    if (expected !== null && n < expected) problems.push(`number ${n} after ${expected - 1} (restart)`);
    else if (expected !== null && n > expected) {
      const gap = n - expected;
      if (gap <= budget) budget -= gap; else problems.push(`numbers ${expected}..${n - 1} missing without a dropped count`);
    }
    expected = n + 1;
  }
  return problems;
}
