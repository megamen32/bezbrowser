import test from 'node:test';
import packageInfo from '../package.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { createExecutor } from '../extension/executor.js';
import { deferred, mockChrome, until } from './extension-fixtures.mjs';

test('tab list falls back to ordinary metadata if epoch storage fails', async t => {
  const mock = mockChrome();
  const executor = createExecutor({ chrome: mock.chrome, routeEpochs: { async snapshot() { throw Error('storage failed'); } } });
  t.after(() => executor.dispose());
  const connection = executor.createConnection('epoch', () => true);
  const tabs = await executor.execute({ id: 'list', epoch: 'epoch', operation: 'tabs.list', args: {} }, connection);
  assert.ok(Array.isArray(tabs));
  assert.ok(tabs.every(tab => !('tabEpoch' in tab)));
});

test('dialog control can resolve an accepted blocked CDP call without resetting its input',async t=>{
  const accepted=deferred();let s;
  s=setup({sendCommand:async(_target,method,params)=>{
    if(method==='Runtime.evaluate'&&params.expression==='prompt("Name")'){
      s.chrome.debugger.onEvent.emit({tabId:1},'Page.javascriptDialogOpening',{type:'prompt',message:'Name',url:'https://example.test/'});
      return accepted.promise;
    }
    if(method==='Page.handleJavaScriptDialog'){accepted.resolve({result:{value:params.promptText}});return {};}
    return {};
  }});t.after(()=>s.executor.dispose());
  const action=s.executor.execute(s.command('evaluate',{expression:'prompt("Name")'}),s.connection);
  await until(()=>s.calls.some(x=>x.args[2]?.expression==='prompt("Name")'));
  const next=s.executor.execute(s.command('navigate',{url:'https://next.test/'}),s.connection);
  const observed=await s.executor.execute(s.command('dialogs.get'),s.connection);
  assert.equal(observed.dialog.type,'prompt');
  await s.executor.execute(s.command('dialogs.handle',{dialogId:observed.dialog.dialogId,accept:true,promptText:'Ada'}),s.connection);
  assert.equal((await action).result.value,'Ada');await next;
  const methods=s.calls.filter(x=>x.api==='debugger.sendCommand').map(x=>x.args[1]);
  assert.ok(methods.indexOf('Page.handleJavaScriptDialog')<methods.indexOf('Page.navigate'));
  assert.equal(s.calls.filter(x=>x.api==='debugger.detach').length,0);
});

test('screenshot clip is validated and forwarded before any image is accepted',async t=>{
  const s=setup({sendCommand:async(_target,method)=>method==='Page.captureScreenshot'?{data:'aW1hZ2U='}:{}});t.after(()=>s.executor.dispose());
  await assert.rejects(s.executor.execute(s.command('screenshot',{clip:{x:0,y:0,width:-1,height:10}}),s.connection),{code:'INVALID_CLIP'});
  assert.equal(s.calls.some(x=>x.args[1]==='Page.captureScreenshot'),false);
  const clip={x:20,y:30,width:200,height:100,scale:0.5};
  await s.executor.execute(s.command('screenshot',{clip}),s.connection);
  const sent=s.calls.find(x=>x.args[1]==='Page.captureScreenshot').args[2];
  assert.deepEqual(sent.clip,clip);assert.equal(sent.captureBeyondViewport,true);
});

test('concurrent first dialog observation and page command share debugger initialization',async t=>{
  const ready=deferred(),s=setup();t.after(()=>s.executor.dispose());
  const attach=s.chrome.debugger.attach;s.chrome.debugger.attach=async(...args)=>{await attach(...args);await ready.promise;};
  const dialog=s.executor.execute(s.command('dialogs.get'),s.connection);
  const evaluate=s.executor.execute(s.command('evaluate',{expression:'1'}),s.connection);
  await until(()=>s.calls.some(x=>x.api==='debugger.attach'));ready.resolve();
  await Promise.all([dialog,evaluate]);
  assert.equal(s.calls.filter(x=>x.api==='debugger.attach').length,1);
  assert.equal(s.calls.filter(x=>x.args[1]==='Emulation.setFocusEmulationEnabled').length,1);
});

