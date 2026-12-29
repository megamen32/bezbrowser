import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { startServer } from '../src/server.mjs';
import { boundedSubscriptionResponse } from '../src/mcp-subscriptions.mjs';
import { pendingChats } from '../src/chat-resources.mjs';
import { createChatStore } from '../extension/user-interface.js';
import { createExecutor } from '../extension/executor.js';
import { mockChrome } from './extension-fixtures.mjs';

const deviceKey = 'c'.repeat(64);
const bearerToken = 'd'.repeat(64);
const queueId = '20b8757b-8c46-4eca-9f4d-c9cfa181d0ab';
const conversationId = '30b8757b-8c46-4eca-9f4d-c9cfa181d0ab';
const uri = 'bezbrowser://chat/inbox/chat-test';
const modernMeta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {} };

async function bounded(promise, message = 'Operation timed out', ms = 5000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  })]); } finally { clearTimeout(timer); }
}

async function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'bezbrowser-chat-resources-'));
  const config = { version: 1, host: '127.0.0.1', port: 0, stateDir, deviceKey, bearerToken };
  const errors = [], sockets = [], clients = [], controllers = [];
  const server = await startServer(config, { onError: error => errors.push(error) });
  const url = `http://127.0.0.1:${server.address.port}/mcp`;
  const configPath = join(stateDir, 'server.json');
  writeFileSync(configPath, JSON.stringify({ ...config, port: server.address.port }), { mode: 0o600 });
  const commands = [];
  t.after(async () => {
    for (const controller of controllers) controller.abort();
    for (const client of clients) await client.close().catch(() => {});
    for (const socket of sockets) socket.terminate();
    await server.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  let rpcId = 0;
  async function post(method, params = {}, { modern = true, signal, client = 'resources-test', capabilities = {} } = {}) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: `Bearer ${bearerToken}`, 'x-bezbrowser-client-id': client };
    if (modern) {
      headers['mcp-protocol-version'] = '2026-07-28'; headers['mcp-method'] = method;
      if (method === 'resources/read') headers['mcp-name'] = params.uri;
      if (method === 'tools/call') headers['mcp-name'] = params.name;
      params = { ...params, _meta: { ...modernMeta, 'io.modelcontextprotocol/clientCapabilities': capabilities } };
    }
    return fetch(url, { method: 'POST', headers, signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  }
  async function rpc(...args) {
    const response = await post(...args);
    assert.match(response.headers.get('content-type'), /application\/json/);
    return response.json();
  }
  async function connect(browserId = 'chat-test', revision = 0, execute) {
    const socket = new WebSocket(url.replace('http:', 'ws:').replace('/mcp', '/bridge'));
    sockets.push(socket);
    const state = { schemaVersion: 1, queueId, revision, pending: 0, total: 0, requests: [] };
    let epoch;
    await bounded(new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('message', raw => {
        const frame = JSON.parse(raw);
        if (frame.type === 'challenge') {
          const proof = createHmac('sha256', deviceKey).update(`bezbrowser:v1:${frame.nonce}:${browserId}:worker-${revision}`).digest('hex');
          socket.send(JSON.stringify({ type: 'hello', protocol: 1, browserId, bootId: `worker-${revision}`,
            browserLabel: 'chat fixture', extensionVersion: '0.4.1', proof }));
        } else if (frame.type === 'welcome') { epoch = frame.epoch; resolve(); }
        else if (frame.type === 'ping') socket.send(JSON.stringify({ type: 'pong', id: frame.id }));
        else if (frame.type === 'command') {
          commands.push(frame);
          const result = execute ? execute(frame) : frame.operation === 'chat.inbox' ? state : frame.operation === 'tabs.list' ? [] : {};
          Promise.resolve(result).then(result => socket.send(JSON.stringify({ type: 'result', id: frame.id, epoch: frame.epoch, result })),
            error => socket.send(JSON.stringify({ type: 'result', id: frame.id, epoch: frame.epoch,
              error: { code: error.code ?? 'EXECUTOR_ERROR', message: error.message } })));
        }
      });
    }));
    return { state, socket, event(data = { queueId: state.queueId, revision: state.revision }, event = 'chat.changed') {
      socket.send(JSON.stringify({ type: 'event', epoch, event, data }));
    }, async disconnect() {
      const disconnected = once(server.service.bridge, 'disconnected');
      socket.close(); await bounded(disconnected);
    } };
  }
  async function listen(notifications, options = {}) {
    const controller = new AbortController(); controllers.push(controller);
    const response = await post('subscriptions/listen', { notifications }, { ...options, signal: controller.signal });
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.getReader(), messages = [];
    let buffer = '';
    return { messages, controller, reader,
      async until(predicate) {
        return bounded((async () => {
          while (!predicate(messages)) {
            const next = await reader.read();
            if (next.done) throw new Error(`Subscription ended: ${JSON.stringify(messages)}`);
            buffer += new TextDecoder().decode(next.value);
            let boundary;
            while ((boundary = buffer.indexOf('\n\n')) !== -1) {
              const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
              for (const line of frame.split('\n')) if (line.startsWith('data: ')) messages.push(JSON.parse(line.slice(6)));
            }
          }
          return messages;
        })(), 'Subscription notification timed out');
      },
    };
  }
  async function client({ stdio = false, modern = true } = {}) {
    const instance = new Client({ name: 'chat-resources-sdk-test', version: '1' }, modern ? { versionNegotiation: { mode: 'auto' } } : {});
    const transport = stdio ? new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), 'stdio', '--config', configPath], stderr: 'pipe' })
      : new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${bearerToken}` } } });
    await instance.connect(transport); clients.push(instance); return instance;
  }
  return { server, url, errors, commands, rpc, post, connect, listen, client };
}

test('chat inbox discovery/read works in both protocol eras with truthful subscription capabilities', async t => {
  const f = await fixture(t), browser = await f.connect();
  browser.state.pending = browser.state.total = 1;
  browser.state.requests = [{ messageId: 'message-1', conversationId, tabId: 7, status: 'pending', createdAt: 123 }];
  browser.state.text = 'must never appear'; browser.state.context = { credential: 'fixture-secret' };
  browser.state.requests[0].text = 'must never appear'; browser.state.requests[0].claimedBy = 'private-owner';
  const modern = await f.client();
  assert.equal(modern.getServerCapabilities().resources.subscribe, true);
  assert.equal(modern.getServerCapabilities().resources.listChanged, true);
  const resources = await modern.listResources();
  assert.ok(resources.resources.some(resource => resource.uri === uri));
  const templates = await modern.listResourceTemplates();
  assert.ok(templates.resourceTemplates.some(template => template.uriTemplate === 'bezbrowser://chat/inbox/{browserId}'));
  const result = await modern.readResource({ uri });
  const body = JSON.parse(result.contents[0].text);
  assert.equal(body.browserId, 'chat-test');
  assert.equal(body.queueId, queueId);
  assert.equal(body.pending, 1);
  assert.equal(body.requests[0].conversationId, conversationId);
  assert.deepEqual(Object.keys(body.requests[0]).sort(), ['conversationId', 'createdAt', 'messageId', 'status', 'tabId']);
  assert.equal(body.text, undefined); assert.equal(body.context, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 65536);
  assert.deepEqual(f.commands.map(command => command.operation), ['chat.inbox']);
  const legacy = await f.client({ modern: false });
  assert.notEqual(legacy.getServerCapabilities().resources.subscribe, true);
  const legacyRead = await legacy.readResource({ uri });
  assert.equal(JSON.parse(legacyRead.contents[0].text).queueId, queueId);
  await assert.rejects(legacy.subscribeResource({ uri }));
});

test('chat resource stream acknowledges before initial invalidation and never polls or leaks queue content', async t => {
  const f = await fixture(t), browser = await f.connect();
  const stream = await f.listen({ resourceSubscriptions: [uri] });
  await stream.until(messages => messages.length >= 2);
  assert.equal(stream.messages[0].method, 'notifications/subscriptions/acknowledged');
  assert.deepEqual(stream.messages[0].params.notifications, { resourceSubscriptions: [uri] });
  assert.equal(stream.messages[1].method, 'notifications/resources/updated');
  assert.equal(stream.messages[1].params.uri, uri);
  assert.deepEqual(f.commands, [], 'Opening a subscription must not dispatch chat.poll or chat.inbox');
  const other = await f.connect('other-browser');
  other.event();
  browser.event({ queueId: '', revision: -1 }); // Malformed payload must not become an update.
  browser.state.revision++;
  browser.event();
  await stream.until(messages => messages.length >= 3);
  assert.equal(stream.messages.length, 3);
  for (const message of stream.messages) {
    assert.ok(Object.hasOwn(message.params._meta, 'io.modelcontextprotocol/subscriptionId'));
    if (message.method === 'notifications/resources/updated') assert.deepEqual(Object.keys(message.params).sort(), ['_meta', 'uri']);
  }
  assert.deepEqual(f.commands, [], 'Push alone must never trigger periodic reads');
  const read = await f.rpc('resources/read', { uri });
  assert.equal(JSON.parse(read.result.contents[0].text).revision, 1);
  assert.deepEqual(f.commands.map(command => command.operation), ['chat.inbox']);
  stream.controller.abort(); await stream.reader.cancel().catch(() => {});
});

test('offline URI subscription survives browser disconnect/reconnect and reconciles persisted revision', async t => {
  const f = await fixture(t);
  const stream = await f.listen({ resourceSubscriptions: [uri] });
  await stream.until(messages => messages.length >= 2);
  const offline = await f.rpc('resources/read', { uri });
  assert.ok(offline.error, JSON.stringify(offline));
  const browser = await f.connect('chat-test', 10);
  await stream.until(messages => messages.length >= 3);
  const online = await f.rpc('resources/read', { uri });
  assert.equal(JSON.parse(online.result.contents[0].text).revision, 10);
  await browser.disconnect();
  await stream.until(messages => messages.length >= 4);
  const recovered = await f.connect('chat-test', 12);
  recovered.state.pending = recovered.state.total = 1;
  recovered.state.requests = [{ messageId: 'message-2', conversationId, tabId: 7, status: 'pending', createdAt: 124 }];
  await stream.until(messages => messages.length >= 5);
  const read = await f.rpc('resources/read', { uri });
  const value = JSON.parse(read.result.contents[0].text);
  assert.equal(value.revision, 12); assert.equal(value.queueId, queueId); assert.equal(value.pending, 1);
  stream.controller.abort(); await stream.reader.cancel().catch(() => {});
});

test('invalid resource URIs reject before subscription acknowledgement or browser dispatch', async t => {
  const f = await fixture(t);
  for (const invalid of ['https://example.com/inbox', 'bezbrowser://chat/inbox/../x', `${uri}?q=1`, `${uri}#x`,
    'bezbrowser://chat/inbox/a%2Fb', 'bezbrowser://chat/inbox/', `bezbrowser://chat/inbox/${'x'.repeat(129)}`]) {
    const result = await f.rpc('resources/read', { uri: invalid });
    assert.ok(result.error, invalid);
    const listen = await f.rpc('subscriptions/listen', { notifications: { resourceSubscriptions: [invalid] } });
    assert.ok(listen.error, invalid);
  }
  assert.deepEqual(f.commands, []);
});

