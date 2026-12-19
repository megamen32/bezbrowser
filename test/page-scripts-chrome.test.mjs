import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { startServer } from '../src/server.mjs';

// A ChatGPT-shaped page: the page itself POSTs to /backend-api/f/conversation and reads the
// whole SSE answer. The saved MAIN-world script must observe that response without making any
// request of its own and without taking the body away from the page.
const pageHtml = '<!doctype html><meta charset="utf-8"><title>fake chat</title><pre id="log"></pre><script>' +
  'window.send=async label=>{const response=await fetch("/backend-api/f/conversation",{method:"POST",' +
  'headers:{"content-type":"application/json"},body:JSON.stringify({label})});' +
  'const text=await response.text();document.querySelector("#log").textContent+=text;return text.includes("[DONE]");};' +
  // Live ChatGPT (seen 19.12 on maha): a user WebSocket is open from page load, the page aborts its
  // own SSE body once it has what it needs, and the end of the turn arrives on that socket.
  'window.socket=new WebSocket("ws://"+location.host+"/ws/user/u");' +
  'window.sendAbort=async label=>{const controller=new AbortController();const response=await fetch("/backend-api/f/conversation",' +
  '{method:"POST",signal:controller.signal,headers:{"content-type":"application/json"},body:JSON.stringify({label,abort:true})});' +
  'const reader=response.body.getReader();const {value}=await reader.read();controller.abort();return new TextDecoder().decode(value).includes("conversation_id");};' +
  '</script>';
const sse = id => [
  'event: delta_encoding\ndata: "v1"\n\n',
  `data: {"type":"resume_conversation_token","conversation_id":"${id}"}\n\n`,
  `event: delta\ndata: {"v":{"message":{"author":{"role":"assistant"}},"conversation_id":"${id}"}}\n\n`,
  `data: {"type":"message_stream_complete","conversation_id":"${id}"}\n\n`,
  'data: [DONE]\n\n',
];

