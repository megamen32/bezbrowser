import { ExecutorError } from './common.js';
import { domPageExpression } from './dom-page.js';

const fail = (code, message, details) => { throw new ExecutorError(code, message, details); };
const transient = error => /Cannot find context|Execution context was destroyed|No frame with given id|Cannot find execution context|Session.*not found|No session with given id|Inspected target navigated/i.test(error?.message ?? '');

function ownerToken(command) {
  const value = `${command.epoch ?? ''}:${command.lease?.leaseId ?? ''}:${command.lease?.fence ?? ''}`;
  let hash = 2166136261;
  for (const char of value) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(36);
}

/** Frames are reached only through the owned tab's frame tree/child targets. */
export function createDomFrameRouter(host) {
  const tabs = new Map();
  const tabState = id => {
    let state = tabs.get(id);
    if (!state) { state = { sessions: new Map(), frames: new Map(), contexts: new Map(), initialized: false }; tabs.set(id,state); }
    return state;
  };
  const call = (command, connection, sessionId, method, params = {}) => host.cdp(command,connection,method,params,sessionId ? { sessionId } : {});
  async function authorize(command,connection,frame) {
    const current=tabState(command.args.tabId).frames.get(frame.id);
    if (!current || current.loaderId!==frame.loaderId || current.url!==frame.url)
      fail('FRAME_NOT_READY','The frame changed before document access.',{retryable:true,frameId:frame.id});
    await host.checkFrame?.(command,connection,{id:current.id,url:current.url,parentId:current.parentId,securityOrigin:current.securityOrigin});
    host.guard(command,connection,true);
    const after=tabState(command.args.tabId).frames.get(frame.id);
    if (!after || after.loaderId!==current.loaderId || after.url!==current.url)
      fail('FRAME_NOT_READY','The frame changed during policy verification.',{retryable:true,frameId:frame.id});
  }
  function onEvent(source, method, params = {}) {
    if (!Number.isInteger(source?.tabId)) return;
    const state = tabState(source.tabId);
    if (method === 'Target.attachedToTarget' && params.targetInfo?.type === 'iframe') {
      state.sessions.set(params.sessionId,{ sessionId:params.sessionId,targetId:params.targetInfo.targetId,parentSessionId:source.sessionId });
    } else if (method === 'Target.detachedFromTarget') {
      state.sessions.delete(params.sessionId);
      for (const [id,frame] of state.frames) if (frame.sessionId === params.sessionId) { state.frames.delete(id); state.contexts.delete(id); }
    } else if (method === 'Runtime.executionContextsCleared') {
      for (const [id,context] of state.contexts) if (context.sessionId === source.sessionId) state.contexts.delete(id);
    } else if (method === 'Runtime.executionContextDestroyed') {
      for (const [id,context] of state.contexts) if (context.id === params.executionContextId && context.sessionId === source.sessionId) state.contexts.delete(id);
    } else if (method === 'Page.frameNavigated') {
      const frame = params.frame;
      if (frame?.id) {
        state.contexts.delete(frame.id);
        const previous = state.frames.get(frame.id);
        state.frames.set(frame.id,{ ...previous,...frame,sessionId:source.sessionId });
      }
    } else if (method === 'Page.frameDetached') {
      state.contexts.delete(params.frameId); state.frames.delete(params.frameId);
    }
  }
  async function refresh(command,connection) {
    const state = tabState(command.args.tabId);
    await call(command,connection,undefined,'Page.enable');
    if (!state.initialized) {
      try {
        await call(command,connection,undefined,'Target.setAutoAttach',{ autoAttach:true,waitForDebuggerOnStart:false,flatten:true,
          filter:[{ type:'iframe',exclude:false },{ exclude:true }] });
        state.initialized = true;
      } catch (error) {
        host.guard(command,connection,true);
        state.attachWarning = error.message;
      }
    }
    const tree = await call(command,connection,undefined,'Page.getFrameTree');
    if (!tree.frameTree?.frame?.id) fail('FRAME_UNAVAILABLE','Chrome did not return the main frame tree.');
    const frames = new Map();
    const add = (branch,sessionId,parentId) => {
      if (!branch?.frame) return;
      const frame = branch.frame;
      const previous = frames.get(frame.id);
      frames.set(frame.id,{ ...frame,parentId:frame.parentId ?? parentId ?? previous?.parentId,sessionId });
      for (const child of branch.childFrames ?? []) add(child,sessionId,frame.id);
    };
    add(tree.frameTree,undefined,undefined); state.mainFrameId = tree.frameTree.frame.id;
    // Auto-attach events can arrive while getFrameTree resolves. Iterate a copy;
    // a later operation will pick up an iframe that has just been inserted.
    for (const session of [...state.sessions.values()]) {
      try {
        const childTree = await call(command,connection,session.sessionId,'Page.getFrameTree');
        const childId = childTree.frameTree?.frame?.id;
        if (childId) {
          const parentId = frames.get(childId)?.parentId ?? state.frames.get(childId)?.parentId;
          add(childTree.frameTree,session.sessionId,parentId);
        }
      } catch (error) {
        host.guard(command,connection,true);
        if (/No session|not attached|Target closed/i.test(error.message ?? '')) state.sessions.delete(session.sessionId);
      }
    }
    for (const [id,old] of state.frames) {
      const next = frames.get(id);
      if (!next || next.loaderId !== old.loaderId || next.sessionId !== old.sessionId) state.contexts.delete(id);
    }
    state.frames = frames;
    return state;
  }
  async function context(command,connection,frameOrId) {
    const state = tabState(command.args.tabId);
    const frame = typeof frameOrId === 'string' ? state.frames.get(frameOrId) : frameOrId;
    if (!frame) fail('FRAME_UNAVAILABLE','The requested frame is no longer in this tab. Re-list frames.');
    await authorize(command,connection,frame);
    const owner = ownerToken(command), previous = state.contexts.get(frame.id);
    if (previous && previous.loaderId === frame.loaderId && previous.sessionId === frame.sessionId && previous.owner === owner) return previous;
    try {
      const result = await call(command,connection,frame.sessionId,'Page.createIsolatedWorld',{
        frameId:frame.id,worldName:`bezbrowser-dom-v1-${owner}`,grantUniveralAccess:false,
      });
      if (!Number.isInteger(result.executionContextId)) fail('FRAME_UNAVAILABLE','Chrome did not create an isolated frame context.');
      const value = { id:result.executionContextId,frameId:frame.id,loaderId:frame.loaderId,sessionId:frame.sessionId,owner };
      state.contexts.set(frame.id,value); return value;
    } catch (error) {
      host.guard(command,connection,true);
      if (transient(error)) fail('FRAME_NOT_READY','The frame changed or its child target is not ready.',{ retryable:true,frameId:frame.id });
      throw error;
    }
  }
  async function evaluate(command,connection,frame,operation,args = {},{ element = false } = {}) {
    const ctx = await context(command,connection,frame);
    await authorize(command,connection,frame);
    const milliseconds = Math.max(50, Math.min(5000, (command.deadline ?? Date.now()+5000) - (host.now?.() ?? Date.now())));
    let response;
    try {
      response = await call(command,connection,ctx.sessionId,'Runtime.evaluate',{
        expression:domPageExpression(operation,args,{ element }),contextId:ctx.id,awaitPromise:true,returnByValue:!element,
        timeout:milliseconds,objectGroup:'bezbrowser-dom',
      });
    } catch (error) {
      if (transient(error)) { tabState(command.args.tabId).contexts.delete(ctx.frameId); fail('FRAME_NOT_READY','The document changed while resolving the element.',{ retryable:true,frameId:ctx.frameId }); }
      throw error;
    }
    if (response.exceptionDetails) {
      const message = response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'Document evaluation failed.';
      if (/STALE_REF/.test(message)) fail('STALE_REF',message);
      fail('DOM_ERROR',message);
    }
    if (element) return { objectId:response.result?.objectId,context:ctx };
    const envelope = response.result?.value;
    if (!envelope?.ok) fail(envelope?.error?.code ?? 'DOM_ERROR',envelope?.error?.message ?? 'Invalid document helper result.',envelope?.error?.details);
    return envelope.value;
  }
  async function describeFrameElement(command,connection,current,locator) {
    const node = await evaluate(command,connection,current,'element',{ locator },{ element:true });
    if (!node.objectId) fail('FRAME_NOT_READY','The iframe element was not resolved.',{ retryable:true });
    try {
      const { node:description } = await call(command,connection,node.context.sessionId,'DOM.describeNode',{ objectId:node.objectId,depth:0 });
      if (!['IFRAME','FRAME'].includes(description?.nodeName)) fail('INVALID_FRAME','Frame locators must select an iframe or frame element.');
      let id = description.frameId ?? description.contentDocument?.frameId;
      if (!id) {
        const state = tabState(command.args.tabId);
        for (const candidate of state.frames.values()) if (candidate.parentId === current.id) {
          const owner = await call(command,connection,current.sessionId,'DOM.getFrameOwner',{ frameId:candidate.id });
          if (owner.backendNodeId === description.backendNodeId) { id = candidate.id; break; }
        }
      }
      if (!id) fail('FRAME_NOT_READY','The iframe has no loaded document yet.',{ retryable:true });
      return id;
    } finally { await call(command,connection,node.context.sessionId,'Runtime.releaseObject',{ objectId:node.objectId }).catch(()=>{}); }
  }
  async function resolve(command,connection,spec,knownFrameId) {
    let state = await refresh(command,connection);
    let frame = state.frames.get(knownFrameId ?? spec?.frameId ?? state.mainFrameId);
    if (!frame) fail('FRAME_UNAVAILABLE','The requested frame is not in this tab. Re-list frames.');
    if (spec?.frameId && (spec.path || spec.selector)) fail('INVALID_FRAME','Choose frameId or a frame path, not both.');
    const path = spec?.path ?? (spec?.selector ? [{ css:spec.selector }] : []);
    if (path.length > 16) fail('INVALID_FRAME','Frame paths are limited to 16 levels.');
    for (const locator of path) {
      const childId = await describeFrameElement(command,connection,frame,locator);
      state = await refresh(command,connection);
      frame = state.frames.get(childId);
      if (!frame) fail('FRAME_NOT_READY','The iframe target is not attached yet.',{ retryable:true });
    }
    if (spec?.sessionId && spec.sessionId !== frame.sessionId) fail('INVALID_FRAME','sessionId does not belong to the requested frame.');
    await context(command,connection,frame);
    return frame;
  }
  function chainFor(command,frame) {
    const state = tabState(command.args.tabId), chain = []; const seen = new Set();
    let current = frame;
    while (current?.parentId) {
      if (seen.has(current.id)) fail('FRAME_UNAVAILABLE','Frame ancestry is inconsistent. Re-list frames.');
      seen.add(current.id); const parent = state.frames.get(current.parentId);
      if (!parent) fail('FRAME_UNAVAILABLE','The parent frame is no longer available.');
      chain.push({ child:current,parent }); current = parent;
    }
    if (current?.id !== state.mainFrameId) fail('FRAME_UNAVAILABLE','This frame is not connected to the owned tab.');
    return chain;
  }
  async function withOwner(command,connection,child,parent,options) {
    await authorize(command,connection,child);
    const ctx = await context(command,connection,parent);
    const owner = await call(command,connection,parent.sessionId,'DOM.getFrameOwner',{ frameId:child.id });
    let backendNodeId = owner.backendNodeId;
    if (!backendNodeId && owner.nodeId) backendNodeId = (await call(command,connection,parent.sessionId,'DOM.describeNode',{ nodeId:owner.nodeId })).node?.backendNodeId;
    if (!backendNodeId) fail('FRAME_NOT_READY','The iframe owner is not available.',{ retryable:true });
    const { object } = await call(command,connection,parent.sessionId,'DOM.resolveNode',{ backendNodeId,executionContextId:ctx.id });
    if (!object?.objectId) fail('FRAME_NOT_READY','The iframe element is detached.',{ retryable:true });
    try {
      const response = await call(command,connection,parent.sessionId,'Runtime.callFunctionOn',{
        objectId:object.objectId,functionDeclaration:frameOwnerInfo.toString(),arguments:[{ value:options }],returnByValue:true,awaitPromise:true,
      });
      if (response.exceptionDetails) fail('FRAME_UNAVAILABLE',response.exceptionDetails.exception?.description ?? 'Could not inspect the iframe owner.');
      const result = response.result?.value;
      if (!result?.ok) fail(result?.code ?? 'FRAME_UNAVAILABLE',result?.message ?? 'The iframe cannot receive input.',{ retryable:result?.retryable ?? false });
      return result;
    } finally { await call(command,connection,parent.sessionId,'Runtime.releaseObject',{ objectId:object.objectId }).catch(()=>{}); }
  }
  async function prepareAncestors(command,connection,frame) {
    await authorize(command,connection,frame);
    for (const { child,parent } of chainFor(command,frame).reverse()) await withOwner(command,connection,child,parent,{ scroll:true });
  }
  async function pointToTop(command,connection,frame,point,{ hit = true } = {}) {
    await authorize(command,connection,frame);
    let mapped = point;
    for (const { child,parent } of chainFor(command,frame)) {
      const owner = await withOwner(command,connection,child,parent,{ point:mapped,hit });
      mapped = owner.point;
    }
    return mapped;
  }
  async function frameVisible(command,connection,frame) {
    try {
      for (const { child,parent } of chainFor(command,frame)) await withOwner(command,connection,child,parent,{ requireVisible:true });
      return true;
    } catch (error) { host.guard(command,connection,true); if (['NOT_VISIBLE','FRAME_NOT_READY','FRAME_UNAVAILABLE'].includes(error.code)) return false; throw error; }
  }
  async function list(command,connection,{ inspect = true } = {}) {
    const state = await refresh(command,connection), frames = [];
    for (const frame of state.frames.values()) {
      const item = { frameId:frame.id,parentId:frame.parentId,url:frame.url,name:frame.name ?? '',
        ...(frame.sessionId ? { sessionId:frame.sessionId } : {}),main:frame.id === state.mainFrameId };
      if (inspect) {
        try { const doc = await evaluate(command,connection,frame,'document'); Object.assign(item,{ available:true,documentId:doc.documentId,visible:await frameVisible(command,connection,frame) }); }
        catch (error) { host.guard(command,connection,true); Object.assign(item,{ available:false,reason:error.code ?? 'FRAME_UNAVAILABLE',message:error.message }); }
      }
      frames.push(item);
    }
    return { mainFrameId:state.mainFrameId,frames,...(state.attachWarning ? { warning:`Some out-of-process frames may be unavailable: ${state.attachWarning}` } : {}) };
  }
  return { onEvent,refresh,resolve,evaluate,context,prepareAncestors,pointToTop,frameVisible,list,
    getFrame:(tabId,id)=>tabState(tabId).frames.get(id),
    forgetTab(tabId) { tabs.delete(tabId); }, dispose() { tabs.clear(); } };
}

