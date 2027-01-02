import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomBytes,createHmac} from 'node:crypto';
import WebSocket from 'ws';
import {mkdtemp,mkdir,writeFile,readFile,rm,cp,appendFile,rename} from 'node:fs/promises';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {hostname,tmpdir,userInfo} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const version='2026-07-28';
async function exercise(binary,withBrowser=false,{configure,verify}={}) {
  const dir=await mkdtemp(join(tmpdir(),'bez-http-'));
  const config=join(dir,'config.json'), token=randomBytes(32).toString('hex');
  const deviceKey=randomBytes(32).toString('hex');
  let child,closed;
  try {
    const extra=await configure?.(dir);
    await writeFile(config,JSON.stringify({host:'127.0.0.1',port:0,stateDir:join(dir,'state'),deviceKey,bearerToken:token,...extra}),{mode:0o600});
    const cmd=binary?[binary]:[process.execPath,fileURLToPath(new URL('../src/cli.mjs',import.meta.url))];
    child=spawn(cmd[0],[...cmd.slice(1),'serve','--config',config],{stdio:['ignore','ignore','pipe'],timeout:20000});
    closed=once(child,'close');closed.catch(()=>{});
    let base;
    for await(const line of createInterface({input:child.stderr})) {
      const m=line.match(/Listening on 127\.0\.0\.1:(\d+)/);if(m){base='http://127.0.0.1:'+m[1];break;}
    }
    assert.ok(base,'server did not start');
    const health=await (await fetch(base+'/health')).json();assert.equal(health.ok,true);
    assert.equal((await fetch(base+'/health',{headers:{origin:'https://foreign.invalid'}})).status,403);
    for(const auth of ['', 'Bearer wrong']) {
      const r=await fetch(base+'/mcp',{method:'POST',headers:{authorization:auth}});
      assert.equal(r.status,401);assert.equal(r.headers.get('www-authenticate'),'Bearer realm="bezbrowser"');
    }
    async function rpc(method,params={},modern=true,client='contract'){
      const headers={authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream','x-bezbrowser-client-id':'contract'};
      headers['x-bezbrowser-client-id']=client;
      if(modern){headers['mcp-protocol-version']=version;headers['mcp-method']=method;if(params.name)headers['mcp-name']=params.name;
        params={...params,_meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}}};}
      const r=await fetch(base+'/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:17,method,params})});
      assert.equal(r.headers.get('cache-control'),'no-store');
      const text=await r.text(),msg=JSON.parse(text.startsWith('{')?text:text.split('\n').find(l=>l.startsWith('data:')).slice(5));
      assert.equal(msg.id,17);return msg;
    }
    const init=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'contract',version:'1'}},false);
    assert.equal(init.result.protocolVersion,'2025-11-25');
    const catalog=await rpc('tools/list');
    const names=catalog.result.tools.map(tool=>tool.name);
    assert.ok(names.includes('browser_status'));
    assert.equal(names.includes('browser_webmcp'),!binary,'tab tools on Rust require a connected extension');
    const status=await rpc('tools/call',{name:'browser_status',arguments:{}});assert.deepEqual(status.result.structuredContent.browsers,[]);
    const unknown=await rpc('tools/call',{name:'unknown_tool',arguments:{}});assert.ok(unknown.error||unknown.result.isError);
    if(withBrowser==='chrome')await chrome(base,deviceKey,rpc,dir,Boolean(binary));
    else if(withBrowser==='extension-upgrade')await extensionUpgrade(base,deviceKey,rpc,dir,Boolean(binary));
    else if(withBrowser)await leases(base,deviceKey,rpc,Boolean(binary));
    await verify?.(rpc, dir, {base, deviceKey});
    return {health,init,catalog,status,unknown};
  } finally {
    child?.kill();try{await closed;}finally{await rm(dir,{recursive:true,force:true});}
  }
}

test('public HTTP contract: standalone CLI, auth, MCP schemas and empty state',async()=>{
  const baseline=await exercise();
  if(process.env.BEZ_CONTRACT_DUMP)await writeFile(process.env.BEZ_CONTRACT_DUMP,JSON.stringify(baseline));
  if(process.env.BEZ_RUST_BIN){
    const rust=await exercise(process.env.BEZ_RUST_BIN);
    // Node still publishes extension tools while offline. Compare every server-owned
    // declaration and the rest of the wire contract without copying Node's static catalog.
    const names=new Set(rust.catalog.result.tools.map(tool=>tool.name));
    baseline.catalog.result.tools=baseline.catalog.result.tools.filter(tool=>names.has(tool.name));
    assert.deepEqual(rust,baseline);
  }
});

