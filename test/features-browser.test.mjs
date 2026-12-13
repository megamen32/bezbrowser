import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserFeatures, TAB_FEATURE_OPERATIONS, PROFILE_FEATURE_OPERATIONS, resourceSavePlan } from '../extension/browser-features.js';
import { FEATURE_TOOL_OPERATIONS, featureOperationMutates, featureToolDefinitions } from '../src/feature-tools.mjs';

function event() {
  const handlers = new Set();
  return { addListener: fn => handlers.add(fn), removeListener: fn => handlers.delete(fn),
    emit: (...args) => { for (const fn of handlers) fn(...args); }, get count() { return handlers.size; } };
}
test('resource save planning rejects unsafe or ambiguous targets without effects', () => {
  assert.deepEqual(resourceSavePlan({selector:'#image',filename:'original.png'}),{selector:'#image',backendNodeId:undefined,transform:null});
  for (const args of [{filename:'x'}, {selector:'#x',backendNodeId:1,filename:'x'}, {selector:'#x',filename:'../x'},
    {selector:'#x',filename:'x',transform:'png',transformedFilename:'x'}, {selector:'#x',filename:'x',transform:'jpeg'}])
    assert.throws(()=>resourceSavePlan(args));
});
function fixture({ cdpHandler, storageFailure = false, storedAudit = [] } = {}) {
  const calls = [], persisted = {}, native = [];
  let downloadId = 40;
  const downloadRows = new Map();
  const chrome = {
    storage: { local: {
      async get() { return { 'bezbrowser.featureAudit.v1': storedAudit }; },
      async set(value) {
        native.push('audit');
        if (storageFailure) throw new Error('disk quota');
        Object.assign(persisted, structuredClone(value));
      },
    } },
    downloads: {
      onCreated: event(), onChanged: event(),
      async download(options) {
        native.push('download');
        const id = ++downloadId;
        downloadRows.set(id, { id, url: options.url, state: 'in_progress', filename: '/Downloads/output.txt', bytesReceived: 0 });
        return id;
      },
      async search(query) { native.push('search:' + query.id); return downloadRows.has(query.id) ? [{ ...downloadRows.get(query.id) }] : []; },
      async pause(id) { native.push('pause:' + id); downloadRows.get(id).paused = true; },
      async resume(id) { native.push('resume:' + id); downloadRows.get(id).paused = false; },
      async cancel(id) { native.push('cancel:' + id); downloadRows.get(id).state = 'interrupted'; },
    },
    history: {
      async search(args) { native.push('history.search'); return [{ url: 'https://example.test/', title: args.text }]; },
      async deleteUrl(args) {
        native.push('history.deleteUrl');
        assert.equal(persisted['bezbrowser.featureAudit.v1'].at(-1).status, 'attempted');
        return { deleted: args.url };
      },
    },
    bookmarks: {
      async getTree() { return [{ id: '0', title: 'root', children: Array.from({ length: 10 }, (_, i) => ({ id: String(i + 1), title: 'B' + i })) }]; },
      async create(args) { native.push('bookmarks.create'); return { id: 'new', ...args }; },
    },
    windows: { async getAll() { return [{ id: 1 }]; }, async get(id) { return { id, state: 'normal', tabs: [{ id: 7, url: 'https://page.test/', title: 'Before' }] }; }, async remove(id) { native.push('windows.remove:' + id); } },
    topSites: { async get() { native.push('topSites.get'); return [{ url: 'https://top.test/', title: 'Top site' }]; } },
    sessions: { async restore(id) { native.push('sessions.restore:' + id); return { tab: { id: 5 } }; } },
  };
  const connection = { epoch: 'epoch-1', leases: new Map(), disconnected: false,
    isActive() { return !this.disconnected; } };
  function lease(tabId, group = 'group-one') {
    const current = connection.leases.get(tabId);
    const value = { tabId, leaseId: 'lease-' + tabId + '-' + ((current?.fence ?? 0) + 1),
      fence: (current?.fence ?? 0) + 1, expiresAt: Date.now() + 600000, sessionGroup: { id: group } };
    connection.leases.set(tabId, value);
    return value;
  }
  lease(1);
  let commandId = 0;
  function command(operation, args = {}, tabId = 1) {
    const leased = TAB_FEATURE_OPERATIONS.has(operation);
    return { id: 'command-' + (++commandId), epoch: connection.epoch, operation, args: leased ? { tabId, ...args } : args,
      ...(leased ? { lease: { ...connection.leases.get(tabId) }, sessionGroup: connection.leases.get(tabId)?.sessionGroup } : {}) };
  }
  const host = { chrome,
    guard(command, conn, leased) {
      if (command.cancelled) throw Object.assign(new Error('cancelled'), { code: 'CANCELLED' });
      if (conn.disconnected || command.epoch !== conn.epoch) throw Object.assign(new Error('old epoch'), { code: 'STALE_EPOCH' });
      if (leased) {
        const current = conn.leases.get(command.args.tabId);
        if (!current || command.lease?.leaseId !== current.leaseId || command.lease.fence !== current.fence)
          throw Object.assign(new Error('lost lease'), { code: 'LEASE_LOST' });
      }
    },
    async cdp(command, conn, method, params = {}, options = {}) {
      host.guard(command, conn, true);
      calls.push({ method, params: structuredClone(params), options: { ...options }, tabId: command.args.tabId });
      const response = cdpHandler && await cdpHandler(method, params, options, command);
      if (response !== undefined) return response;
      if (method === 'Runtime.evaluate') return { result: { value: params.expression === 'location.href' ? 'https://page.test/' : { handled: false, editable: true, focused: true } } };
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelector') return { nodeId: 2 };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'input-object' } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: { count: params.arguments[0].value.length, names: params.arguments[0].value.map(file => file.name) } } };
      return {};
    },
  };
  const features = createBrowserFeatures(host);
  return { features, chrome, calls, native, persisted, connection, lease, command, downloadRows,
    run(operation, args, tabId) { return features.run(command(operation, args, tabId), connection); } };
}