test('resource subscriptions do not require Tasks, while mixed streams preserve task authorization', async t => {
  const f = await fixture(t);
  const task = f.server.tasks.create({ owner: 'owner/client:resources-test', request: {} });
  const missing = await f.rpc('subscriptions/listen', { notifications: { resourceSubscriptions: [uri], taskIds: [task.taskId] } });
  assert.equal(missing.error.code, -32021);
  const noTasks = await f.listen({ resourceSubscriptions: [uri], taskIds: [] });
  await noTasks.until(messages => messages.length >= 2);
  assert.deepEqual(noTasks.messages[0].params.notifications, { resourceSubscriptions: [uri] });
  noTasks.controller.abort(); await noTasks.reader.cancel().catch(() => {});
  const capabilities = { extensions: { 'io.modelcontextprotocol/tasks': {} } };
  const foreign = await f.rpc('subscriptions/listen', { notifications: { taskIds: [task.taskId] } }, { client: 'foreign', capabilities });
  assert.equal(foreign.error.code, -32602);
  const mixed = await f.listen({ resourceSubscriptions: [uri], taskIds: [task.taskId] }, { capabilities });
  await mixed.until(messages => messages.some(message => message.method === 'notifications/tasks'));
  assert.equal(mixed.messages[0].method, 'notifications/subscriptions/acknowledged');
  assert.deepEqual(mixed.messages[0].params.notifications.taskIds, [task.taskId]);
  assert.deepEqual(mixed.messages[0].params.notifications.resourceSubscriptions, [uri]);
  mixed.controller.abort(); await mixed.reader.cancel().catch(() => {});
});