function setup(options = {}) {
  const mock = mockChrome(options);
  const executor = createExecutor({ chrome: mock.chrome, now: options.now ?? (() => 1000) });
  const connection = executor.createConnection('epoch-1', () => true);
  const lease = { tabId: 1, leaseId: 'lease-1', fence: 1, expiresAt: 10000 };
  executor.updateLease(connection, lease);
  let sequence = 0;
  const command = (operation, args = {}, overrides = {}) => ({ type: 'command', id: `c-${++sequence}`,
    epoch: connection.epoch, operation, args: { tabId: 1, ...args }, lease, ...overrides });
  return { ...mock, executor, connection, lease, command };
}

test('CDP fallback installs only after a leased tab is already attached and forwards binding events', async t => {
  let identifier = 0;
  const s = setup({ sendCommand: async (_target, method) => method === 'Page.addScriptToEvaluateOnNewDocument'
    ? { identifier: `script-${++identifier}` } : method === 'Runtime.evaluate' ? { result: { value: 2 } } : {} });
  t.after(() => s.executor.dispose());
  const events = [];
  s.connection.emit = (name, data) => events.push({ name, data });
  await s.executor.syncScripts([{ name: 'watch', code: 'bezbrowser.emit("ready", 1)', matches: ['<all_urls>'], excludeMatches: [] }]);
  assert.equal(s.calls.some(call => call.args[1] === 'Page.addScriptToEvaluateOnNewDocument'), false);
  await s.executor.execute(s.command('evaluate', { expression: '1+1' }), s.connection);
  assert.equal(s.calls.filter(call => call.args[1] === 'Page.addScriptToEvaluateOnNewDocument').length, 1);
  s.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Runtime.executionContextCreated',
    { context: { id: 3, auxData: { frameId: 'frame-1' } } });
  s.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Runtime.bindingCalled', { name: '__bezbrowserEmit:watch',
    payload: JSON.stringify({ script: 'forged', name: 'ready', data: 1, url: 'https://example.test/', ts: 2 }), executionContextId: 3 });
  assert.deepEqual(events.find(item => item.name === 'script').data, {
    script: 'watch', name: 'ready', data: 1, url: 'https://example.test/', ts: 2, tabId: 1, frameId: 'frame-1' });
  const count = events.filter(item => item.name === 'script').length;
  s.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Runtime.bindingCalled', { name: '__bezbrowserEmit:removed',
    payload: JSON.stringify({ name: 'ready' }) });
  s.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Runtime.bindingCalled', { name: '__bezbrowserEmit',
    payload: JSON.stringify({ script: 'watch', name: 'ready' }) });
  assert.equal(events.filter(item => item.name === 'script').length, count);
});

test('run-once emit uses its temporary registered identity and rejects unregistered bindings', async t => {
  const events = []; let s;
  s = setup({ sendCommand: async (_target, method, params) => {
    if (method === 'Runtime.evaluate') s.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Runtime.bindingCalled', {
      name: '__bezbrowserEmit:run:c-1', payload: JSON.stringify({ name: 'ready', data: 1, url: 'https://example.test/', ts: 2 }) });
    return { result: { value: 1 } };
  } });
  t.after(() => s.executor.dispose());
  s.connection.emit = (name, data) => events.push({ name, data });
  await s.executor.execute(s.command('script.run', { code: 'bezbrowser.emit("ready", 1)', script: 'example' }), s.connection);
  assert.deepEqual(events.find(item => item.name === 'script').data, {
    script: 'example', name: 'ready', data: 1, url: 'https://example.test/', ts: 2, tabId: 1 });
  const count = events.filter(item => item.name === 'script').length;
  s.chrome.debugger.onEvent.emit({ tabId: 1 }, 'Runtime.bindingCalled', {
    name: '__bezbrowserEmit:run:missing', payload: JSON.stringify({ name: 'forged' }) });
  assert.equal(events.filter(item => item.name === 'script').length, count);
  assert.deepEqual(s.calls.filter(call => ['Runtime.addBinding', 'Runtime.removeBinding'].includes(call.args[1]))
    .map(call => [call.args[1], call.args[2].name]), [
      ['Runtime.addBinding', '__bezbrowserEmit:run:c-1'], ['Runtime.removeBinding', '__bezbrowserEmit:run:c-1']]);
});

