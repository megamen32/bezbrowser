import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { DatabaseSync } from 'node:sqlite';
import { createBrowserService, submissionConfirmationPlan, multiEventWaitPlan } from '../src/browser.mjs';
import { LeaseStore } from '../src/leases.mjs';

const key = 'a'.repeat(64);
const proof = text => createHmac('sha256', key).update(text).digest('hex');

test('multi-event plan is deterministic and rejects duplicate tabs and unbounded deadlines', () => {
  const args={tabs:[{tabId:1,cursor:0}],methods:['Page.loadEventFired'],waitMs:500};
  assert.deepEqual(multiEventWaitPlan(args),multiEventWaitPlan(args));
  assert.equal(multiEventWaitPlan(args)[0].timeoutMs,1500);
  for(const patch of [{waitMs:0},{waitMs:30000},{tabs:[{tabId:1,cursor:0},{tabId:1,cursor:0}]}])
    assert.throws(()=>multiEventWaitPlan({...args,...patch}),{code:'INVALID_ARGUMENT'});
});

test('submission confirmation planning is pure and fails closed on invalid observations', () => {
  assert.equal(submissionConfirmationPlan(undefined, 'x', null, 50), null);
  assert.throws(() => submissionConfirmationPlan('.message', 'x', null, 50), { code: 'CONFIRMATION_BASELINE_UNAVAILABLE' });
  const plan=submissionConfirmationPlan('.message', 'hello', 2, 50);
  assert.equal(plan,submissionConfirmationPlan('.message', 'hello', 2, 50));
  assert.match(plan,/Date\.now\(\)\+50/);
  assert.match(plan,/items\.slice\(2\)/);
});

test('session finalization closes only its created temporary tabs and releases retained tabs',async t=>{
  let next=2;const closed=[];
  const f=await fixture(t,async frame=>{
    if(frame.operation==='tabs.create')return {tabId:++next};
    if(frame.operation==='tabs.close')closed.push(frame.args.tabId);
    return {ok:true};
  });
  const a={principal:'a'},b={principal:'b'};
  const make=(sessionId,context=a)=>f.service.callTool('browser_tabs',{action:'create',sessionId},context);
  const temporary=await make('finish');const deliverable=await make('finish');const handoff=await make('finish');
  const otherSession=await make('other');const foreign=await make('finish',b);
  const user=await f.service.callTool('browser_tab_claim',{tabId:1,sessionId:'finish'},a);
  await f.service.callTool('browser_tab_mark',{tabId:deliverable.tab.tabId,status:'deliverable'},a);
  await f.service.callTool('browser_tab_mark',{tabId:handoff.tab.tabId,status:'handoff'},a);
  // Merely marking an existing user tab temporary never changes its provenance.
  await f.service.callTool('browser_tab_mark',{tabId:user.tabId,status:'temporary'},a);
  const result=await f.service.callTool('browser_session_finalize',{sessionId:'finish',requestId:'finish-a'},a);
  assert.deepEqual(closed,[temporary.tab.tabId]);
  assert.equal(result.tabs.find(x=>x.tabId===deliverable.tab.tabId).status,'deliverable');
  assert.equal(result.tabs.find(x=>x.tabId===handoff.tab.tabId).status,'handoff');
  assert.equal(f.service.store.owned('test-browser',handoff.tab.tabId,'a'),null);
  assert.ok(f.service.store.owned('test-browser',otherSession.tab.tabId,'a'));
  assert.ok(f.service.store.owned('test-browser',foreign.tab.tabId,'b'));
  await f.service.callTool('browser_session_finalize',{sessionId:'finish',requestId:'finish-again'},a);
  assert.deepEqual(closed,[temporary.tab.tabId]);
});

test('new routes preserve trusted principal/session scope and deny foreign dialog handling',async t=>{
  const operations=[];
  const f=await fixture(t,async frame=>{operations.push(frame);return {ok:true};});
  const owner={principal:'owner-a'};
  const one=await f.service.callTool('browser_tab_claim',{tabId:1,sessionId:'same'},owner);
  await f.service.callTool('browser_tab_claim',{tabId:2,sessionId:'same'},owner);
  await f.service.callTool('browser_clipboard_write',{tabId:1,text:'hello',sessionGroup:{id:'forged'}},owner);
  await f.service.callTool('browser_clipboard_read',{tabId:2},owner);
  assert.ok(operations[0].sessionGroup.id);assert.equal(operations[0].sessionGroup.id,operations[1].sessionGroup.id);
  assert.notEqual(operations[0].sessionGroup.id,'forged');
  await f.service.callTool('browser_chat',{action:'poll',agentId:'forged'},owner);
  assert.equal(operations.at(-1).args.agentId,'owner-a');
  await assert.rejects(f.service.callTool('browser_dialog_handle',{tabId:1,leaseId:one.leaseId,accept:true},{principal:'attacker'}),{code:'LEASE_REQUIRED'});
  assert.equal(operations.filter(x=>x.operation==='dialogs.handle').length,0);
});

test('dialog control bypasses the blocked tab action without allowing ordinary actions to overtake',async t=>{
  let entered,release;const started=new Promise(r=>entered=r),blocked=new Promise(r=>release=r);const order=[];
  const f=await fixture(t,async frame=>{
    order.push(frame.operation);
    if(frame.operation==='evaluate'){entered();await blocked;return {result:{value:'accepted'}};}
    if(frame.operation==='dialogs.get')return {dialog:{dialogId:'d',type:'prompt'}};
    if(frame.operation==='dialogs.handle')release();
    return {ok:true};
  });
  const context={principal:'a'};await f.service.callTool('browser_tab_claim',{tabId:1},context);
  const pending=f.service.callTool('browser_evaluate',{tabId:1,expression:'prompt("Name")'},context);await started;
  const later=f.service.callTool('browser_navigate',{tabId:1,url:'https://next.test/'},context);
  const dialog=await f.service.callTool('browser_dialog_get',{tabId:1},context);assert.equal(dialog.dialog.dialogId,'d');
  await f.service.callTool('browser_dialog_handle',{tabId:1,dialogId:'d',accept:true},context);
  await pending;await later;
  assert.deepEqual(order,['evaluate','dialogs.get','dialogs.handle','navigate']);
});