test('real stdio resource subscriptions remain concurrent with tools and can be cancelled', async t => {
  const f = await fixture(t), browser = await f.connect();
  const client = await f.client({ stdio: true });
  const seen = [];
  client.setNotificationHandler('notifications/resources/updated', message => { seen.push(message); });
  const subscription = await client.listen({ resourceSubscriptions: [uri] });
  assert.deepEqual(subscription.honoredFilter.resourceSubscriptions, [uri]);
  const status = await bounded(client.callTool({ name: 'browser_status', arguments: {} }), 'Tool blocked by subscription');
  assert.notEqual(status.isError, true);
  const before = seen.length;
  const changed = new Promise(resolve => client.setNotificationHandler('notifications/resources/updated', message => {
    seen.push(message); resolve();
  }));
  browser.state.revision++; browser.event();
  await bounded(changed);
  assert.ok(seen.length > before);
  await subscription.close();
  assert.equal(await subscription.closed, 'local');
  assert.equal((await client.listResources()).resources[0].uri, uri);
});

test('slow subscription consumer has a bounded byte queue and aborts its upstream on overflow', async () => {
  let upstream, cancelled = false, reason;
  const source = new ReadableStream({ start(controller) { upstream = controller; }, cancel() { cancelled = true; } });
  const response = boundedSubscriptionResponse(new Response(source, { headers: { 'content-type': 'text/event-stream' } }),
    error => { reason = error; }, { maxBytes: 32 });
  upstream.enqueue(new Uint8Array(24));
  upstream.enqueue(new Uint8Array(24));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(reason instanceof Error);
  assert.match(reason.message, /buffer exceeded/);
  assert.equal(cancelled, true);
  await assert.rejects(response.body.getReader().read(), /buffer exceeded/);
});

