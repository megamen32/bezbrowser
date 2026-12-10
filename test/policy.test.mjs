import test from 'node:test';
import assert from 'node:assert/strict';
import {createSitePolicy,normalizePolicy,originMatches,parseOriginPattern,policyDecision,POLICY_KEY,PAUSED_KEY} from '../extension/site-policy.js';

const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const clone=value=>structuredClone(value);
function fixture({policy={},paused={},rules=[]}={}) {
  const listeners=new Set(),events=[],updates=[],hooks={};
  const storage={[POLICY_KEY]:clone(policy),[PAUSED_KEY]:clone(paused)};
  const state={rules:clone(rules),inFlight:0,maxInFlight:0,url:'https://allowed.example/page'};
  const change=(key,value)=>{
    const oldValue=storage[key];storage[key]=clone(value);
    for(const listener of listeners)listener({[key]:{oldValue:clone(oldValue),newValue:clone(value)}},'local');
  };
  async function native(fn) {
    state.inFlight++;state.maxInFlight=Math.max(state.maxInFlight,state.inFlight);
    try {return await fn();} finally {state.inFlight--;}
  }
  const chrome={storage:{local:{
    async get(){const result=clone(storage);await hooks.storageGet?.();return result;},
    async set(value){await hooks.storageSet?.(value);for(const [key,item]of Object.entries(value))change(key,item);},
  },onChanged:{addListener:fn=>listeners.add(fn),removeListener:fn=>listeners.delete(fn)}},
  tabs:{async get(id){await hooks.tabGet?.();return {id,url:state.url};}},
  declarativeNetRequest:{
    getSessionRules:()=>native(async()=>{await hooks.networkGet?.();return clone(state.rules);}),
    updateSessionRules:args=>native(async()=>{
      updates.push(clone(args));await hooks.networkUpdate?.(args);
      state.rules=state.rules.filter(rule=>!args.removeRuleIds.includes(rule.id)).concat(clone(args.addRules));
    }),
  }};
  let time=1000;
  const policyApi=createSitePolicy({chrome,now:()=>time,emit:(name,data)=>events.push({name,data})});
  return {api:policyApi,chrome,state,storage,change,hooks,events,updates,listeners,setTime:value=>time=value};
}
const command=(operation='dom.action',args={})=>({operation,args:{tabId:1,...args}});

test('strict origin policy refuses unscoped extension download redirects but leaves page download observation available',async t=>{
  const f=fixture({policy:{rules:[{origin:'https://denied.example',decision:'deny'}]}});t.after(()=>f.api.dispose());
  await assert.rejects(f.api.check(command('files.download',{action:'start',url:'https://allowed.example/file'})),{code:'POLICY_UNSCOPED_DOWNLOAD'});
  await f.api.check(command('files.arm',{kind:'download'}));
  await f.api.check(command('files.download',{action:'cancel',downloadId:1}));
  await f.api.manage({action:'set',policy:{defaultDecision:'allow'}});
  await f.api.check(command('files.download',{url:'https://allowed.example/file'}));
});
function requestDecision(rules,url,tabId=1) {
  const matches=rules.filter(rule=>rule.condition.tabIds?.includes(tabId)&&
    rule.condition.resourceTypes?.includes('main_frame')&&
    (rule.condition.urlFilter==='*'||new RegExp(rule.condition.regexFilter).test(url)));
  matches.sort((a,b)=>b.priority-a.priority);
  return matches[0]?.action.type??'allow';
}