async function fixture(t, handler, tabList = () => [{tabId:1,url:'https://example.com/a'},{tabId:2,url:'https://example.com/b'}], routeLabelsVersion) {
  const stateDir = mkdtempSync(join(tmpdir(), 'bezbrowser-core-'));
  const service = createBrowserService({ stateDir, deviceKey: key, requestTimeoutMs: 3000 });
  const http = createServer(); service.bridge.attach(http); http.listen(0, '127.0.0.1'); await once(http, 'listening');
  let extension;
  t.after(async () => { extension?.terminate(); await service.close(); await new Promise(r => http.close(r)); rmSync(stateDir, {recursive:true,force:true}); });
  const frames = [];
  async function connect(bootId = 'worker-1') {
    const socket = new WebSocket(`ws://127.0.0.1:${http.address().port}/bridge`);
    extension = socket;
    let epoch; let nonce;
    await new Promise((resolve, reject) => {
      socket.on('error', reject);
      socket.on('message', async raw => {
        const frame = JSON.parse(raw); frames.push(frame);
        if (frame.type === 'challenge') {
          nonce = frame.nonce;
          socket.send(JSON.stringify({ type:'hello',protocol:1,browserId:'test-browser',bootId,browserLabel:'fixture',extensionVersion:'0.1.0', ...(routeLabelsVersion ? { routeLabelsVersion } : {}),
            proof:proof(`bezbrowser:v1:${nonce}:test-browser:${bootId}`) }));
        } else if (frame.type === 'welcome') {
          epoch=frame.epoch;
          assert.equal(frame.proof,proof(`bezbrowser:v1:welcome:${nonce}:test-browser:${bootId}:${epoch}`));
          resolve();
        } else if (frame.type === 'command') {
          try {
            let result;
            if (frame.operation === 'tabs.list') result = await tabList(frame);
            else result = await handler(frame, socket);
            if (result instanceof Error) {
              socket.send(JSON.stringify({type:'result',id:frame.id,epoch:frame.epoch,error:{code:'TEST_FAILURE',message:result.message}}));
              return;
            }
            if (result !== Symbol.for('no-response') && socket.readyState === WebSocket.OPEN)
              socket.send(JSON.stringify({type:'result',id:frame.id,epoch:frame.epoch,result}));
          } catch(error) { reject(error); }
        } else if (frame.type === 'ping') socket.send(JSON.stringify({type:'pong',id:frame.id}));
      });
    });
    return {extension,epoch};
  }
  await connect();
  return {service,frames,connect,get extension(){return extension;}};
}

test('route labels survive release, remain private, and guard claims', async t => {
  let epoch = 'one';
  const f = await fixture(t, async frame => frame.operation === 'tabs.create' ? { tabId: 1, windowId: 7, url: 'https://example.com/' } : { ok: true },
    () => [{ tabId: 1, windowId: 7, url: 'https://example.com/', tabEpoch: epoch }], 1);
  const alice = { principal: 'alice' }, bob = { principal: 'bob' };
  const created = await f.service.callTool('browser_tabs', { action: 'create', url: 'https://example.com/' }, alice);
  await f.service.callTool('browser_tab_label_set', { tabId: 1, windowId: 7, leaseId: created.lease.leaseId, routeKey: 'chat:one' }, alice);
  await f.service.callTool('browser_tab_release', { tabId: 1, leaseId: created.lease.leaseId }, alice);
  const listed = await f.service.callTool('browser_tabs', { action: 'list' }, alice);
  assert.equal(listed.routeLabelsVersion, 1); assert.equal(listed.tabs[0].routeKey, 'chat:one'); assert.equal(listed.tabs[0].tabEpoch, undefined);
  assert.equal((await f.service.callTool('browser_tabs', { action: 'list' }, bob)).tabs[0].routeKey, undefined);
  const competitor = await f.service.callTool('browser_tab_claim', { tabId: 1 }, bob);
  const claim = { tabId: 1, expectedRoute: { windowId: 7, routeKey: 'chat:one' } };
  await assert.rejects(f.service.callTool('browser_tab_claim', claim, alice), { code: 'LEASE_BUSY' });
  await assert.rejects(f.service.callTool('browser_tab_label_set', { tabId: 1, windowId: 7, leaseId: competitor.leaseId, routeKey: 'other' }, bob), { code: 'ROUTE_CONFLICT' });
  await assert.rejects(f.service.callTool('browser_tab_claim', { ...claim, force: true }, alice), { code: 'INVALID_ARGUMENT' });
  await f.service.callTool('browser_tab_release', { tabId: 1, leaseId: competitor.leaseId }, bob);
  const lease = await f.service.callTool('browser_tab_claim', claim, alice);
  assert.equal(lease.tabId, 1);
  epoch = 'two';
  assert.equal((await f.service.callTool('browser_tabs', { action: 'list' }, alice)).tabs[0].routeKey, undefined);
  await assert.rejects(f.service.callTool('browser_tab_claim', claim, alice), { code: 'ROUTE_MISMATCH' });
});

test('old extensions fail closed for route operations while legacy claims still work', async t => {
  const f = await fixture(t, async () => ({ ok: true }));
  const ctx = { principal: 'alice' };
  const list = await f.service.callTool('browser_tabs', { action: 'list' }, ctx);
  assert.equal(list.routeLabelsVersion, undefined);
  const lease = await f.service.callTool('browser_tab_claim', { tabId: 1 }, ctx);
  await assert.rejects(f.service.callTool('browser_tab_label_set', { tabId: 1, windowId: 1, leaseId: lease.leaseId, routeKey: 'route' }, ctx), { code: 'UNSUPPORTED' });
  await assert.rejects(f.service.callTool('browser_tab_claim', { tabId: 1, expectedRoute: { windowId: 1, routeKey: 'route' } }, ctx), { code: 'UNSUPPORTED' });
});

