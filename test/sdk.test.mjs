import test from 'node:test';
import assert from 'node:assert/strict';
import {createBrowser,connectBrowser} from '../src/browser-sdk.mjs';
import Ajv from 'ajv';
import {definitions} from '../src/browser-tools.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startServer} from '../src/server.mjs';

test('JavaScript SDK connects through the actual authenticated HTTP MCP transport',async t=>{
  const stateDir=await mkdtemp(join(tmpdir(),'bezbrowser-sdk-'));const token='a'.repeat(64);
  const server=await startServer({host:'127.0.0.1',port:0,stateDir,bearerToken:token,deviceKey:'b'.repeat(64)});
  let connection;t.after(async()=>{await connection?.close();await server.close();await rm(stateDir,{recursive:true,force:true});});
  connection=await connectBrowser({url:`http://127.0.0.1:${server.address.port}/mcp`,token,browserId:'chosen-profile'});
  const status=await connection.browser.status();assert.ok(Array.isArray(status.browsers));assert.equal(status.browsers.length,0);
});

test('SDK arguments validate against the published tools, including navigation, WebMCP and filters',async()=>{
  const ajv=new Ajv({strict:false});const checks=new Map(definitions.map(d=>[d.name,ajv.compile(d.inputSchema)]));const calls=[];
  const browser=createBrowser({browserId:'profile',sessionId:'s',callTool:async(name,args)=>{
    calls.push({name,args});assert.ok(checks.get(name)(args),name+': '+ajv.errorsText(checks.get(name).errors));
    if(name==='browser_tab_claim')return {leaseId:'l'};
    if(name==='browser_webmcp'&&args.action==='discover')return {generation:'g',tools:[{id:'0',name:'test'}]};
    return {};
  }});
  await browser.status();const tab=await browser.tabs.get(1);
  await tab.goto('https://example.test/',{waitUntil:'domcontentloaded',timeoutMs:1000});
  const row=tab.playwright.getByRole('row').filter({hasText:'Done',hasNot:tab.playwright.getByText('Archived')});await row.click();
  const {tools}=await tab.webmcp.discover({fromOrigins:['https://tools.example.test']});await tab.webmcp.invoke(tools[0],{value:1});
  assert.equal(calls.at(-1).args.generation,'g');assert.equal(calls.at(-1).args.toolId,'0');
  assert.deepEqual(calls.at(-1).args.fromOrigins,['https://tools.example.test']);
});

test('download wait excludes prior files and path refreshes after navigation and a late call',async()=>{
  let clicked=false,completed=false;const calls=[];
  const old={id:1,guid:'old',state:'complete',filename:'/old.pdf'};
  const browser=createBrowser({callTool:async(name,args)=>{
    calls.push({name,args});
    if(name==='browser_tab_claim')return {leaseId:'l'};
    if(name==='browser_files_arm')return {generation:'document-generation'};
    if(name==='browser_locator'){clicked=true;return {};}
    if(name==='browser_files_status')return {downloads:[old,...(clicked?[{id:2,guid:'new',state:completed?'complete':'in_progress',...(completed?{filename:'/new.pdf'}:{})}]:[])]};
    return {};
  }});const tab=await browser.tabs.get(1);let settled=false;
  const pending=tab.playwright.waitForEvent('download',{timeout:500}).then(value=>{settled=true;return value;});
  await new Promise(resolve=>setTimeout(resolve,75));assert.equal(settled,false);
  await tab.playwright.getByRole('link',{name:'Download'}).click();const download=await pending;assert.equal(download.id,2);
  await new Promise(resolve=>setTimeout(resolve,550));completed=true;
  assert.equal(await download.path(),'/new.pdf');assert.equal(calls.at(-1).args.generation,undefined);
});

test('SDK decodes virtual clipboard UTF-8 bytes and refuses silently truncated text',async()=>{
  const browser=createBrowser({callTool:async name=>{
    if(name==='browser_tab_claim')return {leaseId:'l'};
    if(name==='browser_clipboard_read')return {items:[{mimeType:'text/plain',encoding:'base64',data:Buffer.from('Привет 👋').toString('base64')}]};
    if(name==='browser_locator')return {nodes:[{text:'part',textTruncated:true}]};
    return {};
  }});const tab=await browser.tabs.get(1);assert.equal(await tab.clipboard.readText(),'Привет 👋');
  await assert.rejects(tab.playwright.locator('article').innerText(),{code:'TEXT_TRUNCATED'});
});

test('downloadMedia uses the selected frame document base and never a truncated snapshot href',async()=>{
  const calls=[];
  const browser=createBrowser({callTool:async(name,args)=>{
    calls.push({name,args});
    if(name==='browser_tab_claim')return {leaseId:'l'};
    if(name==='browser_locator')return {frameId:'child',documentId:'d',url:'https://frame.test/page',baseUrl:'https://cdn.test/assets/',nodes:[{ref:'r',value:args.attribute==='href'?null:'video.mp4'}]};
    return {};
  }});const tab=await browser.tabs.get(1);
  await tab.playwright.frameLocator('iframe').locator('video').downloadMedia();
  assert.equal(calls.at(-1).name,'browser_files_download');assert.equal(calls.at(-1).args.url,'https://cdn.test/assets/video.mp4');
  assert.deepEqual(calls.at(-2).args.locator,{ref:'r'});
});