test('events redact credentials and request bodies while preserving useful network and console context', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  await f.run('events.read');
  f.features.onEvent({ tabId: 1 }, 'Network.requestWillBeSent', {
    requestId: 'req-1', type: 'Fetch', request: { url: 'https://user:pass@api.test/x?token=hidden&q=ok',
      method: 'POST', headers: { Authorization: 'Bearer hidden' }, postData: 'private form data', hasPostData: true },
  });
  f.features.onEvent({ tabId: 1 }, 'Runtime.consoleAPICalled', {
    type: 'error', args: [{ value: { password: 'secret', useful: 12 } }, { value: 'token=abc Bearer xyz' }],
  });
  const result = await f.run('logs.read');
  assert.equal(result.events.length, 2);
  const output = JSON.stringify(result);
  assert.doesNotMatch(output, /hidden|private form data|user:pass|Bearer xyz|token=abc/);
  assert.match(output, /redacted/);
  assert.equal(result.events[0].data.request.method, 'POST');
  assert.equal(result.events[1].data.args[0].useful, 12);
});

test('event cursors paginate a bounded ring and report discarded records', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  await f.run('events.read');
  for (let i = 0; i < 300; i++) f.features.onEvent({ tabId: 1 }, 'Runtime.consoleAPICalled', { type: 'log', args: [{ value: i }] });
  const page = await f.run('logs.read', { limit: 3 });
  assert.equal(page.events.length, 3);
  assert.equal(page.events[0].data.args[0], 44);
  assert.equal(page.lostEvents, true);
  assert.equal(page.hasMore, true);
  const next = await f.run('logs.read', { cursor: page.cursor, limit: 3 });
  assert.equal(next.events[0].data.args[0], 47);
  assert.equal(next.lostEvents, false);
});

test('event filtering advances the cursor across nonmatching events without losing subsequent matches', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  await f.run('events.read');
  f.features.onEvent({ tabId: 1 }, 'Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'ordinary' }] });
  const empty = await f.run('logs.read', { levels: ['error'] });
  assert.equal(empty.events.length, 0);
  assert.ok(empty.cursor > 0);
  f.features.onEvent({ tabId: 1 }, 'Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'useful failure' }] });
  const match = await f.run('logs.read', { cursor: empty.cursor, levels: ['error'], contains: 'failure' });
  assert.equal(match.events.length, 1);
});

test('pending event reads wake on events, and cancellation is checked during a wait', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  const waiting = f.run('events.read', { waitMs: 2000, methods: ['Page.loadEventFired'] });
  setTimeout(() => f.features.onEvent({ tabId: 1 }, 'Page.loadEventFired', { timestamp: 5 }), 10);
  assert.equal((await waiting).events[0].method, 'Page.loadEventFired');
  const cmd = f.command('events.read', { cursor: 9999, waitMs: 1000 });
  const cancelled = f.features.run(cmd, f.connection);
  setTimeout(() => { cmd.cancelled = true; }, 10);
  await assert.rejects(cancelled, error => error.code === 'CANCELLED');
});

