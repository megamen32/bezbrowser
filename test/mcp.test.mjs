import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TaskStore } from '../src/tasks.mjs';
import { createMcpRuntime } from '../src/mcp.mjs';
import { createMcpHttp } from '../src/mcp-http.mjs';

const version = '2026-07-28';
const capability = { extensions: { 'io.modelcontextprotocol/tasks': {} } };

function fixture(t, callTool = async (_name, args) => ({ echo: args })) {
  const stateDir = mkdtempSync(join(tmpdir(), 'bezbrowser-mcp-'));
  const tasks = new TaskStore({ stateDir });
  const errors = [];
  const service = {
    toolDefinitions: () => [{ name: 'browser_action', inputSchema: { type: 'object', properties: { value: { type: 'string' } } }, annotations: { readOnlyHint: false } },
      { name: 'browser_status', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }],
    callTool,
  };
  const runtime = createMcpRuntime({ service, tasks, onError: e => errors.push(e) });
  const http = createMcpHttp({ runtime, onError: e => errors.push(e) });
  t.after(async () => { await http.close(); await tasks.close(); rmSync(stateDir, { recursive: true, force: true }); });
  let id = 0;
  async function post(method, params = {}, { modern = true, owner = 'alice', capabilities = capability, signal, extraHeaders = {} } = {}) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders };
    if (modern) {
      headers['mcp-protocol-version'] = version;
      headers['mcp-method'] = method;
      const name = method === 'tools/call' ? params.name : method.startsWith('tasks/') ? params.taskId : undefined;
      if (name) headers['mcp-name'] = name;
      params = { ...params, _meta: { ...params._meta,
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientCapabilities': capabilities } };
    }
    return http.fetch(new Request('http://localhost/mcp', { method: 'POST', headers, signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) }), { principal: owner });
  }
  const rpc = async (...args) => {
    const response = await post(...args);
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      const text = await response.text();
      const frame = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))).find(msg => Object.hasOwn(msg, 'id'));
      return frame;
    }
    return response.json();
  };
  return { tasks, service, http, post, rpc, errors };
}

test('modern and legacy clients discover the same tools and execute synchronous calls', async t => {
  const f = fixture(t);
  const discovery = await f.rpc('server/discover');
  assert.ok(discovery.result?.capabilities.extensions['io.modelcontextprotocol/tasks'], JSON.stringify(discovery));
  const modern = await f.rpc('tools/list');
  assert.equal(modern.result.tools.length, 2);
  const initialized = await f.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, { modern: false });
  assert.equal(initialized.result.protocolVersion, '2025-11-25', JSON.stringify(initialized));
  assert.equal(initialized.result.capabilities.tasks.cancel, undefined);
  const legacy = await f.rpc('tools/list', {}, { modern: false });
  assert.equal(legacy.result.tools[0].execution.taskSupport, 'optional');
  const call = await f.rpc('tools/call', { name: 'browser_action', arguments: { value: 'sync' } }, { capabilities: {} });
  assert.equal(call.result.resultType, 'complete');
  assert.deepEqual(call.result.structuredContent, { echo: { value: 'sync' } });
});

test('modern Tasks complete durably and cannot be read by another agent namespace', async t => {
  const f = fixture(t);
  const response = await f.rpc('tools/call', { name: 'browser_action', arguments: { value: 'async' } });
  assert.equal(response.result?.resultType, 'task', JSON.stringify(response));
  const id = response.result.taskId;
  await f.tasks.active.get(id).promise;
  const polled = await f.rpc('tasks/get', { taskId: id });
  assert.equal(polled.result.status, 'completed', JSON.stringify(polled));
  assert.equal(polled.result.result.resultType, 'complete');
  const foreign = await f.rpc('tasks/get', { taskId: id }, { owner: 'bob' });
  assert.equal(foreign.error.code, -32602);
  const missing = await f.rpc('tasks/get', { taskId: id }, { capabilities: {} });
  assert.equal(missing.error.code, -32021);
  const updated = await f.rpc('tasks/update', { taskId: id, inputResponses: {} });
  assert.equal(updated.result.resultType, 'complete', JSON.stringify(updated));
});

test('legacy Tasks use the same ledger with legacy creation and result shapes', async t => {
  const f = fixture(t);
  const response = await f.rpc('tools/call', { name: 'browser_action', arguments: {}, task: { ttl: 60000 } }, { modern: false });
  assert.ok(response.result?.task?.taskId, JSON.stringify(response));
  const id = response.result.task.taskId;
  await f.tasks.active.get(id).promise;
  const old = await f.rpc('tasks/get', { taskId: id }, { modern: false });
  assert.equal(old.result.status, 'completed', JSON.stringify(old));
  assert.equal(old.result.ttl, 60000);
  assert.equal(old.result.ttlMs, undefined);
  const result = await f.rpc('tasks/result', { taskId: id }, { modern: false });
  assert.equal(result.result.content[0].type, 'text', JSON.stringify(result));
  assert.equal(result.result._meta['io.modelcontextprotocol/related-task'].taskId, id);
  const list = await f.rpc('tasks/list', {}, { modern: false });
  assert.equal(list.result.tasks[0].taskId, id);
  const modern = await f.rpc('tasks/get', { taskId: id });
  assert.equal(modern.result.status, 'completed');
});