/** Called with an actual iframe element as `this`, in its parent's isolated world. */
function frameOwnerInfo(options) {
  if (!this.isConnected) return { ok:false,code:'FRAME_NOT_READY',message:'The iframe element is detached.',retryable:true };
  const parent = node => node.parentElement ?? node.getRootNode()?.host;
  for (let node = this; node; node = parent(node)) {
    const style = getComputedStyle(node);
    if (node.hidden || style.display === 'none' || ['hidden','collapse'].includes(style.visibility)) return { ok:false,code:'NOT_VISIBLE',message:'An ancestor iframe is hidden.',retryable:true };
    if (style.transform && style.transform !== 'none') {
      const matrix = new DOMMatrix(style.transform);
      if (!matrix.is2D || Math.abs(matrix.b)>0.0001 || Math.abs(matrix.c)>0.0001 || matrix.a<=0 || matrix.d<=0) return { ok:false,code:'UNSUPPORTED_FRAME_TRANSFORM',message:'Rotated, skewed or mirrored iframe ancestors cannot be safely mapped to screen coordinates.' };
    }
  }
  if (options.scroll) this.scrollIntoView({ block:'center',inline:'nearest',behavior:'instant' });
  const rect = this.getBoundingClientRect();
  if (!rect.width || !rect.height || !this.offsetWidth || !this.offsetHeight) return { ok:false,code:'NOT_VISIBLE',message:'The iframe has no visible box.',retryable:true };
  if (!options.point) return { ok:true };
  const sx = rect.width/this.offsetWidth, sy = rect.height/this.offsetHeight;
  const point = { x:rect.left+(this.clientLeft+options.point.x)*sx,y:rect.top+(this.clientTop+options.point.y)*sy };
  if (options.point.x<0 || options.point.y<0 || options.point.x>this.clientWidth || options.point.y>this.clientHeight || point.x<0 || point.y<0 || point.x>=innerWidth || point.y>=innerHeight) return { ok:false,code:'NOT_VISIBLE',message:'The iframe input point is outside its visible viewport.',retryable:true };
  if (options.hit) {
    let hit = document.elementFromPoint(point.x,point.y); const seen = new Set();
    while (hit?.shadowRoot && !seen.has(hit)) { seen.add(hit); const next = hit.shadowRoot.elementFromPoint?.(point.x,point.y); if (!next || next===hit) break; hit=next; }
    if (hit !== this) return { ok:false,code:'OBSCURED',message:'Another element covers the iframe input point.',retryable:true };
  }
  return { ok:true,point };
}