test('lease transfer discards old events and rejects old epoch/generation cursors', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  const first = await f.run('events.read');
  f.features.onEvent({ tabId: 1 }, 'Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'previous owner' }] });
  f.lease(1, 'new-owner');
  await assert.rejects(f.run('events.read', { generation: first.generation }), error => error.code === 'STALE_GENERATION');
  const next = await f.run('events.read');
  assert.equal(next.events.length, 0);
  await assert.rejects(f.run('events.read', { epoch: 'older-epoch' }), error => error.code === 'STALE_EPOCH');
});

test('virtual clipboard is shared only by trusted session group and never uses system clipboard', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  f.lease(2, 'group-one');
  f.lease(3, 'another-session');
  await f.run('clipboard.write', { text: 'shared text', items: [{ mimeType: 'text/html', data: '<b>shared</b>' }] });
  assert.equal((await f.run('clipboard.read', {}, 2)).items[0].data, 'shared text');
  assert.equal((await f.run('clipboard.read', {}, 3)).items.length, 0);
  const result = await f.run('clipboard.paste', { selector: '#editor' }, 2);
  assert.equal(result.systemClipboard, false);
  assert.equal(result.insertedTextFallback, true);
  assert.equal(f.calls.find(call => call.method === 'Input.insertText').params.text, 'shared text');
  assert.equal(f.calls.some(call => /Clipboard/i.test(call.method)), false);
  f.lease(1, 'different-session');
  assert.equal((await f.run('clipboard.read')).items.length, 0);
});

test('clipboard validates MIME, encoded size and duplicate representations', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  await assert.rejects(f.run('clipboard.write', { items: [{ mimeType: 'image/png', data: 'not base64', encoding: 'base64' }] }),
    error => error.code === 'INVALID_BASE64');
  await assert.rejects(f.run('clipboard.write', { text: 'one', items: [{ mimeType: 'text/plain', data: 'two' }] }),
    error => error.code === 'INVALID_ARGUMENT');
  await assert.rejects(f.run('clipboard.write', { text: '🙂'.repeat(600000) }),
    error => ['PAYLOAD_TOO_LARGE', 'INVALID_ARGUMENT'].includes(error.code));
  assert.equal(f.calls.length, 0);
});

test('page-handled rich paste is not inserted a second time', async t => {
  const f = fixture({ cdpHandler(method) {
    if (method === 'Runtime.evaluate') return { result: { value: { handled: true } } };
  } }); t.after(() => f.features.dispose());
  await f.run('clipboard.write', { items: [{ mimeType: 'text/html', data: '<b>hello</b>' }, { mimeType: 'text/plain', data: 'hello' }] });
  const pasted = await f.run('clipboard.paste');
  assert.equal(pasted.handledByPage, true);
  assert.equal(pasted.insertedTextFallback, false);
  assert.equal(f.calls.some(call => call.method === 'Input.insertText'), false);
});

test('file chooser arms without waiting; upload uses the observed child target and then disarms', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  const armed = await f.run('files.arm', { kind: 'upload', frameSessionId: 'child-1' });
  assert.equal(armed.armed, true);
  f.features.onEvent({ tabId: 1, sessionId: 'child-1' }, 'Page.fileChooserOpened',
    { backendNodeId: 55, frameId: 'frame-1', mode: 'selectSingle' });
  const status = await f.run('files.status', { generation: armed.generation });
  assert.equal(status.chooser.backendNodeId, 55);
  const uploaded = await f.run('files.upload', { generation: armed.generation, chooserId: status.chooser.chooserId, paths: ['/home/me/file.txt'] });
  assert.equal(uploaded.count, 1);
  const call = f.calls.find(item => item.method === 'DOM.setFileInputFiles');
  assert.deepEqual(call.params, { backendNodeId: 55, files: ['/home/me/file.txt'] });
  assert.equal(call.options.sessionId, 'child-1');
  assert.equal(f.calls.at(-1).method, 'Page.setInterceptFileChooserDialog');
  assert.equal(f.calls.at(-1).params.enabled, false);
});

