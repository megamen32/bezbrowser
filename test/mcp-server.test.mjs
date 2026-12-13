import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import { WebSocket } from 'ws';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { z } from 'zod';
import { startServer } from '../src/server.mjs';

const deviceKey = 'a'.repeat(64);
const bearerToken = 'b'.repeat(64);
const releaseVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
};

async function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'bezbrowser-http-'));
  const config = { version: 1, host: '127.0.0.1', port: 0, stateDir, deviceKey, bearerToken };
  const errors = [];
  let server = await startServer(config, { onError: e => errors.push(e) });
  let url = `http://127.0.0.1:${server.address.port}/mcp`;
  const configPath = join(stateDir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ ...config, port: server.address.port }), { mode: 0o600 });
  const currentPath = join(stateDir, 'current');
  symlinkSync(fileURLToPath(new URL('..', import.meta.url)), currentPath, 'dir');
  const clients = [];
  let extension;
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    extension?.terminate();
    await server.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  async function client(name, { modern = false, stdio = false } = {}) {
    const instance = new Client({ name, version: '1' }, modern ? { versionNegotiation: { mode: 'auto' } } : {});
    const transport = stdio
      ? new StdioClientTransport({ command: process.execPath,
        args: [join(currentPath, 'src/cli.mjs'), 'stdio', '--config', configPath, '--client-id', name], stderr: 'pipe' })
      : new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: {
        authorization: `Bearer ${bearerToken}`, 'x-bezbrowser-client-id': name,
      } } });
    await instance.connect(transport);
    clients.push(instance);
    return instance;
  }
  async function connectExtension() {
    let nextTabId = 1;
    extension = new WebSocket(url.replace('http:', 'ws:').replace('/mcp', '/bridge'));
    await new Promise((resolve, reject) => {
      extension.on('error', reject);
      extension.on('message', raw => {
        const frame = JSON.parse(raw);
        if (frame.type === 'challenge') {
          const proof = createHmac('sha256', deviceKey).update(`bezbrowser:v1:${frame.nonce}:test-browser:worker-1`).digest('hex');
          extension.send(JSON.stringify({ type: 'hello', protocol: 1, browserId: 'test-browser', browserLabel: 'fixture', bootId: 'worker-1', extensionVersion: '0.1.0', proof }));
        } else if (frame.type === 'welcome') resolve();
        else if (frame.type === 'command') {
          const result = frame.operation === 'tabs.list' ? [{ tabId: 1, url: 'https://example.com' }]
            : frame.operation === 'tabs.create' ? { tabId: ++nextTabId }
            : frame.operation === 'screenshot' ? { data: 'aW1hZ2U=' } : { value: 42 };
          extension.send(JSON.stringify({ type: 'result', id: frame.id, epoch: frame.epoch, result }));
        } else if (frame.type === 'ping') extension.send(JSON.stringify({ type: 'pong', id: frame.id }));
      });
    });
  }
  async function restart() {
    for (const instance of clients.splice(0)) await instance.close().catch(() => {});
    extension?.terminate();
    extension = undefined;
    await server.close();
    server = await startServer(config, { onError: e => errors.push(e) });
    url = `http://127.0.0.1:${server.address.port}/mcp`;
    writeFileSync(configPath, JSON.stringify({ ...config, port: server.address.port }), { mode: 0o600 });
  }
  return { config, configPath, get server() { return server; }, get url() { return url; }, client, connectExtension, restart, errors };
}

test('MCP initialization and tool discovery explain on-demand self-update', async t => {
  const f = await fixture(t);
  const client = await f.client('update-discovery');
  const extension = (await client.listTools()).tools.find(tool => tool.name === 'browser_extensions');
  for (const text of [client.getInstructions(), extension.description]) {
    for (const term of [/BezBrowser itself/i, /action.*update/i, /scheduled/i, /macOS/, /local package/i,
      /reconnect/i, /status/i, /original requestId/i, /boot ID/i]) assert.match(text, term);
  }
});

test('real HTTP listener enforces bearer/Host/Origin and supports both SDK client eras', async t => {
  const f = await fixture(t);
  const health = await fetch(new URL('/health', f.url));
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.version, releaseVersion);
  const unauthorized = await fetch(f.url);
  assert.equal(unauthorized.status, 401);
  const badOrigin = await fetch(f.url, { headers: { authorization: `Bearer ${bearerToken}`, origin: 'https://attacker.example' } });
  assert.equal(badOrigin.status, 403);
  const legacy = await f.client('legacy');
  assert.equal(legacy.getServerVersion().version, releaseVersion);
  assert.ok((await legacy.listTools()).tools.some(tool => tool.name === 'browser_tab_claim'));
  const status = await legacy.callTool({ name: 'browser_status', arguments: {} });
  assert.equal(status.isError, undefined);
  assert.equal(status.structuredContent.runtimeCodeVersion, releaseVersion);
  const modern = await f.client('modern', { modern: true });
  assert.equal(modern.getNegotiatedProtocolVersion(), '2026-07-28');
  assert.equal((await modern.callTool({ name: 'browser_status', arguments: {} })).isError, undefined);
});