const fixtureTabId=7;
const fixtureBrowserId='contract-browser';
const tabSchema=(name,properties={})=>({name,description:'Fixture',inputSchema:{
  type:'object',required:['tabId'],properties:{tabId:{type:'integer'},...properties},
}});

async function fixturePeer(base,key,bootId,tabTools,version,extension) {
  const ws=new WebSocket(base.replace('http:', 'ws:')+'/bridge');
  const receive=async()=>JSON.parse((await once(ws,'message',{signal:AbortSignal.timeout(3000)}))[0]);
  const proof=s=>createHmac('sha256',key).update(s).digest('hex');
  try {
    const {nonce}=await receive();
    const browserId=fixtureBrowserId;
    ws.send(JSON.stringify({type:'hello',protocol:1,browserId,bootId,tabTools,extensionVersion:version,
      proof:proof(`bezbrowser:v1:${nonce}:${browserId}:${bootId}`)}));
    const welcome=await receive();
    assert.equal(welcome.proof,proof(`bezbrowser:v1:welcome:${nonce}:${browserId}:${bootId}:${welcome.epoch}`));
    ws.on('message',raw=>{
      const command=JSON.parse(raw);
      if(command.type!=='command')return;
      let result;
      if(command.operation==='tool.call'){
        assert.ok(tabTools.some(tool=>tool.name===command.args.name),'call must target a tool declared by this generation');
        assert.equal(command.lease.tabId,fixtureTabId);
        result={bootId,tool:command.args.name};
      }else if(extension && command.operation==='extensions.get'){
        assert.equal(command.args.extensionId,extension.id);
        result=extension;
      }else{
        assert.equal(command.operation,'tabs.list');
        result=[{tabId:fixtureTabId,url:'https://example.org/',title:'test',windowId:1}];
      }
      ws.send(JSON.stringify({type:'result',epoch:welcome.epoch,id:command.id,result}));
    });
    return ws;
  }catch(error){ws.terminate();throw error}
}

async function leases(base,key,rpc,rust){
  const legacy=tabSchema('browser_probe');
  const ws=await fixturePeer(base,key,'first',[legacy],'0.4.6');
  const call=async(name,client,args={})=>(await rpc('tools/call',{name,arguments:{
    browserId:fixtureBrowserId,tabId:fixtureTabId,...args,
  }},true,client)).result.structuredContent;
  try {
    const a=await call('browser_tab_claim','alice');assert.ok(a.leaseId,JSON.stringify(a));
    const renewal=await call('browser_tab_claim','alice',{leaseId:a.leaseId});assert.equal(renewal.fence,a.fence);assert.equal(renewal.leaseId,a.leaseId);
    assert.equal((await call('browser_tab_release','bob',{leaseId:a.leaseId})).error.code,'LEASE_REQUIRED');
    const refused=await call('browser_tab_claim','bob',{leaseId:'stale'});assert.equal(refused.error.code,'TAB_LEASED');assert.equal(refused.error.details.holder,'owner/client:alice');assert.equal(refused.error.details.leaseId,undefined);
    const b=await call('browser_tab_claim','bob',{leaseId:'stale',force:true});assert.ok(b.fence>a.fence);assert.notEqual(b.leaseId,a.leaseId);
    assert.equal((await call('browser_tab_release','bob',{leaseId:b.leaseId})).released,true);
    if(!rust)return;
    const listed=async()=>(await rpc('tools/list')).result.tools;
    const extended=tabSchema(legacy.name,{fixtureFlag:{type:'boolean'}});
    const added=tabSchema('browser_contract_new_tool');
    assert.deepEqual((await listed()).find(t=>t.name===legacy.name),legacy);
    assert.deepEqual(await call(legacy.name,'alice'),{bootId:'first',tool:legacy.name});
    assert.ok(!(await listed()).some(t=>t.name===added.name));

    // Same running binary throughout. Only the extension's hello and executor change.
    const upgraded=await fixturePeer(base,key,'second',[extended,added],'99.0.0');
    try{
      const list=await listed();
      assert.deepEqual(list.find(t=>t.name===legacy.name),extended);
      assert.deepEqual(list.find(t=>t.name===added.name),added);
      assert.deepEqual(await call(added.name,'alice'),{bootId:'second',tool:added.name});

      const rolledBack=await fixturePeer(base,key,'third',[legacy],'0.4.6');
      try{
        const list=await listed();
        assert.deepEqual(list.find(t=>t.name===legacy.name),legacy);
        assert.ok(!list.some(t=>t.name===added.name));
        const obsolete=await rpc('tools/call',{name:added.name,arguments:{browserId:fixtureBrowserId,tabId:fixtureTabId}});
        assert.equal(obsolete.error?.code,-32602);
        assert.deepEqual(await call(legacy.name,'alice'),{bootId:'third',tool:legacy.name});
      }finally{rolledBack.terminate()}
    }finally{upgraded.terminate()}
  }finally{ws.terminate()}
}

