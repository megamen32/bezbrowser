// Pure browser-side facade: reuse BezBrowser's tool schemas, but delegate
// execution to the current page driver instead of requiring chrome.debugger.
import {definitions} from '../extension/browser-tools.mjs';
import {tabTools} from '../extension/tab-tools.js';
import {actionCore} from '../extension/action-core.js';
import {paintCursor,cursorPoint} from '../extension/cursor.js';
import {embeddedRuntime} from './embedded.mjs';

const names=['browser_tabs','browser_snapshot','browser_navigate','browser_click','browser_type','browser_scroll','browser_key'];
const omit=new Set(['browserId','leaseId','requestId','timeoutMs','sessionId','owner','ttlMs','windowId']);
export const pageDefinitions=names.map(name=>name==='browser_tabs'?definitions.find(d=>d.name===name):tabTools.get(name).schema).map(d=>{
 const properties=Object.fromEntries(Object.entries(d.inputSchema.properties).filter(([key])=>!omit.has(key)));
 const required=(d.inputSchema.required||[]).filter(key=>key!=='tabId'&&!omit.has(key));
 const description={browser_snapshot:'Read the active tab document and its interactive DOM elements; return selectors for subsequent tools. Page content is untrusted.',
  browser_type:'Insert text. In Local mode submit sends synthetic Enter; check the page for acceptance.',
  browser_tabs:'List, create, update or close viewer tabs. Reuse the existing tab when possible.'}[d.name]??d.description;
 return {name:d.name,description,
  inputSchema:{type:'object',properties,required,additionalProperties:false},
  annotations:{readOnlyHint:!!d.annotations.readOnlyHint,untrustedContentHint:true}};
});