test('policy origins have exact schemes, canonical/default ports, bounded host wildcards and blob origins',()=>{
  assert.equal(originMatches('https://Example.COM:443','https://example.com/a?x=1'),true);
  assert.equal(originMatches('https://example.com','https://example.com:444/'),false);
  assert.equal(originMatches('http://example.com:8080','http://example.com:8080/path'),true);
  assert.equal(originMatches('http://example.com:8080','http://example.com/'),false);
  assert.equal(originMatches('https://example.com','http://example.com/'),false);
  assert.equal(originMatches('https://example.com','https://sub.example.com/'),false);
  assert.equal(originMatches('https://*.example.com','https://example.com/'),true);
  assert.equal(originMatches('https://*.example.com','https://one.two.example.com/'),true);
  assert.equal(originMatches('https://*.example.com','https://notexample.com/'),false);
  assert.equal(originMatches('https://*.example.com','https://example.com.evil.test/'),false);
  assert.equal(originMatches('https://example.com','blob:https://example.com/id'),true);
  assert.equal(originMatches('https://example.com','https://example.com@evil.test/'),false);
  assert.equal(originMatches('http://[::1]:8080','http://[::1]:8080/page'),true);
  for(const origin of ['https://example.com/path','https://u:p@example.com','https://example.com?q=1','https://example.com#fragment','https://exa*mple.com','https://*.com','https:example.com','https://example.com\\','file:///tmp/x'])
    assert.throws(()=>parseOriginPattern(origin),{code:'INVALID_POLICY'},origin);
});

test('all applicable deny rules win over exact allows, operation allows and default decisions',()=>{
  const policy=normalizePolicy({defaultDecision:'deny',rules:[
    {origin:'https://*.example.com',decision:'deny',operations:['dom.*']},
    {origin:'https://allowed.example.com',decision:'allow'},
  ],operations:{'dom.action':'allow'}});
  assert.equal(policyDecision(policy,'dom.action','https://allowed.example.com/'),'deny');
  assert.equal(policyDecision(policy,'dom.read','https://allowed.example.com/'),'deny');
  assert.equal(policyDecision(policy,'content.read','https://allowed.example.com/'),'allow');
  assert.equal(policyDecision(policy,'content.read','https://elsewhere.test/'),'deny');
  assert.equal(policyDecision(normalizePolicy({operations:{'dom.*':'deny','dom.action':'allow'}}),'dom.action','https://allowed.example/'),'deny');
  assert.equal(policyDecision(normalizePolicy({operations:{'*':'deny','dom.action':'allow'}}),'dom.action','https://allowed.example/'),'deny');
  assert.equal(policyDecision(normalizePolicy({operations:{dom:'deny'}}),'dom.action','https://allowed.example/'),'deny');
  assert.equal(policyDecision(normalizePolicy({operations:{dom:'deny'}}),'domain.action','https://allowed.example/'),'allow');
  for(const policy of [{rules:[null]},{rules:[{}]},{rules:[{origin:'*',decision:'deny',operations:['dom*']}]},{operations:{'dom..action':'deny'}}])
    assert.throws(()=>normalizePolicy(policy),{code:'INVALID_POLICY'});
});

test('same-process and OOPIF frame checks use target origin, including inherited about:blank',async t=>{
  const f=fixture({policy:{rules:[{origin:'https://denied.example',decision:'deny'}]}});t.after(()=>f.api.dispose());
  await f.api.check(command());
  await assert.rejects(f.api.checkFrame(command(),{}, {id:'same-process-child',url:'https://denied.example/frame'}),{code:'POLICY_DENIED'});
  await assert.rejects(f.api.checkFrame(command(),{}, {id:'oopif-child',url:'https://denied.example/frame',sessionId:'child'}),{code:'POLICY_DENIED'});
  await assert.rejects(f.api.checkFrame(command(),{}, {id:'srcdoc',url:'about:srcdoc',securityOrigin:'https://denied.example'}),{code:'POLICY_DENIED'});
  await f.api.checkFrame(command(),{}, {id:'blank',url:'about:blank',securityOrigin:'https://allowed.example'});
  await assert.rejects(f.api.checkFrame(command(),{}, {id:'opaque',url:'data:text/html,test',securityOrigin:'://'}),{code:'POLICY_FRAME_UNKNOWN'});
  await f.api.checkFrame(command(),{}, {id:'blob',url:'blob:https://allowed.example/id'});
});

