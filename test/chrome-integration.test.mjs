import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { startServer } from '../src/server.mjs';

test('real Chromium extension: two agents, CDP actions, screenshots, Tasks and autonomous reconnect',
  { skip: !process.env.BEZBROWSER_CHROME, timeout: 45000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'bezbrowser-chrome-'));
    const config = { host:'127.0.0.1',port:0,stateDir:join(root,'state'),requestTimeoutMs:8000,deviceKey:randomBytes(32).toString('hex'),bearerToken:randomBytes(32).toString('hex') };
    let runtime = await startServer(config);
    const port = runtime.address.port;
    const extension = join(root,'extension'); cpSync(resolve('extension'),extension,{recursive:true});
    writeFileSync(join(extension,'bootstrap.json'),JSON.stringify({serverUrl:`ws://127.0.0.1:${port}/bridge`,deviceKey:config.deviceKey,browserLabel:'integration-chrome'}),{mode:0o600});
    const chromeArgs = [
      '--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage','--disable-background-networking',
      '--disable-component-update','--disable-sync','--no-first-run','--no-default-browser-check',
      `--user-data-dir=${join(root,'profile')}`,`--disable-extensions-except=${extension}`,`--load-extension=${extension}`,'about:blank',
    ];
    let chromeLog='';
    const launchChrome = () => {
      const process = spawn(globalThis.process.env.BEZBROWSER_CHROME,chromeArgs,{stdio:['ignore','ignore','pipe']});
      process.stderr.on('data',b=>{chromeLog=(chromeLog+b.toString()).slice(-12000);});
      process.on('error',error=>{chromeLog+=`\n${error.message}`;});
      return process;
    };
    let chrome=launchChrome();
    const stopChrome = async () => {
      if(chrome.exitCode!==null||chrome.signalCode!==null)return;
      const exited=once(chrome,'exit');chrome.kill('SIGTERM');
      await Promise.race([exited,new Promise(r=>setTimeout(r,2000))]);
      if(chrome.exitCode===null&&chrome.signalCode===null){chrome.kill('SIGKILL');await exited;}
    };
    t.after(async()=>{
      await stopChrome();
      await runtime.close();rmSync(root,{recursive:true,force:true});
    });
    const waitFor = async (fn,ms=12000) => {
      const end=Date.now()+ms;
      while(Date.now()<end){const value=await fn();if(value)return value;await new Promise(r=>setTimeout(r,50));}
      throw new Error(`Timed out waiting for Chrome. Browser log: ${chromeLog}`);
    };
    await waitFor(()=>runtime.service.bridge.list().length===1);
    t.diagnostic('Extension authenticated through its outbound WebSocket.');
    const browserId=runtime.service.bridge.list()[0].browserId;
    let nextId=0;
    async function rpc(method,params={},agent='agent-a',tasks=false){
      const name=method==='tools/call'?params.name:method.startsWith('tasks/')?params.taskId:undefined;
      const response=await fetch(`http://127.0.0.1:${port}/mcp`,{method:'POST',signal:AbortSignal.timeout(12000),headers:{
        authorization:`Bearer ${config.bearerToken}`,'content-type':'application/json',accept:'application/json, text/event-stream',
        'mcp-protocol-version':'2026-07-28','mcp-method':method,...(name?{'mcp-name':name}:{}),'x-bezbrowser-client-id':agent,
      },body:JSON.stringify({jsonrpc:'2.0',id:++nextId,method,params:{...params,_meta:{
        'io.modelcontextprotocol/protocolVersion':'2026-07-28',
        'io.modelcontextprotocol/clientCapabilities':tasks?{extensions:{'io.modelcontextprotocol/tasks':{}}}:{},
      }}})});
      assert.equal(response.status,200,await response.clone().text());
      const value=response.headers.get('content-type')?.includes('text/event-stream')
        ? (await response.text()).split('\n').filter(s=>s.startsWith('data:')).map(s=>JSON.parse(s.slice(5))).find(x=>Object.hasOwn(x,'id'))
        : await response.json();
      assert.ok(!value.error,JSON.stringify(value));return value.result;
    }
    async function call(name,args={},agent='agent-a',tasks=false){
      t.diagnostic(`Calling ${name}${args.action ? ` ${args.action}` : ''} for ${agent}.`);
      const result=await rpc('tools/call',{name,arguments:{browserId,...args}},agent,tasks);
      assert.ok(!result.isError,JSON.stringify(result));return result;
    }
    const html=label=>`data:text/html,${encodeURIComponent(`<title>${label}</title><input id="value"><button id="go" onclick="document.body.dataset.clicked='yes'">go</button><div id="remove">delete me</div>`)}`;
    const a=(await call('browser_tabs',{action:'create',url:html('Agent A'),owner:'agent-a'})).structuredContent;
    const b=(await call('browser_tabs',{action:'create',url:html('Agent B'),owner:'agent-b'},'agent-b')).structuredContent;
    const argsA={tabId:a.lease.tabId,leaseId:a.lease.leaseId};
    const argsB={tabId:b.lease.tabId,leaseId:b.lease.leaseId};
    await Promise.all([
      call('browser_type',{...argsA,selector:'#value',text:'value-a'}),
      call('browser_type',{...argsB,selector:'#value',text:'value-b'},'agent-b'),
    ]);
    const readA=(await call('browser_evaluate',{...argsA,expression:'document.querySelector("#value").value'})).structuredContent;
    const readB=(await call('browser_evaluate',{...argsB,expression:'document.querySelector("#value").value'},'agent-b')).structuredContent;
    assert.ok(JSON.stringify(readA).includes('value-a'),JSON.stringify(readA));assert.ok(JSON.stringify(readB).includes('value-b'),JSON.stringify(readB));
    const denied=await rpc('tools/call',{name:'browser_evaluate',arguments:{browserId,...argsA,expression:'1'}},'agent-b');
    assert.equal(denied.isError,true);assert.match(JSON.stringify(denied),/LEASE_REQUIRED/);
    await call('browser_click',{...argsA,selector:'#go'});
    const clicked=(await call('browser_evaluate',{...argsA,expression:'document.body.dataset.clicked'})).structuredContent;
    assert.ok(JSON.stringify(clicked).includes('yes'));
    await call('browser_cdp',{...argsA,method:'Runtime.evaluate',params:{expression:'document.querySelector("#remove").remove(); !document.querySelector("#remove")',returnByValue:true}});
    // These tools run through the same real WSS extension and exclusive lease.
    await call('browser_evaluate',{...argsA,expression:`(() => {
      document.body.insertAdjacentHTML('beforeend','<div style="height:2400px"></div><p id="attention" style="outline: 1px solid black">Selected fixture text</p>');
      window.scrollTo(0,0);
      document.activeElement.blur();
      const range=document.createRange(); range.selectNodeContents(document.querySelector('#attention'));
      getSelection().removeAllRanges(); getSelection().addRange(range);
    })()`});
    const selection=(await call('browser_selection',argsA)).structuredContent;
    assert.equal(selection.text,'Selected fixture text');
    assert.equal(selection.source,'document');
    const snapshot=(await call('browser_snapshot',argsA)).structuredContent;
    assert.ok(snapshot.nodes.some(node=>node.name==='Selected fixture text'));
    const scroll=(await call('browser_scroll',{...argsA,selector:'#attention'})).structuredContent;
    assert.equal(scroll.inViewport,true);
    const highlighted=(await call('browser_highlight',{...argsA,selector:'#attention',durationMs:1000})).structuredContent;
    assert.equal(highlighted.inViewport,true);
    const animated=(await call('browser_evaluate',{...argsA,expression:`document.querySelector('#attention').getAnimations().length`})).structuredContent;
    assert.equal(animated.result.value,1);
    await waitFor(async()=> {
      const r=(await call('browser_evaluate',{...argsA,expression:`document.querySelector('#attention').getAnimations().length === 0 && document.querySelector('#attention').style.outline === 'black solid 1px'`})).structuredContent;
      return r.result.value;
    });
    await call('browser_evaluate',{...argsA,expression:`(() => {const el=document.querySelector('#value');el.focus();el.setSelectionRange(0,5)})()`});
    const inputSelection=(await call('browser_selection',argsA)).structuredContent;
    assert.equal(inputSelection.text,'value');
    assert.equal(inputSelection.source,'input');
    await call('browser_evaluate',{...argsA,expression:`(() => {const el=document.querySelector('#value');el.type='password';el.focus();el.select()})()`});
    assert.equal((await call('browser_selection',argsA)).structuredContent.text,'');
    for (const [name,extra] of [['browser_highlight',{selector:'#attention'}],['browser_scroll',{selector:'#attention'}],['browser_selection',{}]]) {
      const foreign=await rpc('tools/call',{name,arguments:{browserId,...argsA,...extra}},'agent-b');
      assert.equal(foreign.isError,true); assert.match(JSON.stringify(foreign),/LEASE_REQUIRED/);
    }
    const missing=await rpc('tools/call',{name:'browser_scroll',arguments:{browserId,...argsA,selector:'#nonexistent'}});
    assert.equal(missing.isError,true); assert.match(JSON.stringify(missing),/Selector did not match/);
    const screenshot=await call('browser_screenshot',argsA);
    const image=screenshot.content.find(x=>x.type==='image');assert.equal(image.mimeType,'image/png');assert.equal(Buffer.from(image.data,'base64').subarray(1,4).toString(),'PNG');
    const extensions=(await call('browser_extensions',{action:'list'})).structuredContent;
    assert.match(JSON.stringify(extensions),/bezbrowser/i);
    const created=await call('browser_evaluate',{...argsA,expression:'new Promise(resolve => setTimeout(() => resolve("task-finished"), 80))',awaitPromise:true},'agent-a',true);
    assert.equal(created.resultType,'task');
    const completed=await waitFor(async()=>{const result=await rpc('tasks/get',{taskId:created.taskId},'agent-a',true);return result.status==='completed'?result:false;});
    assert.match(JSON.stringify(completed),/task-finished/);
    const pending=await call('browser_evaluate',{...argsA,expression:'document.title="native-task-running"; new Promise(()=>{})',awaitPromise:true},'agent-a',true);
    assert.equal(pending.resultType,'task');
    await waitFor(async()=>{
      const listed=await call('browser_tabs',{action:'list'});
      return listed.structuredContent.tabs.some(tab=>(tab.tabId??tab.id)===argsA.tabId&&tab.title==='native-task-running');
    });
    await rpc('tasks/cancel',{taskId:pending.taskId},'agent-a',true);
    const cancelled=await waitFor(async()=>{
      const result=await rpc('tasks/get',{taskId:pending.taskId},'agent-a',true);
      return result.status==='failed'?result:false;
    });
    assert.match(JSON.stringify(cancelled),/OUTCOME_UNKNOWN/);
    const nextOwner=(await call('browser_tab_claim',{tabId:argsA.tabId,force:true},'agent-b')).structuredContent;
    const recovered=await call('browser_evaluate',{tabId:argsA.tabId,leaseId:nextOwner.leaseId,expression:'6*7'},'agent-b');
    assert.ok(JSON.stringify(recovered.structuredContent).includes('42'));
    await runtime.close();runtime=await startServer({...config,port});
    t.diagnostic('Server restarted; waiting for extension reconnect.');
    await waitFor(()=>runtime.service.bridge.list().length===1);
    assert.equal(runtime.service.bridge.list()[0].browserId,browserId);
    const persisted=await rpc('tasks/get',{taskId:created.taskId},'agent-a',true);assert.equal(persisted.status,'completed');
    const reclaimedA=(await call('browser_tab_claim',{tabId:argsA.tabId})).structuredContent;
    const reclaimedB=(await call('browser_tab_claim',{tabId:argsB.tabId},'agent-b')).structuredContent;
    assert.notEqual(reclaimedA.leaseId,argsA.leaseId);
    await call('browser_tabs',{action:'close',tabId:argsA.tabId,leaseId:reclaimedA.leaseId});
    await call('browser_tabs',{action:'close',tabId:argsB.tabId,leaseId:reclaimedB.leaseId},'agent-b');
    const bootId=runtime.service.bridge.list()[0].bootId;
    await stopChrome();
    await waitFor(()=>runtime.service.bridge.list().length===0);
    chrome=launchChrome();
    t.diagnostic('Chrome restarted; waiting for extension startup.');
    await waitFor(()=>runtime.service.bridge.list().length===1);
    assert.equal(runtime.service.bridge.list()[0].browserId,browserId);
    assert.notEqual(runtime.service.bridge.list()[0].bootId,bootId);
    const restarted=(await call('browser_tabs',{action:'create',url:html('After Chrome restart')})).structuredContent;
    await waitFor(async()=>{
      const alive=await call('browser_evaluate',{tabId:restarted.lease.tabId,leaseId:restarted.lease.leaseId,expression:'document.title'});
      return /After Chrome restart/.test(JSON.stringify(alive));
    });
    await call('browser_tabs',{action:'close',tabId:restarted.lease.tabId,leaseId:restarted.lease.leaseId});
  });