test('bridge-backed tab lease is bound to caller and generation',async()=>{
  await exercise(undefined,true);
  if(process.env.BEZ_RUST_BIN)await exercise(process.env.BEZ_RUST_BIN,true);
});

async function extensionUpgrade(base,deviceKey,rpc,dir,rust) {
  const ext=join(dir,'upgrade-extension'), profile=join(dir,'upgrade-profile');
  await cp(process.env.BEZ_CONTRACT_RELEASED_EXTENSION,ext,{recursive:true});
  await writeFile(join(ext,'bootstrap.json'),JSON.stringify({
    deviceKey,serverUrl:base.replace('http:', 'ws:')+'/bridge',browserLabel:'upgrade-fixture',
  }),{mode:0o600});
  const manifestPath=join(ext,'manifest.json');
  const manifest=JSON.parse(await readFile(manifestPath,'utf8'));
  assert.equal(manifest.version,'0.4.6','test input must be the pinned release extension');
  const url='data:text/html,'+encodeURIComponent('<title>Catalog proof</title>');
  const tool=`browser_contract_${randomBytes(8).toString('hex')}`;
  const call=async(name,args={})=>{
    const msg=await rpc('tools/call',{name,arguments:args});
    assert.ok(!msg.error&&!msg.result?.isError,JSON.stringify(msg));
    return msg.result.structuredContent;
  };
  const names=async()=>(await rpc('tools/list')).result.tools.map(t=>t.name);
  const launch=()=>{
    // Only the test child uses this temporary profile. The page and MCP/bridge
    // are local, and all other browser traffic is sent to an unused proxy.
    const child=spawn(process.env.BEZ_CONTRACT_CHROME,[
      '--headless=new','--no-sandbox','--disable-dev-shm-usage','--disable-background-networking',
      '--disable-component-update','--disable-sync','--no-first-run','--no-default-browser-check',
      '--proxy-server=http://127.0.0.1:9',`--user-data-dir=${profile}`,
      `--disable-extensions-except=${ext}`,`--load-extension=${ext}`,url,
    ],{stdio:'ignore'});
    const closed=once(child,'close');closed.catch(()=>{});
    return {child,closed};
  };
  const stop=async({child,closed})=>{
    child.kill();
    await closed;
  };
  const registered=async({child},before)=>{
    const deadline=Date.now()+10_000;
    while(Date.now()<deadline) {
      assert.equal(child.exitCode,null,'fixture Chromium exited before registering');
      const browser=(await call('browser_status')).browsers[0];
      if(browser&&browser.epoch!==before?.epoch) {
        const tabs=await call('browser_tabs',{browserId:browser.browserId,action:'list'});
        const tab=tabs.tabs.find(item=>item.url===url&&item.title==='Catalog proof');
        if(tab)return {browser,args:{browserId:browser.browserId,tabId:tab.tabId??tab.id}};
      }
      await delay(50);
    }
    assert.fail('timed out waiting for fixture browser connection and test tab');
  };
  const current=launch();
  let first;
  try {
    first=await registered(current);
    assert.ok(first.browser.epoch);
    assert.equal(first.browser.extensionVersion,manifest.version);
    assert.equal((await call('browser_evaluate',{...first.args,expression:'document.title'})).result.value,'Catalog proof');
    assert.ok(!(await names()).includes(tool));
  } finally { await stop(current); }

  // Update only the fixture extension. The pre-existing server process, its
  // bearer, its port, and its state directory are unchanged.
  const schema={name:tool,description:'Read the fixture title',inputSchema:{
    type:'object',properties:{tabId:{type:'integer'}},required:['tabId'],
  }};
  await appendFile(join(ext,'tab-tools.js'),`
    registerTabTool(${JSON.stringify(schema)},async(step)=>({
      title:(await step('evaluate',{expression:'document.title'})).result.value,
    }));
  `);
  // Force Chromium to register a fresh worker for the new unpacked version.
  // A manifest version bump alone can leave the old cached module graph active.
  const worker='background-upgrade.js';
  await rename(join(ext,manifest.background.service_worker),join(ext,worker));
  await writeFile(manifestPath,JSON.stringify({...manifest,version:'0.4.7',
    background:{...manifest.background,service_worker:worker},
  }));
  const upgraded=launch();
  try {
    const next=await registered(upgraded,first.browser);
    assert.equal(next.browser.browserId,first.browser.browserId);
    assert.notEqual(next.browser.epoch,first.browser.epoch);
    assert.equal(next.browser.extensionVersion,'0.4.7');
    assert.equal((await call('browser_evaluate',{...next.args,expression:'document.title'})).result.value,'Catalog proof');
    if(rust) {
      assert.ok((await names()).includes(tool),'running Rust server did not discover the new declaration');
      assert.deepEqual(await call(tool,next.args),{title:'Catalog proof'});
    } else {
      // The shipped Node server does not implement extension-defined dispatch.
      // A newer hello must still connect and run the shared tool above.
      assert.ok(!(await names()).includes(tool));
      const unknown=await rpc('tools/call',{name:tool,arguments:next.args});
      assert.ok(unknown.error||unknown.result?.isError,JSON.stringify(unknown));
    }
  } finally { await stop(upgraded); }
}

