import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync } from 'node:fs';
import { removeProfile } from './page-scripts-chrome-fixture.mjs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { startServer } from '../src/server.mjs';

// Reserve a loopback port and release it, so nothing listens there while the test runs.
async function unusedPort() {
  const probe = createServer();
  await new Promise((done, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', done); });
  const { port } = probe.address();
  await new Promise(done => probe.close(done));
  return port;
}

test('extension with serverUrls fails over from an address nobody serves to the next one and runs a command',
  { skip: !process.env.BEZBROWSER_CHROME && 'Set BEZBROWSER_CHROME to a full Chrome/Chromium build with extension support.', timeout: 60000 },
  async t => {
    const directory = mkdtempSync(join(tmpdir(), 'bezbrowser-bridge-failover-chrome-'));
    const web = createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><meta charset="utf-8"><title>failover</title>');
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
      // Helper processes may outlive the browser and still write into its profile.
      try { process.kill(-chrome.pid, 'SIGKILL'); } catch {}
    }
    t.after(async () => {
      await stopChrome();
      if (runtime) await runtime.close();
      if (web.listening) await new Promise(done => { web.close(done); web.closeAllConnections(); });
      await removeProfile(directory);
    });
    await new Promise((done, reject) => { web.once('error', reject); web.listen(0, '127.0.0.1', done); });
    const origin = 'http://127.0.0.1:' + web.address().port;
    const deadUrl = 'ws://127.0.0.1:' + (await unusedPort()) + '/bridge';

    const config = { host: '127.0.0.1', port: 0, stateDir: join(directory, 'state'), requestTimeoutMs: 15000,
      deviceKey: randomBytes(32).toString('hex'), bearerToken: randomBytes(32).toString('hex') };
    runtime = await startServer(config);
    const liveUrl = 'ws://127.0.0.1:' + runtime.address.port + '/bridge';
    const extension = join(directory, 'extension');
    cpSync(resolve('extension'), extension, { recursive: true });
    writeFileSync(join(extension, 'bootstrap.json'), JSON.stringify({
      serverUrls: [deadUrl, liveUrl], deviceKey: config.deviceKey, browserLabel: 'bridge-failover-integration',
    }), { mode: 0o600 });
    chrome = spawn(process.env.BEZBROWSER_CHROME, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
      '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check',
      '--user-data-dir=' + join(directory, 'profile'), '--disable-extensions-except=' + extension, '--load-extension=' + extension, 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    chrome.stderr.on('data', chunk => { chromeLog = (chromeLog + chunk.toString()).slice(-16000); });
    chrome.on('error', error => { spawnError = error; });
    async function waitFor(fn, timeoutMs = 20000) {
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
      const response = await fetch('http://127.0.0.1:' + runtime.address.port + '/mcp', {
        method: 'POST', signal: AbortSignal.timeout(20000),
        headers: { authorization: 'Bearer ' + config.bearerToken, 'content-type': 'application/json',
          accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call',
          'mcp-name': name, 'x-bezbrowser-client-id': 'bridge-failover-agent' },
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
    const created = await call('browser_tabs', { action: 'create', url: origin + '/', sessionId: 'failover' });
    assert.ok(created.lease?.tabId, JSON.stringify(created));
    t.diagnostic('extension skipped the unreachable first serverUrls entry and served a command from the second.');
  });
