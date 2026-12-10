import { ExecutorError } from './common.js';
import { createDomFrameRouter } from './dom-frames.js';

export const DOM_OPERATIONS = new Set(['dom.snapshot','dom.action','dom.wait','dom.read','dom.frames']);
const ACTIONS = new Set(['click','dblclick','fill','type','press','pressSequentially','select','check','uncheck','setChecked','hover','scroll','drag','read','count']);
const WAIT_STATES = new Set(['attached','detached','visible','hidden','enabled','editable','url','load','domcontentloaded','networkidle']);
const RETRYABLE = new Set(['NO_MATCH','NOT_VISIBLE','NOT_ENABLED','NOT_EDITABLE','OBSCURED','NOT_STABLE','FRAME_NOT_READY']);
const BUTTONS = { left:1,right:2,middle:4 };
const fail = (code,message,details) => { throw new ExecutorError(code,message,details); };
const ownership = command => `${command.epoch ?? ''}:${command.lease?.leaseId ?? ''}:${command.lease?.fence ?? ''}`;

function integer(value,fallback,min,max,name) {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result<min || result>max) fail('INVALID_ARGUMENT',`${name} must be an integer from ${min} to ${max}.`);
  return result;
}
function numeric(value,name) {
  if (!Number.isFinite(value)) fail('INVALID_ARGUMENT',`${name} must be finite.`);
  return value;
}
function string(value,name) {
  if (typeof value !== 'string') fail('INVALID_ARGUMENT',`${name} must be a string.`);
  return value;
}
function refStrings(locator,result = [],depth = 0) {
  if (depth>24) fail('INVALID_LOCATOR','Locator nesting is too deep.');
  if (!locator || typeof locator !== 'object') return result;
  if (typeof locator.ref === 'string') result.push(locator.ref);
  for (const key of ['chain','and','or']) if (Array.isArray(locator[key])) for (const item of locator[key]) refStrings(item,result,depth+1);
  if (locator.filter?.has) refStrings(locator.filter.has,result,depth+1);
  if (locator.filter?.hasNot) refStrings(locator.filter.hasNot,result,depth+1);
  return result;
}

