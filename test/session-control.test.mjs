import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutor } from '../extension/executor.js';
import { createChatStore, PAUSED_TABS_KEY } from '../extension/user-interface.js';
import { deferred, event, mockChrome } from './extension-fixtures.mjs';

// Exercise the actual executor host: its lease guards, per-tab runner, CDP
// wrapper, runtime listeners and revoke hooks, not an always-successful guard.
function fixture(t) {
  let clock = 1000, sequence = 0;
  const frame = { id: 'frame-1', loaderId: 'loader-1', url: 'https://example.test/login' };
  const navigation = { documentId: 'document-1', url: frame.url };
  const history = { currentIndex: 1, entries: [
    { id: 21, url: 'https://example.test/first' },
    { id: 22, url: frame.url },
    { id: 23, url: 'https://example.test/next' },
  ] };
  const emitted = [], submitted = [], listeners = new Set();
  let cdpHook;
  const mock = mockChrome({ sendCommand: async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn') submitted.push(structuredClone(params));
    const custom = await cdpHook?.(target, method, params);
    if (custom !== undefined) return custom;
    if (method === 'Page.getFrameTree') return { frameTree: { frame: structuredClone(frame) } };
    if (method === 'Page.createIsolatedWorld') {
      mock.chrome.debugger.onEvent.emit(target, 'Runtime.executionContextCreated', { context: {
        id: 71, uniqueId: 'context-unique-loader-1', name: params.worldName, auxData: { frameId: frame.id },
      } });
      return { executionContextId: 71 };
    }
    if (method === 'Runtime.callFunctionOn') return { result: { value: {
      usernameFilled: Boolean(params.arguments[0].value.username), passwordFilled: true,
      submitted: Boolean(params.arguments[0].value.submit),
    } } };
    if (method === 'Page.getNavigationHistory') return structuredClone(history);
    return {};
  } });
  const { chrome, storage, calls, tabRows } = mock;
  tabRows.get(1).url = frame.url;
  chrome.runtime.onMessage = { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) };
  chrome.storage.onChanged = event();
  const originalGet = chrome.storage.local.get;
  chrome.storage.local.get = async keys => structuredClone(await originalGet(keys));
  chrome.storage.local.set = async values => {
    const changes = {};
    for (const [key, value] of Object.entries(values)) changes[key] = {
      oldValue: structuredClone(storage[key]), newValue: structuredClone(value),
    };
    Object.assign(storage, structuredClone(values)); chrome.storage.onChanged.emit(changes, 'local');
  };
  chrome.tabs.get = async id => { if (!tabRows.has(id)) throw new Error('Missing tab'); return structuredClone(tabRows.get(id)); };
  chrome.webNavigation = { async getFrame(args) { assert.equal(args.frameId, 0); return structuredClone(navigation); } };
  chrome.windows = {
    async create(options) { calls.push({ api: 'windows.create', args: [options] }); return { id: 12 }; },
    async update(id, options) { calls.push({ api: 'windows.update', args: [id, options] }); },
  };
  chrome.action = {
    async setBadgeText(options) { calls.push({ api: 'action.setBadgeText', args: [options] }); },
    async setBadgeBackgroundColor(options) { calls.push({ api: 'action.setBadgeBackgroundColor', args: [options] }); },
  };
  const executor = createExecutor({ chrome, now: () => clock });
  t.after(() => executor.dispose());
  const connection = executor.createConnection('epoch-1', () => true, (name, data) => emitted.push({ name, data }));
  let lease = { tabId: 1, leaseId: 'lease-1', fence: 1, expiresAt: 900000 };
  executor.updateLease(connection, lease);
  const command = (operation, args = {}, overrides = {}) => ({
    type: 'command', id: `test-${++sequence}`, epoch: connection.epoch, operation,
    args: { tabId: 1, ...args }, lease, ...overrides,
  });
  const run = (operation, args, overrides) => executor.execute(command(operation, args, overrides), connection);
  const auth = (action, credentialId, extra = {}) => run('auth.manage', { action, credentialId, ...extra });
  const sender = id => ({ id: chrome.runtime.id, url: chrome.runtime.getURL(`auth.html#${id}`), frameId: 0 });
  const popup = (credentialId, action, fields = {}, from = sender(credentialId)) => new Promise(resolve => {
    for (const listener of listeners) listener({ type: 'bezbrowser.auth', credentialId, action, ...fields }, from, resolve);
  });
  const ready = async () => {
    const request = await auth('request');
    const submitted = await popup(request.credentialId, 'submit', { username: 'LOCAL_USER_SECRET', password: 'LOCAL_PASSWORD_SECRET' });
    assert.equal(submitted.ok, true);
    return request;
  };
  return { ...mock, executor, connection, frame, navigation, history, emitted, submitted, command, run, auth, popup, ready,
    sender, listeners, store: createChatStore(chrome),
    setClock: value => { clock = value; }, setHook: fn => { cdpHook = fn; },
    replaceLease: changes => { lease = { ...lease, ...changes }; executor.updateLease(connection, lease); return lease; },
  };
}
const secretText = /LOCAL_USER_SECRET|LOCAL_PASSWORD_SECRET/;