test('rearming and navigation invalidate stale chooser generations before upload', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  const initial = await f.run('files.arm', { kind: 'upload' });
  await f.run('files.arm', { kind: 'upload' });
  await assert.rejects(f.run('files.upload', { generation: initial.generation, selector: '#file', paths: ['/tmp/file'] }),
    error => error.code === 'STALE_GENERATION');
  const beforeNavigation = await f.run('files.arm', { kind: 'upload' });
  f.features.onEvent({ tabId: 1 }, 'Page.frameNavigated', { frame: { id: 'main', url: 'https://new.test/', loaderId: 'new' } });
  await assert.rejects(f.run('files.status', { generation: beforeNavigation.generation }), error => error.code === 'STALE_GENERATION');
  assert.equal(f.calls.some(call => call.method === 'DOM.setFileInputFiles'), false);
});

test('inline upload passes bounded base64 as File payload and releases the remote object', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  const uploaded = await f.run('files.upload', { selector: 'input[type=file]', files: [{ name: 'hello.txt', mimeType: 'text/plain', data: 'aGVsbG8=' }] });
  assert.equal(uploaded.source, 'inline-base64');
  assert.equal(uploaded.count, 1);
  const call = f.calls.find(item => item.method === 'Runtime.callFunctionOn');
  assert.equal(call.params.arguments[0].value[0].name, 'hello.txt');
  assert.match(call.params.functionDeclaration, /new File/);
  assert.equal(f.calls.at(-1).method, 'Runtime.releaseObject');
  assert.equal(f.calls.some(item => item.method === 'DOM.setFileInputFiles'), false);
});

test('invalid upload paths/base64 are rejected before any browser side effect', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  await assert.rejects(f.run('files.upload', { selector: '#file', paths: ['relative/file.txt'] }), error => error.code === 'INVALID_PATH');
  await assert.rejects(f.run('files.upload', { selector: '#file', files: [{ name: '../secret', data: 'YQ==' }] }), error => error.code === 'INVALID_ARGUMENT');
  await assert.rejects(f.run('files.upload', { selector: '#file', files: [{ name: 'x', data: 'bad' }] }), error => error.code === 'INVALID_BASE64');
  assert.equal(f.calls.length, 0);
  assert.equal(f.native.length, 0);
});

test('downloads are scoped to their initiating lease and expose browser-host completion paths', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  f.lease(2, 'other');
  const started = await f.run('files.download', { url: 'https://files.test/report.txt', filename: 'report.txt' });
  const id = started.downloads[0].id;
  assert.equal(started.downloads[0].correlation, 'explicit-download-id');
  await assert.rejects(f.run('files.status', { downloadId: id }, 2), error => error.code === 'DOWNLOAD_NOT_OWNED');
  await assert.rejects(f.run('files.download', { action: 'cancel', downloadId: id }, 2), error => error.code === 'DOWNLOAD_NOT_OWNED');
  f.downloadRows.set(id, { ...f.downloadRows.get(id), state: 'complete', bytesReceived: 100 });
  f.chrome.downloads.onChanged.emit({ id, state: { current: 'complete' } });
  const completed = await f.run('files.status', { downloadId: id, kind: 'download', waitMs: 10 });
  assert.equal(completed.pending, false);
  assert.equal(completed.downloads[0].filename, '/Downloads/output.txt');
  assert.equal(f.native.includes('cancel:' + id), false);
});

test('unrelated Chrome downloads are not adopted by an armed tab', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  await f.run('files.arm', { kind: 'download' });
  f.chrome.downloads.onCreated.emit({ id: 999, url: 'https://unrelated.test/x', referrer: 'https://page.test/' });
  const status = await f.run('files.status');
  assert.equal(status.downloads.length, 0);
  assert.equal(f.native.includes('search:999'), false);
});