export function createDomAutomation(host) {
  if (!host?.cdp || !host.guard) throw new TypeError('DOM automation requires guarded cdp and guard functions.');
  const now = host.now ?? Date.now;
  const frames = createDomFrameRouter(host);
  const refs = new Map(), snapshots = new Map(), networks = new Map();
  let sequence = 0, disposed = false;
  const guard = (command,connection) => {
    if (disposed) fail('DISPOSED','Document automation is disposed.');
    host.guard(command,connection,true);
  };
  const cdp = (command,connection,method,params = {}) => host.cdp(command,connection,method,params);
  function deadline(command,args = command.args) {
    const timeout = integer(args.timeoutMs,5000,1,300000,'timeoutMs');
    return Math.min(command.deadline ?? Infinity,now()+timeout);
  }
  async function pause(command,connection,milliseconds) {
    guard(command,connection);
    if (milliseconds>0) await new Promise(resolve=>globalThis.setTimeout(resolve,milliseconds));
    guard(command,connection);
  }
  async function retryBeforeInput(command,connection,until,work,poll = 80) {
    let last;
    for (;;) {
      guard(command,connection);
      try { return await work(); }
      catch (error) {
        guard(command,connection);
        if (!RETRYABLE.has(error.code)) throw error;
        last = error;
        if (now()>=until) fail('LOCATOR_TIMEOUT',`Timed out before dispatching input: ${last.message}`,{
          lastCode:last.code,dispatched:false,retrySafe:true,...last.details,
        });
        await pause(command,connection,Math.min(poll,Math.max(1,until-now())));
      }
    }
  }
  function saveRefs(command,frame,documentId,nodes) {
    for (const node of nodes) if (typeof node.ref === 'string') refs.set(node.ref,{
      tabId:command.args.tabId,frameId:frame.id,documentId,owner:ownership(command),
    });
    while (refs.size>30000) refs.delete(refs.keys().next().value);
  }
  function knownFrame(command,locator) {
    let frameId;
    for (const ref of refStrings(locator)) {
      const saved = refs.get(ref);
      if (!saved || saved.tabId!==command.args.tabId || saved.owner!==ownership(command)) fail('STALE_REF','This ref is unknown to the current tab lease. Take a new snapshot.');
      if (frameId && frameId!==saved.frameId) fail('REF_FRAME_MISMATCH','A locator cannot combine refs from different frames.');
      frameId = saved.frameId;
    }
    return frameId;
  }
  async function targetFrame(command,connection,locator,spec) {
    const inferred = knownFrame(command,locator);
    const explicit = spec?.frameId || spec?.path || spec?.selector;
    const frame = await frames.resolve(command,connection,spec,explicit ? undefined:inferred);
    if (inferred && frame.id!==inferred || inferred && spec?.frameId && spec.frameId!==inferred) fail('REF_FRAME_MISMATCH','The explicit frame differs from the ref’s document.');
    return frame;
  }
  async function documentFor(command,connection,frame) { return frames.evaluate(command,connection,frame,'document'); }
  async function read(command,connection,args = command.args) {
    const maxText=integer(args.maxText,240,20,65536,'maxText');
    const limit=integer(args.limit,100,1,1000,'limit');
    if (args.attribute!==undefined && (typeof args.attribute!=='string'||!args.attribute||args.attribute.length>256))
      fail('INVALID_ARGUMENT','attribute must be a non-empty string of at most 256 characters.');
    if (args.all!==undefined && typeof args.all!=='boolean') fail('INVALID_ARGUMENT','all must be boolean.');
    const frame = await targetFrame(command,connection,args.locator,args.frame);
    const result = await frames.evaluate(command,connection,frame,'read',{
      locator:args.locator,count:args.action==='count' || args.count===true,all:args.all,
      attribute:args.attribute,limit,maxText,
    });
    saveRefs(command,frame,result.documentId,result.nodes ?? []);
    return { tabId:command.args.tabId,frameId:frame.id,...result };
  }
  async function validateSnapshot(command,connection,snapshot) {
    if (!snapshot || snapshot.owner!==ownership(command) || snapshot.tabId!==command.args.tabId || snapshot.expiresAt<now()) fail('STALE_CURSOR','This snapshot cursor expired or belongs to another tab lease. Take a new snapshot.');
    await frames.refresh(command,connection);
    for (const item of snapshot.documents) {
      const frame = frames.getFrame(command.args.tabId,item.frameId);
      if (!frame) fail('STALE_CURSOR','A captured frame was removed. Take a new snapshot.');
      const current = await documentFor(command,connection,frame);
      if (current.documentId!==item.documentId) fail('STALE_CURSOR','A captured document navigated. Take a new snapshot.');
    }
  }
  function snapshotPage(snapshot,offset,limit) {
    const end = Math.min(snapshot.nodes.length,offset+limit);
    return { tabId:snapshot.tabId,snapshotId:snapshot.id,url:snapshot.url,title:snapshot.title,
      documents:snapshot.documents,nodes:snapshot.nodes.slice(offset,end),offset,
      totalNodes:snapshot.totalNodes,capturedNodes:snapshot.nodes.length,
      truncated:snapshot.totalNodes>snapshot.nodes.length,
      ...(end<snapshot.nodes.length ? { nextCursor:`${snapshot.id}:${end}` } : {}),
      ...(snapshot.warnings.length ? { warnings:snapshot.warnings } : {}) };
  }
  async function snapshot(command,connection) {
    const args = command.args;
    const limit = integer(args.limit,120,1,1000,'limit');
    let offset = integer(args.offset,0,0,10000000,'offset');
    if (args.cursor) {
      const parsed = /^(s[\w-]+):(\d+)$/.exec(string(args.cursor,'cursor'));
      if (!parsed) fail('INVALID_CURSOR','Use the exact nextCursor from a snapshot.');
      if (args.locator || args.frame || offset) fail('INVALID_ARGUMENT','A cursor already specifies the frozen scope and offset.');
      const previous = snapshots.get(parsed[1]);
      await validateSnapshot(command,connection,previous);
      return snapshotPage(previous,Number(parsed[2]),limit);
    }
    const maxNodes = integer(args.maxNodes,3000,1,10000,'maxNodes');
    const maxText = integer(args.maxText,240,20,4000,'maxText');
    const frame = await targetFrame(command,connection,args.locator,args.frame);
    const selected = [frame]; const warnings = [];
    if (args.includeFrames!==false && !args.locator) {
      const listing = await frames.list(command,connection);
      const descendants = new Set([frame.id]);
      for (let changed=true;changed;) {
        changed=false;
        for (const item of listing.frames) if (descendants.has(item.parentId) && !descendants.has(item.frameId)) { descendants.add(item.frameId);changed=true; }
      }
      for (const item of listing.frames) if (item.frameId!==frame.id && descendants.has(item.frameId)) {
        if (!item.available) { warnings.push({ frameId:item.frameId,reason:item.reason,message:item.message });continue; }
        if (!args.includeHidden && !item.visible) continue;
        selected.push(frames.getFrame(command.args.tabId,item.frameId));
      }
      if (listing.warning) warnings.push({ reason:'FRAME_ATTACH_LIMITATION',message:listing.warning });
    }
    if (selected.length>64) { selected.length=64;warnings.push({ reason:'FRAME_LIMIT',message:'Only the first 64 frames are included. Scope a snapshot to inspect another frame.' }); }
    const capture = { id:`s${now().toString(36)}-${(++sequence).toString(36)}`,owner:ownership(command),tabId:args.tabId,
      nodes:[],documents:[],warnings,totalNodes:0,expiresAt:now()+120000 };
    for (const current of selected) {
      try {
        const page = await frames.evaluate(command,connection,current,'snapshot',{
          locator:current.id===frame.id ? args.locator:undefined,includeHidden:args.includeHidden,
          interactiveOnly:args.interactiveOnly,maxText,maxNodes:Math.max(1,maxNodes-capture.nodes.length),
        });
        const nodes = page.nodes.slice(0,Math.max(0,maxNodes-capture.nodes.length));
        saveRefs(command,current,page.documentId,nodes);
        capture.nodes.push(...nodes.map(node=>({ ...node,frameId:current.id,documentId:page.documentId })));
        capture.documents.push({ frameId:current.id,parentId:current.parentId,documentId:page.documentId,url:page.url,title:page.title });
        capture.totalNodes += page.totalNodes;
        if (current.id===frame.id) { capture.url=page.url;capture.title=page.title; }
      } catch (error) {
        guard(command,connection);
        if (current.id===frame.id) throw error;
        warnings.push({ frameId:current.id,reason:error.code ?? 'FRAME_UNAVAILABLE',message:error.message });
      }
    }
    snapshots.set(capture.id,capture);
    while (snapshots.size>32) snapshots.delete(snapshots.keys().next().value);
    return snapshotPage(capture,offset,limit);
  }
  function requirements(action) {
    return { enabled:!['hover','scroll'].includes(action),editable:['fill','type','pressSequentially'].includes(action),pointer:true };
  }
  async function prepare(command,connection,locator,spec,action) {
    const frame = await targetFrame(command,connection,locator,spec);
    await frames.prepareAncestors(command,connection,frame);
    const info = await frames.evaluate(command,connection,frame,'prepare',{ locator,requirements:requirements(action) });
    saveRefs(command,frame,info.documentId,[info]);
    const point = await frames.pointToTop(command,connection,frame,info.point);
    return { frame,info,point,requirements:requirements(action) };
  }
  async function verify(command,connection,prepared) {
    await frames.evaluate(command,connection,prepared.frame,'verify',{ ref:prepared.info.ref,documentId:prepared.info.documentId,
      box:prepared.info.box,point:prepared.info.point,requirements:prepared.requirements });
    const currentPoint = await frames.pointToTop(command,connection,prepared.frame,prepared.info.point);
    if (Math.abs(currentPoint.x-prepared.point.x)>1 || Math.abs(currentPoint.y-prepared.point.y)>1) fail('TARGET_CHANGED','An ancestor frame moved before input. No action was replayed.');
  }
  async function focus(command,connection,prepared,selectAll) {
    await frames.evaluate(command,connection,prepared.frame,'focus',{ ref:prepared.info.ref,documentId:prepared.info.documentId,
      requirements:prepared.requirements,selectAll });
  }
  async function ensureFocus(command,connection,prepared) {
    const state = await frames.evaluate(command,connection,prepared.frame,'focused',{ ref:prepared.info.ref,documentId:prepared.info.documentId });
    if (!state.focused) fail('FOCUS_LOST','The page moved keyboard focus. Input stopped and was not replayed.');
  }
  async function mouseClick(command,connection,point,button,modifiers,count,durationMs) {
    const release = { method:'Input.dispatchMouseEvent',params:{ type:'mouseReleased',...point,button,buttons:0,clickCount:count,modifiers } };
    host.rememberInput(command,connection,release);
    try {
      await cdp(command,connection,'Input.dispatchMouseEvent',{ type:'mousePressed',...point,button,buttons:BUTTONS[button],clickCount:count,modifiers });
      if (durationMs) await pause(command,connection,durationMs);
    } finally { await host.releaseInput(command,connection,release); }
  }
  async function keyPress(command,connection,key,code,modifiers,durationMs = 0) {
    const description = host.keyDescription(key,code,modifiers);
    if (!durationMs) return host.dispatchKey(command,connection,description);
    const { text,unmodifiedText,...up } = description;
    const release = { method:'Input.dispatchKeyEvent',params:{ type:'keyUp',...up } };
    host.rememberInput(command,connection,release);
    try { await cdp(command,connection,'Input.dispatchKeyEvent',{ type:'keyDown',...description });await pause(command,connection,durationMs); }
    finally { await host.releaseInput(command,connection,release); }
  }
  async function drag(command,connection,prepared,path,modifiers) {
    const release = { method:'Input.dispatchMouseEvent',params:{ type:'mouseReleased',...prepared.point,button:'left',buttons:0,clickCount:1,modifiers } };
    host.rememberInput(command,connection,release);
    try {
      await cdp(command,connection,'Input.dispatchMouseEvent',{ type:'mousePressed',...prepared.point,button:'left',buttons:1,clickCount:1,modifiers });
      for (const point of path) {
        release.params.x=point.x;release.params.y=point.y;
        await cdp(command,connection,'Input.dispatchMouseEvent',{ type:'mouseMoved',...point,button:'left',buttons:1,modifiers });
      }
    } finally { await host.releaseInput(command,connection,release); }
  }
  async function action(command,connection) {
    const args = command.args, action = args.action;
    if (!ACTIONS.has(action)) fail('INVALID_ARGUMENT',`Unsupported locator action: ${action}`);
    if (action==='read' || action==='count') return read(command,connection);
    const until = deadline(command), modifiers = integer(args.modifiers,0,0,15,'modifiers');
    const durationMs = integer(args.durationMs,0,0,30000,'durationMs');
    const button = args.button ?? 'left';
    if (!(button in BUTTONS)) fail('INVALID_ARGUMENT','button must be left, right or middle.');
    if (['fill','type','pressSequentially'].includes(action)) string(args.text,'text');
    if (action==='press') string(args.key,'key');
    if (action==='setChecked' && typeof args.checked!=='boolean') fail('INVALID_ARGUMENT','checked must be boolean.');
    if (action==='select' && (!Array.isArray(args.values) || args.values.length<1)) fail('INVALID_ARGUMENT','values must contain one or more options.');
    const delayMs = integer(args.delayMs,0,0,1000,'delayMs');
    const prepared = await retryBeforeInput(command,connection,until,()=>prepare(command,connection,args.locator,args.frame,action));
    const result = { tabId:args.tabId,frameId:prepared.frame.id,ref:prepared.info.ref,action };
    const desired = action==='check' ? true : action==='uncheck' ? false : args.checked;
    if (['check','uncheck','setChecked'].includes(action)) {
      if (prepared.info.checked===undefined || prepared.info.checked===null) fail('INVALID_ELEMENT','This element is not a checkbox, radio or ARIA checkable control.');
      if (prepared.info.checked===desired) return { ...result,changed:false,checked:desired };
    }
    let path;
    if (action==='drag') {
      if (args.to && args.path) fail('INVALID_ARGUMENT','Supply a destination locator or a path, not both.');
      if (args.to) {
        const target = await retryBeforeInput(command,connection,until,()=>prepare(command,connection,args.to,args.toFrame ?? args.frame,'hover'));
        path=Array.from({ length:16 },(_,index)=>({ x:prepared.point.x+(target.point.x-prepared.point.x)*(index+1)/16,y:prepared.point.y+(target.point.y-prepared.point.y)*(index+1)/16 }));
      } else {
        if (!Array.isArray(args.path) || !args.path.length || args.path.length>256) fail('INVALID_ARGUMENT','drag requires to or a path with 1–256 viewport points.');
        path=args.path.map(point=>({ x:numeric(point.x,'path.x'),y:numeric(point.y,'path.y') }));
      }
    }
    if (action==='scroll' && (args.dx!==undefined || args.dy!==undefined)) { numeric(args.dx ?? 0,'dx');numeric(args.dy ?? 0,'dy'); }
    await verify(command,connection,prepared);
    let dispatched = false;
    try {
      // There is intentionally no retry around this block. Focus itself can
      // trigger page handlers, so it is already considered dispatched input.
      if (['fill','type','press','pressSequentially'].includes(action)) {
        dispatched=true;await focus(command,connection,prepared,action==='fill');
        await ensureFocus(command,connection,prepared);
        if (action==='fill') await keyPress(command,connection,'Backspace');
        if (action==='fill' || action==='type') {
          await ensureFocus(command,connection,prepared);
          if (args.text) await cdp(command,connection,'Input.insertText',{ text:args.text });
          return { ...result,characters:Array.from(args.text).length };
        }
        if (action==='press') { await keyPress(command,connection,args.key,args.code,modifiers,durationMs);return { ...result,pressed:true }; }
        let typed=0;
        for (const character of args.text) {
          await ensureFocus(command,connection,prepared);
          if (character==='\n' || character==='\r') await keyPress(command,connection,'Enter');
          else if (character.length===1 && character!=='\t') await keyPress(command,connection,character);
          else await cdp(command,connection,'Input.insertText',{ text:character });
          typed++;
          if (delayMs) await pause(command,connection,delayMs);
        }
        return { ...result,characters:typed };
      }
      if (action==='select') {
        dispatched=true;
        return { ...result,...await frames.evaluate(command,connection,prepared.frame,'select',{
          ref:prepared.info.ref,documentId:prepared.info.documentId,values:args.values,
        }) };
      }
      if (action==='scroll' && args.dx===undefined && args.dy===undefined) return { ...result,scrolledIntoView:true };
      dispatched=true;
      await cdp(command,connection,'Input.dispatchMouseEvent',{ type:'mouseMoved',...prepared.point,button:'none',buttons:0,modifiers });
      if (action==='hover') return { ...result,point:prepared.point,hovered:true };
      await verify(command,connection,prepared);
      if (action==='scroll') {
        await cdp(command,connection,'Input.dispatchMouseEvent',{ type:'mouseWheel',...prepared.point,deltaX:args.dx ?? 0,deltaY:args.dy ?? 0,modifiers });
        return { ...result,dx:args.dx ?? 0,dy:args.dy ?? 0 };
      }
      if (action==='drag') { await drag(command,connection,prepared,path,modifiers);return { ...result,dragged:true,from:prepared.point,to:path.at(-1) }; }
      await mouseClick(command,connection,prepared.point,button,modifiers,1,durationMs);
      if (action==='dblclick') {
        // Verify the same document, without resolving the locator to a new page.
        await frames.evaluate(command,connection,prepared.frame,'verify',{ ref:prepared.info.ref,documentId:prepared.info.documentId,requirements:prepared.requirements });
        await mouseClick(command,connection,prepared.point,button,modifiers,2,durationMs);
      }
      if (['check','uncheck','setChecked'].includes(action)) {
        let checked;
        do {
          checked=(await frames.evaluate(command,connection,prepared.frame,'checked',{ ref:prepared.info.ref,documentId:prepared.info.documentId })).checked;
          if (checked===desired) return { ...result,changed:true,checked };
          if (now()>=until) break;
          await pause(command,connection,Math.min(60,until-now()));
        } while (now()<until);
        fail('CHECK_STATE_MISMATCH','The single click did not produce the requested checked state; it was not repeated.',{ checked,expected:desired });
      }
      return { ...result,clicked:true,clickCount:action==='dblclick' ? 2:1,point:prepared.point };
    } catch (error) {
      if (!error || typeof error!=='object') throw error;
      error.details={ ...error.details,action,dispatched,retrySafe:!dispatched };
      throw error;
    }
  }
  function onEvent(source,method,params = {}) {
    frames.onEvent(source,method,params);
    if (!Number.isInteger(source?.tabId)) return;
    const state = networks.get(source.tabId);
    if (!state) return;
    const key=`${source.sessionId ?? 'main'}:${params.requestId ?? ''}`;
    if (method==='Network.requestWillBeSent' && !['WebSocket','EventSource'].includes(params.type) && !/^(data:|blob:)/.test(params.request?.url ?? '')) {
      if (state.requests.size>=10000 && !state.requests.has(key)) state.overflow=true;
      else state.requests.set(key,{ frameId:params.frameId });
      state.lastChange=now();
    } else if (method==='Network.loadingFinished' || method==='Network.loadingFailed') {
      if (state.requests.delete(key)) state.lastChange=now();
    } else if (method==='Target.detachedFromTarget') {
      for (const id of state.requests.keys()) if (id.startsWith(`${params.sessionId}:`)) state.requests.delete(id);
      state.lastChange=now();
    }
  }
  async function enableNetwork(command,connection) {
    let state=networks.get(command.args.tabId);
    if (!state) { state={ requests:new Map(),enabled:new Set(),lastChange:now(),startedAt:now(),overflow:false };networks.set(command.args.tabId,state); }
    const listing=await frames.list(command,connection,{ inspect:false });
    for (const sessionId of new Set([undefined,...listing.frames.map(frame=>frame.sessionId)])) {
      const key=sessionId ?? 'main';if (state.enabled.has(key)) continue;
      await host.cdp(command,connection,'Network.enable',{},sessionId ? { sessionId } : {});
      state.enabled.add(key);state.lastChange=now();
    }
    return state;
  }
  function urlMatches(actual,expected,mode) {
    if (mode==='contains') return actual.includes(expected);
    if (mode==='glob') {
      const pattern=expected.split('*').map(part=>part.replace(/[|\\{}()[\]^$+?.]/g,'\\$&')).join('.*');
      return new RegExp(`^${pattern}$`,'u').test(actual);
    }
    if (mode!=='exact') fail('INVALID_ARGUMENT','match must be exact, contains or glob.');
    return actual===expected;
  }
  async function wait(command,connection) {
    const args=command.args,state=args.state ?? 'visible';
    if (!WAIT_STATES.has(state)) fail('INVALID_ARGUMENT',`Unsupported wait state: ${state}`);
    if (state==='url') string(args.url,'url');
    if (!['url','load','domcontentloaded','networkidle'].includes(state) && !args.locator) fail('INVALID_ARGUMENT','An element-state wait requires a locator.');
    const poll=integer(args.pollMs,100,20,1000,'pollMs'),idleMs=integer(args.idleMs,500,100,5000,'idleMs'),until=deadline(command);
    let network,last;
    if (state==='networkidle') network=await enableNetwork(command,connection);
    for (;;) {
      guard(command,connection);
      try {
        if (network) network=await enableNetwork(command,connection);
        const frame=await targetFrame(command,connection,args.locator,args.frame);
        if (['url','load','domcontentloaded','networkidle'].includes(state)) {
          const doc=await documentFor(command,connection,frame);
          const reached=state==='url' ? urlMatches(doc.url,args.url,args.match ?? 'exact') : state==='load' ? doc.readyState==='complete'
            : state==='domcontentloaded' ? doc.readyState!=='loading' : doc.readyState!=='loading' && !network.requests.size && now()-network.lastChange>=idleMs;
          if (network?.overflow) fail('NETWORK_BUFFER_OVERFLOW','Too many requests were observed to determine network idle reliably.');
          last={ url:doc.url,readyState:doc.readyState,...(network ? { inFlight:network.requests.size,observedSince:network.startedAt } : {}) };
          if (reached) return { tabId:args.tabId,frameId:frame.id,state,reached:true,...last };
        } else {
          last=await frames.evaluate(command,connection,frame,'wait',{ locator:args.locator,state });
          if (last.reached) { saveRefs(command,frame,last.documentId,last.ref ? [last]:[]);return { tabId:args.tabId,frameId:frame.id,state,...last }; }
        }
      } catch (error) {
        guard(command,connection);
        if (!RETRYABLE.has(error.code)) throw error;
        last={ code:error.code,message:error.message };
      }
      if (now()>=until) fail('WAIT_TIMEOUT',`Timed out waiting for ${state}.`,{ last });
      await pause(command,connection,Math.min(poll,Math.max(1,until-now())));
    }
  }
  async function run(command,connection) {
    guard(command,connection);
    if (!DOM_OPERATIONS.has(command.operation)) fail('UNKNOWN_OPERATION',`Unknown DOM operation: ${command.operation}`);
    let result;
    if (command.operation==='dom.snapshot') result=await snapshot(command,connection);
    else if (command.operation==='dom.action') result=await action(command,connection);
    else if (command.operation==='dom.read') result=await read(command,connection);
    else if (command.operation==='dom.wait') result=await wait(command,connection);
    else result={ tabId:command.args.tabId,...await frames.list(command,connection) };
    guard(command,connection);return result;
  }
  function forgetTab(tabId) {
    frames.forgetTab(tabId);networks.delete(tabId);
    for (const [ref,item] of refs) if (item.tabId===tabId) refs.delete(ref);
    for (const [id,item] of snapshots) if (item.tabId===tabId) snapshots.delete(id);
  }
  return { run,onEvent,forgetTab,dispose() { disposed=true;frames.dispose();refs.clear();snapshots.clear();networks.clear(); } };
}