test('credential requests expose only redacted metadata and bind their popup URL to the request', async t => {
  const s = fixture(t), request = await s.auth('request');
  assert.equal(request.origin, 'https://example.test');
  assert.equal(request.status, 'waiting');
  assert.equal(request.inputUrl, s.chrome.runtime.getURL(`auth.html#${request.credentialId}`));
  assert.equal(s.calls.filter(call => call.api === 'windows.create').length, 1);
  assert.deepEqual(Object.keys((await s.popup(request.credentialId, 'info')).result).sort(),
    ['credentialId', 'expiresAt', 'label', 'origin', 'status', 'tabId']);
  for (const from of [
    { id: s.chrome.runtime.id, url: 'https://example.test/login' },
    { id: 'other-extension', url: request.inputUrl },
    { id: s.chrome.runtime.id, url: request.inputUrl.replace('auth.html', 'auth.html-other') },
    { id: s.chrome.runtime.id, url: s.chrome.runtime.getURL('sidepanel.html') },
    { id: s.chrome.runtime.id, url: s.chrome.runtime.getURL('auth.html#another-request') },
    { ...s.sender(request.credentialId), frameId: 2 },
  ]) {
    assert.equal((await s.popup(request.credentialId, 'submit', { password: 'LOCAL_PASSWORD_SECRET' }, from)).error.code, 'UNTRUSTED_SENDER');
  }
  assert.equal((await s.auth('status', request.credentialId)).status, 'waiting');
  assert.doesNotMatch(JSON.stringify(s.storage), secretText);
});

test('credential application uses a system-unique document context once and never returns or stores secrets', async t => {
  const s = fixture(t), request = await s.ready();
  const status = await s.auth('status', request.credentialId);
  const result = await s.auth('apply', request.credentialId, { submit: true });
  assert.equal(status.status, 'ready'); assert.equal(result.status, 'applied');
  assert.equal(result.passwordFilled, true); assert.equal(result.submitted, true);
  assert.equal(s.submitted.length, 1);
  const call = s.submitted[0];
  assert.equal(call.uniqueContextId, 'context-unique-loader-1');
  assert.equal(call.executionContextId, undefined);
  assert.equal(call.arguments[0].value.password, 'LOCAL_PASSWORD_SECRET');
  assert.doesNotMatch(call.functionDeclaration, secretText);
  assert.equal(s.calls.some(call => call.args[1] === 'Input.insertText'), false);
  const retainedArguments = s.calls.find(call => call.args[1] === 'Runtime.callFunctionOn').args[2].arguments[0].value;
  assert.equal(retainedArguments.password, ''); assert.equal(retainedArguments.username, '');
  assert.doesNotMatch(JSON.stringify([status, result, s.storage, s.emitted]), secretText);
  assert.equal((await s.popup(request.credentialId, 'submit', { password: 'SECOND_SECRET' })).error.code, 'INVALID_AUTH_ACTION');
  await assert.rejects(s.auth('apply', request.credentialId), { code: 'AUTH_NOT_READY' });
  assert.equal(s.submitted.length, 1);
});