test('real Chromium: released extension and extension-only tool upgrade',{
  skip:!process.env.BEZ_CONTRACT_CHROME||!process.env.BEZ_CONTRACT_RELEASED_EXTENSION,
},async()=>{
  await exercise(undefined,'extension-upgrade');
  if(process.env.BEZ_RUST_BIN)await exercise(process.env.BEZ_RUST_BIN,'extension-upgrade');
});

async function chrome(base,deviceKey,rpc,dir,rust){
  const ext=join(dir,'extension');await cp(new URL('../extension',import.meta.url),ext,{recursive:true});
  if(rust)await appendFile(join(ext,'tab-tools.js'),`
    const snapshot=tabTools.get('browser_snapshot').schema;
    snapshot.inputSchema.properties.fixtureOption={type:'boolean'};
    registerTabTool({...snapshot,name:'browser_fixture_title'},async(step)=>({title:(await step('evaluate',{expression:'document.title'})).result.value}));`);
  await writeFile(join(ext,'bootstrap.json'),JSON.stringify({deviceKey,serverUrl:base.replace('http:', 'ws:')+'/bridge',browserLabel:'contract'}),{mode:0o600});
  const site=createServer((_,res)=>{res.setHeader('content-type','text/html');res.end(`<title>QA</title><button id="btn" onclick="document.title='clicked'">click</button><script>document.modelContext.registerTool({name:'proof',description:'test',inputSchema:{type:'object',properties:{}},execute:async()=>({title:document.title})});document.title='ready'</script>`)});
  site.listen(0,'127.0.0.1');await once(site,'listening');const url=`http://127.0.0.1:${site.address().port}/`;
  const proc=spawn(process.env.BEZ_CONTRACT_CHROME,['--headless=new','--disable-background-networking','--no-first-run','--no-default-browser-check','--proxy-server=http://127.0.0.1:9','--enable-features=WebMCP','--user-data-dir='+join(dir,'profile'),'--disable-extensions-except='+ext,'--load-extension='+ext,url],{stdio:'ignore'});
  const closed=once(proc,'close');closed.catch(()=>{});
  try{
    const call=async(name,args,client)=>{const msg=await rpc('tools/call',{name,arguments:args},true,client);assert.ok(!msg.error,JSON.stringify(msg.error));return msg.result.structuredContent};
    let browserId,tab;
    for(let i=0;i<80&&!tab;i++){
      browserId=(await call('browser_status',{})).browsers[0]?.browserId;
      if(browserId)tab=(await call('browser_tabs',{browserId,action:'list'})).tabs.find(t=>t.url===url&&t.title==='ready');
      if(!tab)await delay(100);
    }
    assert.ok(tab,'Chrome did not register the fixture tab');const tabId=tab.tabId??tab.id;
    const {leaseId}=await call('browser_tab_claim',{browserId,tabId});assert.ok(leaseId);
    const own={browserId,tabId,leaseId};
    if(rust){
      const tools=(await rpc('tools/list')).result.tools;
      assert.ok(tools.some(t=>t.name==='browser_fixture_title'),'extension-only tool is missing');
      assert.equal(tools.find(t=>t.name==='browser_snapshot').inputSchema.properties.fixtureOption?.type,'boolean');
      assert.deepEqual(await call('browser_fixture_title',own),{title:'ready'});
    }
    const before=(await call('browser_tabs',{browserId,action:'list'})).tabs.map(t=>t.tabId);
    const clicked=await call('browser_click',{browserId,tabId,selector:'#btn'},'other');assert.ok(!clicked?.error,JSON.stringify(clicked?.error));
    const registry=await call('browser_webmcp',{...own,action:'discover'});
    assert.ok(registry.tools,JSON.stringify(registry.error));const tool=registry.tools.find(t=>t.name==='proof');assert.ok(tool);
    const result=await call('browser_webmcp',{...own,action:'invoke',generation:registry.generation,toolId:tool.id,arguments:{}});
    assert.equal(result.output.title,'clicked');
    const run=async(name,args)=>{const out=await call(name,{...own,...args});assert.ok(!out?.error,JSON.stringify(out?.error));return out};
    await run('browser_evaluate',{expression:`document.body.insertAdjacentHTML('beforeend','<input id="q">');true`});
    await run('browser_type',{selector:'#q',text:'proofX'});
    assert.equal((await run('browser_scroll',{selector:'#q'})).inViewport,true);
    await run('browser_key',{key:'Backspace',selector:'#q',leaseId:'stale'});
    await run('browser_tab_release',{});
    const snapshot=await run('browser_snapshot',{});
    assert.ok(snapshot.nodes.some(n=>n.value==='proof'));
    assert.deepEqual((await call('browser_tabs',{browserId,action:'list'})).tabs.map(t=>t.tabId),before);
    await run('browser_evaluate',{expression:`document.body.insertAdjacentHTML('beforeend','<form><input id="send"><button>Send</button></form>');document.forms[0].onsubmit=e=>{e.preventDefault();document.body.insertAdjacentHTML('beforeend','<p>once</p>')};true`});
    const send={selector:'#send',text:'once',submit:true,confirmationSelector:'p',requestId:'once'};
    for(let n=0;n<2;n++)assert.equal((await run('browser_type',send)).submitted,true);
    assert.equal((await call('browser_type',{...own,...send,text:'changed'})).error.code,'IDEMPOTENCY_CONFLICT');
    assert.equal((await run('browser_evaluate',{expression:`document.querySelectorAll('p').length`})).result.value,1);
    const shot=await rpc('tools/call',{name:'browser_screenshot',arguments:own},true);
    const image=shot.result.content.find(x=>x.type==='image');
    assert.equal(image?.mimeType,'image/png',JSON.stringify(shot.result.structuredContent?.error));
    assert.equal(Buffer.from(image.data,'base64').subarray(1,4).toString(),'PNG');
    const create={browserId,action:'create',url:url+'extra',requestId:'extra'};
    const extra=await call('browser_tabs',create);
    assert.ok(extra.tab?.tabId,JSON.stringify(extra.error));
    assert.equal((await call('browser_tabs',create)).tab.tabId,extra.tab.tabId);
    const target={browserId,tabId:extra.tab.tabId};
    assert.equal((await call('browser_tabs',{...target,action:'update',active:true})).active,true);
    assert.equal((await call('browser_tabs',{...target,action:'close'})).closed,true);
    assert.deepEqual((await call('browser_tabs',{browserId,action:'list'})).tabs.map(t=>t.tabId),before);
    await run('browser_navigate',{url:url+'next'});
    assert.ok((await call('browser_tabs',{browserId,action:'list'})).tabs.some(t=>t.url===url+'next'));
  }finally{proc.kill();await closed;site.close()}
}