test('download observation requires a page event plus matching URL/referrer before assigning a Chrome ID', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  await f.run('files.arm', { kind: 'download' });
  f.features.onEvent({ tabId: 1 }, 'Page.downloadWillBegin', { guid: 'g-1', url: 'https://files.test/x', suggestedFilename: 'x.txt', frameId: 'main' });
  f.chrome.downloads.onCreated.emit({ id: 88, url: 'https://files.test/x', referrer: 'https://wrong.test/' });
  assert.equal((await f.run('files.status')).downloads[0].id, undefined);
  f.chrome.downloads.onCreated.emit({ id: 89, url: 'https://files.test/x', referrer: 'https://page.test/' });
  const result = await f.run('files.status');
  assert.equal(result.downloads[0].id, 89);
  assert.equal(result.downloads[0].correlation, 'page-event+url+referrer');
});

test('download rejects unsafe destination traversal and unsupported schemes', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  await assert.rejects(f.run('files.download', { url: 'file:///etc/passwd' }), error => error.code === 'INVALID_URL');
  await assert.rejects(f.run('files.download', { url: 'https://files.test/x', filename: '../outside' }), error => error.code === 'INVALID_PATH');
  assert.equal(f.native.length, 0);
});

test('dialogs reject stale IDs and route prompts to the observed child session', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  await f.run('dialogs.get');
  f.features.onEvent({ tabId: 1, sessionId: 'frame-session' }, 'Page.javascriptDialogOpening',
    { type: 'prompt', message: 'Enter name', url: 'https://page.test/' });
  const { dialog } = await f.run('dialogs.get');
  await assert.rejects(f.run('dialogs.handle', { dialogId: 'wrong', accept: true }), error => error.code === 'STALE_DIALOG');
  const handled = await f.run('dialogs.handle', { dialogId: dialog.dialogId, accept: true, promptText: 'Alice' });
  assert.equal(handled.handled, true);
  const call = f.calls.find(item => item.method === 'Page.handleJavaScriptDialog');
  assert.equal(call.options.sessionId, 'frame-session');
  assert.deepEqual(call.params, { accept: true, promptText: 'Alice' });
  assert.equal((await f.run('dialogs.get')).dialog, null);
});

test('profile mutation is durably audited before the native call and audit payload excludes entered secrets', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  await f.run('browser.history', { action: 'deleteUrl', url: 'https://secret.test/?password=abc' });
  assert.deepEqual(f.native, ['history.search', 'audit', 'history.deleteUrl', 'audit']);
  const result = await f.run('browser.audit');
  assert.deepEqual(result.entries.map(item => item.status), ['attempted', 'completed']);
  assert.doesNotMatch(JSON.stringify(result), /password=abc|abc/);
  assert.equal(result.entries[0].before.captured, true);
  assert.equal(result.entries[0].before.items[0].url, 'https://example.test/');
  assert.equal(result.durable, true);
});

test('audit write failure prevents a profile mutation', async t => {
  const f = fixture({ storageFailure: true }); t.after(() => f.features.dispose());
  await assert.rejects(f.run('browser.windows', { action: 'remove', windowId: 1 }), /disk quota/);
  assert.equal(f.native.some(item => item.startsWith('windows.remove')), false);
});

test('profile operations use an explicit action allowlist and explicit restore identity', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  await assert.rejects(f.run('browser.history', { action: 'tabs.remove', tabId: 1 }), error => error.code === 'INVALID_ACTION');
  await assert.rejects(f.run('browser.sessions', { action: 'restore' }), error => error.code === 'INVALID_ARGUMENT');
  assert.deepEqual(await f.run('browser.windows'), [{ id: 1 }]);
  assert.equal(f.native.length, 0);
  await f.run('browser.sessions', { action: 'restore', sessionId: 'closed-7' });
  assert.equal(f.native.includes('sessions.restore:closed-7'), true);
});

test('bookmark trees are bounded and absent optional Chrome APIs fail descriptively', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  const result = await f.run('browser.bookmarks', { limit: 3 });
  assert.equal(result.nodes[0].children.length, 2);
  assert.equal(result.truncated, true);
  await assert.rejects(f.run('browser.notifications'), error => error.code === 'CAPABILITY_UNAVAILABLE');
});