test('timed-out run-once removes its binding before debugger recovery', async t => {
  const never = deferred();
  const started = Date.now();
  const s = setup({ now: () => 1000 + Date.now() - started, sendCommand: async (_target, method) =>
    method === 'Runtime.evaluate' ? never.promise : {} });
  t.after(() => s.executor.dispose());
  const run = s.executor.execute(s.command('script.run', { code: 'await new Promise(()=>{})', script: 'stuck' },
    { deadline: 1030 }), s.connection);
  await assert.rejects(run, { code: 'OUTCOME_UNKNOWN' });
  await until(() => s.calls.some(call => call.args[1] === 'Runtime.removeBinding'));
  const remove = s.calls.findIndex(call => call.args[1] === 'Runtime.removeBinding');
  const detach = s.calls.findIndex(call => call.api === 'debugger.detach');
  assert.ok(remove >= 0 && detach > remove);
});

test('timed-out run-once removes its binding while addBinding is pending', async t => {
  const never = deferred();
  const started = Date.now();
  const s = setup({ now: () => 1000 + Date.now() - started, sendCommand: async (_target, method) =>
    method === 'Runtime.addBinding' ? never.promise : {} });
  t.after(() => s.executor.dispose());
  const run = s.executor.execute(s.command('script.run', { code: '1', script: 'stuck' },
    { deadline: 1030 }), s.connection);
  await assert.rejects(run, { code: 'OUTCOME_UNKNOWN' });
  await until(() => s.calls.some(call => call.args[1] === 'Runtime.removeBinding'));
  assert.ok(s.calls.findIndex(call => call.args[1] === 'Runtime.removeBinding') >
    s.calls.findIndex(call => call.args[1] === 'Runtime.addBinding'));
});

test('CDP fallback scopes scripts, handles wildcard ports, and is removed with the lease', async t => {
  let identifier = 0;
  const s = setup({ sendCommand: async (_target, method) => method === 'Page.addScriptToEvaluateOnNewDocument'
    ? { identifier: `script-${++identifier}` } : {} });
  t.after(() => s.executor.dispose());
  await s.executor.syncScripts([{ name: 'watch', code: 'setTimeout(()=>bezbrowser.emit("ready",1))',
    matches: ['http://localhost:*/*'], excludeMatches: [], allFrames: false }]);
  await s.executor.execute(s.command('evaluate', { expression: '1' }), s.connection);
  const source = s.calls.find(call => call.args[1] === 'Page.addScriptToEvaluateOnNewDocument').args[2].source;
  assert.match(source, /window===window\.top/);
  assert.match(source, /const bezbrowser=/);
  assert.doesNotMatch(source, /globalThis\.bezbrowser=/);
  assert.match(source, /localhost/);
  assert.match(source, /\\d\+/);
  s.executor.updateLease(s.connection, { ...s.lease, fence: 2, expiresAt: 0 });
  await until(() => s.calls.some(call => call.args[1] === 'Page.removeScriptToEvaluateOnNewDocument'));
});

test('handoff interrupts remaining click steps and waits for the old accepted CDP call', async t => {
  const evaluation = deferred();
  const s = setup({ sendCommand: async (_target, method) => method === 'Runtime.evaluate' ? evaluation.promise : {} });
  t.after(() => s.executor.dispose());
  const old = s.executor.execute(s.command('click', { selector: '#submit' }), s.connection);
  const oldRejected = assert.rejects(old, { code: 'LEASE_LOST' });
  await until(() => s.calls.some(call => call.args[1] === 'Runtime.evaluate'));
  const nextLease = { ...s.lease, leaseId: 'lease-2', fence: 2 };
  s.executor.updateLease(s.connection, nextLease);
  const next = s.executor.execute(s.command('navigate', { url: 'https://next.test/' }, { lease: nextLease }), s.connection);
  assert.equal(s.calls.some(call => call.args[1] === 'Page.navigate'), false);
  evaluation.resolve({ result: { value: { x: 15, y: 30 } } });
  await oldRejected;
  await next;
  assert.equal(s.calls.some(call => call.args[1]?.startsWith?.('Input.')), false);
  assert.equal(s.calls.filter(call => call.args[1] === 'Page.navigate').length, 1);
});

