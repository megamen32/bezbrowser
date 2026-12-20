import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {buildPageBundle} from '../src/webmcp-page.mjs';
import {actionCore} from '../extension/action-core.js';
import {cursorPoint} from '../extension/cursor.js';

test('Embedded catalog binds schemas to real host operations',async()=>{
 const sandbox={};runInNewContext(buildPageBundle(),sandbox);
 const {catalog}=sandbox.BezBrowserWebMCP;
 const host={read:q=>q,act:s=>JSON.stringify(s)};
 const tools=catalog(host,4);
 assert.deepEqual(Array.from(tools,t=>t.name),['act','browser_type','browser_click','browser_snapshot','browser_find']);
 assert.equal(await tools[1].run({id:3,text:'Hi'}),'[{"id":3,"value":"Hi"}]');
 assert.equal(await tools[4].run({query:'city'}),'city');
 assert.deepEqual(Array.from(catalog({read:host.read,attach:()=>''},4),t=>t.name),['browser_snapshot','browser_find','browser_image']);
 let painted=false;
 const next=catalog({...host,target:()=>({el:{animate:()=>painted=true}})},4);
 await next.find(t=>t.name==='browser_highlight').run({id:42});
 assert.equal(painted,true);
});

test('CSS viewport projection rejects unusable surfaces',()=>{
 for(const [x,width,expected] of [[25,100,{x:60,y:30}],[25,0,null],[-1,100,null],[101,100,null]])
  assert.deepEqual(cursorPoint({x,y:20,width,height:100},{left:10,top:20,width:200,height:50}),expected);
});

test('standalone v1 is reproducible and needs neither the extension nor a server',()=>{
 const sandbox={};runInNewContext(buildPageBundle(),sandbox);
 const api=sandbox.BezBrowserWebMCP;
 assert.equal(api.version,'1.0.1');
 for(const name of ['connect','snapshot','localAction','paintCursor','register'])assert.equal(typeof api[name],'function');
 assert.equal(readFileSync(new URL('../packages/browser-core/v1/bezbrowser.js',import.meta.url),'utf8'),buildPageBundle());
});

test('target and Unicode decisions',()=>{
 const {plan,decide,optionIndex}=actionCore();
 for(const driver of ['page','extension']){
  for(const text of ['', '🧑'.repeat(4096)]) assert.deepEqual(plan(driver,'type',{text}),{text,clear:true});
  for(const text of [null,undefined,'🧑'.repeat(4097)])assert.throws(()=>plan(driver,'type',{text}));
 }
 const expected={documentId:'a',tabId:'t',revision:3};
 for(const [delta,status] of [[{},'applied'],[{revision:4},'stale'],[{tabId:'other'},'stale'],[{documentId:'b'},'stale'],[{blocked:true},'blocked'],[{same:false},'stale'],[{hits:2},'needs_user'],[{hits:0},'stale']]){
  assert.equal(decide(expected,{...expected,same:true,hits:1,...delta}),status);
 }
 const options=[{value:'1',label:'Red'},{value:'2',label:'Blue'},{value:'3',label:'Red'},{value:'4',disabled:true}];
 for(const [text,index] of [['1',0],['Blue',1],['Red',-1],['4',-1],['other',-1]])assert.equal(optionIndex(options,text),index);
});

test('Embedded: authentic DOM input, selection, stale refs, lost reply and privacy', {skip:!process.env.BEZ_PLAYWRIGHT}, async t=>{
 const {chromium}=await import(process.env.BEZ_PLAYWRIGHT);
 const browser=await chromium.launch({executablePath:process.env.BEZBROWSER_CHROME,chromiumSandbox:true});t.after(()=>browser.close());
 const p=await browser.newPage({reducedMotion:'reduce'});
 await p.route('https://example.test/**',r=>r.fulfill({contentType:'text/html',body:`<form><input placeholder="Name" value="private"><select aria-label="Color"><option value="x">Red</option><option value="b">Blue</option></select><label><input type="checkbox">Choose</label><input type="password" value="secret"><textarea readonly>private</textarea><div contenteditable="true" aria-label="Notes">private</div><button disabled>Stop</button></form><div data-bezbrowser-ignore><button>Widget</button></div><button>Go</button><button>Go</button>`}));
 await p.goto('https://example.test/?secret#secret');await p.addScriptTag({content:buildPageBundle()});
 assert.deepEqual(await p.evaluate(async()=>{
  const page=BezBrowserWebMCP.connect({document,sessionId:'keyboard',tabId:1});
  const input=document.querySelector('input');input.focus();let keys=0;input.onkeydown=()=>keys++;
  document.body.style.height='300vh';
  const s=page.snapshot(),run=(name,args)=>page.execute({...s,operationId:name,name:'browser_'+name,args});
  const key=await run('key',{key:'End'}),scroll=await run('scroll',{direction:'down',pages:1});
  const moved=scrollY>0;scrollTo(0,0);
  return [key.status,keys,scroll.status,moved];
 }),['applied',1,'applied',true]);
 const result=await p.evaluate(async()=>{
  const api=globalThis.BezBrowserWebMCP,opts={document,sessionId:'qa',tabId:1},page=api.connect(opts);
  const s=page.snapshot(),by=name=>s.nodes.find(n=>n.name===name);
  const command=(name,args,snap=s)=>({operationId:crypto.randomUUID(),tabId:1,documentId:snap.documentId,revision:snap.revision,name:'browser_'+name,args});
  const field=document.querySelector('input');let edits=0;field.oninput=()=>edits++;
  const cmd=command('type',{ref:by('Name').ref,text:'test'});
  const statuses=[(await page.execute(cmd)).status,(await api.connect(opts).execute(cmd)).status];
  const select=page.snapshot();statuses.push((await page.execute(command('type',{ref:by('Color').ref,text:'Blue'},select))).status);
  const q=page.snapshot();statuses.push((await page.execute(command('click',{ref:by('Choose').ref},q))).status);
  const fresh=page.snapshot();field.replaceWith(field.cloneNode());
  statuses.push((await page.execute(command('type',{ref:by('Name').ref,text:'bad'},fresh))).status);
  const c=page.snapshot();statuses.push((await page.execute(command('click',{name:'Go'},c))).status);
  const el=document.querySelector('input'),cover=document.createElement('div');cover.style.cssText='position:fixed;inset:0;z-index:200';document.body.append(cover);
  statuses.push((await page.execute(command('type',{ref:c.nodes.find(n=>n.name==='Name').ref,text:'bad'},c))).status);
  return [statuses,edits,field.value,document.querySelector('select').value,document.querySelector('[type=checkbox]').checked,/secret|private|Widget/.test(JSON.stringify(s)),document.querySelectorAll('[data-bezbrowser-cursor]').length,by('Stop').actions,el.value];
 });
 assert.deepEqual(result,[['verified','verified','verified','verified','stale','needs_user','blocked'],1,'test','b',true,false,1,[],'test']);
});