test('audit survives executor restart and continues monotonic cursors', async t => {
  const first = fixture(); t.after(() => first.features.dispose());
  await first.run('browser.windows', { action: 'remove', windowId: 1 });
  const stored = first.persisted['bezbrowser.featureAudit.v1'];
  const second = fixture({ storedAudit: stored }); t.after(() => second.features.dispose());
  await second.run('browser.windows', { action: 'remove', windowId: 2 });
  const result = await second.run('browser.audit');
  assert.deepEqual(result.entries.map(item => item.cursor), [1, 2, 3, 4]);
});

test('dispose removes native event handlers and invalidates subsequent operations', async () => {
  const f = fixture();
  assert.equal(f.chrome.downloads.onCreated.count, 1);
  f.features.dispose();
  assert.equal(f.chrome.downloads.onCreated.count, 0);
  assert.equal(f.chrome.downloads.onChanged.count, 0);
  await assert.rejects(f.run('events.read'), error => error.code === 'FEATURES_DISPOSED');
});

test('every public feature tool routes to an implemented operation and rejects arbitrary properties', () => {
  const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
  const definitions = featureToolDefinitions({
    tool: (name, description, inputSchema, readOnly) => ({ name, description, inputSchema, readOnly }),
    schema, tabSchema: (properties, required = []) => schema({ tabId: { type: 'integer' }, ...properties }, ['tabId', ...required]),
    browserProperty: { browserId: { type: 'string' } },
  });
  assert.equal(definitions.length, Object.keys(FEATURE_TOOL_OPERATIONS).length);
  for (const definition of definitions) {
    const operation = FEATURE_TOOL_OPERATIONS[definition.name];
    assert.ok(TAB_FEATURE_OPERATIONS.has(operation) || PROFILE_FEATURE_OPERATIONS.has(operation));
    assert.equal(definition.inputSchema.additionalProperties, false);
  }
  assert.equal(featureOperationMutates('browser.history', { action: 'search' }), false);
  assert.equal(featureOperationMutates('browser.history', { action: 'deleteAll' }), true);
  assert.equal(featureOperationMutates('files.upload'), true);
  assert.equal(featureOperationMutates('files.status'), false);
});



test('capture cleanup settles before a new lease can rearm a file chooser', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const cleanups = [];
  f.chrome.debugger = { async sendCommand(target, method, params) {
    cleanups.push({ target, method, params });
    await gate;
  } };
  await f.run('files.arm', { kind: 'upload' });
  f.features.forgetTab(1);
  f.lease(1, 'new-owner');
  const rearmed = f.run('files.arm', { kind: 'upload' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(cleanups.length, 1);
  assert.deepEqual(cleanups[0], { target: { tabId: 1 }, method: 'Page.setInterceptFileChooserDialog', params: { enabled: false } });
  assert.equal(f.calls.filter(call => call.method === 'Page.setInterceptFileChooserDialog' && call.params.enabled).length, 1);
  release();
  await rearmed;
  assert.equal(f.calls.filter(call => call.method === 'Page.setInterceptFileChooserDialog' && call.params.enabled).length, 2);
});

test('unhandled paste into a noneditable target never inserts into an unrelated focused input', async t => {
  const f = fixture({ cdpHandler(method) {
    if (method === 'Runtime.evaluate') return { result: { value: { handled: false, editable: false, focused: false } } };
  } }); t.after(() => f.features.dispose());
  await f.run('clipboard.write', { text: 'do not type elsewhere' });
  await assert.rejects(f.run('clipboard.paste', { selector: '#decorative-div' }), error => error.code === 'NOT_EDITABLE');
  assert.equal(f.calls.some(call => call.method === 'Input.insertText'), false);
});



test('top sites is a read-only sessions action backed by chrome.topSites.get', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  assert.deepEqual(await f.run('browser.sessions', { action: 'topSites' }), [{ url: 'https://top.test/', title: 'Top site' }]);
  assert.deepEqual(f.native, ['topSites.get']);
  assert.equal(featureOperationMutates('browser.sessions', { action: 'topSites' }), false);
  const schema = (properties = {}, required = []) => ({ type: 'object', properties, required });
  const definitions = featureToolDefinitions({ tool: (name, description, inputSchema) => ({ name, inputSchema }),
    schema, tabSchema: schema, browserProperty: {} });
  assert.ok(definitions.find(item => item.name === 'browser_sessions').inputSchema.properties.action.enum.includes('topSites'));
});