test('two tabs run independently while a second command on one tab waits', async t => {
  const first = deferred(); const second = deferred();
  const s = setup({ sendCommand: async (target, method) => method === 'Runtime.evaluate'
    ? (target.tabId === 1 ? first.promise : second.promise) : {} });
  t.after(() => s.executor.dispose());
  const lease2 = { ...s.lease, tabId: 2, leaseId: 'tab-2' };
  s.executor.updateLease(s.connection, lease2);
  const a = s.executor.execute(s.command('evaluate', { expression: '1' }), s.connection);
  const b = s.executor.execute(s.command('evaluate', { tabId: 2, expression: '2' }, { lease: lease2 }), s.connection);
  const later = s.executor.execute(s.command('navigate', { url: 'https://later.test/' }), s.connection);
  await until(() => s.calls.filter(call => call.args[1] === 'Runtime.evaluate').length === 2);
  assert.equal(s.calls.some(call => call.args[1] === 'Page.navigate'), false);
  for (const id of [1, 2]) {
    const calls = s.calls.filter(call => call.args[0]?.tabId === id);
    const focus = calls.findIndex(call => call.args[1] === 'Emulation.setFocusEmulationEnabled');
    assert.ok(focus > calls.findIndex(call => call.api === 'debugger.attach'));
    assert.ok(focus < calls.findIndex(call => call.args[1] === 'Runtime.evaluate'));
    assert.deepEqual(calls[focus].args[2], { enabled: true });
  }
  assert.equal(s.calls.some(call => call.api === 'tabs.update' || call.args[1] === 'Page.bringToFront'), false);
  second.resolve({ result: { value: 2 } }); await b;
  first.resolve({ result: { value: 1 } }); await a; await later;
});

test('handoff during focus initialization stops old input and preserves the per-tab queue', async t => {
  const initializing = deferred();
  const s = setup({ sendCommand: async (_target, method) =>
    method === 'Emulation.setFocusEmulationEnabled' ? initializing.promise : {} });
  t.after(() => s.executor.dispose());
  const old = s.executor.execute(s.command('type', { text: 'old' }), s.connection);
  const rejected = assert.rejects(old, { code: 'LEASE_LOST' });
  await until(() => s.calls.some(call => call.args[1] === 'Emulation.setFocusEmulationEnabled'));
  const nextLease = { ...s.lease, leaseId: 'next-owner', fence: 2 };
  s.executor.updateLease(s.connection, nextLease);
  const next = s.executor.execute(s.command('navigate', { url: 'https://new-owner.test/' }, { lease: nextLease }), s.connection);
  assert.equal(s.calls.some(call => call.args[1] === 'Page.navigate'), false);
  initializing.resolve({});
  await rejected; await next;
  assert.equal(s.calls.some(call => call.args[1] === 'Input.insertText'), false);
  assert.equal(s.calls.filter(call => call.args[1] === 'Emulation.setFocusEmulationEnabled').length, 1);
  assert.equal(s.calls.filter(call => call.args[1] === 'Page.navigate').length, 1);
});

test('lease loss during attach defers target focus initialization to the new owner', async t => {
  const attaching = deferred();
  const s = setup(); t.after(() => s.executor.dispose());
  const original = s.chrome.debugger.attach;
  s.chrome.debugger.attach = async (...args) => { await original(...args); await attaching.promise; };
  const old = s.executor.execute(s.command('type', { text: 'old' }), s.connection);
  const rejected = assert.rejects(old, { code: 'LEASE_LOST' });
  await until(() => s.calls.some(call => call.api === 'debugger.attach'));
  const nextLease = { ...s.lease, leaseId: 'next-owner', fence: 2 };
  s.executor.updateLease(s.connection, nextLease);
  attaching.resolve({}); await rejected;
  assert.equal(s.calls.some(call => call.args[1] === 'Emulation.setFocusEmulationEnabled'), false);
  await s.executor.execute(s.command('type', { text: 'new' }, { lease: nextLease }), s.connection);
  assert.equal(s.calls.filter(call => call.api === 'debugger.attach').length, 1);
  assert.deepEqual(s.calls.filter(call => call.args[1] === 'Input.insertText').map(call => call.args[2]), [{ text: 'new' }]);
  assert.equal(s.calls.filter(call => call.args[1] === 'Emulation.setFocusEmulationEnabled').length, 1);
});