test('real Chrome: advisory leases preserve the tab and typed state',{skip:!process.env.BEZ_CONTRACT_CHROME},async()=>{
  await exercise(undefined,'chrome');
  if(process.env.BEZ_RUST_BIN)await exercise(process.env.BEZ_RUST_BIN,'chrome');
});

test('native profile list discovers live profiles and probe uses the existing one-shot worker',async()=>{
  const extensionId='a'.repeat(32);
  const configure=async(dir)=>{
    const userDataDir=join(dir,'browser-data'),directory='Default';
    const executable=join(dir,'fixture-browser');
    await mkdir(join(userDataDir,directory),{recursive:true});
    // The worker verifies --version and reads profile files. No Chrome is launched.
    await writeFile(executable,'#!/bin/sh\n[ "$1" = "--version" ] || exit 1\nprintf "Google Chrome 140.0.0.0\\n"\n',{mode:0o700});
    await writeFile(join(userDataDir,directory,'Preferences'),JSON.stringify({
      extensions:{settings:{[extensionId]:{state:1,location:4,manifest:{name:'Fixture',version:'1.0'}}}},
    }));
    const profile={id:'fixture',nativeId:'physical-fixture',browserId:'fixture-browser',userDataDir,directory,executable,
      expectedHost:hostname(),expectedUid:userInfo().uid,
      executor:{command:process.execPath,args:[fileURLToPath(new URL('../scripts/extension-worker.mjs',import.meta.url))]},
    };
    return {extensionProfiles:[profile,{...profile,id:'unbound',browserId:'unbound-browser',expectedHost:hostname()+'-wrong'}]};
  };
  const verify=async(rpc,dir)=>{
    const userDataDir=join(dir,'browser-data'), localState=join(userDataDir,'Local State');
    const list=async(args={})=>{
      const reply=await rpc('tools/call',{name:'browser_profiles',arguments:args});
      assert.ok(reply.result?.structuredContent?.profiles,JSON.stringify(reply));
      return reply.result.structuredContent;
    };
    const configured={
      profileId:'fixture',nativeId:'physical-fixture',browserId:'fixture-browser',
      host:hostname(),uid:userInfo().uid,browser:'chrome',userDataDir,directory:'Default',
      nativeExecutorConfigured:true,browserConnected:false,restartScope:'browser',
      fileUpdateScope:'extension',lifecycle:'ordinary',
    };
    const base={profiles:[configured,{...configured,profileId:'unbound',browserId:'unbound-browser',
      host:hostname()+'-wrong'}],browsersWithoutNativeExecutor:[],localServerRequired:false};
    assert.deepEqual(await list({action:'list'}),base);
    await writeFile(localState,JSON.stringify({profile:{info_cache:{
      Default:{name:'Configured'},'Profile 1':{name:'New profile'},
    }}}));
    assert.deepEqual(await list(),{...base,profiles:[...base.profiles,{
      profileId:'Profile 1',directory:'Profile 1',userDataDir,name:'New profile',
      browserConnected:false,nativeExecutorConfigured:false,restartScope:'browser',
      fileUpdateScope:'extension',discovered:true,
    }]});
    await writeFile(localState,'not JSON');
    assert.deepEqual(await list({action:'list'}),base);

    const probe=async(args)=>{
      const reply=await rpc('tools/call',{name:'browser_profiles',arguments:{action:'probe',...args}});
      assert.ok(reply.result?.structuredContent,JSON.stringify(reply));
      return reply.result;
    };
    const {structuredContent:result}=await probe({profileId:'fixture',browserId:'fixture-browser'});
    assert.equal(result.profileId,'fixture');
    assert.equal(result.browserId,'fixture-browser');
    assert.equal(result.profile.id,'physical-fixture');
    assert.equal(result.profile.browserVersion,'140.0.0.0');
    assert.equal(result.closed,true);
    assert.deepEqual(result.extensions.map(({extensionId:id,version,enabled})=>({id,version,enabled})),
      [{id:extensionId,version:'1.0',enabled:true}]);
    for (const [arguments_,code] of [
      [{profileId:'fixture',browserId:'unbound-browser'},'PROFILE_IDENTITY_MISMATCH'],
      [{profileId:'unbound'},'HOST_MISMATCH'],
    ]) {
      const rejected=await probe(arguments_);
      assert.equal(rejected.isError,true);
      assert.equal(rejected.structuredContent.error.code,code);
    }
  };
  await exercise(undefined,false,{configure,verify});
  if(process.env.BEZ_RUST_BIN)await exercise(process.env.BEZ_RUST_BIN,false,{configure,verify});
});