test('legacy cancellation is not advertised or accepted; modern cancellation preserves cooperative semantics', async t => {
  const f = fixture(t);
  const task = f.tasks.create({ owner: 'alice', request: {} });
  const legacy = await f.rpc('tasks/cancel', { taskId: task.taskId }, { modern: false });
  assert.equal(legacy.error.code, -32601, JSON.stringify(legacy));
  assert.equal(f.tasks.get(task.taskId, 'alice').status, 'working');
  const modern = await f.rpc('tasks/cancel', { taskId: task.taskId });
  assert.equal(modern.result.resultType, 'complete', JSON.stringify(modern));
  assert.equal(f.tasks.get(task.taskId, 'alice').status, 'cancelled');
});

test('legacy error-status projection retains the same result without changing the modern task', async t => {
  const f = fixture(t);
  const task = f.tasks.create({ owner: 'alice', request: {} });
  const result = { content: [{ type: 'text', text: 'The tool could not finish.' }], isError: true };
  await f.tasks.run(task.taskId, 'alice', async () => result);
  const legacy = await f.rpc('tasks/get', { taskId: task.taskId }, { modern: false });
  assert.equal(legacy.result.status, 'failed');
  const retrieved = await f.rpc('tasks/result', { taskId: task.taskId }, { modern: false });
  assert.equal(retrieved.result.isError, true);
  assert.deepEqual(retrieved.result.content, result.content);
  const modern = await f.rpc('tasks/get', { taskId: task.taskId });
  assert.equal(modern.result.status, 'completed');
  assert.equal(modern.result.result.isError, true);
});

test('task subscriptions acknowledge first and deliver only authorized task snapshots', async t => {
  let finish;
  const f = fixture(t, async () => new Promise(resolve => { finish = resolve; }));
  const created = await f.rpc('tools/call', { name: 'browser_action', arguments: {} });
  const taskId = created.result.taskId;
  await new Promise(resolve => setImmediate(resolve));
  const controller = new AbortController();
  const response = await f.post('subscriptions/listen', { notifications: { taskIds: [taskId] } }, { signal: controller.signal });
  assert.equal(response.status, 200, response.status === 200 ? '' : await response.text());
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  const reader = response.body.getReader();
  const messages = [];
  let buffer = '';
  const collect = async predicate => {
    while (!predicate(messages)) {
      const next = await reader.read();
      if (next.done) throw new Error(`Stream ended: ${JSON.stringify(messages)}`);
      buffer += new TextDecoder().decode(next.value);
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        for (const line of frame.split('\n')) if (line.startsWith('data: ')) messages.push(JSON.parse(line.slice(6)));
      }
    }
  };
  await collect(list => list.length >= 1);
  assert.equal(messages[0].method, 'notifications/subscriptions/acknowledged', JSON.stringify(messages));
  assert.deepEqual(messages[0].params.notifications.taskIds, [taskId]);
  finish({ done: true });
  await collect(list => list.some(message => message.method === 'notifications/tasks' && message.params.status === 'completed'));
  assert.ok(messages.every(message => !message.params || message.params._meta?.['io.modelcontextprotocol/subscriptionId'] !== undefined));
  controller.abort();
  await reader.cancel();
  const foreign = await f.rpc('subscriptions/listen', { notifications: { taskIds: [taskId] } }, { owner: 'bob' });
  assert.equal(foreign.error.code, -32602, JSON.stringify(foreign));
});

test('invalid tool arguments fail before task creation or browser dispatch', async t => {
  let calls = 0;
  const f = fixture(t, async () => { calls++; });
  const result = await f.rpc('tools/call', { name: 'browser_action', arguments: { value: 42 } });
  assert.equal(result.error.code, -32602);
  assert.equal(calls, 0);
  assert.equal(f.tasks.list('alice').tasks.length, 0);
});

test('sync and task tools retain the caller tab session across a stateless HTTP boundary', async t => {
  const seen = [];
  const f = fixture(t, async (_name, _args, context) => { seen.push(context.sessionHint); return {}; });
  const call = { name: 'browser_action', arguments: {} };
  await f.rpc('tools/call', call, { modern: false, extraHeaders: { 'x-bezbrowser-client-id': 'client-a' } });
  const task = await f.rpc('tools/call', call, { extraHeaders: { 'x-bezbrowser-session-id': 'thread-b' } });
  await f.tasks.wait(task.result.taskId, 'alice');
  await f.rpc('tools/call', { ...call, _meta: { 'com.bezrabotnyi/sessionId': 'thread-c' } }, { capabilities: {} });
  assert.deepEqual(seen, ['client-a', 'thread-b', 'thread-c']);
});
