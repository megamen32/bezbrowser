import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, writeFileSync, rmSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { startServer } from '../src/server.mjs';
import { writeGuarded } from '../extension/site-guard.js';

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
      `--user-data-dir=${join(root,'profile')}`,'--profile-directory=Profile 4',`--disable-extensions-except=${extension}`,`--load-extension=${extension}`,'about:blank',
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
    await call('browser_evaluate',{...argsA,expression:`document.body.insertAdjacentHTML('beforeend',
      '<form id="synthetic-form"><input id="synthetic-input"><button type="submit">Send</button></form><div id="accepted"></div>');
      document.querySelector('#synthetic-form').onsubmit = e => { e.preventDefault(); if (window.acceptSubmission) setTimeout(() => {
        const el=document.createElement('span');el.textContent=document.querySelector('#synthetic-input').value;document.querySelector('#accepted').append(el); }, 100); }; true`});
    const ignored=await call('browser_type',{...argsA,selector:'#synthetic-input',text:'synthetic',submit:true,confirmationSelector:'#accepted span',requestId:'synthetic-ignored'});
    assert.equal(ignored.structuredContent.submitted,false);
    assert.equal(ignored.structuredContent.submitAttempted,true);
    const ignoredCount=(await call('browser_evaluate',{...argsA,expression:'document.querySelector("#accepted").childElementCount'})).structuredContent;
    assert.equal(ignoredCount.result.value,0);
    await call('browser_evaluate',{...argsA,expression:'document.querySelector("#accepted").innerHTML="<span>synthetic</span>"'});
    await call('browser_evaluate',{...argsA,expression:'window.acceptSubmission=true'});
    const accepted=await call('browser_type',{...argsA,selector:'#synthetic-input',text:'synthetic',clear:true,submit:true,confirmationSelector:'#accepted span',requestId:'synthetic-delayed'});
    assert.equal(accepted.structuredContent.submitted,true);
    await call('browser_type',{...argsA,selector:'#synthetic-input',text:'synthetic',clear:true,submit:true,confirmationSelector:'#accepted span',requestId:'synthetic-delayed'});
    const replayCount=(await call('browser_evaluate',{...argsA,expression:'document.querySelector("#accepted").childElementCount'})).structuredContent;
    assert.equal(replayCount.result.value,2);
    const site=createServer((req,res)=>res.writeHead(200,{'content-type':'text/html'}).end('<form onsubmit="return false"><input id="login"><input id="secret" type="password" autofocus><button>In</button></form><script>window.received="";document.querySelector("#secret").addEventListener("input",e=>{window.received+=e.target.value});document.querySelector("#secret").focus()</script>'));
    await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise(resolve=>{site.closeAllConnections();site.close(resolve);}));
    const guardedTab=(await call('browser_tabs',{action:'create',url:`http://127.0.0.1:${site.address().port}/`})).structuredContent;
    const guarded={tabId:guardedTab.lease.tabId,leaseId:guardedTab.lease.leaseId};
    const secretField=async()=>(await call('browser_evaluate',{...guarded,expression:'document.querySelector("#secret").value'})).structuredContent.result.value;
    for(const [name,input] of [['browser_login',{password:'synthetic-guarded'}],['browser_type',{selector:'#secret',text:'synthetic-guarded'}]]){
      const refused=await rpc('tools/call',{name,arguments:{browserId,...guarded,...input,expectedHosts:['router.example']}});
      assert.equal(refused.isError,true);assert.match(JSON.stringify(refused),/SITE_MISMATCH/);
      assert.equal(await secretField(),'');
      await call(name,{...guarded,...input,expectedHosts:['router.example','127.0.0.1']});
      assert.equal(await secretField(),'synthetic-guarded');
      await call('browser_evaluate',{...guarded,expression:'document.querySelector("#secret").value=""'});
    }
    // The page moves to another site at each moment between finding the field and filling it.
    // The next page has the focus in a password field and records whatever arrives.
    const step=async(operation,args)=>(await call(`browser_${operation}`,{...guarded,...args})).structuredContent;
    // Navigation is answered before the new page is there; each visit has its own address.
    let visit=0;
    const go=async host=>{
      const url=`http://${host}:${site.address().port}/?${++visit}`;
      await call('browser_navigate',{...guarded,url});
      await waitFor(async()=>(await rpc('tools/call',{name:'browser_evaluate',arguments:{browserId,...guarded,expression:'document.readyState+location.href'}})).structuredContent?.result?.value===`complete${url}`);
    };
    for(const moveBefore of [2,3]){
      await go('127.0.0.1');
      let calls=0;
      const racing=async(operation,args)=>{
        if(++calls===moveBefore)await go('localhost');
        return step(operation,args);
      };
      await assert.rejects(writeGuarded(racing,{find:'document.querySelector("#secret")',sites:['127.0.0.1'],text:'synthetic-guarded'}));
      const after=(await call('browser_evaluate',{...guarded,expression:'[location.hostname,document.activeElement.id,document.querySelector("#secret").value,window.received].join("|")'})).structuredContent.result.value;
      assert.equal(after,'localhost|secret||');
    }
    await go('127.0.0.1');
    await writeGuarded(step,{find:'document.querySelector("#secret")',sites:['127.0.0.1'],text:'synthetic-guarded'});
    assert.equal((await step('evaluate',{expression:'window.received'})).result.value,'synthetic-guarded');
    await call('browser_tabs',{action:'close',...guarded});
    if(process.env.BEZBROWSER_ARTIFACT_DIR){
      const target=process.env.BEZBROWSER_ARTIFACT_DIR;
      assert.ok(target.startsWith('/'));
      const downloads=join(root,'downloads');mkdirSync(downloads);
      const web=createServer((req,res)=>{const n=Number(req.url.slice(1));if(!Number.isInteger(n)||n<0||n>12){res.writeHead(404).end();return}
        res.writeHead(200,{'content-type':'application/octet-stream','content-disposition':`attachment; filename="result-${n}.txt"`});res.end(`synthetic-response-${n}\n`)});
      await new Promise(resolve=>web.listen(0,'127.0.0.1',resolve));
      t.after(()=>new Promise(resolve=>web.close(resolve)));
      const origin=`http://127.0.0.1:${web.address().port}`;
      const items=[];
      for(let n=0;n<13;n++){
        const page=html(`Synthetic ${n}`);
        const tab=(await call('browser_tabs',{action:'create',url:page})).structuredContent;
        const own={tabId:tab.lease.tabId,leaseId:tab.lease.leaseId};
        await call('browser_evaluate',{...own,expression:`document.body.innerHTML='<form><input id="q"><input id="file" type="file"><button>Send</button></form><div id="accepted"></div>';document.querySelector('form').onsubmit=e=>{e.preventDefault();let x=document.createElement('span');x.textContent=document.querySelector('#q').value;document.querySelector('#accepted').append(x)};true`});
        const file=`upload-${n}.txt`,content=`synthetic-upload-${n}`;
        await call('browser_files_upload',{...own,selector:'#file',files:[{name:file,data:Buffer.from(content).toString('base64')}]});
        const attachment=await call('browser_evaluate',{...own,expression:'document.querySelector("#file").files[0].name'});
        assert.equal(attachment.structuredContent.result.value,file);
        const prompt=`synthetic-prompt-${n}`;
        const sent=await call('browser_type',{...own,selector:'#q',text:prompt,submit:true,confirmationSelector:'#accepted span',requestId:`synthetic-send-${n}`});
        assert.equal(sent.structuredContent.submitAttempted,true);assert.equal(sent.structuredContent.submitted,true);
        const observed=await call('browser_evaluate',{...own,expression:'[...document.querySelectorAll("#accepted span")].map(e=>e.textContent)'});
        assert.deepEqual(observed.structuredContent.result.value,[prompt]);
        items.push({tab:`synthetic-tab-${n}`,file:`result-${n}.txt`,own,downloadUrl:`${origin}/${n}`});
      }
      const waits=[];
      for (const entry of items) {
        const armed=(await call('browser_events',{...entry.own,domains:['Runtime'],methods:['Runtime.consoleAPICalled']})).structuredContent;
        waits.push({...entry.own,cursor:armed.cursor,epoch:armed.epoch,generation:armed.generation});
        await call('browser_evaluate',{...entry.own,expression:'setTimeout(()=>console.log("synthetic-ready"),1500); true'});
      }
      const events=(await call('browser_events_wait_many',{tabs:waits,methods:['Runtime.consoleAPICalled'],domains:['Runtime'],waitMs:5000})).structuredContent;
      assert.equal(events.outcomes.length,13);
      assert.ok(events.outcomes.every(item=>item.status==='event'&&!item.lostEvents));
      await runtime.close();runtime=await startServer({...config,port});await waitFor(()=>runtime.service.bridge.list().length===1);
      for(const entry of items){
        const lease=(await call('browser_tab_claim',{tabId:entry.own.tabId,leaseId:entry.own.leaseId})).structuredContent;
        entry.own.leaseId=lease.leaseId;
        const count=await call('browser_evaluate',{...entry.own,expression:'document.querySelectorAll("#accepted span").length'});
        assert.equal(count.structuredContent.result.value,1);
        const started=(await call('browser_files_download',{...entry.own,url:entry.downloadUrl,filename:entry.file})).structuredContent;
        const completed=(await call('browser_files_status',{...entry.own,downloadId:started.downloads[0].id,kind:'download',waitMs:10000})).structuredContent;
        assert.equal(completed.downloads[0].state,'complete');
        const bytes=readFileSync(completed.downloads[0].filename);
        assert.equal(bytes.toString(),`synthetic-response-${Number(entry.tab.split('-').at(-1))}\n`);
        writeFileSync(join(downloads,entry.file),bytes,{flag:'wx',mode:0o600});
        entry.size=bytes.length;entry.sha256=createHash('sha256').update(bytes).digest('hex');
        await call('browser_tabs',{action:'close',...entry.own});delete entry.own;delete entry.downloadUrl;
      }
      writeFileSync(join(downloads,'manifest.json'),JSON.stringify(items),{flag:'wx',mode:0o600});
      const tmp=join(target,'bundle.tar.tmp');
      execFileSync('tar',['-cf',tmp,'-C',downloads,'manifest.json',...items.map(x=>x.file)]);
      renameSync(tmp,join(target,'bundle.tar'));
      writeFileSync(join(target,'READY.tmp'),'ready\n',{flag:'wx',mode:0o600});renameSync(join(target,'READY.tmp'),join(target,'READY'));
      t.diagnostic('Verified 13 synthetic uploads, submissions, reconnects and downloads; archive ready.');
    }
    if(process.env.BEZBROWSER_SUBMIT_ONLY) return;
    await Promise.all([
      call('browser_type',{...argsA,selector:'#value',text:'value-a'}),
      call('browser_type',{...argsB,selector:'#value',text:'value-b'},'agent-b'),
    ]);
    const readA=(await call('browser_evaluate',{...argsA,expression:'document.querySelector("#value").value'})).structuredContent;
    const readB=(await call('browser_evaluate',{...argsB,expression:'document.querySelector("#value").value'},'agent-b')).structuredContent;
    assert.ok(JSON.stringify(readA).includes('value-a'),JSON.stringify(readA));assert.ok(JSON.stringify(readB).includes('value-b'),JSON.stringify(readB));
    const shared=await call('browser_evaluate',{...argsA,expression:'document.querySelector("#value").value'},'agent-b');
    assert.deepEqual(shared.structuredContent,readA);
    await call('browser_evaluate',{...argsA,expression:`document.body.insertAdjacentHTML('beforeend','<fieldset disabled><button id="blocked">Blocked</button><input id="locked"></fieldset>');true`});
    for (const [name,input] of [['browser_click',{selector:'#blocked'}],['browser_type',{selector:'#locked',text:'ignored'}]]) {
      const result=await rpc('tools/call',{name,arguments:{browserId,...argsA,...input}},'agent-a');
      assert.equal(result.isError,true,name);
      assert.match(JSON.stringify(result),/disabled/i);
    }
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
    assert.ok(snapshot.nodes.some(node=>node.name==='Blocked' && node.properties?.some(p=>p.name==='disabled' && p.value==='true')));
    if(process.env.BEZBROWSER_ACTIONS_ONLY) return;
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
      await call(name,{...argsA,...extra},'agent-b');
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
    // agent-b holds this tab now: a plain claim is refused (TAB_LEASED); agent-a takes it back explicitly.
    const refused=await call('browser_tab_claim',{tabId:argsA.tabId}).then(()=>null,error=>error);
    assert.match(refused?.message??'no refusal',/TAB_LEASED/);
    const reclaimedA=(await call('browser_tab_claim',{tabId:argsA.tabId,force:true})).structuredContent;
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