test('bounded subscription stream preserves active-reader frames and cancels pending upstream reads', async () => {
  let upstream, cancelled = false, aborted = false;
  const source = new ReadableStream({ start(controller) { upstream = controller; }, cancel() { cancelled = true; } });
  const response = boundedSubscriptionResponse(new Response(source, { headers: { 'content-type': 'text/event-stream' } }),
    () => { aborted = true; }, { maxBytes: 8 });
  const reader = response.body.getReader();
  for (let i = 0; i < 10; i++) {
    const reading = reader.read();
    upstream.enqueue(Uint8Array.of(i));
    assert.deepEqual((await reading).value, Uint8Array.of(i));
  }
  await reader.cancel();
  assert.equal(aborted, true); assert.equal(cancelled, true);
});

test('repeated resource subscription cancellation does not accumulate task or bridge listeners', async t => {
  const f = await fixture(t);
  const baseline = { tasks: f.server.tasks.listenerCount('task'), connected: f.server.service.bridge.listenerCount('connected'),
    disconnected: f.server.service.bridge.listenerCount('disconnected'), browserEvent: f.server.service.bridge.listenerCount('browserEvent') };
  for (let i = 0; i < 6; i++) {
    const stream = await f.listen({ resourceSubscriptions: [uri] });
    await stream.until(messages => messages.length >= 2);
    stream.controller.abort(); await stream.reader.cancel().catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.deepEqual({ tasks: f.server.tasks.listenerCount('task'), connected: f.server.service.bridge.listenerCount('connected'),
    disconnected: f.server.service.bridge.listenerCount('disconnected'), browserEvent: f.server.service.bridge.listenerCount('browserEvent') }, baseline);
});

test('malformed or oversized inbox snapshots fail closed rather than looking like an empty queue', async t => {
  const f = await fixture(t), browser = await f.connect();
  for (const patch of [{ revision: -1 }, { revision: Number.MAX_SAFE_INTEGER + 1 }, { queueId: '' },
    { pending: 1, total: 1, requests: [] }, { pending: 101, total: 101, requests: Array.from({ length: 101 }, (_, i) =>
      ({ messageId: `m-${i}`, conversationId, tabId: i, status: 'pending', createdAt: 1 })) }]) {
    Object.assign(browser.state, { schemaVersion: 1, queueId, revision: 0, pending: 0, total: 0, requests: [] }, patch);
    const result = await f.rpc('resources/read', { uri });
    assert.ok(result.error, JSON.stringify(patch));
    assert.equal(result.error.data.code, 'INVALID_CHAT_INBOX');
  }
});

test('real chat store and executor push through authenticated WS, then MCP claims, chunks and replies idempotently', async t => {
  const f = await fixture(t), mock = mockChrome();
  const executor = createExecutor({ chrome: mock.chrome });
  t.after(() => executor.dispose());
  let connection;
  const browser = await f.connect('chat-test', 0, frame => {
    connection ??= executor.createConnection(frame.epoch, () => true);
    return executor.execute(frame, connection);
  });
  const store = createChatStore(mock.chrome);
  const unsubscribe = store.subscribeChanges(event => browser.event(event)); t.after(unsubscribe);
  const stream = await f.listen({ resourceSubscriptions: [uri] });
  await stream.until(messages => messages.length >= 2);
  const text = 'Привет 🌍 '.repeat(300).trim();
  const context = { primary: { tabId: 1, title: 'Source', url: 'https://example.test/', text: 'Контекст ✓ '.repeat(4000) } };
  const request = await store.enqueue({ tabId: 1, url: 'https://example.test/', title: 'Source' }, text, context);
  await stream.until(messages => messages.length >= 3);
  const inbox = await f.rpc('resources/read', { uri });
  const snapshot = JSON.parse(inbox.result.contents[0].text);
  assert.equal(snapshot.pending, 1); assert.equal(snapshot.requests[0].messageId, request.id);
  const tool = async (args, options) => {
    const response = await f.rpc('tools/call', { name: 'browser_chat', arguments: { browserId: 'chat-test', ...args } }, options);
    assert.ok(Buffer.byteLength(JSON.stringify(response)) < 65536, 'Every message metadata/chunk reply must fit one Herder call');
    return response.result;
  };
  const claimed = await tool({ action: 'claim', messageId: request.id, includeContent: false });
  assert.notEqual(claimed.isError, true, JSON.stringify(claimed));
  assert.equal(claimed.structuredContent.messageId, request.id);
  assert.equal(claimed.structuredContent.text, undefined);
  assert.equal((await tool({ action: 'get', messageId: request.id }, { client: 'foreign' })).isError, true);
  const chunks = []; let offset = 0, contentId;
  do {
    const result = await tool({ action: 'get', messageId: request.id, offset, maxBytes: 16384 });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const chunk = result.structuredContent;
    contentId ??= chunk.contentId; assert.equal(chunk.contentId, contentId); assert.equal(chunk.offset, offset);
    chunks.push(Buffer.from(chunk.data, 'base64')); offset = chunk.nextOffset;
  } while (offset !== null);
  assert.ok(chunks.length > 1);
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.equal(payload.text, text); assert.equal(payload.context.primary.text, context.primary.text);
  assert.equal(payload.conversationId, snapshot.requests[0].conversationId);
  const args = { action: 'reply', messageId: request.id, replyId: 'stable-response-1', text: 'Готово' };
  const reply = await tool(args), retry = await tool(args);
  assert.equal(reply.structuredContent.responseId, retry.structuredContent.responseId);
  assert.equal((await store.inbox()).pending, 0);
  const state = await store.atomic(() => store.load());
  assert.equal(state.threads[1].messages.filter(message => message.role === 'assistant').length, 1);
  assert.equal(f.server.tasks.list('owner/client:resources-test').tasks.length, 0, 'Queue operations must not fill the task ledger');
  stream.controller.abort(); await stream.reader.cancel().catch(() => {});
});

test('the pending requests of several browsers come oldest first, each with its browser', () => {
  const row = (messageId, createdAt) => ({ messageId, createdAt });
  assert.deepEqual(pendingChats([{ browserId: 'a', requests: [row('m2', 2)] }, null, { browserId: 'b', requests: [row('m1', 1), row('m3', 3)] }])
    .map(item => [item.browserId, item.messageId]), [['b', 'm1'], ['a', 'm2'], ['b', 'm3']]);
});

test('browser_chat wait answers when a person writes in any browser, and does not poll meanwhile', async t => {
  const f = await fixture(t), quiet = await f.connect(), busy = await f.connect('other-browser');
  const wait = waitMs => f.rpc('tools/call', { name: 'browser_chat', arguments: { action: 'wait', waitMs } });
  assert.deepEqual((await wait(50)).result.structuredContent.requests, []);
  f.commands.length = 0;
  const waiting = wait(20000);
  while (f.commands.length < 2) await new Promise(resolve => setTimeout(resolve, 5));
  // Other calls of the same client go on while it waits.
  assert.equal((await bounded(f.rpc('tools/call', { name: 'browser_status', arguments: {} }))).result.structuredContent.browsers.length, 2);
  assert.equal(f.commands.length, 2);
  busy.state.requests = [{ messageId: 'message-1', conversationId, tabId: 7, status: 'pending', createdAt: 123 }];
  busy.state.pending = busy.state.total = 1; busy.state.revision++;
  busy.event();
  const got = (await bounded(waiting)).result.structuredContent.requests;
  assert.deepEqual(got, [{ browserId: 'other-browser', messageId: 'message-1', conversationId, tabId: 7, status: 'pending', createdAt: 123 }]);
  assert.equal(quiet.state.pending, 0);
});

test('over stdio other tool calls do not queue behind the wait', async t => {
  const f = await fixture(t), browser = await f.connect(), client = await f.client({ stdio: true });
  const waiting = client.callTool({ name: 'browser_chat', arguments: { action: 'wait', waitMs: 20000 } });
  assert.notEqual((await bounded(client.callTool({ name: 'browser_status', arguments: {} }), 'Tool blocked by the wait')).isError, true);
  browser.state.requests = [{ messageId: 'message-1', conversationId, tabId: 7, status: 'pending', createdAt: 123 }];
  browser.state.pending = browser.state.total = 1; browser.state.revision++; browser.event();
  assert.equal((await bounded(waiting)).structuredContent.requests[0].messageId, 'message-1');
});