test('stdio shim runs through the installed current symlink and leaves the daemon alive on disconnect', async t => {
  const f = await fixture(t);
  const legacy = await f.client('stdio-legacy', { stdio: true });
  assert.ok((await legacy.listTools()).tools.length >= 20);
  await legacy.close();
  const modern = await f.client('stdio-modern', { stdio: true, modern: true });
  assert.equal(modern.getNegotiatedProtocolVersion(), '2026-07-28');
  const result = await modern.callTool({ name: 'browser_status', arguments: {} });
  assert.equal(result.isError, undefined);
  await modern.close();
  assert.equal((await fetch(new URL('/health', f.url))).status, 200);
});

test('full MCP to authenticated WebSocket executes owned tabs and returns image content', async t => {
  const f = await fixture(t);
  await f.connectExtension();
  const alice = await f.client('alice');
  const bob = await f.client('bob');
  const claimed = await alice.callTool({ name: 'browser_tab_claim', arguments: { tabId: 1 } });
  const lease = claimed.structuredContent;
  assert.ok(lease.leaseId, JSON.stringify(claimed));
  const foreign = await bob.callTool({ name: 'browser_evaluate', arguments: { tabId: 1, leaseId: lease.leaseId, expression: '1+1' } });
  assert.equal(foreign.isError, true);
  const evaluation = await alice.callTool({ name: 'browser_evaluate', arguments: { tabId: 1, leaseId: lease.leaseId, expression: '1+1' } });
  assert.deepEqual(evaluation.structuredContent, { value: 42 });
  const screenshot = await alice.callTool({ name: 'browser_screenshot', arguments: { tabId: 1, leaseId: lease.leaseId } });
  assert.equal(screenshot.content[0].type, 'image');
  assert.equal(screenshot.content[0].mimeType, 'image/png');
  const headers = { authorization: `Bearer ${bearerToken}`, 'x-bezbrowser-client-id': 'alice',
    'content-type': 'application/json', accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'browser_evaluate' };
  const response = await fetch(f.url, { method: 'POST', headers, body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_evaluate',
      arguments: { tabId: 1, leaseId: lease.leaseId, expression: '1+1' }, _meta: modernMeta },
  }) });
  const created = await response.json();
  assert.equal(created.result.resultType, 'task', JSON.stringify(created));
  await f.server.tasks.wait(created.result.taskId, 'owner/client:alice');
  assert.equal(f.server.tasks.get(created.result.taskId, 'owner/client:alice').status, 'completed');
  await f.restart();
  const recoveredResponse = await fetch(f.url, { method: 'POST', headers: { ...headers,
    'mcp-method': 'tasks/get', 'mcp-name': created.result.taskId }, body: JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { taskId: created.result.taskId, _meta: modernMeta },
  }) });
  const recovered = await recoveredResponse.json();
  assert.equal(recovered.result.status, 'completed', JSON.stringify(recovered));
  assert.deepEqual(recovered.result.result.structuredContent, { value: 42 });
  const resumedStdio = await f.client('alice', { stdio: true });
  const retained = await resumedStdio.request({ method: 'tasks/get', params: { taskId: created.result.taskId } },
    z.object({ taskId: z.string(), status: z.string() }).passthrough());
  assert.equal(retained.status, 'completed');
});

test('a duplicate start fails before invalidating the existing daemon state', async t => {
  const f = await fixture(t);
  await assert.rejects(startServer({ ...f.config, port: f.server.address.port }), { code: 'EADDRINUSE' });
  assert.equal((await fetch(new URL('/health', f.url))).status, 200);
});

test('a shared GPTAdmin stdio child keeps unrelated chats apart on their first call', async t => {
  const f = await fixture(t);
  await f.connectExtension();
  const hub = await f.client('shellmcp-go', { stdio: true });
  const create = async args => (await hub.callTool({ name: 'new_page', arguments: args })).structuredContent;
  const first = await create({});
  const other = await create({});
  const next = await create({ sessionId: first.sessionId });
  assert.ok(first.sessionId);
  assert.notEqual(first.sessionId, other.sessionId);
  assert.equal(next.sessionId, first.sessionId);
});