test('new connection epoch prevents old in-flight multi-step mutation from continuing', async t => {
  const pending = deferred();
  const s = setup({ sendCommand: async (_target, method) => method === 'Runtime.evaluate' ? pending.promise : {} });
  t.after(() => s.executor.dispose());
  const old = s.executor.execute(s.command('type', { selector: '#input', text: 'old' }), s.connection);
  const rejected = assert.rejects(old, error => error.code === 'OUTCOME_UNKNOWN' && error.details.reason === 'STALE_EPOCH');
  await until(() => s.calls.some(call => call.args[1] === 'Runtime.evaluate'));
  s.executor.createConnection('epoch-2', () => true);
  pending.resolve({ result: { value: true } });
  await rejected;
  assert.equal(s.calls.some(call => call.args[1] === 'Input.insertText'), false);
});

test('revoked same-fence lease cannot be resurrected; renewal extends current authority', async t => {
  let clock = 1000;
  const s = setup({ now: () => clock }); t.after(() => s.executor.dispose());
  s.executor.updateLease(s.connection, { ...s.lease, expiresAt: 0 });
  assert.equal(s.executor.updateLease(s.connection, s.lease), false);
  await assert.rejects(s.executor.execute(s.command('navigate', { url: 'https://x.test' }), s.connection), { code: 'LEASE_EXPIRED' });
  const renewed = { ...s.lease, fence: 2, expiresAt: 30000 };
  s.executor.updateLease(s.connection, renewed);
  clock = 12000;
  await s.executor.execute(s.command('navigate', { url: 'https://x.test' }, { lease: { ...renewed, expiresAt: 10000 } }), s.connection);
});

test('expiry and cancellation are checked after the queue before another mutation', async t => {
  const pending = deferred(); let clock = 1000;
  const s = setup({ now: () => clock, sendCommand: async (_target, method) => method === 'Runtime.evaluate' ? pending.promise : {} });
  t.after(() => s.executor.dispose());
  const active = s.executor.execute(s.command('evaluate', { expression: 'work()' }), s.connection);
  const activeRejected = assert.rejects(active, { code: 'LEASE_EXPIRED' });
  await until(() => s.calls.some(call => call.args[1] === 'Runtime.evaluate'));
  const cancelled = s.command('tabs.close');
  const queued = s.executor.execute(cancelled, s.connection);
  const rejected = assert.rejects(queued, { code: 'CANCELLED' });
  s.executor.cancel(s.connection, cancelled.id);
  clock = 11000;
  pending.resolve({ result: { value: true } }); await activeRejected; await rejected;
  assert.equal(s.calls.some(call => call.api === 'tabs.remove'), false);
  await assert.rejects(s.executor.execute(s.command('tabs.update', { update: { pinned: true } }), s.connection), { code: 'LEASE_EXPIRED' });
});

test('raw CDP child sessions, extension uninstall and all tab operations have no custom human gate', async t => {
  const s = setup(); t.after(() => s.executor.dispose());
  await s.executor.execute(s.command('cdp', { method: 'Target.createTarget', params: { url: 'about:blank' }, sessionId: 'child-1' }), s.connection);
  assert.deepEqual(s.calls.find(call => call.args[1] === 'Target.createTarget').args[0], { tabId: 1, sessionId: 'child-1' });
  await s.executor.execute(s.command('extensions.uninstall', { extensionId: 'example-extension' }), s.connection);
  assert.equal(s.calls.some(call => call.api === 'management.uninstall'), true);
  await s.executor.execute(s.command('tabs.close'), s.connection);
  assert.equal(s.calls.some(call => call.api === 'tabs.remove'), true);
});