test('same origin, frame id and loader must all still match before status or application', async t => {
  for (const changed of [
    { url: 'https://other.test/login' }, { id: 'different-main-frame' }, { loaderId: 'same-url-new-loader' },
  ]) await t.test(JSON.stringify(changed), async t => {
    const s = fixture(t), request = await s.ready();
    Object.assign(s.frame, changed);
    await assert.rejects(s.auth('status', request.credentialId), { code: 'AUTH_DOCUMENT_CHANGED' });
    assert.equal((await s.popup(request.credentialId, 'info')).error.code, 'AUTH_REQUEST_EXPIRED');
    await assert.rejects(s.auth('apply', request.credentialId), { code: 'AUTH_REQUEST_EXPIRED' });
    assert.equal(s.submitted.length, 0);
  });
});

test('navigation invalidates idle credentials; popup rejects an unchanged URL with a new documentId', async t => {
  const s = fixture(t), first = await s.ready();
  s.chrome.debugger.onEvent.emit({ tabId: 1, sessionId: 'oop-child' }, 'Page.frameNavigated', {
    frame: { id: 'ad-frame', loaderId: 'ad-loader', url: 'https://ad.test/' },
  });
  assert.equal((await s.auth('status', first.credentialId)).status, 'ready');
  s.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Page.frameNavigated', { frame: { ...s.frame, loaderId: 'new-loader' } });
  assert.equal((await s.popup(first.credentialId, 'info')).error.code, 'AUTH_REQUEST_EXPIRED');
  const next = await s.auth('request');
  s.navigation.documentId = 'different-document-at-same-url';
  assert.equal((await s.popup(next.credentialId, 'submit', { password: 'LOCAL_PASSWORD_SECRET' })).error.code, 'AUTH_DOCUMENT_CHANGED');
  await assert.rejects(s.auth('apply', next.credentialId), { code: 'AUTH_REQUEST_EXPIRED' });
  assert.equal(s.submitted.length, 0);
});

test('a lease handoff, same-fence revocation, expired lease or new epoch cannot reuse a credential', async t => {
  for (const action of ['handoff', 'revoke', 'expiry', 'epoch']) await t.test(action, async t => {
    const s = fixture(t), request = await s.ready();
    if (action === 'handoff') s.replaceLease({ leaseId: 'another-owner', fence: 2 });
    if (action === 'revoke') s.replaceLease({ expiresAt: 0 });
    if (action === 'expiry') s.setClock(900001);
    if (action === 'epoch') s.executor.createConnection('new-epoch', () => true);
    assert.equal((await s.popup(request.credentialId, 'info')).error.code, 'AUTH_REQUEST_EXPIRED');
    await assert.rejects(s.auth('apply', request.credentialId));
    assert.equal(s.submitted.length, 0);
  });
});

test('request expiry and explicit cancellation destroy readiness without another submission', async t => {
  const s = fixture(t), request = await s.ready();
  assert.equal((await s.auth('cancel', request.credentialId)).status, 'cancelled');
  await assert.rejects(s.auth('apply', request.credentialId), { code: 'AUTH_NOT_READY' });
  assert.equal((await s.popup(request.credentialId, 'submit', { password: 'LOCAL_PASSWORD_SECRET' })).error.code, 'INVALID_AUTH_ACTION');
  const next = await s.ready(); s.setClock(next.expiresAt);
  assert.equal((await s.popup(next.credentialId, 'info')).error.code, 'AUTH_REQUEST_EXPIRED');
  assert.equal(s.submitted.length, 0);
});