test('origin restrictions reject arbitrary CDP/JS regardless of rawCdp allow, while default remains compatible',async t=>{
  const f=fixture();t.after(()=>f.api.dispose());
  await f.api.check(command('cdp',{method:'Runtime.evaluate',params:{expression:'1'}}));
  await f.api.check(command('evaluate',{expression:'1'}));
  await f.api.manage({action:'set',policy:{rules:[{origin:'https://denied.example',decision:'deny'}],operations:{rawCdp:'allow',evaluate:'allow'}}});
  for(const operation of ['cdp','evaluate'])await assert.rejects(f.api.check(command(operation)),{code:'POLICY_UNSCOPED_AUTOMATION'});
  await f.api.manage({action:'set',policy:{operations:{rawCdp:'deny'}}});
  await assert.rejects(f.api.check(command('cdp')),{code:'POLICY_DENIED'});
  await f.api.check(command('evaluate'));
});

test('current origin and every declared destination, window URL and WebMCP fromOrigin are checked',async t=>{
  const f=fixture({policy:{rules:[{origin:'https://denied.example',decision:'deny'}]}});t.after(()=>f.api.dispose());
  for(const args of [{url:'https://denied.example/x'},{update:{url:'https://denied.example/x'}},{url:['https://allowed.example','https://denied.example']},{fromOrigins:['https://allowed.example','https://denied.example']}])
    await assert.rejects(f.api.check(command('windows.manage',args)),{code:'POLICY_DENIED'});
  f.state.url='https://denied.example/current';
  await assert.rejects(f.api.check(command('dom.action',{url:'https://allowed.example'})),{code:'POLICY_DENIED'});
});

test('user pause is synchronous, survives a pending tab lookup, and prevents credential application',async t=>{
  const f=fixture();t.after(()=>f.api.dispose());await f.api.settle();
  const gate=deferred(),entered=deferred();
  f.hooks.tabGet=()=>{entered.resolve();return gate.promise;};
  const pending=f.api.check(command());await entered.promise;
  f.change(PAUSED_KEY,{'1':{paused:true,reason:'user'}});
  assert.throws(()=>f.api.checkPaused(command()),{code:'USER_PAUSED'});
  assert.throws(()=>f.api.checkPaused(command('auth.manage',{action:'apply'})),{code:'USER_PAUSED'});
  assert.throws(()=>f.api.checkPaused(command('auth.manage',{action:'request'})),{code:'USER_PAUSED'});
  for(const cmd of [command('session.takeover'),command('session.mark'),command('auth.manage',{action:'status'}),command('auth.manage',{action:'cancel'})])
    assert.doesNotThrow(()=>f.api.checkPaused(cmd));
  gate.resolve();await assert.rejects(pending,{code:'USER_PAUSED'});
  assert.deepEqual(f.events.filter(event=>event.name==='ui.control').map(event=>event.data.action),['pause']);
  f.change(PAUSED_KEY,{'1':{paused:false,reason:'user'}});await f.api.check(command());
  assert.deepEqual(f.events.filter(event=>event.name==='ui.control').map(event=>event.data.action),['pause','resume']);
});

test('startup removes orphan rules and native network rules match default/allow/deny/ports only on active leased tabs',async t=>{
  const unrelated={id:12,priority:1,action:{type:'block'},condition:{urlFilter:'unrelated'}};
  const f=fixture({rules:[unrelated,{id:700005,condition:{tabIds:[77]},action:{type:'block'}}],policy:{defaultDecision:'deny',rules:[
    {origin:'https://*.example.com',decision:'allow'},
    {origin:'https://private.example.com',decision:'deny'},
    {origin:'http://localhost:8181',decision:'allow'},
    {origin:'https://read-only.test',decision:'allow',operations:['dom.read']},
  ]}});t.after(()=>f.api.dispose());
  await f.api.settle();assert.deepEqual(f.state.rules,[unrelated]);
  await f.api.lease({tabId:1,expiresAt:2000});
  const rules=f.state.rules.filter(rule=>rule.id>=700000);
  for(const rule of rules){
    assert.deepEqual(rule.condition.tabIds,[1]);
    for(const type of ['main_frame','sub_frame','xmlhttprequest','ping','csp_report','websocket','webtransport','webbundle','other'])
      assert.ok(rule.condition.resourceTypes.includes(type),type+' must be enforced');
  }
  for(const url of ['https://example.com/','https://a.b.example.com/','https://example.com:443/x','http://localhost:8181/x'])
    assert.equal(requestDecision(rules,url),'allow',url);
  for(const url of ['https://private.example.com/','https://elsewhere.test/','https://example.com:444/','https://notexample.com/','https://example.com.evil.test/','http://localhost:8182/','https://read-only.test/'])
    assert.equal(requestDecision(rules,url),'block',url);
  assert.equal(requestDecision(rules,'https://private.example.com/',2),'allow');
  await f.api.manage({action:'set',policy:{operations:{'network.*':'deny',network:'allow'},rules:[{origin:'*',decision:'allow'}]}});
  assert.equal(requestDecision(f.state.rules.filter(rule=>rule.id>=700000),'https://example.com/'),'block');
  await f.api.lease({tabId:1,expiresAt:0});assert.deepEqual(f.state.rules,[unrelated]);
});