test('keypress cancellation detaches pending native input without continuing old steps', async t => {
  const keyDown = deferred();
  const s = setup({ sendCommand: async (_target, method, params) =>
    method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' ? keyDown.promise : {} });
  t.after(() => s.executor.dispose());
  const command = s.command('key', { key: 'Control+A' });
  const pending = s.executor.execute(command, s.connection);
  const rejected = assert.rejects(pending, error => error.code === 'OUTCOME_UNKNOWN' && error.details.reason === 'CANCELLED');
  await until(() => s.calls.some(call => call.args[2]?.type === 'keyDown'));
  s.executor.cancel(s.connection, command.id);
  keyDown.resolve({}); await rejected;
  const events = s.calls.filter(call => call.args[1] === 'Input.dispatchKeyEvent').map(call => call.args[2]);
  assert.deepEqual(events.map(value => value.type), ['keyDown']);
  assert.equal(s.calls.filter(call => call.api === 'debugger.detach').length, 1);
  assert.equal(events[0].modifiers, 2);
});

test('snapshots bound accessibility output and full-page capture uses CSS metrics', async t => {
  const s = setup({ sendCommand: async (_target, method) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes: Array.from({ length: 600 }, (_, i) =>
      ({ nodeId: String(i), role: { value: 'button' }, name: { value: 'x'.repeat(5000) } })) };
    if (method === 'Runtime.evaluate') return { result: { value: { url: 'https://x.test', title: 'X' } } };
    if (method === 'Page.getLayoutMetrics') return { cssContentSize: { x: 0, y: 0, width: 800, height: 1600 } };
    if (method === 'Page.captureScreenshot') return { data: 'base64-test' };
    return {};
  } }); t.after(() => s.executor.dispose());
  const snapshot = await s.executor.execute(s.command('snapshot'), s.connection);
  assert.equal(snapshot.truncated, true);
  assert.ok(JSON.stringify(snapshot).length < 205000);
  const screenshot = await s.executor.execute(s.command('screenshot', { fullPage: true }), s.connection);
  assert.equal(screenshot.data, 'base64-test');
  assert.deepEqual(s.calls.find(call => call.args[1] === 'Page.captureScreenshot').args[2].clip,
    { x: 0, y: 0, width: 800, height: 1600, scale: 1 });
});

test('executor status reports its code version independently of the manifest', async t => {
  const s = setup();
  t.after(() => s.executor.dispose());
  s.chrome.runtime.getManifest = () => ({ version: '99.0.0' });
  const result = await s.executor.execute(s.command('status'), s.connection);
  assert.equal(result.runtimeCodeVersion, packageInfo.version);
  assert.equal(result.extensionId, s.chrome.runtime.id);
  assert.equal(result.extensionVersion, '99.0.0');
  assert.equal(s.calls.some(call => call.api === 'debugger.attach'), false);
});

test('a command cancelled while a foreign frame is taken out is not sent again', async t => {
  const sweep = deferred(); let refused = 0;
  const s = setup({ sendCommand: async (_target, method, params) => {
    if (method === 'Page.navigate' && params.url === 'https://old.test/') { refused += 1; throw new Error('Cannot access a chrome-extension:// URL of different extension'); }
    return {};
  } });
  t.after(() => s.executor.dispose());
  let sweeping = false;
  s.chrome.scripting = { executeScript: async () => { sweeping = true; await sweep.promise; } };
  s.chrome.tabs.get = async () => ({ url: 'https://old.test/' });
  const old = s.command('navigate', { url: 'https://old.test/' });
  const pending = assert.rejects(s.executor.execute(old, s.connection));
  await until(() => sweeping);
  s.executor.cancel(s.connection, old.id);
  await pending;
  await s.executor.execute(s.command('navigate', { url: 'https://new.test/' }), s.connection);
  sweep.resolve();
  await new Promise(done => setTimeout(done, 120));
  assert.equal(refused, 1, 'the cancelled navigation reached the tab of the next command');
});
