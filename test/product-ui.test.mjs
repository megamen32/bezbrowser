import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatStore, createUserInterfaceBridge, installUserInterface, isTrustedUiSender,
  validateChatProvider, runDirectChat, CHAT_STORAGE_KEY, CHAT_PROVIDER_KEY, PAUSED_TABS_KEY } from '../extension/user-interface.js';
import { event, deferred, until } from './extension-fixtures.mjs';
import { runtimeInboxArgs, verifiedRuntimeProof } from '../src/extension-manager-policy.mjs';

function fixture() {
  const values = {}; const session = {}; const listeners = new Set(); let sequence = 0;
  const storage = object => ({ async get(keys) { const list = typeof keys === 'string' ? [keys] : keys;
    return structuredClone(Object.fromEntries((list ?? Object.keys(object)).filter(key => key in object).map(key => [key, object[key]]))); },
    async set(entries) { Object.assign(object, structuredClone(entries)); }, async remove(key) { delete object[key]; },
    async setAccessLevel() {} });
  const tab = { id: 1, windowId: 1, url: 'https://example.test/page', title: 'Example', incognito: false };
  const chrome = {
    runtime: { id: 'extension-id', getURL: path => `chrome-extension://extension-id/${path}`, onInstalled: event(),
      onMessage: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) } },
    storage: { local: storage(values), session: storage(session) },
    tabs: { onRemoved: event(), onReplaced: event(), async get(id) { return { ...tab, id }; }, async query() { return [{ ...tab }]; }, async create(options) { return { id: 2, ...options }; } },
    webNavigation: { async getFrame() { return { documentId: 'doc-1', url: tab.url }; } },
    scripting: { async executeScript() { return [{ documentId: 'doc-1', result: { url: tab.url, selectedText: 'selected', text: 'page text' } }]; } },
    contextMenus: { async remove() {}, create() {}, onClicked: event() }, action: { onClicked: event() },
    sidePanel: { async open() {} }, commands: { onCommand: event() },
  };
  const store = createChatStore(chrome, { now: () => 12345, uuid: () => `id-${++sequence}` });
  const send = (action, args, sender = { id: chrome.runtime.id, url: chrome.runtime.getURL('sidepanel.html') }) => new Promise(resolve => {
    for (const listener of listeners) listener({ type: 'bezbrowser.ui', action, args }, sender, resolve);
  });
  return { chrome, values, session, store, tab, send };
}