test('bookmark mutation audit captures sanitized original values before update', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  const original = { id: 'b-1', parentId: 'p-1', title: 'Original title', url: 'https://docs.test/item?token=private-value', index: 3 };
  f.chrome.bookmarks.get = async id => { assert.equal(id, 'b-1'); return [{ ...original }]; };
  f.chrome.bookmarks.update = async (id, changes) => {
    const attempt = f.persisted['bezbrowser.featureAudit.v1'].at(-1);
    assert.equal(attempt.before.target.title, 'Original title');
    assert.equal(attempt.before.target.parentId, 'p-1');
    assert.doesNotMatch(JSON.stringify(attempt), /private-value/);
    Object.assign(original, changes);
    return { ...original };
  };
  await f.run('browser.bookmarks', { action: 'update', id: 'b-1', title: 'Updated title' });
  assert.equal(original.title, 'Updated title');
  const audit = await f.run('browser.audit');
  assert.equal(audit.entries[0].before.target.title, 'Original title');
});

test('bulk history deletion audit is a bounded range sample with unknown total when truncated', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  f.chrome.history.search = async query => {
    assert.deepEqual(query, { text: '', startTime: 100, endTime: 200, maxResults: 33 });
    return Array.from({ length: 33 }, (_, i) => ({ id: String(i), url: 'https://history.test/' + i + '?token=private-value',
      title: 'Long title '.repeat(100), visitCount: i + 1 }));
  };
  let called = false;
  f.chrome.history.deleteRange = async range => {
    called = true;
    const before = f.persisted['bezbrowser.featureAudit.v1'].at(-1).before;
    assert.equal(before.truncated, true);
    assert.equal(before.totalMatchingUrls, null);
    assert.equal(before.resource.startTime, 100);
    assert.equal(before.resource.endTime, 200);
    assert.ok(before.items.length <= 32);
    assert.ok(Buffer.byteLength(JSON.stringify(before)) <= 16384);
    assert.doesNotMatch(JSON.stringify(before), /private-value/);
    assert.deepEqual(range, { startTime: 100, endTime: 200 });
  };
  await f.run('browser.history', { action: 'deleteRange', startTime: 100, endTime: 200 });
  assert.equal(called, true);
});

test('window close snapshot reports omitted tabs, and grouping records prior tab placement', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  f.chrome.windows.get = async id => ({ id, state: 'maximized', width: 1400, tabs: Array.from({ length: 50 }, (_, i) => ({
    id: i + 1, title: 'Tab ' + i, url: 'https://tabs.test/' + i, groupId: 7, index: i,
  })) });
  await f.run('browser.windows', { action: 'remove', windowId: 8 });
  let entries = (await f.run('browser.audit')).entries;
  const before = entries[0].before;
  assert.equal(before.target.state, 'maximized');
  assert.equal(before.totalTabs, 50);
  assert.equal(before.recordedItems, 32);
  assert.equal(before.truncated, true);
  f.chrome.tabs = {
    async get(id) { return { id, index: id - 1, groupId: 9, windowId: 3, url: 'https://tabs.test/' + id }; },
    async ungroup(ids) {
      const latest = f.persisted['bezbrowser.featureAudit.v1'].at(-1).before;
      assert.deepEqual(latest.items.map(item => item.groupId), [9, 9]);
      assert.deepEqual(ids, [1, 2]);
    },
  };
  await f.run('browser.groups', { action: 'ungroup', tabIds: [1, 2] });
  entries = (await f.run('browser.audit')).entries;
  assert.equal(entries[2].before.kind, 'groups');
  assert.equal(entries[2].before.totalAffectedTabs, 2);
});

test('failure to capture a required before-state rejects mutation and records rejection', async t => {
  const f = fixture(); t.after(() => f.features.dispose());
  let mutationCalls = 0;
  f.chrome.bookmarks.get = async () => { throw new Error('Bookmark read unavailable'); };
  f.chrome.bookmarks.remove = async () => { mutationCalls++; };
  await assert.rejects(f.run('browser.bookmarks', { action: 'remove', id: 'missing' }), /Bookmark read unavailable/);
  assert.equal(mutationCalls, 0);
  const audit = await f.run('browser.audit');
  assert.equal(audit.entries[0].status, 'rejected');
  assert.equal(audit.entries[0].before.captured, false);
});