test('disconnect/clear during initialization cannot resurrect a lease',async t=>{
  const f=fixture({policy:{rules:[{origin:'*',decision:'deny'}]}});t.after(()=>f.api.dispose());
  const gate=deferred();f.hooks.storageGet=()=>gate.promise;
  const lease=f.api.lease({tabId:1,expiresAt:5000}),clear=f.api.clear();
  gate.resolve();await Promise.all([lease,clear]);await f.api.settle();
  assert.deepEqual(f.state.rules,[]);
  assert.ok(f.updates.every(update=>update.addRules.length===0));
});

test('DNR mutations serialize; revoke, tab removal, disconnect and disposal all clean up',async()=>{
  const f=fixture({policy:{rules:[{origin:'https://denied.example',decision:'deny'}]}});await f.api.settle();
  const gate=deferred(),entered=deferred();let block=true;
  f.hooks.networkUpdate=async()=>{if(block){block=false;entered.resolve();await gate.promise;}};
  const lease=f.api.lease({tabId:1,expiresAt:5000});await entered.promise;
  const second=f.api.lease({tabId:2,expiresAt:5000}),clear=f.api.clear();
  gate.resolve();await Promise.all([lease,second,clear]);
  assert.deepEqual(f.state.rules,[]);assert.equal(f.state.maxInFlight,1);
  await f.api.lease({tabId:1,expiresAt:5000});await f.api.lease({tabId:2,expiresAt:5000});
  await f.api.forgetTab(1);assert.deepEqual(f.state.rules[0].condition.tabIds,[2]);
  f.setTime(6000);await f.api.lease({tabId:2,expiresAt:5000});assert.deepEqual(f.state.rules,[]);
  f.setTime(1000);await f.api.lease({tabId:3,expiresAt:5000});assert.ok(f.state.rules.length);
  await f.api.dispose();assert.deepEqual(f.state.rules,[]);assert.equal(f.listeners.size,0);
  await assert.rejects(f.api.lease({tabId:4,expiresAt:5000}),{code:'POLICY_DISPOSED'});
  assert.deepEqual(f.state.rules,[]);
});

test('native rule failures block admission and policy.set can recover without a policy bypass',async t=>{
  const f=fixture();t.after(()=>f.api.dispose());await f.api.settle();
  f.hooks.networkUpdate=()=>{throw new Error('injected Chrome rule rejection');};
  await assert.rejects(f.api.lease({tabId:1,expiresAt:5000}),/rule rejection/);
  await assert.rejects(f.api.check(command()),{code:'POLICY_NETWORK_UNAVAILABLE'});
  await f.api.check(command('policy.manage'));
  f.hooks.networkUpdate=undefined;
  await f.api.manage({action:'set',policy:{rules:[{origin:'https://denied.example',decision:'deny'}]}});
  await f.api.check(command());assert.equal(requestDecision(f.state.rules,'https://denied.example/'),'block');
});

test('origin restrictions block saved and one-time arbitrary scripts', async t => {
  const f=fixture({policy:{rules:[{origin:'https://denied.example',decision:'deny'}]}});t.after(()=>f.api.dispose());
  await f.api.settle();
  for (const operation of ['evaluate', 'script.run'])
    await assert.rejects(f.api.check(command(operation)), { code: 'POLICY_UNSCOPED_AUTOMATION' });
});
