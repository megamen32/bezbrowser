import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createDomAutomation } from '../extension/dom-automation.js';
import { keyDescription } from '../extension/executor.js';

export const chromeExecutable = [process.env.BEZBROWSER_DOM_CHROME,process.env.BEZBROWSER_CHROME,'/tmp/chromium','/usr/bin/chromium','/usr/bin/google-chrome'].find(path=>path && existsSync(path));

export async function domFixture() {
  const directory=await mkdtemp(join(tmpdir(),'bezbrowser-dom-test-'));
  const server=createServer((request,response)=>{
    response.setHeader('content-type','text/html; charset=utf-8');
    if (request.url==='/slow') { setTimeout(()=>{ response.end('done'); },220);return; }
    if (request.url==='/child') {
      response.end('<!doctype html><meta charset="utf-8"><style>body{margin:8px}button,input{display:block;margin:10px}</style><button id="child" onclick="parent.postMessage({clicked:location.hostname},\'*\')">Frame save</button><input aria-label="Frame field"><iframe id="nested" src="/grandchild" style="width:220px;height:110px"></iframe>');return;
    }
    if (request.url==='/grandchild') { response.end('<!doctype html><button onclick="top.postMessage({clicked:\'nested\'},\'*\')">Nested save</button>');return; }
    response.end('<!doctype html><meta charset="utf-8"><title>DOM fixture</title><body>Fixture</body>');
  });
  let process,socket,automation,closing;
  const pending=new Map(),connection={ active:true };
  const close=()=>closing ??= (async()=>{
    automation?.dispose();connection.active=false;
    for (const item of pending.values()) { clearTimeout(item.timer);item.reject(new Error('Fixture closed')); }pending.clear();
    socket?.close();
    await new Promise(resolve=>{ server.close(resolve);server.closeAllConnections(); });
    let exitError;
    if (process?.pid && process.exitCode===null && process.signalCode===null) {
      const exited=once(process,'exit').catch(()=>{});
      const waitForExit=async()=>{
        let timer;
        try { await Promise.race([exited,new Promise(resolve=>{ timer=setTimeout(resolve,2000); })]); }
        finally { clearTimeout(timer); }
      };
      process.kill('SIGTERM');await waitForExit();
      if (process.exitCode===null && process.signalCode===null) { process.kill('SIGKILL');await waitForExit(); }
      if (process.exitCode===null && process.signalCode===null) {
        process.unref();process.stderr?.destroy();
        exitError=new Error('Fixture Chrome did not exit after SIGKILL');
      }
    }
    await rm(directory,{ recursive:true,force:true,maxRetries:3,retryDelay:100 });
    if (exitError) throw exitError;
  })();
  try {
    server.listen(0,'0.0.0.0');await once(server,'listening');
    const origin=`http://127.0.0.1:${server.address().port}`,crossOrigin=`http://localhost:${server.address().port}`;
    process=spawn(chromeExecutable,['--headless=new','--no-sandbox','--disable-dev-shm-usage','--disable-gpu',
      '--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run','--no-default-browser-check',
      '--no-proxy-server','--site-per-process','--remote-debugging-port=0',`--user-data-dir=${directory}`,'about:blank'],{ stdio:['ignore','ignore','pipe'] });
    let log='',endpoint;
    // Allow a cold CI browser to launch; CDP and DOM deadlines remain separate.
    const startupTimeoutMs=30000,startupStartedAt=Date.now();
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error(`Chrome did not start after ${Date.now()-startupStartedAt}ms (${chromeExecutable}; limit ${startupTimeoutMs}ms): ${log}`)),startupTimeoutMs);
      process.once('error',error=>{ clearTimeout(timer);reject(error); });
      process.stderr.on('data',data=>{ log=(log+data).slice(-20000);const match=/DevTools listening on (ws:\/\/[^\s]+)/.exec(log);if (match && !endpoint) { endpoint=match[1];clearTimeout(timer);resolve(); } });
      process.once('exit',code=>{ if (!endpoint) { clearTimeout(timer);reject(new Error(`Chrome exited ${code}: ${log}`)); } });
    });
    socket=new WebSocket(endpoint);await once(socket,'open',{ signal:AbortSignal.timeout(15000) });
    let sequence=0,rootSession,commandSequence=0,fault;
    const sessionTabs=new Map(),calls=[];
    socket.addEventListener('message',event=>{
      const message=JSON.parse(String(event.data));
      if (message.id) {
        const request=pending.get(message.id);if (!request) return;pending.delete(message.id);clearTimeout(request.timer);
        message.error ? request.reject(Object.assign(new Error(message.error.message),{ cdpCode:message.error.code })) : request.resolve(message.result ?? {});return;
      }
      if (message.method==='Target.attachedToTarget' && sessionTabs.has(message.sessionId)) sessionTabs.set(message.params.sessionId,1);
      if (sessionTabs.has(message.sessionId)) automation?.onEvent({ tabId:1,...(message.sessionId===rootSession ? {}:{ sessionId:message.sessionId }) },message.method,message.params);
    });
    const send=(method,params = {},sessionId)=>new Promise((resolve,reject)=>{
      const id=++sequence,timer=setTimeout(()=>{ pending.delete(id);reject(new Error(`CDP timeout: ${method}`)); },10000);
      pending.set(id,{ resolve,reject,timer });socket.send(JSON.stringify({ id,method,params,...(sessionId ? { sessionId }:{}) }));
    });
    const { targetId }=await send('Target.createTarget',{ url:'about:blank' });
    rootSession=(await send('Target.attachToTarget',{ targetId,flatten:true })).sessionId;
    sessionTabs.set(rootSession,1);
    const held=[];
    const guard=command=>{
      if (!connection.active) throw Object.assign(new Error('Fixture lease lost'),{ code:'LEASE_LOST' });
      if (command.cancelled) throw Object.assign(new Error('Fixture cancelled'),{ code:'CANCELLED' });
      if (Date.now()>=command.deadline) throw Object.assign(new Error('Fixture deadline'),{ code:'DEADLINE_EXCEEDED' });
    };
    const host={ now:Date.now,chrome:{},guard,
      async cdp(command,_connection,method,params = {},options = {}) {
        guard(command);calls.push({ method,params,sessionId:options.sessionId });
        const result=await send(method,params,options.sessionId ?? rootSession);
        if (fault?.(method,params)) { fault=undefined;throw new Error('Injected failure after Chrome accepted input'); }
        guard(command);return result;
      },
      keyDescription,
      rememberInput(_command,_connection,value) { held.push(value); },
      async releaseInput(command,conn,value) { await host.cdp(command,conn,value.method,value.params);const index=held.indexOf(value);if (index>=0) held.splice(index,1); },
      async dispatchKey(command,conn,description) {
        const { text,unmodifiedText,...up }=description;
        const release={ method:'Input.dispatchKeyEvent',params:{ type:'keyUp',...up } };
        host.rememberInput(command,conn,release);
        try { await host.cdp(command,conn,'Input.dispatchKeyEvent',{ type:'keyDown',...description }); }
        finally { await host.releaseInput(command,conn,release); }
      },
    };
    automation=createDomAutomation(host);
    const command=(operation,args = {})=>({ id:`dom-${++commandSequence}`,epoch:'dom-test',operation,args:{ tabId:1,...args },
      lease:{ leaseId:'fixture',fence:1 },deadline:Date.now()+15000 });
    const run=(operation,args)=>automation.run(command(operation,args),connection);
    const evaluate=async(expression,sessionId=rootSession)=>{
      const response=await send('Runtime.evaluate',{ expression,returnByValue:true,awaitPromise:true },sessionId);
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
      return response.result?.value;
    };
    await send('Page.enable',{},rootSession);await send('Runtime.enable',{},rootSession);
    await send('Emulation.setFocusEmulationEnabled',{ enabled:true },rootSession);
    async function goto(url=origin) { await send('Page.navigate',{ url },rootSession);await run('dom.wait',{ state:'load',timeoutMs:10000 }); }
    await goto();
    return { origin,crossOrigin,run,command,automation,connection,calls,held,evaluate,goto,
      setFrameCheck(check) {host.checkFrame=check;},
      failAfterInput(predicate) { fault=predicate; },
      async html(html) {
        await goto();
        // The parent is already complete when innerHTML starts the child navigations.
        await evaluate(`(() => {
          document.body.innerHTML=${JSON.stringify(html)};
          return Promise.all([...document.querySelectorAll('iframe[src]')].map(frame=>
            new Promise(resolve=>frame.addEventListener('load',()=>resolve(true),{once:true}))));
        })()`);
      },
      close,
    };
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error,cleanupError],'DOM fixture setup and cleanup failed'); }
    throw error;
  }
}