test('a different valid tab lease cannot read or apply an existing credential request', async t => {
  const s = fixture(t), request = await s.ready();
  s.tabRows.set(2, { id: 2, windowId: 1, url: 'https://example.test/other' });
  const secondLease = { tabId: 2, leaseId: 'another-tab', fence: 1, expiresAt: 900000 };
  s.executor.updateLease(s.connection, secondLease);
  for (const action of ['status', 'apply']) await assert.rejects(s.run('auth.manage', {
    tabId: 2, action, credentialId: request.credentialId,
  }, { lease: secondLease }), { code: 'AUTH_REQUEST_EXPIRED' });
  assert.equal((await s.auth('status', request.credentialId)).status, 'ready');
  assert.equal(s.submitted.length, 0);
});

test('cancellation while creating the isolated world prevents the secret-bearing call', async t => {
  const s = fixture(t), request = await s.ready(), entered = deferred(), release = deferred();
  s.setHook(async (_target, method) => {
    if (method === 'Page.createIsolatedWorld') { entered.resolve(); await release.promise; }
  });
  const applying = s.auth('apply', request.credentialId);
  const rejected = assert.rejects(applying, { code: 'AUTH_REQUEST_EXPIRED' });
  await entered.promise;
  assert.equal((await s.popup(request.credentialId, 'cancel')).result.status, 'cancelled');
  release.resolve(); await rejected;
  assert.equal(s.submitted.length, 0);
});

test('pause blocks credential application while allowing redacted status and user cancellation', async t => {
  const s = fixture(t), request = await s.ready();
  await s.store.setPaused(s.tabRows.get(1), true);
  assert.equal((await s.auth('status', request.credentialId)).status, 'ready');
  await assert.rejects(s.auth('apply', request.credentialId), { code: 'USER_PAUSED' });
  assert.equal(s.submitted.length, 0);
  assert.equal((await s.popup(request.credentialId, 'cancel')).result.status, 'cancelled');
});

test('document changes during isolated-world setup prevent secret delivery', async t => {
  const s = fixture(t), request = await s.ready();
  s.setHook(async (_target, method) => { if (method === 'Page.createIsolatedWorld') s.frame.loaderId = 'replaced-loader'; });
  await assert.rejects(s.auth('apply', request.credentialId), { code: 'AUTH_DOCUMENT_CHANGED' });
  assert.equal(s.submitted.length, 0);
});

test('a failed native application is one-shot and its exception cannot leak credentials', async t => {
  const s = fixture(t), request = await s.ready();
  s.setHook(async (_target, method) => method === 'Runtime.callFunctionOn' ? {
    exceptionDetails: { text: 'LOCAL_PASSWORD_SECRET', exception: { description: 'LOCAL_USER_SECRET' } },
  } : undefined);
  await assert.rejects(s.auth('apply', request.credentialId), error => {
    assert.equal(error.code, 'AUTH_APPLY_FAILED'); assert.doesNotMatch(JSON.stringify(error), secretText); return true;
  });
  assert.equal((await s.auth('status', request.credentialId)).status, 'failed');
  await assert.rejects(s.auth('apply', request.credentialId), { code: 'AUTH_NOT_READY' });
  assert.equal(s.submitted.length, 1);
  assert.equal(s.calls.find(call => call.args[1] === 'Runtime.callFunctionOn').args[2].arguments[0].value.password, '');
});

test('credentials are refused on remote cleartext URLs, embedded URL credentials and private tabs', async t => {
  const s = fixture(t);
  for (const url of ['http://example.test/login', 'https://name:password@example.test/login', 'file:///tmp/login.html']) {
    s.frame.url = url; s.navigation.url = url; s.tabRows.get(1).url = url;
    await assert.rejects(s.auth('request'), { code: 'AUTH_ORIGIN' });
  }
  s.frame.url = 'https://example.test/login'; s.navigation.url = s.frame.url; s.tabRows.get(1).url = s.frame.url;
  s.tabRows.get(1).incognito = true;
  await assert.rejects(s.auth('request'), { code: 'AUTH_ORIGIN' });
  assert.equal(s.calls.filter(call => call.api === 'windows.create').length, 0);
});