test('native extension receipts survive a daemon change without restarting Chrome',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'bez-native-receipts-'));
  try {
    const userDataDir=join(dir,'browser-data'),directory='Default';
    const executable=join(dir,'fixture-browser');
    const stateDir=join(dir,'worker-state');
    const extensionId='a'.repeat(32);
    await mkdir(join(userDataDir,directory),{recursive:true});
    await writeFile(executable,'#!/bin/sh\n[ "$1" = "--version" ] || exit 1\nprintf "Google Chrome 140.0.0.0\\n"\n',{mode:0o700});
    const profile={id:'fixture',userDataDir,directory,executable,stateDir,expectedHost:hostname(),expectedUid:userInfo().uid,
      executor:{command:process.execPath,args:[fileURLToPath(new URL('../scripts/extension-worker.mjs',import.meta.url))]}};
    const configure=()=>({extensionProfiles:[profile,
      {...profile,id:'wrong-host',expectedHost:hostname()+'-wrong'},
      {...profile,id:'unsupported-browser',browser:'chromium'},
    ]});
    let journal;
    const run=async(binary,requestId,previousRequestId)=>exercise(binary,false,{configure,verify:async rpc=>{
      const call=async(args,client='contract')=>{
        const reply=await rpc('tools/call',{name:'browser_extensions',arguments:args},true,client);
        assert.ok(reply.result?.structuredContent,JSON.stringify(reply));
        return reply.result;
      };
      const selection={profileId:'fixture'};
      const receipt=async(id,client)=>call({action:'status',...selection,requestId:id},client);
      if(previousRequestId){
        const crossDaemon=await receipt(previousRequestId);
        assert.equal(crossDaemon.structuredContent.status,'completed');
        assert.equal((crossDaemon.structuredContent.result.native??crossDaemon.structuredContent.result).extensionId,extensionId);
      }
      const uninstall={action:'uninstall',...selection,requestId,extensionId};
      const first=await call(uninstall);
      assert.equal(first.isError,undefined,JSON.stringify(first));
      assert.equal(first.structuredContent.native.idempotentNoop,true);
      assert.equal(first.structuredContent.native.uninstalled,true);
      const journalPath=first.structuredContent.native.journalPath;
      const before=await readFile(journalPath,'utf8');
      if(!binary)journal={path:journalPath,bytes:before};

      assert.equal((await receipt(requestId)).structuredContent.status,'completed');
      const foreign=await receipt(requestId,'another-client');
      assert.equal(foreign.structuredContent.status,'unknown');
      assert.equal(foreign.structuredContent.error.code,'REQUEST_NOT_FOUND');
      const duplicate=await call(uninstall);
      assert.equal(duplicate.structuredContent.native.uninstalled,true);

      const conflict=await call({...uninstall,extensionId:'b'.repeat(32)});
      assert.equal(conflict.isError,true);
      assert.equal(conflict.structuredContent.error.code,'IDEMPOTENCY_CONFLICT');
      assert.equal(await readFile(journalPath,'utf8'),before);

      const unbound=await call({action:'install',profileId:'wrong-host',requestId:'host-rejected',source:join(dir,'package')});
      assert.equal(unbound.isError,true);
      assert.equal(unbound.structuredContent.error.code,'HOST_MISMATCH');

      const installId=requestId+'-install';
      const rejected=await call({action:'install',profileId:'unsupported-browser',requestId:installId,source:join(dir,'package')});
      assert.equal(rejected.isError,true);
      assert.equal(rejected.structuredContent.error.code,'FAST_INSTALL_UNAVAILABLE');
      const failed=await call({action:'status',profileId:'unsupported-browser',requestId:installId});
      assert.equal(failed.structuredContent.status,'failed');
      assert.equal(failed.structuredContent.error.code,'FAST_INSTALL_UNAVAILABLE');
    }});
    await run(undefined,'node-receipt');
    if(process.env.BEZ_RUST_BIN){
      await run(process.env.BEZ_RUST_BIN,'rust-receipt','node-receipt');
      assert.equal(await readFile(journal.path,'utf8'),journal.bytes);
      await run(process.env.BEZ_RUST_BIN,'new-rust-receipt','rust-receipt');
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('browser_extensions reads only the selected live browser profile', async () => {
  const configure = dir => ({
    extensionProfiles: [
      {id: 'bound-profile', browserId: 'read-first'},
      {id: 'offline-profile', browserId: 'read-offline'},
      {id: 'local-only-profile'},
    ].map(profile => ({
      ...profile, userDataDir: dir, directory: 'Default', expectedHost: hostname(),
      expectedUid: userInfo().uid, executor: {command: process.execPath, args: []},
    })),
  });

  async function verify(rpc, _dir, {base, deviceKey}) {
    const sockets = [], commands = [];
    async function connect(browserId, extensionId) {
      const fixture = {id: extensionId, name: browserId, enabled: true};
      const ws = new WebSocket(base.replace('http:', 'ws:') + '/bridge');
      sockets.push(ws);
      const receive = async () => JSON.parse((await once(ws, 'message', {signal: AbortSignal.timeout(3000)}))[0]);
      const {nonce} = await receive();
      const bootId = 'legacy-fixture';
      const proof = createHmac('sha256', deviceKey).update(`bezbrowser:v1:${nonce}:${browserId}:${bootId}`).digest('hex');
      // Deliberately omit tabTools, as older extensions do.
      const welcomed = receive();
      ws.send(JSON.stringify({type: 'hello', protocol: 1, browserId, bootId, proof}));
      const welcome = await welcomed;
      assert.equal(welcome.type, 'welcome');
      ws.on('message', raw => {
        const {id, operation, args, type, lease} = JSON.parse(raw);
        if (type !== 'command') return;
        commands.push({browserId, operation, args, lease});
        const result = operation === 'extensions.list' ? [fixture] : fixture;
        ws.send(JSON.stringify({type: 'result', epoch: welcome.epoch, id, result}));
      });
      return fixture;
    }

    async function read(args) {
      const reply = await rpc('tools/call', {name: 'browser_extensions', arguments: args});
      assert.ok(reply.result, JSON.stringify(reply));
      return reply.result;
    }

    try {
      const offline = await read({action: 'list'});
      assert.equal(offline.isError, true);
      assert.equal(offline.structuredContent.error.code, 'BROWSER_OFFLINE');
      const first = await connect('read-first', 'a'.repeat(32));
      assert.deepEqual((await read({action: 'list'})).structuredContent, {value: [first]});

      const second = await connect('read-second', 'b'.repeat(32));
      for (const [args, code] of [
        [{action: 'list'}, 'BROWSER_REQUIRED'],
        [{action: 'list', profileId: 'bound-profile', browserId: 'read-second'}, 'PROFILE_IDENTITY_MISMATCH'],
        [{action: 'list', profileId: 'offline-profile'}, 'BROWSER_OFFLINE'],
        [{action: 'list', profileId: 'local-only-profile'}, 'BROWSER_NOT_BOUND'],
        [{action: 'get', browserId: 'read-second'}, 'EXTENSION_REQUIRED'],
      ]) {
        const rejected = await read(args);
        assert.equal(rejected.isError, true, JSON.stringify(rejected));
        assert.equal(rejected.structuredContent.error.code, code);
      }
      assert.deepEqual((await read({action: 'list', profileId: 'bound-profile'})).structuredContent, {value: [first]});
      assert.deepEqual((await read({action: 'get', browserId: 'read-second', extensionId: second.id})).structuredContent, second);
      assert.deepEqual(commands, [
        {browserId: 'read-first', operation: 'extensions.list', args: {}, lease: undefined},
        {browserId: 'read-first', operation: 'extensions.list', args: {}, lease: undefined},
        {browserId: 'read-second', operation: 'extensions.get', args: {extensionId: second.id}, lease: undefined},
      ]);
    } finally {
      for (const socket of sockets) socket.terminate();
    }
  }

  await exercise(undefined, false, {configure, verify});
  if (process.env.BEZ_RUST_BIN) await exercise(process.env.BEZ_RUST_BIN, false, {configure, verify});
});


test('native extension update requires an exact live metadata receipt', async () => {
  const extensionId='a'.repeat(32);
  const configure=async dir=>{
    const executor=join(dir,'fixture-executor.mjs');
    await writeFile(executor,`
      import fs from 'node:fs';
      const r=JSON.parse(fs.readFileSync(0,'utf8'));
      const journal=process.argv[2]+'.'+r.requestId;
      const previous=fs.existsSync(journal)?JSON.parse(fs.readFileSync(journal,'utf8')):null;
      const send=result=>process.stdout.write(JSON.stringify({ok:true,result}));
      if(r.action==='status'){
        send({requestId:r.requestId,status:previous?'completed':'unknown',...(previous?{result:previous}:{})});
      } else if(r.action==='update_files'){
        if(previous){
          send({...previous,idempotentReplay:true});
        } else {
          const receipt={requestId:r.requestId,action:'update_files',extensionId:r.extensionId,version:'2.0',
            enabled:true,reloadScope:'extension',reloadEvidence:{kind:'synthetic'},afterFingerprint:'0'.repeat(64)};
          fs.writeFileSync(journal,JSON.stringify(receipt),{flag:'wx'});
          fs.appendFileSync(process.argv[2],r.requestId+'\\n');
          send(receipt);
        }
      } else {
        throw Error('unexpected action');
      }
    `);
    await mkdir(join(dir,'package'));
    return {extensionProfiles:[{id:'bound',browserId:fixtureBrowserId,
      userDataDir:dir,directory:'Default',expectedHost:hostname(),expectedUid:userInfo().uid,
      executor:{command:process.execPath,args:[executor,join(dir,'calls')]}}]};
  };
  const verify=async(rpc,dir,{base,deviceKey})=>{
    const extension={id:extensionId,version:'2.0',enabled:true};
    const ws=await fixturePeer(base,deviceKey,'update-fixture',[],'0.4.6',extension);
    try {
      const args={action:'update',profileId:'bound',extensionId,requestId:'update-fixture',
        source:join(dir,'package'),updateMode:'files',verificationTimeoutMs:1000};
      const call=async arguments_=>(await rpc('tools/call',{name:'browser_extensions',arguments:arguments_})).result;
      const updated=await call(args);
      assert.equal(updated.isError,undefined,JSON.stringify(updated));
      assert.equal(updated.structuredContent.verification.live,'verified');
      assert.deepEqual(updated.structuredContent.verification.extension,extension);
      const before=await readFile(join(dir,'calls'),'utf8');
      const status=await call({action:'status',profileId:'bound',requestId:args.requestId,verificationTimeoutMs:1000});
      assert.equal(status.structuredContent.status,'completed',JSON.stringify(status));
      assert.equal(status.structuredContent.result.verification.live,'verified');
      assert.equal((await call(args)).structuredContent.verification.live,'verified');
      assert.equal(await readFile(join(dir,'calls'),'utf8'),before);
      extension.version='1.0';
      const mismatch=await call({...args,requestId:'mismatch'});
      assert.equal(mismatch.isError,true,JSON.stringify(mismatch));
      assert.equal(mismatch.structuredContent.error.code,'EXTENSION_VERIFY_MISMATCH');
      assert.notEqual(await readFile(join(dir,'calls'),'utf8'),before);
    } finally { ws.terminate(); }
  };
  await exercise(undefined,false,{configure,verify});
  if(process.env.BEZ_RUST_BIN)await exercise(process.env.BEZ_RUST_BIN,false,{configure,verify});
});