test('MAIN-world page script bound to one lease reads ChatGPT conversation_id and answer end from page network',
  { skip: !process.env.BEZBROWSER_CHROME && 'Set BEZBROWSER_CHROME to a full Chrome/Chromium build with extension support.', timeout: 60000 },
  async t => {
    const directory = mkdtempSync(join(tmpdir(), 'bezbrowser-page-scripts-chrome-'));
    const posts = [];
    const web = createServer((request, response) => {
      const url = new URL(request.url, 'http://fixture.test');
      if (url.pathname === '/backend-api/f/conversation' && request.method === 'POST') {
        let body = ''; request.on('data', chunk => { body += chunk; });
        request.on('end', async () => {
          const { label, abort } = JSON.parse(body); posts.push(label);
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
          if (abort) {
            response.write(`data: {"type":"resume_conversation_token","conversation_id":"conv-${label}"}\n\n`);
            request.socket.once('close', () => setTimeout(() => {
              const push = id => JSON.stringify([{ type: 'message', topic_id: 'conversations',
                payload: { type: 'conversation-turn-complete', payload: { conversation_id: id } } }]);
              for (const client of sockets.clients) { client.send(push('conv-another-tab')); client.send(push(`conv-${label}`)); }
            }, 300));
            return;
          }
          for (const chunk of sse(`conv-${label}`)) { response.write(chunk); await new Promise(r => setTimeout(r, 20)); }
          response.end();
        });
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(pageHtml);
    });
    const sockets = new WebSocketServer({ server: web, path: '/ws/user/u' });
    let runtime, chrome, chromeLog = '', spawnError;
    async function stopChrome() {
      if (!chrome || chrome.exitCode !== null || chrome.signalCode !== null) return;
      const exited = once(chrome, 'exit').catch(() => {});
      chrome.kill('SIGTERM');
      let timer;
      await Promise.race([exited, new Promise(r => { timer = setTimeout(r, 2000); })]);
      clearTimeout(timer);
      if (chrome.exitCode === null && chrome.signalCode === null) { chrome.kill('SIGKILL'); await exited; }
    }
    t.after(async () => {
      await stopChrome();
      if (runtime) await runtime.close();
      for (const client of sockets.clients) client.terminate();
      await new Promise(r => sockets.close(r));
      if (web.listening) await new Promise(r => { web.close(r); web.closeAllConnections(); });
      rmSync(directory, { recursive: true, force: true });
    });
    await new Promise((r, reject) => { web.once('error', reject); web.listen(0, '127.0.0.1', r); });
    const origin = 'http://127.0.0.1:' + web.address().port;
    const config = { host: '127.0.0.1', port: 0, stateDir: join(directory, 'state'), requestTimeoutMs: 15000,
      deviceKey: randomBytes(32).toString('hex'), bearerToken: randomBytes(32).toString('hex') };
    runtime = await startServer(config);
    const port = runtime.address.port;
    const extension = join(directory, 'extension');
    cpSync(resolve('extension'), extension, { recursive: true });
    writeFileSync(join(extension, 'bootstrap.json'), JSON.stringify({
      serverUrl: 'ws://127.0.0.1:' + port + '/bridge', deviceKey: config.deviceKey, browserLabel: 'page-scripts-integration',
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
        await new Promise(r => setTimeout(r, 50));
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
          'mcp-name': name, 'x-bezbrowser-client-id': 'page-scripts-agent' },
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
    const bound = await call('browser_tabs', { action: 'create', url: origin + '/', sessionId: 'chat' });
    const other = await call('browser_tabs', { action: 'create', url: origin + '/', sessionId: 'chat' });
    const own = { tabId: bound.lease.tabId, leaseId: bound.lease.leaseId };
    const peer = { tabId: other.lease.tabId, leaseId: other.lease.leaseId };
    const evaluate = async (args, expression) =>
      (await call('browser_evaluate', { ...args, expression, awaitPromise: true })).result.value;
    await waitFor(() => evaluate(own, 'typeof window.send === "function"'));
    await waitFor(() => evaluate(peer, 'typeof window.send === "function"'));

    const saved = await call('browser_script_save', { name: 'chatgpt-network', world: 'MAIN',
      code: readFileSync(resolve('docs/recipes/chatgpt-network.js'), 'utf8'),
      matches: [origin + '/*'], runAt: 'document_start', scope: { leaseId: own.leaseId } });
    assert.equal(saved.script.world, 'MAIN');
    assert.deepEqual(saved.script.scope, { leaseId: own.leaseId, browserId, tabId: own.tabId });
    assert.equal(saved.armed, true, JSON.stringify(saved));

    const isolated = await call('browser_script_save', { name: 'isolated-probe', matches: [origin + '/*'], scope: { leaseId: own.leaseId },
      code: 'bezbrowser.emit("probe", { pageGlobal: typeof window.send, world: bezbrowser.world })' });
    assert.equal(isolated.armed, true, JSON.stringify(isolated));
    const probe = await waitFor(async () => (await call('browser_script_events', { script: 'isolated-probe', waitMs: 1000 })).events[0]);
    assert.deepEqual([probe.data, probe.world, probe.tabId], [{ pageGlobal: 'undefined', world: 'USER_SCRIPT' }, 'USER_SCRIPT', own.tabId],
      'a scoped USER_SCRIPT runs isolated from page globals');
    assert.equal(await evaluate(peer, 'window.send("peer")'), true);
    assert.equal(await evaluate(own, 'window.send("first")'), true, 'the page still reads the whole body');
    const first = await waitFor(async () => {
      const result = await call('browser_script_events', { script: 'chatgpt-network', waitMs: 1000 });
      return result.events.some(event => event.name === 'done') && result;
    });
    const conversation = first.events.find(event => event.name === 'conversation');
    assert.equal(conversation.data.conversationId, 'conv-first');
    assert.equal(conversation.tabId, own.tabId);
    assert.equal(conversation.world, 'MAIN');
    const done = first.events.find(event => event.name === 'done');
    assert.deepEqual([done.data.conversationId, done.data.reason], ['conv-first', 'done']);
    assert.ok(first.events.every(event => event.tabId === own.tabId), 'the other leased tab is not observed: ' + JSON.stringify(first.events));

    await call('browser_navigate', { ...own, url: origin + '/?reloaded=1' });
    await waitFor(() => evaluate(own, 'typeof window.send === "function"'));
    assert.equal(await evaluate(own, 'window.send("second")'), true);
    const second = await waitFor(async () => {
      const result = await call('browser_script_events', { script: 'chatgpt-network', since: first.next, waitMs: 1000 });
      return result.events.some(event => event.name === 'done') && result;
    });
    assert.equal(second.events.find(event => event.name === 'conversation').data.conversationId, 'conv-second');

    assert.equal(await evaluate(own, 'window.sendAbort("third")'), true);
    const third = await waitFor(async () => {
      const result = await call('browser_script_events', { script: 'chatgpt-network', since: second.next, waitMs: 1000 });
      return result.events.some(event => event.name === 'done') && result;
    }, 12000);
    assert.deepEqual(third.events.map(event => [event.name, event.data.conversationId, event.data.reason]),
      [['conversation', 'conv-third', undefined], ['stream_end', 'conv-third', 'aborted'], ['done', 'conv-third', 'turn_complete']],
      'an aborted page stream waits for the page WebSocket turn-complete of this chat only');
    assert.deepEqual(posts.sort(), ['first', 'peer', 'second', 'third'], 'the script never makes its own requests');
    t.diagnostic('MAIN-world lease-bound script saw conversation_id and [DONE] from the page’s own fetch, across a reload.');
  });