test('takeover and user pause use the same mutex without losing either tab or weakening a user pause', async t => {
  const s = fixture(t), tab2 = { id: 2, windowId: 4, title: 'Two', url: 'https://example.test/two', incognito: false };
  s.tabRows.set(2, tab2);
  await Promise.all([s.run('session.takeover'), s.store.setPaused(tab2, true, 'user')]);
  assert.equal(s.storage[PAUSED_TABS_KEY][1].reason, 'handoff');
  assert.equal(s.storage[PAUSED_TABS_KEY][2].reason, 'user');
  assert.equal(s.storage['bezbrowser.marks.v1'][1].status, 'handoff');
  assert.equal(s.calls.some(call => call.api === 'tabs.update' && call.args[0] === 1 && call.args[1].active), true);
  await s.store.setPaused(s.tabRows.get(1), true, 'user');
  await s.run('session.takeover');
  assert.equal(s.storage[PAUSED_TABS_KEY][1].reason, 'user');
  await assert.rejects(s.run('session.resume'), { code: 'USER_PAUSED' });
  await s.store.setPaused(s.tabRows.get(1), false);
  assert.equal((await s.run('session.resume')).status, 'user');
  assert.equal(s.storage[PAUSED_TABS_KEY][1], undefined);
  assert.equal(s.storage[PAUSED_TABS_KEY][2].reason, 'user');
});

test('concurrent marks preserve other tabs and history navigation dispatches only a real adjacent entry', async t => {
  const s = fixture(t);
  s.tabRows.set(2, { id: 2, windowId: 1, url: 'https://example.test/two' });
  const lease2 = { tabId: 2, leaseId: 'lease-2', fence: 1, expiresAt: 900000 };
  s.executor.updateLease(s.connection, lease2);
  await Promise.all([
    s.run('session.mark', { status: 'deliverable' }),
    s.run('session.mark', { tabId: 2, status: 'temporary' }, { lease: lease2 }),
  ]);
  assert.equal(s.storage['bezbrowser.marks.v1'][1].status, 'deliverable');
  assert.equal(s.storage['bezbrowser.marks.v1'][2].status, 'temporary');
  assert.equal((await s.run('navigation.go', { action: 'back' })).url, s.history.entries[0].url);
  assert.equal((await s.run('navigation.go', { action: 'forward' })).url, s.history.entries[2].url);
  s.history.currentIndex = 0;
  assert.deepEqual(await s.run('navigation.go', { action: 'back' }), { navigated: false, reason: 'end_of_history' });
  await s.run('navigation.go', { action: 'reload', ignoreCache: true });
  assert.deepEqual(s.calls.filter(call => call.args[1] === 'Page.navigateToHistoryEntry').map(call => call.args[2].entryId), [21, 23]);
  assert.deepEqual(s.calls.find(call => call.args[1] === 'Page.reload').args[2], { ignoreCache: true });
});

test('a takeover queued behind UI storage work rechecks its lease before writing pause state', async t => {
  const s = fixture(t), entered = deferred(), release = deferred(), queued = deferred();
  const blocked = s.store.atomic(async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const originalPause = s.store.setPaused;
  s.store.setPaused = (...args) => { const result = originalPause(...args); queued.resolve(); return result; };
  const handoff = s.run('session.takeover');
  const rejected = assert.rejects(handoff, { code: 'LEASE_EXPIRED' });
  await queued.promise; s.replaceLease({ expiresAt: 0 }); release.resolve();
  await blocked; await rejected;
  assert.equal(s.storage[PAUSED_TABS_KEY]?.[1], undefined);
  assert.equal(s.calls.some(call => call.api === 'tabs.update'), false);
});

test('history navigation checks its destination under an operation-specific origin deny',async t=>{
  const s=fixture(t);s.history.entries[0].url='https://restricted.test/history';
  await s.run('policy.manage',{action:'set',policy:{rules:[{origin:'https://restricted.test',decision:'deny',operations:['navigation.*']}]}});
  await assert.rejects(s.run('navigation.go',{action:'back'}),{code:'POLICY_DENIED'});
  assert.equal(s.calls.some(call=>call.args[1]==='Page.navigateToHistoryEntry'),false);
  assert.equal((await s.run('navigation.go',{action:'forward'})).navigated,true);
});