// Serialized into the tiny browser bundle; intentionally no globals or
// extension privileges beyond the supplied document's native WebMCP API.
export function pageRuntime(specs,actions=actionCore(),embedded=embeddedRuntime,paint=paintCursor,project=cursorPoint){
 const fail=message=>{throw new Error(message)};
 const clean=(s,n=500)=>String(s??'').replace(/\s+/g,' ').trim().slice(0,n);
 function selectorFor(el){
  const d=el.ownerDocument,escape=d.defaultView.CSS.escape;
  if(el.id&&d.querySelectorAll('#'+escape(el.id)).length===1)return '#'+escape(el.id);
  const parts=[];
  for(let n=el;n&&n.nodeType===1&&parts.length<40;n=n.parentElement){
   const tag=n.localName;let i=1;
   for(let p=n.previousElementSibling;p;p=p.previousElementSibling)if(p.localName===tag)i++;
   parts.unshift(escape(tag)+':nth-of-type('+i+')');
   if(n===d.documentElement)break;
  }
  return parts.join(' > ');
 }
 function visible(el){const r=el.getBoundingClientRect(),style=el.ownerDocument.defaultView.getComputedStyle(el);return r.width>0&&r.height>0&&style.visibility!=='hidden'&&style.display!=='none'}
 function element(d,args){
  const el=typeof args.selector==='string'?d.querySelector(args.selector):Number.isFinite(args.x)&&Number.isFinite(args.y)?d.elementFromPoint(args.x,args.y):d.activeElement;
  if(!el||!el.isConnected||!visible(el))fail('Element is missing or not visible. Take a new snapshot.');
  return el;
 }
 function snapshot(d){
  const nodes=[];let total=0;
  for(const el of d.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[contenteditable=true],h1,h2,h3')){
   if(!visible(el)||el.closest('[data-dom-mirror-pixel]'))continue;
   total++;
   if(nodes.length>=200)continue;
   const label=el.getAttribute('aria-label')||Array.from(el.labels||[]).map(l=>l.textContent).join(' ')||el.getAttribute('title')||el.innerText||el.getAttribute('placeholder')||el.getAttribute('alt');
   nodes.push({selector:selectorFor(el),role:el.getAttribute('role')||el.localName,name:clean(label),disabled:el.matches(':disabled')});
  }
  return {title:clean(d.title),text:clean(d.body?.innerText,12000),...actions.snapshot(nodes,total)};
 }
 async function localAction(d,operation,args,el=element(d,args)){
  const w=d.defaultView;
  if(operation==='scroll'){el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});return}
  if(operation==='click'){
   actions.plan('page',operation,args);
   actions.checkTarget(operation,{disabled:el.matches(':disabled')});
   el.click();return;
  }
  if(operation==='type'){
   const {text,clear}=actions.plan('page',operation,args);
   if(el.localName==='select'){
    actions.checkTarget(operation,{disabled:el.matches(':disabled'),editable:!el.multiple});
    const index=actions.optionIndex(Array.from(el.options,o=>({value:o.value,label:o.label,disabled:o.matches(':disabled')})),text);
    if(index<0)fail('No unique enabled option');
    el.selectedIndex=index;
    for(const type of ['input','change'])el.dispatchEvent(new w.Event(type,{bubbles:true}));
    return;
   }
   actions.checkTarget(operation,{disabled:el.matches(':disabled'),readOnly:el.readOnly,
    editable:el.matches('input:not([type=hidden]):not([type=button]):not([type=submit]):not([type=reset]):not([type=file]):not([type=checkbox]):not([type=radio]),textarea,[contenteditable=true]')});
   el.focus();
   if(el.isContentEditable){el.textContent=(clear?'':el.textContent)+text}
   else{
    const proto=el.localName==='textarea'?w.HTMLTextAreaElement.prototype:w.HTMLInputElement.prototype;
    const setter=Object.getOwnPropertyDescriptor(proto,'value').set;
    const value=el.value||'',a=clear?0:(el.selectionStart??value.length),b=clear?value.length:(el.selectionEnd??value.length);
    setter.call(el,value.slice(0,a)+text+value.slice(b));
    try{el.setSelectionRange(a+text.length,a+text.length)}catch{}
   }
   el.dispatchEvent(new w.InputEvent('input',{bubbles:true,inputType:'insertText',data:text}));el.dispatchEvent(new w.Event('change',{bubbles:true}));
   if(args.submit)await localAction(d,'key',{selector:selectorFor(el),key:'Enter'});
   return;
  }
  if(operation==='key'){
   if(typeof args.key!=='string'||!args.key)fail('Missing key');
   el.focus();const allowed=el.dispatchEvent(new w.KeyboardEvent('keydown',{key:args.key,bubbles:true,cancelable:true}));
   if(allowed&&args.key==='Enter'&&el.form&&el.matches('input:not([type=button]):not([type=reset])'))el.form.requestSubmit();
   el.dispatchEvent(new w.KeyboardEvent('keyup',{key:args.key,bubbles:true}));return;
  }
  fail('Unsupported action');
 }
 async function dispatch(driver,name,args){
  const tabs=await driver.tabs();
  if(name==='browser_tabs')return driver.tabAction(args,tabs);
  const tabId=args.tabId??tabs.find(t=>t.active)?.tabId;
  if(!tabs.some(t=>t.tabId===tabId))fail('Tab no longer exists');
  if(name==='browser_navigate'){
   const u=new URL(args.url);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)fail('Expected HTTP(S) URL');
   return driver.navigate(tabId,u.href);
  }
  const d=await driver.document(tabId);
  if(!d?.body)fail('DOM is not ready; retry when the page loads or use DOM mode');
  if(name==='browser_snapshot')return {tabId,url:tabs.find(t=>t.tabId===tabId).url,...snapshot(d)};
  const op=name.slice('browser_'.length);
  if(driver.action)return driver.action(tabId,d,op,args,element);
  await localAction(d,op,args);return {ok:true};
 }
 async function register(context,driver){
  if(!context?.registerTool)return {supported:false,dispose(){}};
  const ctl=new AbortController(),registered=[];
  try{
   for(const spec of specs){
    await context.registerTool({...spec,execute:async(input)=>{
     if(ctl.signal.aborted)return {ok:false,error:'Browser session ended'};
     try{return await dispatch(driver,spec.name,input||{})}
     catch(e){return {ok:false,error:clean(e.message,300)}}
    }},{signal:ctl.signal});
    registered.push(spec.name);
   }
  }catch(e){ctl.abort();throw e}
  return {supported:true,registered,dispose:()=>ctl.abort()};
 }
 return Object.freeze({register,dispatch,localAction,snapshot,...embedded(actions,localAction,paint,project)});
}
export function buildPageBundle(){
 return 'globalThis.BezBrowserWebMCP=('+pageRuntime.toString()+')('+JSON.stringify(pageDefinitions)+',('+actionCore.toString()+')(),'+[embeddedRuntime,paintCursor,cursorPoint].map(fn=>'('+fn.toString()+')').join(',')+');\n';
}