test('the runtime proof read is accepted by the real chat bridge, and a bare inbox read is not', async () => {
  const { chrome } = fixture(); const bridge = createUserInterfaceBridge({ chrome, guard() {} });
  await assert.rejects(bridge.run({ operation: 'chat.inbox', args: {} }, {}), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(bridge.run({ operation: 'chat.inbox', args: { agentId: ' ' } }, {}), { code: 'INVALID_ARGUMENT' });
  const inbox = await bridge.run({ operation: 'chat.inbox', args: runtimeInboxArgs() }, {});
  // The same bytes must satisfy the server's proof validator, or no self update can ever be confirmed.
  const status = { extensionId: 'extension-id', runtimeCodeVersion: '0.4.4', protocol: 1 };
  assert.deepEqual(verifiedRuntimeProof(status, inbox, 'epoch'), { runtimeCodeVersion: '0.4.4', epoch: 'epoch',
    chatInbox: { schemaVersion: 1, queueId: inbox.queueId, revision: inbox.revision, pending: inbox.pending } });
});

test('concurrent chat messages and competing claims share one worker mutex', async () => {
  const fixture1 = fixture(); const { store, tab, chrome } = fixture1;
  assert.equal(createChatStore(chrome), store);
  const [first, second] = await Promise.all([store.enqueue(tab, 'one', {}), store.enqueue(tab, 'two', {})]);
  const results = await Promise.allSettled([
    store.claim({ requestId: first.id, agentId: 'agent-a' }), store.claim({ requestId: first.id, agentId: 'agent-b' }),
  ]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(results.find(item => item.status === 'rejected').reason.code, 'CHAT_REQUEST_CLAIMED');
  const state = await store.load(); assert.equal(state.threads[1].messages.length, 2);
  assert.equal(state.queue.find(item => item.id === second.id).status, 'pending');
});

test('an agent cannot answer or cancel another agent request or bypass the trusted bridge', async () => {
  const { store, chrome, tab } = fixture(); const request = await store.enqueue(tab, 'work', {});
  await store.claim({ requestId: request.id, agentId: 'agent-a' });
  const bridge = createUserInterfaceBridge({ chrome, guard() {} });
  await assert.rejects(bridge.run({ operation: 'chat.reply', args: { messageId: request.id, agentId: 'agent-b', text: 'fake' } }, {}), { code: 'CHAT_REQUEST_NOT_OWNED' });
  await assert.rejects(bridge.run({ operation: 'chat.cancel', args: { messageId: request.id, agentId: 'agent-b', user: true } }, {}), { code: 'CHAT_REQUEST_NOT_OWNED' });
  const replied = await bridge.run({ operation: 'chat.reply', args: { messageId: request.id, agentId: 'agent-a', text: 'Done' } }, {});
  assert.equal(replied.messageId, request.id); assert.equal(replied.status, 'answered');
  assert.equal((await store.load()).threads[1].messages.at(-1).text, 'Done');
});

test('cancelled requests cannot receive late responses, and exact enqueue keys are idempotent', async () => {
  const { store, tab } = fixture();
  const first = await store.enqueue(tab, 'work', {}, 'agent', 'unique-ui-click');
  const duplicate = await store.enqueue(tab, 'work', {}, 'agent', 'unique-ui-click');
  assert.equal(first.id, duplicate.id); assert.equal((await store.load()).queue.length, 1);
  await store.claim({ requestId: first.id, agentId: 'agent-a' });
  await store.cancel({ requestId: first.id, user: true });
  await assert.rejects(store.reply({ requestId: first.id, agentId: 'agent-a', text: 'late' }), { code: 'CHAT_REQUEST_FINISHED' });
});

test('UI sender checks reject normal content pages even with the correct extension id', async t => {
  const { chrome, send } = fixture(); const dispose = installUserInterface({ chrome }); t.after(dispose);
  assert.equal(isTrustedUiSender(chrome, { id: chrome.runtime.id, url: 'https://example.test/' }), false);
  assert.equal(isTrustedUiSender(chrome, { id: chrome.runtime.id, url: 'chrome-extension://extension-id-evil/sidepanel.html' }), false);
  assert.equal(isTrustedUiSender(chrome, { id: chrome.runtime.id, url: chrome.runtime.getURL('sidepanel.html') }), true);
  const denied = await send('provider.save', { endpoint: 'https://evil.test/', model: 'x' }, { id: chrome.runtime.id, url: 'https://example.test/' });
  assert.equal(denied.error.code, 'UNTRUSTED_SENDER');
});

test('UI state and agent polling never disclose a locally stored provider token', async t => {
  const { chrome, send, store, tab } = fixture(); const dispose = installUserInterface({ chrome }); t.after(dispose);
  await send('provider.save', { endpoint: 'https://provider.test/v1/chat/completions', model: 'model', token: 'SECRET_PROVIDER_TOKEN', enabled: true });
  await store.enqueue(tab, 'Question', {});
  const visible = [await send('state', { tabId: 1 }), await send('provider.read'), await store.poll({ agentId: 'agent-a' })];
  assert.equal(JSON.stringify(visible).includes('SECRET_PROVIDER_TOKEN'), false);
  assert.equal(visible[1].result.hasToken, true);
});

test('context capture rejects same-URL document changes and private tabs', async t => {
  const { chrome, send, tab } = fixture(); const dispose = installUserInterface({ chrome }); t.after(dispose);
  let reads = 0;
  chrome.webNavigation.getFrame = async () => ({ documentId: ++reads === 1 ? 'doc-1' : 'doc-2', url: tab.url });
  const changed = await send('context', { tabId: 1, kind: 'selection' });
  assert.equal(changed.error.code, 'STALE_DOCUMENT');
  chrome.tabs.get = async id => ({ ...tab, id, incognito: true });
  const privateTab = await send('context', { tabId: 1, kind: 'page' });
  assert.equal(privateTab.error.code, 'UNREADABLE_TAB');
});

test('pause state is persisted locally and cancels outstanding requests for that tab', async t => {
  const { chrome, send, store, tab, values } = fixture(); const dispose = installUserInterface({ chrome }); t.after(dispose);
  const request = await store.enqueue(tab, 'work', {});
  await send('pause', { tabId: 1 });
  assert.equal(values[PAUSED_TABS_KEY]['1'].paused, true);
  assert.equal((await store.load()).queue.find(item => item.id === request.id).status, 'cancelled');
  await send('resume', { tabId: 1 }); assert.equal(values[PAUSED_TABS_KEY]['1'], undefined);
});

test('provider URL validation permits loopback but rejects remote cleartext and URL credentials', () => {
  assert.equal(validateChatProvider({ endpoint: 'http://127.0.0.1:8000/v1/chat/completions', model: 'local' }).enabled, true);
  assert.throws(() => validateChatProvider({ endpoint: 'http://remote.test/chat/completions', model: 'x' }), { code: 'INVALID_PROVIDER' });
  assert.throws(() => validateChatProvider({ endpoint: 'https://user:secret@remote.test/chat/completions', model: 'x' }), { code: 'INVALID_PROVIDER' });
  assert.equal(validateChatProvider({ endpoint: 'https://provider.test/', model: 'x', token: '' }, { token: 'kept' }).token, 'kept');
  assert.equal(validateChatProvider({ endpoint: 'https://provider.test/', model: 'x', clearToken: true }, { token: 'removed' }).token, '');
});

test('direct provider receives selected context, keeps token in the request header and stores the answer', async () => {
  const { chrome, store, tab, values } = fixture();
  values[CHAT_PROVIDER_KEY] = { endpoint: 'https://provider.test/v1/chat/completions', model: 'model', token: 'SECRET', enabled: true };
  const request = await store.enqueue(tab, 'Summarize', { primary: { tabId: 1, title: 'Example', url: tab.url, selectedText: 'selected text' } }, 'direct');
  let called = 0;
  const result = await runDirectChat({ chrome, store, request, fetch: async (url, init) => {
    called++; assert.equal(url, values[CHAT_PROVIDER_KEY].endpoint); assert.equal(init.headers.Authorization, 'Bearer SECRET');
    assert.equal(init.credentials, 'omit'); assert.equal(init.redirect, 'error');
    const body = JSON.parse(init.body); assert.match(body.messages.at(-1).content, /selected text/);
    assert.equal(init.body.includes('SECRET'), false);
    return Response.json({ choices: [{ message: { content: 'Summary' } }] });
  } });
  assert.equal(called, 1); assert.equal(result.status, 'answered');
  assert.equal((await store.load()).threads[1].messages.at(-1).text, 'Summary');
  assert.equal(JSON.stringify((await store.load())).includes('SECRET'), false);
});

test('same UI request cannot submit two simultaneous direct API calls', async t => {
  const { chrome, send, values } = fixture(); const wait = deferred(); let called = 0;
  const dispose = installUserInterface({ chrome, fetch: async () => { called++; await wait.promise; return Response.json({ choices: [{ message: { content: 'ok' } }] }); } });
  t.after(dispose);
  values[CHAT_PROVIDER_KEY] = { endpoint: 'https://provider.test/', model: 'x', enabled: true };
  const payload = { tabId: 1, text: 'test', context: {}, mode: 'direct', clientRequestId: 'one-click' };
  const results = await Promise.all([send('send', payload), send('send', payload)]);
  await until(() => called === 1);
  assert.equal(results[0].result.requestId, results[1].result.requestId);
  wait.resolve();
  await until(() => values[CHAT_STORAGE_KEY]?.queue?.[0]?.status === 'answered');
  assert.equal(called, 1);
});

test('a direct request cancelled before network dispatch never reaches the provider', async () => {
  const { chrome, store, tab, values } = fixture();
  values[CHAT_PROVIDER_KEY] = { endpoint: 'https://provider.test/', model: 'model', enabled: true };
  const request = await store.enqueue(tab, 'Question', {}, 'direct');
  await store.cancel({ requestId: request.id, user: true });
  let calls = 0;
  await assert.rejects(runDirectChat({ chrome, store, request, fetch: async () => { calls++; return Response.json({}); } }), { code: 'CHAT_REQUEST_FINISHED' });
  assert.equal(calls, 0);
});

test('agent inbox is bounded pending-only metadata and does not disclose page content or claimant identity', async () => {
  const { store, tab, values } = fixture();
  values[CHAT_PROVIDER_KEY] = { token: 'SECRET_PROVIDER_TOKEN' };
  const pending = await store.enqueue(tab, 'SECRET_MESSAGE', {
    primary: { tabId: 1, url: 'https://private.example.test/SECRET_URL', title: 'SECRET_TITLE', text: 'SECRET_PAGE '.repeat(4000) },
  });
  const claimed = await store.enqueue(tab, 'claimed', {});
  await store.claim({ requestId: claimed.id, agentId: 'SECRET_CLAIMANT' });
  const local = await store.enqueue(tab, 'SECRET_LOCAL_PROVIDER_MESSAGE', {}, 'direct');
  for (let i = 0; i < 97; i++) await store.enqueue(tab, `small ${i}`, {});
  const inbox = await store.inbox();
  assert.equal(inbox.schemaVersion, 1);
  assert.equal(inbox.pending, 98); assert.equal(inbox.total, 98); assert.equal(inbox.requests.length, 98);
  assert.deepEqual(inbox.requests[0], { messageId: pending.id, conversationId: pending.conversationId,
    tabId: 1, status: 'pending', createdAt: 12345 });
  assert.equal(inbox.requests.some(item => item.messageId === claimed.id || item.messageId === local.id), false);
  assert.equal(JSON.stringify(inbox).includes('SECRET'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(inbox)) < 32768);
});

test('queue revisions and invalidations follow successful commits, while reads and idempotent repeats stay quiet', async () => {
  const { store, tab, chrome, values } = fixture();
  const events = [];
  const unsubscribe = store.subscribeChanges(event => {
    assert.equal(values[CHAT_STORAGE_KEY].revision, event.revision);
    events.push(event);
  });
  const initial = await store.inbox(); events.length = 0;
  const request = await store.enqueue(tab, 'one', {}, 'agent', 'click-one');
  await store.enqueue(tab, 'one', {}, 'agent', 'click-one');
  await store.notice(tab, 'local UI notice');
  await store.poll({ agentId: 'owner' }); await store.inbox();
  await store.claim({ agentId: 'owner', requestId: request.id });
  await store.claim({ agentId: 'owner', requestId: request.id });
  await store.get({ agentId: 'owner', requestId: request.id });
  await store.reply({ agentId: 'owner', requestId: request.id, text: 'done', replyId: 'answer-one' });
  await store.reply({ agentId: 'owner', requestId: request.id, text: 'done', replyId: 'answer-one' });
  await store.cancel({ agentId: 'owner', requestId: request.id });
  assert.deepEqual(events, [1, 2, 3].map(offset => ({ queueId: initial.queueId, revision: initial.revision + offset })));
  const stored = JSON.stringify(values[CHAT_STORAGE_KEY]);
  const originalSet = chrome.storage.local.set;
  chrome.storage.local.set = async () => { throw new Error('storage is full'); };
  await assert.rejects(store.enqueue(tab, 'must not publish', {}), /storage is full/);
  chrome.storage.local.set = originalSet;
  assert.equal(events.length, 3); assert.equal(JSON.stringify(values[CHAT_STORAGE_KEY]), stored);
  unsubscribe();
  await store.enqueue(tab, 'after unsubscribe', {}); assert.equal(events.length, 3);
});

test('metadata poll and claim remain small, and only the owner can fetch exact immutable UTF-8 content chunks', async () => {
  const { store, tab } = fixture();
  const request = await store.enqueue(tab, '🌍 Привет, мир', {
    primary: { tabId: 1, title: 'Private title', url: tab.url, text: 'Страница 🙂\n'.repeat(5000) },
  });
  const poll = await store.poll({ agentId: 'owner', includeContent: false });
  assert.equal('text' in poll.requests[0], false); assert.equal('context' in poll.requests[0], false);
  await assert.rejects(store.get({ agentId: 'owner', requestId: request.id }), { code: 'CHAT_REQUEST_NOT_OWNED' });
  const claim = await store.claim({ agentId: 'owner', requestId: request.id, includeContent: false });
  assert.equal(claim.claimedBy, 'owner'); assert.equal('text' in claim, false); assert.equal('context' in claim, false);
  assert.ok(Buffer.byteLength(JSON.stringify(claim)) < 1024);
  await assert.rejects(store.get({ agentId: 'other', requestId: request.id }), { code: 'CHAT_REQUEST_NOT_OWNED' });
  let offset = 0, contentId, totalBytes; const chunks = [];
  do {
    const chunk = await store.get({ agentId: 'owner', requestId: request.id, offset, maxBytes: 701 });
    contentId ??= chunk.contentId; totalBytes ??= chunk.totalBytes;
    assert.equal(chunk.contentId, contentId); assert.equal(chunk.totalBytes, totalBytes);
    assert.equal(chunk.mimeType, 'application/json'); assert.equal(chunk.encoding, 'base64');
    assert.equal(chunk.offset, offset);
    assert.ok(Buffer.from(chunk.data, 'base64').length <= 701);
    chunks.push(Buffer.from(chunk.data, 'base64')); offset = chunk.nextOffset;
  } while (offset !== null);
  const reconstructed = Buffer.concat(chunks);
  assert.equal(reconstructed.length, totalBytes);
  assert.deepEqual(JSON.parse(reconstructed.toString('utf8')), { messageId: request.id, conversationId: request.conversationId,
    tabId: request.tabId, title: request.title, url: request.url, text: request.text, context: request.context,
    mode: request.mode, createdAt: request.createdAt });
  const end = await store.get({ agentId: 'owner', requestId: request.id, offset: totalBytes });
  assert.equal(end.data, ''); assert.equal(end.nextOffset, null);
  await assert.rejects(store.get({ agentId: 'owner', requestId: request.id, offset: totalBytes + 1 }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(store.get({ agentId: 'owner', requestId: request.id, maxBytes: 16385 }), { code: 'INVALID_ARGUMENT' });
  await store.reply({ agentId: 'owner', requestId: request.id, text: 'finished' });
  const again = await store.get({ agentId: 'owner', requestId: request.id });
  assert.equal(again.contentId, contentId); assert.equal(again.totalBytes, totalBytes);
  assert.deepEqual(Buffer.from(again.data, 'base64'), reconstructed.subarray(0, 16384));
});

test('old queues migrate once and retain message IDs, conversation IDs and revisions across worker restarts', async () => {
  const { store, tab, chrome, values } = fixture();
  values[CHAT_STORAGE_KEY] = { version: 1, threads: { 1: { tabId: 1, title: tab.title, url: tab.url,
    updatedAt: 1, messages: [{ id: 'old-user-message', role: 'user', text: 'legacy', requestId: 'old-request' }] } },
  queue: [{ id: 'old-request', tabId: 1, title: tab.title, url: tab.url, text: 'legacy', context: {}, mode: 'agent', createdAt: 1, status: 'pending' }] };
  const first = await store.inbox();
  const again = await store.inbox(); assert.deepEqual(again, first);
  assert.equal(first.requests[0].messageId, 'old-request');
  assert.equal(values[CHAT_STORAGE_KEY].threads[1].conversationId, first.requests[0].conversationId);
  const restarted = createChatStore({ ...chrome });
  assert.deepEqual(await restarted.inbox(), first);
  const second = await restarted.enqueue(tab, 'same tab, same browser session', {});
  assert.equal(second.conversationId, first.requests[0].conversationId);
  assert.equal((await restarted.inbox()).revision, first.revision + 1);
});

test('repairing a corrupt revision rotates queue identity instead of rolling it back under the same ID', async () => {
  const { store, tab, values } = fixture();
  const request = await store.enqueue(tab, 'preserved request', {});
  const original = await store.inbox();
  values[CHAT_STORAGE_KEY].revision = -1;
  const repaired = await store.inbox();
  assert.notEqual(repaired.queueId, original.queueId);
  assert.equal(repaired.revision, 0); assert.equal(repaired.requests[0].messageId, request.id);
  assert.equal(repaired.requests[0].conversationId, request.conversationId);
  assert.deepEqual(await store.inbox(), repaired);
  values[CHAT_STORAGE_KEY].revision = Number.MAX_SAFE_INTEGER;
  await assert.rejects(store.enqueue(tab, 'cannot wrap revision', {}), { code: 'CHAT_REVISION_EXHAUSTED' });
  assert.equal(values[CHAT_STORAGE_KEY].revision, Number.MAX_SAFE_INTEGER);
  assert.equal(values[CHAT_STORAGE_KEY].queue.length, 1);
});

test('browser session resets and reused tab IDs start a new conversation while late replies retain the old one', async () => {
  const { store, tab, chrome, values, session } = fixture();
  const old = await store.enqueue(tab, 'old request', {});
  await store.claim({ requestId: old.id, agentId: 'owner' });
  for (const key of Object.keys(session)) delete session[key];
  const restarted = createChatStore({ ...chrome });
  const next = await restarted.enqueue({ ...tab, title: 'Unrelated tab', url: 'https://different.test/' }, 'new request', {});
  assert.notEqual(next.conversationId, old.conversationId);
  await restarted.reply({ agentId: 'owner', requestId: old.id, text: 'late old response' });
  const state = values[CHAT_STORAGE_KEY];
  assert.equal(state.threads[1].conversationId, next.conversationId);
  assert.equal(state.threads[1].messages.some(item => item.text === 'late old response'), false);
  assert.equal(state.archivedThreads[old.conversationId].messages.at(-1).text, 'late old response');
  assert.equal(state.queue.find(item => item.id === old.id).conversationId, old.conversationId);
  await restarted.detachTab(1);
  const another = await restarted.enqueue(tab, 'another tab reusing ID 1', {});
  assert.notEqual(another.conversationId, next.conversationId);
});

test('UI changes publish compact queue hints and authenticated reconnect republishes offline work', async t => {
  const { store, tab, chrome, values } = fixture();
  let connected, epoch, emitted = [];
  const transport = {
    getStatus: () => ({ epoch, state: epoch ? 'connected' : 'offline' }),
    onConnected(fn) { connected = fn; return () => { connected = null; }; },
    emitEvent(event, data) { if (!epoch) return false; emitted.push({ event, data }); return true; },
  };
  const dispose = installUserInterface({ chrome, transport }); t.after(dispose);
  const offline = await store.enqueue(tab, 'SECRET_OFFLINE_CONTENT', {});
  assert.equal(emitted.length, 0); assert.equal(values[CHAT_STORAGE_KEY].queue[0].id, offline.id);
  epoch = 'connection-1'; connected({ epoch });
  await until(() => emitted.length === 1);
  assert.deepEqual(emitted[0], { event: 'chat.changed', data: { queueId: values[CHAT_STORAGE_KEY].queueId, revision: values[CHAT_STORAGE_KEY].revision } });
  assert.equal(JSON.stringify(emitted).includes('SECRET_OFFLINE_CONTENT'), false);
  await store.claim({ requestId: offline.id, agentId: 'owner' }); assert.equal(emitted.length, 2);
  epoch = undefined; await store.enqueue(tab, 'second offline request', {}); assert.equal(emitted.length, 2);
  epoch = 'connection-2'; connected({ epoch }); await until(() => emitted.length === 3);
  assert.equal(emitted.at(-1).data.revision, values[CHAT_STORAGE_KEY].revision);
  chrome.tabs.onRemoved.emit(1); await store.atomic(async () => {});
  const next = await store.enqueue(tab, 'new same-id tab', {});
  assert.notEqual(next.conversationId, offline.conversationId);
  dispose(); const previous = emitted.length;
  await store.enqueue(tab, 'after dispose', {}); assert.equal(emitted.length, previous);
});
