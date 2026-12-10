import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { webcrypto } from 'node:crypto';
import { WebSocket } from 'ws';
import { startServer } from '../src/server.mjs';
import { createTransport } from '../extension/transport.js';
import { createChatStore, installUserInterface, CHAT_STORAGE_KEY } from '../extension/user-interface.js';
import { mockChrome, event, until } from './extension-fixtures.mjs';

const deviceKey = '1'.repeat(64), ownerToken = '2'.repeat(64), otherToken = '3'.repeat(64);
const browserId = 'chat-pipeline-profile', uri = `bezbrowser://chat/inbox/${browserId}`;

async function bounded(work, ms = 5000) {
  let timer;
  try { return await Promise.race([work, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Pipeline operation timed out')), ms);
  })]); } finally { clearTimeout(timer); }
}

async function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'bezbrowser-chat-pipeline-'));
  const server = await startServer({ version: 1, host: '127.0.0.1', port: 0, stateDir, deviceKey,
    bearerToken: ownerToken, tokens: [{ id: 'other', token: otherToken }] });
  const url = `http://127.0.0.1:${server.address.port}/mcp`;
  const mock = mockChrome({ stored: { serverUrl: url.replace('http:', 'ws:').replace('/mcp', '/bridge'), deviceKey,
    browserId, browserLabel: 'pipeline fixture', bootstrapInitialized: true } });
  const session = {};
  mock.chrome.runtime.getManifest = () => ({ version: '0.4.1' });
  mock.chrome.runtime.onMessage = event(); mock.chrome.runtime.onInstalled = event();
  mock.chrome.storage.session = { async get(key) { return { [key]: session[key] }; },
    async set(value) { Object.assign(session, value); } };
  const transport = createTransport({ chrome: mock.chrome, WebSocket, crypto: webcrypto, fetch: async () => ({ ok: false }) });
  const disposeUI = installUserInterface({ chrome: mock.chrome, transport });
  const store = createChatStore(mock.chrome), controllers = [], bridgeCommands = [];
  const command = server.service.bridge.command.bind(server.service.bridge);
  server.service.bridge.command = args => { bridgeCommands.push(args.operation); return command(args); };
  t.after(async () => {
    for (const controller of controllers) controller.abort();
    disposeUI(); transport.dispose(); await server.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  await transport.start();
  await until(() => transport.getStatus().state === 'connected');
  let rpcId = 0;
  async function post(method, params = {}, { other = false, signal } = {}) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: `Bearer ${other ? otherToken : ownerToken}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': method };
    if (method === 'resources/read') headers['mcp-name'] = params.uri;
    if (method === 'tools/call') headers['mcp-name'] = params.name;
    return fetch(url, { method: 'POST', headers, signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params: { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {},
      } } }) });
  }
  async function rpc(...args) { return (await post(...args)).json(); }
  async function chat(args, options) {
    const response = await rpc('tools/call', { name: 'browser_chat', arguments: { browserId, ...args } }, options);
    assert.equal(response.error, undefined, JSON.stringify(response)); return response.result;
  }
  async function inbox(options) {
    const response = await rpc('resources/read', { uri }, options);
    assert.equal(response.error, undefined, JSON.stringify(response));
    return JSON.parse(response.result.contents[0].text);
  }
  async function listen() {
    const controller = new AbortController(); controllers.push(controller);
    const response = await post('subscriptions/listen', { notifications: { resourceSubscriptions: [uri] } }, { signal: controller.signal });
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.getReader(), messages = []; let buffer = '';
    return { controller, reader, messages, async next(count) {
      return bounded((async () => {
        while (messages.length < count) {
          const item = await reader.read(); assert.equal(item.done, false);
          buffer += new TextDecoder().decode(item.value);
          let index;
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, index); buffer = buffer.slice(index + 2);
            for (const line of frame.split('\n')) if (line.startsWith('data: ')) messages.push(JSON.parse(line.slice(6)));
          }
        }
      })());
    } };
  }
  return { ...mock, server, transport, store, rpc, chat, inbox, listen, bridgeCommands };
}

test('real extension queue, authenticated WS and MCP SSE carry a complete two-principal chat cycle', async t => {
  const f = await fixture(t), stream = await f.listen();
  await stream.next(2);
  assert.equal(stream.messages[0].method, 'notifications/subscriptions/acknowledged');
  assert.equal(stream.messages[1].method, 'notifications/resources/updated');
  assert.deepEqual(f.bridgeCommands, [], 'Listening alone must not read or poll the queue');
  const before = await f.inbox();
  const tab = { id: 1, title: 'Private page', url: 'https://private.example.test/' };
  const request = await f.store.enqueue(tab, 'Привет 🌍, inspect this private page', {
    primary: { tabId: 1, title: 'PRIVATE_TITLE', url: tab.url, text: 'UTF-8 🙂 text\n'.repeat(5000) },
    images: [{ name: 'tiny.png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }],
  });
  await stream.next(3);
  assert.equal(f.storage[CHAT_STORAGE_KEY].queue[0].id, request.id, 'Notification follows durable commit');
  assert.deepEqual(Object.keys(stream.messages[2].params).sort(), ['_meta', 'uri']);
  assert.equal(JSON.stringify(stream.messages).includes('PRIVATE_TITLE'), false);
  assert.deepEqual(f.bridgeCommands, ['chat.inbox'], 'Push must not dispatch polling');
  const pending = await f.inbox();
  assert.equal(pending.queueId, before.queueId); assert.equal(pending.revision, before.revision + 1);
  assert.equal(pending.pending, 1); assert.equal(pending.requests[0].messageId, request.id);
  assert.equal(JSON.stringify(pending).includes('PRIVATE_TITLE'), false);
  assert.deepEqual(await f.inbox({ other: true }), pending, 'Public authorized inbox contains metadata only');
  const unclaimed = await f.chat({ action: 'get', messageId: request.id });
  assert.equal(unclaimed.structuredContent.error.code, 'CHAT_REQUEST_NOT_OWNED');
  const claimed = await f.chat({ action: 'claim', messageId: request.id, includeContent: false });
  assert.equal(claimed.isError, undefined); assert.equal(claimed.structuredContent.claimedBy, 'owner');
  assert.equal('context' in claimed.structuredContent, false);
  await stream.next(4); assert.equal((await f.inbox()).pending, 0);
  for (const action of ['get', 'claim', 'reply']) {
    const foreign = await f.chat({ action, messageId: request.id, ...(action === 'reply' ? { text: 'foreign answer' } : {}) }, { other: true });
    assert.equal(foreign.isError, true); assert.match(foreign.structuredContent.error.code, /^CHAT_REQUEST_(NOT_OWNED|CLAIMED)$/);
  }
  const recovered = await f.chat({ action: 'poll', includeContent: false, limit: 20 });
  assert.equal(recovered.structuredContent.requests[0].messageId, request.id);
  const foreignPoll = await f.chat({ action: 'poll', includeContent: false }, { other: true });
  assert.equal(foreignPoll.structuredContent.requests.length, 0);
  const chunks = []; let offset = 0, contentId;
  do {
    const result = await f.chat({ action: 'get', messageId: request.id, offset, maxBytes: 16384 });
    assert.equal(result.isError, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 65536, 'Both MCP content representations fit workflow output budget');
    const chunk = result.structuredContent; contentId ??= chunk.contentId;
    assert.equal(chunk.contentId, contentId); chunks.push(Buffer.from(chunk.data, 'base64')); offset = chunk.nextOffset;
  } while (offset !== null);
  const content = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.equal(content.text, request.text); assert.deepEqual(content.context, request.context);
  assert.equal(content.context.images[0].dataUrl, 'data:image/png;base64,iVBORw0KGgo=');
  const invalidChunk = await f.chat({ action: 'get', messageId: request.id, offset: 99999999 });
  assert.equal(invalidChunk.structuredContent.error.code, 'INVALID_ARGUMENT');
  await assert.rejects(f.store.enqueue(tab, 'bad image', { images: [{ dataUrl: 'data:image/png;base64,!not-base64' }] }), { code: 'INVALID_ARGUMENT' });
  const answer = { action: 'reply', messageId: request.id, text: 'Готово ✅', replyId: 'durable-workflow-answer' };
  const first = await f.chat(answer); assert.equal(first.structuredContent.status, 'answered');
  await stream.next(5);
  const revision = (await f.inbox()).revision;
  const duplicate = await f.chat(answer); assert.deepEqual(duplicate.structuredContent, first.structuredContent);
  assert.equal((await f.inbox()).revision, revision);
  const state = f.storage[CHAT_STORAGE_KEY];
  assert.equal(state.threads[1].messages.filter(message => message.role === 'assistant').length, 1);
  assert.equal(state.threads[1].messages.at(-1).text, 'Готово ✅');
  assert.equal(f.bridgeCommands.includes('chat.poll'), true, 'Only explicit recovery calls poll');
  stream.controller.abort(); await stream.reader.cancel().catch(() => {});
});

test('offline enqueue survives extension reconnect and the real stream is reconciled from persistent queue state', async t => {
  const f = await fixture(t), stream = await f.listen(); await stream.next(2);
  const original = await f.inbox(); f.transport.stop();
  await until(() => f.server.service.bridge.list().length === 0);
  await stream.next(3);
  const tab = { id: 1, title: 'Offline', url: 'https://offline.test/' };
  const request = await f.store.enqueue(tab, 'queued offline', {});
  assert.equal(f.storage[CHAT_STORAGE_KEY].queue[0].id, request.id);
  const offline = await f.rpc('resources/read', { uri }); assert.ok(offline.error);
  const commands = f.bridgeCommands.length;
  await f.transport.start(); await until(() => f.transport.getStatus().state === 'connected');
  await stream.next(4);
  assert.equal(f.bridgeCommands.length, commands, 'Reconnect push does not dispatch queue reads');
  const restored = await f.inbox();
  assert.equal(restored.queueId, original.queueId); assert.equal(restored.revision, original.revision + 1);
  assert.equal(restored.requests[0].messageId, request.id);
  stream.controller.abort(); await stream.reader.cancel().catch(() => {});
});