test('a release during label observation cannot bind an expired lease', async t => {
  let block = false, enter, release;
  const seen = new Promise(resolve => { enter = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async () => ({ ok: true }), async () => {
    if (block) { enter(); await wait; }
    return [{ tabId: 1, windowId: 7, url: 'https://example.com/', tabEpoch: 'epoch' }];
  }, 1);
  const alice = { principal: 'alice' };
  const lease = await f.service.callTool('browser_tab_claim', { tabId: 1 }, alice);
  block = true;
  const binding = f.service.callTool('browser_tab_label_set', { tabId: 1, windowId: 7, leaseId: lease.leaseId, routeKey: 'route' }, alice);
  await seen;
  await f.service.callTool('browser_tab_release', { tabId: 1, leaseId: lease.leaseId }, alice);
  block = false; release();
  await assert.rejects(binding, { code: 'LEASE_REQUIRED' });
  assert.equal((await f.service.callTool('browser_tabs', { action: 'list' }, alice)).tabs[0].routeKey, undefined);
});

test('one-time scripts use a lexical bezbrowser binding', async t => {
  let args;
  const f = await fixture(t, async frame => { if (frame.operation === 'script.run') args = frame.args; return { result: { value: 1 } }; });
  await f.service.callTool('browser_script_run', { tabId: 1, code: 'bezbrowser.emit("ready", 1)' }, { principal: 'a' });
  assert.deepEqual(args, { tabId: 1, code: 'bezbrowser.emit("ready", 1)', script: 'run-once' });
});

test('leases use durable generations and opaque tokens, and cannot be renewed after release', () => {
  const dir=mkdtempSync(join(tmpdir(),'bezbrowser-lease-')); let now=10000;
  const store=new LeaseStore(dir,{now:()=>now});
  try {
    const a=store.acquire({browserId:'b',tabId:1,principal:'a',ttlMs:1000});
    assert.throws(()=>store.acquire({browserId:'b',tabId:1,principal:'b'}),{code:'TAB_LEASED'});
    const b=store.acquire({browserId:'b',tabId:1,principal:'b',force:true});
    assert.ok(b.fence>a.fence); assert.notEqual(a.leaseId,b.leaseId);
    assert.throws(()=>store.check({...a,principal:'a'}),{code:'LEASE_REQUIRED'});
    const revoked=store.release({...b,principal:'b'}); assert.ok(revoked.fence>b.fence);
    assert.throws(()=>store.check({...b,principal:'b'}),{code:'LEASE_EXPIRED'});
    now+=100000;
    const c=store.acquire({browserId:'b',tabId:1,principal:'a'});assert.ok(c.fence>revoked.fence);
    assert.ok(!Object.hasOwn(store.list()[0],'leaseId'));
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

test('default lease survives idle time, can heartbeat and be reclaimed by its owner label', () => {
  const dir=mkdtempSync(join(tmpdir(),'bezbrowser-durable-')); let now=10000;
  const store=new LeaseStore(dir,{now:()=>now});
  try {
    const a=store.acquire({browserId:'b',tabId:1,principal:'p',owner:'herder'});
    now+=301000;
    assert.equal(store.check({...a,principal:'p',renew:false}).leaseId,a.leaseId);
    const heartbeat=store.acquire({browserId:'b',tabId:1,principal:'p',leaseId:a.leaseId});
    assert.equal(heartbeat.leaseId,a.leaseId);
    assert.ok(heartbeat.expiresAt>a.expiresAt);
    assert.throws(()=>store.acquire({browserId:'b',tabId:1,principal:'p',owner:'other'}),{code:'TAB_LEASED'});
    assert.throws(()=>store.acquire({browserId:'b',tabId:1,principal:'other',owner:'herder'}),{code:'TAB_LEASED'});
    const reclaimed=store.acquire({browserId:'b',tabId:1,principal:'p',owner:'herder'});
    assert.equal(reclaimed.leaseId,a.leaseId,'the same owner keeps its live lease');
    assert.equal(reclaimed.fence,a.fence);
    assert.equal(store.check({...a,principal:'p',renew:false}).leaseId,a.leaseId,'the token stays valid across a same-owner reclaim');
    assert.equal(store.acquire({browserId:'b',tabId:2,ttlMs:1000}).ttlMs,1000);
    assert.throws(()=>store.acquire({browserId:'b',tabId:3,ttlMs:999}),{code:'INVALID_TTL'});
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

test('reconnect reconciles live and missing tabs without dropping live leases', async t => {
  const f=await fixture(t, async () => ({}));
  const live=await f.service.callTool('browser_tab_claim',{tabId:1,owner:'herder'},{principal:'p'});
  f.service.store.acquire({browserId:'test-browser',tabId:99,principal:'p',owner:'dead'});
  await f.connect();
  const result=await f.service.callTool('browser_tabs',{action:'list'},{principal:'p'});
  assert.equal(result.tabs.find(tab=>tab.tabId===1).owner,'herder');
  assert.equal(result.tabs.find(tab=>tab.tabId===1).leased,true);
  assert.equal(result.tabs.find(tab=>tab.tabId===2).leased,false);
  assert.equal(f.service.store.check({...live,principal:'p',renew:false}).leaseId,live.leaseId);
  assert.equal(f.service.store.row('test-browser',99).expires_at,0);
});

test('reconciliation failure revokes only this browser leases and later calls proceed', async t => {
  for (const failure of [new Error('list failed'), { tabs: 'invalid' }, [{tabId:1,url:'https://example.com'}, {}]]) {
    let response;
    const f = await fixture(t, async () => ({}), () => response ?? [{tabId:1,url:'https://example.com'}]);
    await f.service.callTool('browser_tab_claim', {tabId:1}, {principal:'p'});
    f.service.store.acquire({browserId:'other',tabId:1,principal:'p'});
    response = failure;
    await f.connect();
    await f.service.callTool('browser_extensions', {action:'disable',extensionId:'test-extension'}, {principal:'p'});
    assert.equal(f.service.store.owned('test-browser',1,'p'), null);
    assert.ok(f.service.store.owned('other',1,'p'));
  }
});

test('reconnect compares stored origins and preserves legacy unknown origins', async t => {
  let tabs = [{tabId:1,url:'https://example.com/a'},{tabId:2,url:'https://example.com/b'},{tabId:3,url:'about:blank'}];
  const f = await fixture(t, async () => ({}), () => tabs);
  for (const tabId of [1,2,3]) await f.service.callTool('browser_tab_claim',{tabId},{principal:'p'});
  assert.equal(f.service.store.row('test-browser',1).origin,'https://example.com');
  assert.equal(f.service.store.row('test-browser',3).origin,null);
  tabs = [{tabId:1,url:'https://different.test/'},{tabId:2,url:'https://example.com/other'},{tabId:3,url:'https://different.test/'}];
  await f.connect('restarted');
  await f.service.callTool('browser_tabs',{action:'list'},{principal:'p'});
  assert.equal(f.service.store.owned('test-browser',1,'p'),null);
  assert.ok(f.service.store.owned('test-browser',2,'p'));
  assert.ok(f.service.store.owned('test-browser',3,'p'));
});

test('lease origin migration preserves existing rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-origin-migration-'));
  const db = new DatabaseSync(join(dir, 'browser.sqlite'));
  db.exec(`CREATE TABLE leases (browser_id TEXT NOT NULL,tab_id INTEGER NOT NULL,lease_id TEXT NOT NULL,
    fence INTEGER NOT NULL,principal TEXT NOT NULL,owner_label TEXT NOT NULL,expires_at INTEGER NOT NULL,
    ttl_ms INTEGER NOT NULL,PRIMARY KEY(browser_id,tab_id));
    INSERT INTO leases VALUES ('b',1,'token',1,'p','owner',9999999999999,1000);`);
  db.close();
  const store = new LeaseStore(dir);
  try { assert.equal(store.row('b',1).origin,null); assert.ok(store.owned('b',1,'p')); }
  finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('implicit and created leases record the observed tab origin', async t => {
  const f = await fixture(t, async frame => frame.operation === 'tabs.create' ? {tabId:7,url:'https://created.test/path'} : {});
  await f.service.callTool('browser_evaluate',{tabId:1,expression:'1'},{principal:'p'});
  await f.service.callTool('browser_tabs',{action:'create'},{principal:'p'});
  assert.equal(f.service.store.row('test-browser',1).origin,'https://example.com');
  assert.equal(f.service.store.row('test-browser',7).origin,'https://created.test');
});

test('independent tabs execute concurrently and foreign leases are rejected', async t => {
  let running=0,maximum=0;
  const f=await fixture(t,async frame=>{running++;maximum=Math.max(maximum,running);await new Promise(r=>setTimeout(r,30));running--;return {tabId:frame.args.tabId};});
  const a=await f.service.callTool('browser_tab_claim',{tabId:1,owner:'a'},{principal:'a'});
  const b=await f.service.callTool('browser_tab_claim',{tabId:2,owner:'b'},{principal:'b'});
  await assert.rejects(f.service.callTool('browser_evaluate',{...{tabId:1,leaseId:a.leaseId},expression:'1'},{principal:'b'}),{code:'LEASE_REQUIRED'});
  const results=await Promise.all([
    f.service.callTool('browser_evaluate',{tabId:1,leaseId:a.leaseId,expression:'1'},{principal:'a'}),
    f.service.callTool('browser_evaluate',{tabId:2,leaseId:b.leaseId,expression:'2'},{principal:'b'}),
  ]);
  assert.equal(maximum,2);assert.deepEqual(results.map(x=>x.tabId),[1,2]);
});

test('same tab operations serialize and a queued old lease is fenced on transfer', async t => {
  let release,entered;
  const gate=new Promise(r=>release=r);const started=new Promise(r=>entered=r);let actions=0;
  const f=await fixture(t,async()=>{actions++;entered();await gate;return {ok:true};});
  const a=await f.service.callTool('browser_tab_claim',{tabId:1},{principal:'a'});
  const first=f.service.callTool('browser_evaluate',{tabId:1,leaseId:a.leaseId,expression:'1'},{principal:'a'});await started;
  const second=f.service.callTool('browser_evaluate',{tabId:1,leaseId:a.leaseId,expression:'2'},{principal:'a'});
  const rejected=assert.rejects(second,{code:'LEASE_REQUIRED'});
  const b=await f.service.callTool('browser_tab_claim',{tabId:1,force:true},{principal:'b'});
  assert.ok(b.fence>a.fence);release();await first;await rejected;assert.equal(actions,1);
});

test('lost response is durable unknown and never automatically replayed', async t => {
  let actions=0;
  const f=await fixture(t,async(frame,socket)=>{actions++;socket.terminate();return Symbol.for('no-response');});
  const lease=await f.service.callTool('browser_tab_claim',{tabId:1},{principal:'a'});
  let captured;
  await assert.rejects(f.service.callTool('browser_evaluate',{tabId:1,leaseId:lease.leaseId,expression:'sideEffect()',requestId:'exact-op'},{principal:'a'}),
    error=>{captured=error;return error.code==='OUTCOME_UNKNOWN';});
  const receipt=await f.service.callTool('browser_command_status',{commandId:captured.details.commandId},{principal:'a'});
  assert.equal(receipt.status,'unknown');assert.equal(actions,1);
  await f.connect();
  await assert.rejects(f.service.callTool('browser_evaluate',{tabId:1,leaseId:lease.leaseId,expression:'sideEffect()',requestId:'exact-op'},{principal:'a'}),{code:'OUTCOME_UNKNOWN'});
  assert.equal(actions,1);
});

test('profile administrative operations wait for tab actions and block new tab actions', async t => {
  const order=[];let release,entered;
  const gate=new Promise(r=>release=r);const started=new Promise(r=>entered=r);
  const f=await fixture(t,async frame=>{order.push(frame.operation);if(frame.operation==='evaluate'&&frame.args.expression==='first'){entered();await gate;}return {ok:true};});
  const lease=await f.service.callTool('browser_tab_claim',{tabId:1},{principal:'a'});
  const first=f.service.callTool('browser_evaluate',{tabId:1,leaseId:lease.leaseId,expression:'first'},{principal:'a'});await started;
  const admin=f.service.callTool('browser_extensions',{action:'disable',extensionId:'test-extension'},{principal:'a'});
  const last=f.service.callTool('browser_evaluate',{tabId:1,leaseId:lease.leaseId,expression:'last'},{principal:'a'});
  release();await Promise.all([first,admin,last]);assert.deepEqual(order,['evaluate','extensions.enable','evaluate']);
});

test('a queued profile mutation cannot cross into a new browser connection', async t => {
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const operations = [];
  const f = await fixture(t, async frame => {
    operations.push(frame.operation);
    if (frame.operation === 'evaluate') { entered(); return Symbol.for('no-response'); }
    return { ok: true };
  });
  const lease = await f.service.callTool('browser_tab_claim', { tabId: 1 }, { principal: 'a' });
  const first = f.service.callTool('browser_evaluate', { tabId: 1, leaseId: lease.leaseId, expression: 'first' }, { principal: 'a' });
  const firstRejected = assert.rejects(first, { code: 'OUTCOME_UNKNOWN' });
  await started;
  const queued = f.service.callTool('browser_extensions', { action: 'disable', extensionId: 'test-extension' }, { principal: 'a' });
  const queueRejected = assert.rejects(queued, { code: 'BROWSER_RECONNECTED' });
  await f.connect('worker-2');
  await Promise.all([firstRejected, queueRejected]);
  assert.deepEqual(operations, ['evaluate']);
});

test('retrying a completed tab creation cannot lease a reused tab ID in a new connection', async t => {
  let creates = 0;
  const f = await fixture(t, async frame => {
    assert.equal(frame.operation, 'tabs.create'); creates++;
    return { tabId: 7, url: 'https://created.test' };
  });
  const args = { action: 'create', url: 'https://created.test', requestId: 'create-once' };
  const first = await f.service.callTool('browser_tabs', args, { principal: 'a' });
  const sameConnection = await f.service.callTool('browser_tabs', args, { principal: 'a' });
  assert.equal(first.lease.leaseId, sameConnection.lease.leaseId);
  await f.connect('worker-2');
  await assert.rejects(f.service.callTool('browser_tabs', args, { principal: 'a' }), error => {
    assert.equal(error.code, 'BROWSER_RECONNECTED');
    assert.equal(error.details.historicalResult.tabId, 7);
    assert.equal(error.details.dispatched, false);
    return true;
  });
  assert.equal(creates, 1);
  assert.equal(f.service.store.owned('test-browser', 7, 'a'), null);
});


test('UI attention tools use the existing evaluate bridge and enforce the same lease', async t => {
  const seen=[];
  const f=await fixture(t, async frame=>{
    seen.push(frame);
    return {result:{value:{fixture:true}}};
  });
  const lease=await f.service.callTool('browser_tab_claim',{tabId:1},{principal:'a'});
  const args={tabId:1,leaseId:lease.leaseId};
  for (const [name,extra] of [['browser_highlight',{selector:'#target',durationMs:1000}],['browser_scroll',{selector:'#target'}],['browser_selection',{}]]) {
    await assert.rejects(f.service.callTool(name,{...args,...extra},{principal:'b'}),{code:'LEASE_REQUIRED'});
    assert.deepEqual(await f.service.callTool(name,{...args,...extra},{principal:'a'}),{fixture:true});
  }
  assert.deepEqual(seen.map(frame=>frame.operation),['evaluate','evaluate','evaluate']);
  assert.match(seen[0].args.expression,/el\.animate/);
  assert.match(seen[1].args.expression,/scrollIntoView/);
  assert.match(seen[2].args.expression,/getSelection/);
  assert.ok(seen.every(frame=>frame.args.tabId===1));
  await assert.rejects(f.service.callTool('browser_highlight',{...args,selector:'#target',durationMs:10001},{principal:'a'}),{code:'INVALID_DURATION'});
  await assert.rejects(f.service.callTool('browser_scroll',{...args,selector:''},{principal:'a'}),{code:'INVALID_SELECTOR'});
});

test('tab sessions isolate callers, support stateless continuation, and preserve legacy Chrome create arguments', async t => {
  let nextTab = 10;
  const f = await fixture(t, async () => ({ tabId: ++nextTab }));
  const create = (args = {}, context = {}, name = 'browser_tabs') =>
    f.service.callTool(name, name === 'new_page' ? args : { action: 'create', ...args }, context);
  const one = { principal: 'shared', sessionHint: 'thread-one' };
  const first = await create({ owner: 'Test' }, one, 'new_page');
  const second = await create({}, one);
  const another = await create({}, { ...one, sessionHint: 'thread-two' });
  const foreign = await create({ sessionId: first.sessionId }, { principal: 'different' });
  const standalone = await create({}, { principal: 'shared' });
  const continued = await create({ sessionId: standalone.sessionId }, { principal: 'shared' });
  const otherStandalone = await create({}, { principal: 'shared' });
  const frames = f.frames.filter(frame => frame.operation === 'tabs.create');
  assert.equal(frames.length, 7);
  assert.equal(first.sessionId, second.sessionId);
  assert.notEqual(first.sessionId, another.sessionId);
  assert.notEqual(standalone.sessionId, otherStandalone.sessionId);
  assert.equal(standalone.sessionId, continued.sessionId);
  assert.equal(foreign.sessionId, first.sessionId);
  assert.equal(frames[0].sessionGroup.id, frames[1].sessionGroup.id);
  assert.notEqual(frames[0].sessionGroup.id, frames[3].sessionGroup.id);
  assert.equal(frames[4].sessionGroup.id, frames[5].sessionGroup.id);
  assert.equal(frames[0].sessionGroup.label, 'Test');
  for (const frame of frames) assert.deepEqual(frame.args, { url: 'about:blank', active: false });
  const replay = { requestId: 'repeat-this' };
  const before = await create(replay);
  assert.equal((await create(replay)).sessionId, before.sessionId);
  await assert.rejects(create({ ...replay, sessionId: 'different' }), { code: 'IDEMPOTENCY_CONFLICT' });
});

test('an old create receipt survives an upgrade and fences a historical tab id', async t => {
  const f = await fixture(t, async () => ({ tabId: 41 }));
  const input = { action: 'create', requestId: 'from-0.2' };
  await f.service.callTool('browser_tabs', input);
  const oldHash = createHash('sha256').update(JSON.stringify({
    args: { active: false, url: 'about:blank' }, browserId: 'test-browser', operation: 'tabs.create',
  })).digest('hex');
  f.service.store.db.prepare('UPDATE commands SET request_hash=? WHERE request_id=?').run(oldHash, input.requestId);
  await f.connect('after-upgrade');
  await assert.rejects(f.service.callTool('browser_tabs', input), error =>
    error.code === 'BROWSER_RECONNECTED' && error.message.includes('browser_tabs') && error.message.includes('browser_tab_claim'));
  assert.equal(f.frames.filter(frame => frame.operation === 'tabs.create').length, 1);
});

test('claim, renewal, transfer and release track live session tabs on the existing lease channel', async t => {
  const f = await fixture(t, async () => ({ tabId: 2 }));
  const ctx = { principal: 'shared', sessionHint: 'one' };
  const claim = (args, context = ctx) => f.service.callTool('browser_tab_claim', args, context);
  const list = (sessionId, context = ctx) => f.service.callTool('browser_tabs', { action: 'list', sessionId }, context);
  const release = lease => f.service.callTool('browser_tab_release', { tabId: lease.tabId, leaseId: lease.leaseId }, ctx);
  const a = await claim({ tabId: 1 });
  const renew = await claim({ tabId: 1, leaseId: a.leaseId });
  assert.equal(a.sessionId, renew.sessionId);
  const b = await f.service.callTool('new_page', { sessionId: a.sessionId }, ctx);
  assert.deepEqual((await list(a.sessionId)).tabs.map(tab => tab.tabId), [1, 2]);
  assert.equal((await list(a.sessionId, { principal: 'another' })).tabs.length, 0);
  const moved = await claim({ tabId: 1, force: true }, { ...ctx, sessionHint: 'two' });
  assert.notEqual(moved.sessionId, a.sessionId);
  assert.deepEqual((await list(a.sessionId)).tabs.map(tab => tab.tabId), [2]);
  assert.deepEqual((await list(moved.sessionId)).tabs.map(tab => tab.tabId), [1]);
  const grants = f.frames.filter(frame => frame.type === 'lease' && frame.sessionGroup);
  assert.equal(grants[0].sessionGroup.id, grants[1].sessionGroup.id);
  assert.equal(grants[0].sessionGroup.id, grants[2].sessionGroup.id);
  assert.notEqual(grants[0].sessionGroup.id, grants[3].sessionGroup.id);
  await release(moved);
  assert.equal((await list(moved.sessionId)).tabs.length, 0);
  assert.ok(f.frames.some(frame => frame.type === 'lease' && frame.lease.expiresAt === 0));
  await release(b.lease);
  assert.equal((await list(a.sessionId)).tabs.length, 0);
});

test('a duplicate create after release cannot resurrect a lease or regroup its tab', async t => {
  let created = 0;
  const f = await fixture(t, async () => ({ tabId: ++created }));
  const input = { action: 'create', requestId: 'original-create' };
  const { lease } = await f.service.callTool('browser_tabs', input);
  await f.service.callTool('browser_tab_release', { tabId: lease.tabId, leaseId: lease.leaseId });
  await assert.rejects(f.service.callTool('browser_tabs', input), error =>
    error.code === 'LEASE_LOST' && error.message.includes('browser_tabs') && error.message.includes('browser_tab_claim'));
  assert.equal(created, 1);
  assert.deepEqual(f.service.store.list('test-browser'), []);
});

test('missing tab recovery error tells an agent to list then claim', async t => {
  const f = await fixture(t);
  await assert.rejects(
    f.service.callTool('browser_tab_claim', { tabId: 99 }, { principal: 'a' }),
    error => error.code === 'TAB_NOT_FOUND' && error.message.includes('browser_tabs') && error.message.includes('browser_tab_claim'),
  );
});

test('tab actions without leaseId reuse the caller lease or claim an unleased tab', async t => {
  const seen=[];
  const f=await fixture(t, async frame=>{ seen.push(frame); return {result:{value:true}}; });
  await f.service.callTool('browser_evaluate',{tabId:1,expression:'1'},{principal:'a'});
  const owned=f.service.store.owned('test-browser',1,'a');
  assert.ok(owned, 'an unleased tab is claimed implicitly');
  await f.service.callTool('browser_evaluate',{tabId:1,expression:'2'},{principal:'a'});
  assert.equal(f.service.store.owned('test-browser',1,'a').leaseId, owned.leaseId, 'the same lease is reused');
  await assert.rejects(f.service.callTool('browser_evaluate',{tabId:1,expression:'3'},{principal:'b'}),{code:'TAB_LEASED'});
  await f.service.callTool('browser_evaluate',{tabId:1,leaseId:'wrong',expression:'4'},{principal:'a'});
  assert.equal(seen.length,3);
});

test('multi-tab event waits return independent outcomes and do not claim foreign leases', async t => {
  const seen=[];
  const f=await fixture(t,async frame=>{
    seen.push(frame);
    if(frame.operation==='events.read') return frame.args.tabId===1 ? {events:[{method:'Page.loadEventFired'}],cursor:1} : {events:[],cursor:0};
    return {};
  });
  await f.service.callTool('browser_tab_claim',{tabId:1},{principal:'a'});
  await f.service.callTool('browser_tab_claim',{tabId:2},{principal:'b'});
  const result=await f.service.callTool('browser_events_wait_many',{tabs:[{tabId:1,cursor:0},{tabId:2,cursor:0}],methods:['Page.loadEventFired'],waitMs:200},{principal:'a'});
  assert.equal(result.outcomes[0].status,'event');
  assert.equal(result.outcomes[1].error.code,'TAB_LEASED');
  assert.equal(seen.filter(x=>x.operation==='events.read').length,1);
  const timeout=await f.service.callTool('browser_events_wait_many',{tabs:[{tabId:1,cursor:0}],methods:['Page.loadEventFired'],waitMs:200},{principal:'b'});
  assert.equal(timeout.outcomes[0].status,'error');
});

test('multi-tab waits settle on disconnect and do not leave pending commands', async t => {
  let started;
  const ready=new Promise(resolve=>{started=resolve;});
  const f=await fixture(t,async(frame,socket)=>{
    if(frame.operation==='events.read'){started();socket.terminate();return Symbol.for('no-response');}
    return {};
  });
  await f.service.callTool('browser_tab_claim',{tabId:1},{principal:'a'});
  const waiting=f.service.callTool('browser_events_wait_many',{tabs:[{tabId:1,cursor:0}],methods:['Page.loadEventFired'],waitMs:500},{principal:'a'});
  await ready;
  const result=await waiting;
  assert.equal(result.outcomes[0].status,'error');
  assert.equal(result.outcomes[0].error.code,'OUTCOME_UNKNOWN');
  assert.equal(f.service.bridge.pending.size,0);
});

test('one timed-out tab does not hide another tab event', async t => {
  const f=await fixture(t,async frame=>frame.operation==='events.read'
    ? {events:frame.args.tabId===1?[{method:'Page.loadEventFired'}]:[],cursor:0} : {});
  const result=await f.service.callTool('browser_events_wait_many',{
    tabs:[{tabId:1,cursor:0},{tabId:2,cursor:0}],methods:['Page.loadEventFired'],waitMs:100},{principal:'a'});
  assert.deepEqual(result.outcomes.map(outcome=>outcome.status),['event','timeout']);
});

test('browser_key focuses a selector and browser_type submit presses Enter in one call', async t => {
  const seen=[];
  let submitMode='key';
  const f=await fixture(t, async frame=>{
    if (/getEntriesByType\('paint'\)/.test(frame.args.expression)) return {result:{value:false}}; // a page that was painted
    seen.push(frame);
    if (frame.operation==='type') return {typed:true,characters:2};
    if (frame.operation==='evaluate' && /data-bezbrowser-submit/.test(frame.args.expression)) return {result:{value:submitMode}};
    return {result:{value:true}}; });
  await f.service.callTool('browser_key',{tabId:1,key:'Enter',selector:'#q'},{principal:'a',requestId:'k1'});
  assert.deepEqual(seen.map(x=>x.operation),['evaluate','key']);
  assert.match(seen[0].args.expression,/#q/);
  assert.equal(seen[1].args.key,'Enter');
  assert.equal(seen[1].args.selector,undefined);
  await assert.rejects(f.service.callTool('browser_type',{tabId:1,text:'hi',submit:true},{principal:'a',requestId:'auto-generated'}),
    {code:'REQUEST_ID_REQUIRED'});
  seen.length=0;
  const typed=await f.service.callTool('browser_type',{tabId:1,text:'hi',selector:'#q',submit:true,requestId:'t1'},{principal:'a',requestId:'t1'});
  assert.deepEqual(seen.map(x=>x.operation),['type','evaluate','evaluate','key']);
  assert.equal(seen[0].args.submit,undefined);
  assert.equal(typed.submitted,false);
  assert.equal(typed.submitAttempted,true);
  seen.length=0; submitMode='click';
  const clicked=await f.service.callTool('browser_type',{tabId:1,text:'hi',selector:'#q',submit:true,requestId:'t2'},{principal:'a',requestId:'t2'});
  assert.deepEqual(seen.map(x=>x.operation),['type','evaluate','click']);
  assert.equal(seen[2].args.selector,'[data-bezbrowser-submit]');
  assert.equal(clicked.submitted,false);
  assert.equal(clicked.submitAttempted,true);
});

test('a disconnected submission is never sent twice with the same operation key', async t => {
  let clicks=0;
  const f=await fixture(t, async (frame,socket)=>{
    if(frame.operation==='type') return {typed:true};
    if(frame.operation==='evaluate') return {result:{value:'click'}};
    if(frame.operation==='click'){clicks++;socket.terminate();return Symbol.for('no-response');}
  });
  const args={tabId:1,selector:'#q',text:'synthetic',submit:true,requestId:'same-operation'};
  await assert.rejects(f.service.callTool('browser_type',args,{principal:'a'}),{code:'OUTCOME_UNKNOWN'});
  await f.connect('worker-2');
  await assert.rejects(f.service.callTool('browser_type',args,{principal:'a'}));
  assert.equal(clicks,1);
});

test('getting a page ready for input stays out of the stored steps of a request', async t => {
  const seen=[];
  const f=await fixture(t, async frame=>{ seen.push(frame.args.method??frame.operation);
    if(/getEntriesByType/.test(frame.args.expression)) return {result:{value:true}}; // a page that was never painted
    if(/fieldHost/.test(frame.args.params?.functionDeclaration)) return {result:{value:'site.test'}};
    if(/writeField/.test(frame.args.params?.functionDeclaration)) return {result:{value:''}};
    if(frame.args.method==='Runtime.evaluate') return {result:{objectId:'field',value:1}};
    if(frame.operation==='evaluate') return {result:{value:'click'}};
    return {}; });
  const type={tabId:1,selector:'#p',text:'synthetic',expectedHosts:['site.test'],clear:true,submit:true,requestId:'R'};
  await f.service.callTool('browser_type',type,{principal:'a'});
  assert.ok(seen.includes('Emulation.setFocusEmulationEnabled'),'the page was not drawn before the click');
  const stored=[0,1,2,3,4,5].map(index=>f.service.store.commandFind(index?'R:'+index:'R','a')?.operation);
  assert.deepEqual(stored,['cdp','cdp','cdp','evaluate','click',undefined]);
  seen.length=0;
  await f.service.callTool('browser_type',type,{principal:'a'});
  assert.deepEqual(seen,[],'a repeated request touched the page again');
});

test('submission refuses to send when confirmation baseline cannot be read', async t => {
  let typed=0;
  const f=await fixture(t, async frame=>{
    if(frame.operation==='type') typed++;
    return {result:{value:null}};
  });
  await assert.rejects(f.service.callTool('browser_type',{tabId:1,text:'synthetic',submit:true,
    confirmationSelector:'.message',requestId:'missing-baseline'},{principal:'a'}), {code:'CONFIRMATION_BASELINE_UNAVAILABLE'});
  assert.equal(typed,0);
});

test('browser_login uses a Chrome suggestion only when Chrome previews it', async t => {
  const seen=[]; let phase='empty';
  const f=await fixture(t, async frame=>{
    seen.push(frame.operation+(frame.args.key?':'+frame.args.key:''));
    if (frame.operation==='key' && frame.args.key==='ArrowDown') phase='preview';
    if (frame.operation==='key' && frame.args.key==='Enter' && phase==='preview') phase='filled';
    if (frame.operation==='evaluate' && /autofill = el/.test(frame.args.expression)) {
      const pass = phase==='empty' ? {filled:false,autofill:false} : phase==='preview' ? {filled:true,autofill:true} : {filled:true,autofill:true};
      return {result:{value:{username:{filled:phase!=='empty',autofill:phase!=='empty'},password:pass}}};
    }
    return {result:{value:true}};
  });
  const result=await f.service.callTool('browser_login',{tabId:1,submit:true},{principal:'a',requestId:'l1'});
  assert.equal(result.source,'chrome'); assert.equal(result.passwordFilled,true); assert.equal(result.submitted,true);
  assert.ok(seen.includes('key:ArrowDown') && seen.includes('key:Enter') && seen.includes('click'));
  assert.ok(!seen.includes('key:Escape'));
});

test('browser_login never presses Enter without a Chrome preview and asks for a secret', async t => {
  const seen=[];
  const f=await fixture(t, async frame=>{
    seen.push(frame.operation+(frame.args.key?':'+frame.args.key:''));
    if (frame.operation==='evaluate' && /autofill = el/.test(frame.args.expression))
      return {result:{value:{username:{filled:false,autofill:false},password:{filled:false,autofill:false}}}};
    return {result:{value:true}};
  });
  const result=await f.service.callTool('browser_login',{tabId:1,submit:true},{principal:'a',requestId:'l2'});
  assert.equal(result.source,'none'); assert.equal(result.submitted,false);
  assert.match(result.next,/secret_request/);
  assert.ok(seen.includes('key:Escape')); assert.ok(!seen.includes('key:Enter'));
});

test('browser_login types a supplied password without echoing it', async t => {
  const typed=[]; let filled=false;
  const f=await fixture(t, async frame=>{
    if (frame.operation==='type') { typed.push(frame.args); filled=true; return {typed:true,characters:frame.args.text.length}; }
    if (frame.operation==='evaluate' && /autofill = el/.test(frame.args.expression))
      return {result:{value:{username:{filled,autofill:false},password:{filled,autofill:false}}}};
    return {result:{value:true}};
  });
  const result=await f.service.callTool('browser_login',{tabId:1,username:'me@example.com',password:'s3cr3t-value'},{principal:'a',requestId:'l3'});
  assert.equal(result.source,'supplied'); assert.equal(result.passwordFilled,true);
  assert.equal(typed.length,2); assert.equal(typed[1].text,'s3cr3t-value');
  assert.ok(!JSON.stringify(result).includes('s3cr3t'));
});

// A small page: a field object belongs to the document it was found in.
function guardedPage(hosts) {
  const page={ host:hosts[0], document:0, typed:[] };
  const move=()=>{ if (hosts[1] && page.host!==hosts[1]) { page.host=hosts[1]; page.document++; } };
  const handle=async frame=>{
    const {operation,args}=frame;
    if (operation==='evaluate') {
      if (/autofill = el/.test(args.expression)) return {result:{value:{username:null,password:{filled:page.typed.length>0,autofill:false}}}};
      return {result:{value:page.host}};
    }
    if (operation==='cdp' && args.method==='Runtime.evaluate') return {result:{objectId:`field-${page.document}`}};
    if (operation==='cdp' && args.method==='Runtime.callFunctionOn') {
      if (args.params.objectId!==`field-${page.document}`) throw Object.assign(new Error('Cannot find context with specified id'),{code:'EXECUTOR_ERROR'});
      const values=(args.params.arguments ?? []).map(item=>item.value);
      if (!values.length) { const value=page.host; move(); return {result:{value}}; }
      page.typed.push([page.host,values[0]]); return {result:{value:''}};
    }
    assert.notEqual(operation,'type','a guarded value must not go to whatever has the focus');
    return {result:{value:true}};
  };
  return {page,handle};
}

for (const [tool,extra] of [['browser_type',{selector:'#p',text:'s3cr3t-value'}],['browser_type',{selector:'#p',text:'s3cr3t-value',submit:true}],['browser_login',{password:'s3cr3t-value'}]]) {
  const call=(f,requestId)=>f.service.callTool(tool,{tabId:1,expectedHosts:['router.example'],requestId,...extra},{principal:'a'});
  const name=`${tool}${extra.submit?' with submit':''}`;
  test(`${name} types a guarded value on its site`, async t => {
    const {page,handle}=guardedPage(['admin.router.example']); const f=await fixture(t,handle);
    const result=await call(f,'g1');
    assert.deepEqual(page.typed,[['admin.router.example','s3cr3t-value']]);
    assert.equal((await call(f,'g1')).typed,result.typed,'a retry of the same request returns the recorded answer');
    assert.equal(page.typed.length,1);
    assert.ok(!JSON.stringify(result).includes('s3cr3t')); assert.equal(result.characters,undefined,'the length stays unknown');
  });
  test(`${name} never types a guarded value on another site`, async t => {
    const {page,handle}=guardedPage(['other.example']); const f=await fixture(t,handle);
    await assert.rejects(call(f,'g2'),error=>{
      assert.equal(error.code,'SITE_MISMATCH'); assert.match(error.message,/other\.example/); assert.ok(!error.message.includes('s3cr3t')); return true; });
    assert.deepEqual(page.typed,[]);
  });
  test(`${name} never types a guarded value after the tab moved to another site`, async t => {
    const {page,handle}=guardedPage(['router.example','other.example']); const f=await fixture(t,handle);
    await assert.rejects(call(f,'g3'));
    assert.deepEqual(page.typed,[]);
  });
}

test('the same owner re-claiming its active tab keeps the lease id and fence and extends expiry', async t => {
  const f = await fixture(t, async () => ({ ok: true }));
  const herder = { principal: 'owner/client:herder-chatgpt' };
  const first = await f.service.callTool('browser_tab_claim', { tabId: 1, owner: 'herder-chatgpt' }, herder);
  const again = await f.service.callTool('browser_tab_claim', { tabId: 1, owner: 'herder-chatgpt' }, herder);
  assert.equal(again.leaseId, first.leaseId, 'same owner keeps its lease token');
  assert.equal(again.fence, first.fence, 'same owner does not advance the fence');
  assert.ok(again.expiresAt >= first.expiresAt, 'the lease is renewed');
});

test('a live lease of another owner is not taken without force, and the refusal names its holder', async t => {
  const f = await fixture(t, async () => ({ ok: true }));
  const held = await f.service.callTool('browser_tab_claim', { tabId: 1, owner: 'herder-chatgpt' },
    { principal: 'owner/client:herder-chatgpt-maha-srv' });
  await assert.rejects(f.service.callTool('browser_tab_claim', { tabId: 1, owner: 'rc2-inspect' },
    { principal: 'owner/client:rc2-lead-0323' }), error => {
    assert.equal(error.code, 'TAB_LEASED');
    assert.equal(error.details.owner, 'herder-chatgpt');
    assert.equal(error.details.holder, 'owner/client:herder-chatgpt-maha-srv');
    assert.equal(error.details.fence, held.fence);
    assert.equal(Object.hasOwn(error.details, 'leaseId'), false, 'the refusal never reveals the lease token');
    return true;
  });
  await assert.rejects(f.service.callTool('browser_tab_claim', { tabId: 1, owner: 'rc2-inspect' },
    { principal: 'owner/client:herder-chatgpt-maha-srv' }), { code: 'TAB_LEASED' }, 'same full principal, other owner label');
  const taken = await f.service.callTool('browser_tab_claim', { tabId: 1, owner: 'rc2-inspect', force: true },
    { principal: 'owner/client:rc2-lead-0323' });
  assert.equal(taken.fence, held.fence + 1, 'an explicit force takes the tab and advances the fence');
});

test('a tab action without a lease takes a short implicit lease that an explicit claim of the same credential takes over', async t => {
  const f = await fixture(t, async () => ({ ok: true }));
  const before = Date.now();
  const result = await f.service.callTool('browser_evaluate', { tabId: 1, expression: '1' }, { principal: 'owner/client:diagnostic' });
  assert.ok(result.implicitLease, 'the reply reports the implicit lease');
  assert.ok(result.implicitLease.expiresAt <= before + 5 * 60 * 1000 + 1000, 'an implicit lease is short, not six hours');
  assert.equal(Object.hasOwn(result.implicitLease, 'leaseId'), false);
  const row = f.service.store.row('test-browser', 1);
  assert.ok(row.ttl_ms <= 5 * 60 * 1000);
  const runner = await f.service.callTool('browser_tab_claim', { tabId: 1, owner: 'autopilot-runner' }, { principal: 'owner/client:herder-runner' });
  assert.ok(runner.fence > row.fence, 'the explicit claim takes the implicit lease without force');
  await assert.rejects(f.service.callTool('browser_tab_claim', { tabId: 1, owner: 'other' }, { principal: 'owner/client:diagnostic' }),
    { code: 'TAB_LEASED' }, 'explicit leases stay protected');
});

test('an implicit lease of one client does not block the same client claiming with an owner label', async t => {
  const f = await fixture(t, async () => ({ ok: true }));
  await f.service.callTool('browser_cdp', { tabId: 1, method: 'Runtime.evaluate', params: { expression: '1' } }, { principal: 'owner/client:herder-runner' });
  const claimed = await f.service.callTool('browser_tab_claim', { tabId: 1, owner: 'autopilot-runner' }, { principal: 'owner/client:herder-runner' });
  assert.equal(claimed.owner, 'autopilot-runner');
});