test('failed file observation prevents action and an explicit new arm can recover',async()=>{
  let arms=0,clicks=0;
  const browser=createBrowser({callTool:async(name)=>{
    if(name==='browser_tab_claim')return {leaseId:'l'};
    if(name==='browser_files_arm'){if(++arms===1)throw new Error('arm failed');return {generation:'g'};}
    if(name==='browser_locator'){clicks++;return {};}
    if(name==='browser_files_status')return {chooser:{chooserId:'c'}};
    return {};
  }});const tab=await browser.tabs.get(1);
  const failed=tab.playwright.waitForEvent('filechooser');await assert.rejects(failed,/arm failed/);
  await assert.rejects(tab.playwright.locator('input').click(),/arm failed/);assert.equal(clicks,0);
  const good=tab.playwright.waitForEvent('filechooser',{timeout:1000});await tab.playwright.locator('input').click();await good;assert.equal(clicks,1);
});

test('withDialog handles a prompt concurrently with the operation that opens it',async()=>{
  let resolveAction,open=false;
  const browser=createBrowser({callTool:async(name,args)=>{
    if(name==='browser_tab_claim')return {leaseId:'l'};
    if(name==='browser_evaluate'){open=true;return new Promise(r=>resolveAction=r);}
    if(name==='browser_dialog_get')return {dialog:open?{dialogId:'d',type:'prompt'}:null};
    if(name==='browser_dialog_handle'){open=false;resolveAction({result:{value:args.promptText}});return {handled:true};}
    return {};
  }});const tab=await browser.tabs.get(1);
  const value=await tab.playwright.withDialog(d=>d.accept('Ada'),()=>tab.evaluate('prompt("Name")'),{timeout:1000});
  assert.equal(value.result.value,'Ada');
});

test('SDK retains the session, exact tab lease and composes semantic frame locators',async()=>{
  const calls=[];
  const browser=createBrowser({callTool:async(name,args)=>{
    calls.push({name,args});
    if(name==='browser_tabs'&&args.action==='create')return {structuredContent:{browserId:'profile',sessionId:'session',tab:{tabId:7},lease:{tabId:7,leaseId:'lease'}}};
    if(name==='browser_locator')return {structuredContent:{count:1,nodes:[{text:'Saved'}]}};
    return {structuredContent:{tabs:[]}};
  }});
  const tab=await browser.tabs.new('https://example.test/');
  const loc=tab.playwright.frameLocator('iframe').getByRole('button',{name:'Save',exact:true});
  await loc.click();assert.deepEqual(calls.at(-1),{name:'browser_locator',args:{browserId:'profile',tabId:7,leaseId:'lease',frame:{path:[{css:'iframe'}]},locator:{role:'button',name:'Save',exact:true},action:'click'}});
  assert.equal(await loc.innerText(),'Saved');
  await browser.tabs.new();assert.equal(calls.at(-1).args.sessionId,'session');
  await browser.finalize();assert.equal(calls.at(-1).args.sessionId,'session');
});

test('SDK filechooser arms before click and polls without blocking the tab action',async()=>{
  const calls=[];let clicked=false;
  const browser=createBrowser({callTool:async(name,args)=>{
    calls.push({name,args});
    if(name==='browser_tab_claim')return {leaseId:'lease',sessionId:'session'};
    if(name==='browser_files_arm'){await new Promise(r=>setTimeout(r,20));return {generation:'g'};}
    if(name==='browser_locator'){clicked=true;return {};}
    if(name==='browser_files_status')return {chooser:clicked?{chooserId:'c',mode:'selectMultiple'}:null};
    return {};
  }});
  const tab=await browser.tabs.get(7);const pending=tab.playwright.waitForEvent('filechooser',{timeout:1000});
  await tab.playwright.getByRole('button',{name:'Upload'}).click();const chooser=await pending;
  assert.equal(chooser.isMultiple,true);await chooser.setFiles(['/browser-host/test.txt']);
  assert.deepEqual(calls.at(-1).args.paths,['/browser-host/test.txt']);
  assert.ok(calls.findIndex(c=>c.name==='browser_files_arm')<calls.findIndex(c=>c.name==='browser_locator'));
  assert.equal(calls.find(c=>c.name==='browser_files_status').args.waitMs,0);
});

test('SDK preserves outcome-unknown errors without retry',async()=>{
  let clicks=0;
  const browser=createBrowser({callTool:async(name)=>{
    if(name==='browser_tab_claim')return {leaseId:'l'};
    clicks++;return {isError:true,structuredContent:{error:{code:'OUTCOME_UNKNOWN',message:'Accepted action lost its response.',details:{outcomeUnknown:true}}}};
  }});
  const tab=await browser.tabs.get(1);
  await assert.rejects(tab.playwright.getByText('Save').click(),{code:'OUTCOME_UNKNOWN'});assert.equal(clicks,1);
});
