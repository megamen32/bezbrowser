import { ExecutorError } from './common.js';
import { actionCore } from './action-core.js';
import { cursorExpression } from './cursor.js';
import {createDomAutomation,DOM_OPERATIONS} from './dom-automation.js';
import {createBrowserFeatures,TAB_FEATURE_OPERATIONS,PROFILE_FEATURE_OPERATIONS} from './browser-features.js';
import {createContentAdapters,CONTENT_OPERATIONS} from './content-adapters.js';
import {createSessionControl,CONTROL_TAB_OPERATIONS} from './session-control.js';
import {createSitePolicy} from './site-policy.js';
import {createUserInterfaceBridge,CHAT_OPERATIONS} from './user-interface.js';
import { applyGroupLease, cleanupClosedEpoch, cleanupOtherEpochs, createSessionTab,
  rememberNativeChild, removeLeaseTab, waitForLeaseGroups } from './session-groups.js';

// This literal belongs to the executing worker, never the mutable manifest on disk.
export const RUNTIME_CODE_VERSION = '0.7.0';

import {tabTools} from './tab-tools.js';
import { fallbackBinding, fallbackExpression, fallbackWorldName, scriptsForTab } from './page-scripts.js';
const TAB_OPERATIONS = new Set([
  'tool.call',
  'tabs.update', 'tabs.close', 'cdp', 'snapshot', 'screenshot', 'evaluate',
  'navigate', 'click', 'type', 'key', 'script.run',
  ...DOM_OPERATIONS,...TAB_FEATURE_OPERATIONS,...CONTENT_OPERATIONS,...CONTROL_TAB_OPERATIONS,
]);
const PROFILE_MUTATIONS = new Set(['tabs.create', 'extensions.enable', 'extensions.uninstall',...PROFILE_FEATURE_OPERATIONS,...CHAT_OPERATIONS,'policy.manage']);
const DIALOG_CONTROL = new Set(['dialogs.get','dialogs.handle']);
const actions = actionCore();
function inputPlan(operation, args) {
  try { return actions.plan('extension', operation, args); }
  catch (error) { fail('INVALID_ARGUMENT', error.message); }
}

function fail(code, message, details) { throw new ExecutorError(code, message, details); }
function tabId(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_ARGUMENT', 'tabId must be a nonnegative integer.');
  return value;
}
function text(value, name) {
  if (typeof value !== 'string') fail('INVALID_ARGUMENT', `${name} must be a string.`);
  return value;
}
function finite(value, name) {
  if (!Number.isFinite(value)) fail('INVALID_ARGUMENT', `${name} must be finite.`);
  return value;
}
function metadata(tab) {
  return {
    tabId: tab.id, windowId: tab.windowId, title: tab.title, url: tab.url,
    active: Boolean(tab.active), incognito: Boolean(tab.incognito),
    ...(Number.isInteger(tab.groupId) ? { groupId: tab.groupId } : {}),
  };
}
function short(value, limit = 2000) {
  if (value === undefined || value === null) return undefined;
  return String(value).slice(0, limit);
}

export function keyDescription(input, suppliedCode, suppliedModifiers) {
  const rawKey = text(input, 'key');
  const parts = rawKey === '+' ? ['+'] : rawKey.endsWith('++')
    ? [...rawKey.slice(0, -2).split('+'), '+'] : rawKey.split('+');
  let key = parts.pop();
  let modifiers = suppliedModifiers ?? 0;
  if (!Number.isInteger(modifiers) || modifiers < 0 || modifiers > 15) {
    fail('INVALID_ARGUMENT', 'modifiers must be an integer from 0 to 15.');
  }
  for (const part of parts) {
    const flag = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 }[part.toLowerCase()];
    if (!flag) fail('INVALID_ARGUMENT', `Unknown key modifier: ${part}`);
    modifiers |= flag;
  }
  const aliases = { enter: 'Enter', return: 'Enter', tab: 'Tab', esc: 'Escape', escape: 'Escape',
    backspace: 'Backspace', delete: 'Delete', del: 'Delete', space: ' ', spacebar: ' ',
    arrowleft: 'ArrowLeft', left: 'ArrowLeft', arrowright: 'ArrowRight', right: 'ArrowRight',
    arrowup: 'ArrowUp', up: 'ArrowUp', arrowdown: 'ArrowDown', down: 'ArrowDown',
    home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert' };
  key = aliases[key.toLowerCase()] ?? key;
  if (!key) fail('INVALID_ARGUMENT', 'key cannot be empty.');
  const virtual = { Backspace: 8, Tab: 9, Enter: 13, Escape: 27, ' ': 32, PageUp: 33, PageDown: 34,
    End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46 };
  let code = suppliedCode ?? (key === ' ' ? 'Space' : key);
  let windowsVirtualKeyCode = virtual[key];
  if (/^[a-z]$/i.test(key)) {
    code = suppliedCode ?? `Key${key.toUpperCase()}`;
    windowsVirtualKeyCode = key.toUpperCase().charCodeAt(0);
  } else if (/^\d$/.test(key)) {
    code = suppliedCode ?? `Digit${key}`;
    windowsVirtualKeyCode = key.charCodeAt(0);
  } else if (/^F(?:[1-9]|1\d|2[0-4])$/i.test(key)) {
    key = key.toUpperCase(); code = suppliedCode ?? key;
    windowsVirtualKeyCode = 111 + Number(key.slice(1));
  }
  return {
    key, code, modifiers,
    ...(windowsVirtualKeyCode !== undefined ? { windowsVirtualKeyCode } : {}),
    ...(key.length === 1 && !(modifiers & 7) ? { text: key, unmodifiedText: key } : {}),
  };
}

/** All Chrome calls originate here. The server remains the durable lease authority. */
export function createExecutor({ chrome, now = Date.now,
  setTimeout = globalThis.setTimeout.bind(globalThis),
  clearTimeout = globalThis.clearTimeout.bind(globalThis),
  recoveryTimeoutMs = 5000,
  inputCleanupTimeoutMs = 1000,
  projectCursor = true,
  emulateFocus = true,
  routeEpochs,
} = {}) {
  if (!chrome) throw new TypeError('chrome is required');
  const queues = new Map();
  const attached = new Set();
  const attachments = new Map();
  const focusInitialized = new Set();
  const pageInitialized = new Set();
  const heldInputs = new Map();
  const inputOwners = new WeakMap();
  const inputReleases = new WeakMap();
  const runners = new Map();
  const runningTabs = new Map();
  const recoveries = new Map();
  const leaseTimers = new Map();
  const fallbackRegistrations = new Map();
  const runRegistrations = new Map();
  const executionFrames = new Map();
  let fallbackScripts = [];
  let latestConnection;
  let disposed = false;
  const host={chrome,cdp,evaluate,guard,now,emit,keyDescription,dispatchKey,rememberInput,releaseInput,
    checkFrame:(command,connection,frame)=>policy.checkFrame?.(command,connection,frame)};
  const dom=createDomAutomation(host);
  const features=createBrowserFeatures(host);
  const content=createContentAdapters(host);
  const control=createSessionControl(host);
  const ui=createUserInterfaceBridge(host);
  const policy=createSitePolicy({chrome,now,emit:(event,data)=>{
    if(event==='ui.control'&&data.action==='pause'&&data.reason!=='handoff')interrupt(runningTabs.get(data.tabId),'USER_PAUSED','The user paused this tab.');
    emit(event,data);
  }});

  function groupUpdate(work) {
    void work.catch(error => emit('tab.group.error', { message: error.message }));
  }

  function emit(event, data) {
    const connection = latestConnection;
    if (connection?.isActive()) connection.emit(event, data);
  }
  const onDebuggerEvent = (source, method, params) => {
    dom.onEvent?.(source,method,params);features.onEvent?.(source,method,params);content.onEvent?.(source,method,params);
    const contextKey = id => `${source.tabId}:${source.sessionId ?? ''}:${id}`;
    if (method === 'Runtime.executionContextCreated' && params?.context?.id !== undefined && params.context.auxData?.frameId)
      executionFrames.set(contextKey(params.context.id), params.context.auxData.frameId);
    if (method === 'Runtime.executionContextDestroyed') executionFrames.delete(contextKey(params.executionContextId));
    if (method === 'Runtime.executionContextsCleared')
      for (const key of executionFrames.keys()) if (key.startsWith(`${source.tabId}:${source.sessionId ?? ''}:`)) executionFrames.delete(key);
    // Runtime.addBinding does not reach documents created later without Runtime.enable; re-add the
    // CDP-path emit bindings on each navigation (the prelude queues emits until the binding is back).
    if (method === 'Page.frameNavigated' && !source.sessionId) for (const { name } of fallbackRegistrations.get(source.tabId) ?? [])
      for (const executionContextName of [undefined, 'bezbrowser-scripts']) void chrome.debugger.sendCommand({ tabId: source.tabId },
        'Runtime.addBinding', { name: fallbackBinding(name), ...(executionContextName ? { executionContextName } : {}) }).catch(() => {});
    if (method === 'Runtime.bindingCalled' && params?.name?.startsWith('__bezbrowserEmit:') && typeof params.payload === 'string' && params.payload.length <= 64 * 1024) {
      try {
        const data = JSON.parse(params.payload);
        const identity = params.name.slice('__bezbrowserEmit:'.length);
        const script = fallbackRegistrations.get(source.tabId)?.some(item => item.name === identity) ? identity
          : runRegistrations.get(source.tabId)?.get(identity);
        if (script && typeof data.name === 'string') emit('script', { script, name: data.name, data: data.data,
          url: data.url, ts: data.ts, ...(data.world === 'USER_SCRIPT' || data.world === 'MAIN' ? { world: data.world } : {}),
          ...(source.tabId !== undefined ? { tabId: source.tabId } : {}),
          ...(executionFrames.get(contextKey(params.executionContextId)) ? { frameId: executionFrames.get(contextKey(params.executionContextId)) } : {}) });
      } catch {}
    }
    emit('cdp', { ...(source.tabId !== undefined ? { tabId: source.tabId } : {}),
      ...(source.sessionId !== undefined ? { sessionId: source.sessionId } : {}), method, params });
  };
  const onDetach = (source, reason) => {
    dom.forgetTab?.(source.tabId);features.forgetTab?.(source.tabId);content.forgetTab?.(source.tabId);control.forgetTab?.(source.tabId);
    attached.delete(source.tabId);
    focusInitialized.delete(source.tabId);
    pageInitialized.delete(source.tabId);
    heldInputs.delete(source.tabId);
    fallbackRegistrations.delete(source.tabId);
    for (const key of executionFrames.keys()) if (key.startsWith(`${source.tabId}:`)) executionFrames.delete(key);
    const recovery = recoveries.get(source.tabId);
    if (recovery) completeRecovery(recovery);
    const runner = runningTabs.get(source.tabId);
    if (runner?.pendingNative) interrupt(runner, 'DEBUGGER_DETACHED', 'Chrome detached the debugger.', true);
    emit('debugger.detached', { tabId: source.tabId, reason });
  };
  const onCreated = tab => groupUpdate(rememberNativeChild(chrome, tab));
  const onRemoved = (id, info) => {
    dom.forgetTab?.(id);features.forgetTab?.(id);content.forgetTab?.(id);control.forgetTab?.(id);
    attached.delete(id);
    focusInitialized.delete(id);
    pageInitialized.delete(id);
    heldInputs.delete(id);
    fallbackRegistrations.delete(id);
    for (const key of executionFrames.keys()) if (key.startsWith(`${id}:`)) executionFrames.delete(key);
    const recovery = recoveries.get(id);
    if (recovery) completeRecovery(recovery);
    const runner = runningTabs.get(id);
    if (runner?.pendingNative) interrupt(runner, 'TAB_CLOSED', 'The tab was closed.', true);
    latestConnection?.leases.delete(id);
    clearTimeout(leaseTimers.get(id));leaseTimers.delete(id);
    void policy.forgetTab(id).catch(()=>{});
    groupUpdate(removeLeaseTab(chrome, id));
    emit('tab.closed', { tabId: id, ...info });
  };
  const onReplaced = (addedTabId, removedTabId) => {
    dom.forgetTab?.(removedTabId);features.forgetTab?.(removedTabId);content.forgetTab?.(removedTabId);control.forgetTab?.(removedTabId);
    attached.delete(removedTabId);
    focusInitialized.delete(removedTabId);
    pageInitialized.delete(removedTabId);
    heldInputs.delete(removedTabId);
    fallbackRegistrations.delete(removedTabId);
    for (const key of executionFrames.keys()) if (key.startsWith(`${removedTabId}:`)) executionFrames.delete(key);
    const recovery = recoveries.get(removedTabId);
    if (recovery) completeRecovery(recovery);
    const runner = runningTabs.get(removedTabId);
    if (runner?.pendingNative) interrupt(runner, 'TAB_REPLACED', 'Chrome replaced the tab.', true);
    latestConnection?.leases.delete(removedTabId);
    clearTimeout(leaseTimers.get(removedTabId));leaseTimers.delete(removedTabId);
    void policy.forgetTab(removedTabId).catch(()=>{});
    groupUpdate(removeLeaseTab(chrome, removedTabId, addedTabId));
    emit('tab.replaced', { addedTabId, removedTabId });
  };
  chrome.debugger.onEvent.addListener(onDebuggerEvent);
  chrome.debugger.onDetach.addListener(onDetach);
  chrome.tabs.onCreated?.addListener(onCreated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  chrome.tabs.onReplaced?.addListener(onReplaced);

  function createConnection(epoch, isActive, emitEvent = () => {}) {
    if (latestConnection) disconnect(latestConnection);
    const connection = { epoch, isActive, emit: emitEvent, leases: new Map(), cancelled: new Set(),
      runners: new Map(), disconnected: false };
    latestConnection = connection;
    groupUpdate(cleanupOtherEpochs(chrome, epoch));
    return connection;
  }

  function completeRecovery(recovery) {
    // A late detach response must never clear a replacement session's state.
    if (recoveries.get(recovery.tabId) !== recovery) return;
    recoveries.delete(recovery.tabId);
    attached.delete(recovery.tabId);
    focusInitialized.delete(recovery.tabId);
    pageInitialized.delete(recovery.tabId);
    heldInputs.delete(recovery.tabId);
    recovery.resolve({ detached: true });
  }

  function beginRecovery(runner) {
    const id = runner.command.args.tabId;
    if ((runningTabs.get(id) !== runner&&attachments.get(id)?.runner!==runner) || runner.recovery) return;
    let resolve;
    const done = new Promise(yes => { resolve = yes; });
    const recovery = { tabId: id, runner, done, resolve };
    runner.recovery = recovery;
    recoveries.set(id, recovery);
    // This request belongs to the current runner, before its queue is released.
    // Chrome's detach also rejects its outstanding sendCommand requests.
    let detached;
    try {
      detached = Promise.resolve(runner.recoveryCleanup?.()).catch(() => {})
        .then(() => chrome.debugger.detach({ tabId: id }));
    } catch (error) { detached = Promise.reject(error); }
    void detached.then(() => completeRecovery(recovery), error => {
      if (recoveries.get(id) !== recovery) return;
      if (/Debugger is not attached|No tab with given id/i.test(error?.message ?? '')) {
        completeRecovery(recovery);
      } else {
        recovery.resolve({ detached: false, code: 'DEBUGGER_DETACH_FAILED',
          message: error?.message ?? 'Chrome did not detach the debugger.' });
      }
    });
  }

  function interrupt(runner, code, message, alreadyDetached = false) {
    if (!runner || runner.finished || runner.error) return;
    runner.error = runner.dispatched
      ? new ExecutorError('OUTCOME_UNKNOWN', `${message} Chrome may already have applied the operation.`,
        { outcomeUnknown: true, reason: code, commandId: runner.command.id })
      : new ExecutorError(code, message);
    if (!alreadyDetached && runner.pendingNative) beginRecovery(runner);
    else if (!alreadyDetached && runningTabs.get(runner.command.args?.tabId) === runner) {
      // A duration/delay between accepted input calls has no pending native call
      // to detach. Release this runner's inputs promptly rather than waiting for
      // that delay to finish. An out-of-band dialog runner never owns these.
      const values = (heldInputs.get(runner.command.args.tabId) ?? []).filter(value => inputOwners.get(value) === runner);
      if (values.length) runner.inputCleanup = Promise.allSettled(values.map(value => releaseInput(runner.command, runner.connection, value)));
    }
    runner.abort(runner.error);
  }

  function disconnect(connection) {
    if (!connection || connection.disconnected) return;
    connection.disconnected = true;
    for(const timer of leaseTimers.values())clearTimeout(timer);leaseTimers.clear();
    for(const id of connection.leases.keys()){dom.forgetTab?.(id);features.forgetTab?.(id);content.forgetTab?.(id);control.forgetTab?.(id);groupUpdate(clearFallback(id));}
    void policy.clear().catch(()=>{});
    groupUpdate(cleanupClosedEpoch(chrome, connection.epoch));
    for (const runner of connection.runners.values()) {
      interrupt(runner, 'STALE_EPOCH', 'The browser connection ended.');
    }
  }

  function cancel(connection, id) {
    connection.cancelled.add(id);
    interrupt(connection.runners.get(id), 'CANCELLED', 'Cancellation was requested.');
  }

  function updateLease(connection, lease, sessionGroup) {
    if (connection.disconnected || connection !== latestConnection || !connection.isActive()) return false;
    const id = tabId(lease?.tabId);
    if (typeof lease.leaseId !== 'string' || !lease.leaseId ||
        !Number.isSafeInteger(lease.fence) || lease.fence < 1 ||
        !Number.isFinite(lease.expiresAt) || lease.expiresAt < 0) {
      fail('INVALID_LEASE', 'Invalid lease control message.');
    }
    const previous = connection.leases.get(id);
    if (previous && (lease.fence < previous.fence ||
      (lease.fence === previous.fence && (lease.leaseId !== previous.leaseId ||
        (previous.expiresAt === 0 && lease.expiresAt !== 0))))) return false;
    if(previous&&(previous.fence!==lease.fence||previous.leaseId!==lease.leaseId||lease.expiresAt<=now())){
      dom.forgetTab?.(id);features.forgetTab?.(id);content.forgetTab?.(id);control.forgetTab?.(id);
      void clearFallback(id);
    }
    clearTimeout(leaseTimers.get(id));leaseTimers.delete(id);
    connection.leases.set(id, { tabId: id, leaseId: lease.leaseId, fence: lease.fence, expiresAt: lease.expiresAt,
      ...(sessionGroup?{sessionGroup}:previous?.sessionGroup?{sessionGroup:previous.sessionGroup}:{}) });
    void policy.lease(lease).catch(error=>emit('policy.error',{message:error.message}));
    if(lease.expiresAt>now()){
      const expire=()=>{
        const current=connection.leases.get(id);
        if(current?.fence!==lease.fence||current.leaseId!==lease.leaseId)return;
        const remaining=current.expiresAt-now();
        if(remaining>0){const timer=setTimeout(expire,Math.min(remaining,2147483647));timer?.unref?.();leaseTimers.set(id,timer);return;}
        leaseTimers.delete(id);dom.forgetTab?.(id);features.forgetTab?.(id);content.forgetTab?.(id);control.forgetTab?.(id);void clearFallback(id);
        void policy.lease({...current,expiresAt:0}).catch(()=>{});
      };
      const timer=setTimeout(expire,Math.min(lease.expiresAt-now(),2147483647));timer?.unref?.();leaseTimers.set(id,timer);
    }
    groupUpdate(applyGroupLease(chrome, connection.epoch, lease, sessionGroup, now));
    return true;
  }

  function guard(command, connection, leased, { cleanup = false } = {}) {
    const runner = runners.get(command);
    if (!cleanup && runner?.error) throw runner.error;
    if (disposed || connection.disconnected || connection !== latestConnection || !connection.isActive() || command.epoch !== connection.epoch) {
      fail('STALE_EPOCH', 'This command belongs to an inactive browser connection.');
    }
    if (!cleanup && connection.cancelled.has(command.id)) fail('CANCELLED', 'Command cancelled.');
    if (!cleanup && command.deadline !== undefined &&
        (!Number.isFinite(command.deadline) || command.deadline <= now())) {
      fail('DEADLINE_EXCEEDED', 'The command deadline has elapsed.');
    }
    if(!cleanup)policy.checkPaused?.(command);
    if (leased) {
      const id = tabId(command.args?.tabId);
      const lease = command.lease;
      const current = connection.leases.get(id);
      if (!lease || lease.tabId !== id || !current ||
          lease.leaseId !== current.leaseId || lease.fence !== current.fence) {
        fail('LEASE_LOST', 'The command does not hold the current tab lease.', { tabId: id });
      }
      if (current.expiresAt <= now()) fail('LEASE_EXPIRED', 'The tab lease has expired.', { tabId: id });
    }
  }

  async function debuggerCall(command, connection, invoke, { cleanup = false } = {}) {
    guard(command, connection, true, { cleanup });
    const runner = runners.get(command);
    if (cleanup) {
      const id = command.args.tabId;
      if (!runner || runningTabs.get(id) !== runner || runner.recovery || recoveries.has(id) || !attached.has(id)) {
        throw runner?.error ?? new ExecutorError('INPUT_CLEANUP_UNAVAILABLE', 'The original input session is no longer available.');
      }
      const pending = { cleanup: true };
      runner.pendingNative = pending; runner.dispatched = true;
      const alreadyInterrupted = Boolean(runner.error);
      // mouseReleased/keyUp are also the normal completion of an action. A
      // click handler can open a prompt and hold that call until the agent
      // responds through out-of-band dialog control. Only an already cancelled
      // runner uses the short emergency cleanup deadline.
      const waitMs = alreadyInterrupted
        ? Math.max(1, Math.min(Number(inputCleanupTimeoutMs) || 1000, 5000))
        : command.deadline === undefined ? 30000 : Math.max(1, Math.min(command.deadline - now(), 2147483647));
      const timeoutReason = !alreadyInterrupted && command.deadline !== undefined
        ? 'DEADLINE_EXCEEDED' : 'INPUT_CLEANUP_TIMEOUT';
      let timer;
      try {
        const native = Promise.resolve(invoke());
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => {
            if (!runner.error) interrupt(runner, timeoutReason, 'Chrome did not release held input before the operation deadline.');
            else beginRecovery(runner);
            reject(runner.error);
          }, waitMs);
        });
        // A pre-existing cancellation is the reason for this release. Racing it
        // again would abandon the accepted cleanup call immediately. A *new*
        // cancellation can still recover an otherwise normal pending release.
        const waits = [native, timeout];
        if (!alreadyInterrupted) waits.push(runner.aborted.then(error => { throw error; }));
        const result = await Promise.race(waits);
        guard(command, connection, true, { cleanup: true });
        if (runner.recovery) throw runner.error ?? new ExecutorError('INPUT_CLEANUP_UNAVAILABLE', 'Input session entered recovery.');
        return result;
      } finally {
        clearTimeout(timer);
        if (runner.pendingNative === pending) runner.pendingNative = undefined;
      }
    }
    const pending = {};
    runner.pendingNative = pending;
    runner.dispatched = true;
    try {
      // Both outcomes have handlers even when interruption wins the race.
      const native = Promise.resolve(invoke());
      const result = await Promise.race([native, runner.aborted.then(error => { throw error; })]);
      // Check before pendingNative is cleared. If interrupt detached the target,
      // attach/focus callers must not resurrect their cached session state.
      if (runner.error) throw runner.error;
      return result;
    } catch (error) {
      throw runner.error ?? error;
    } finally {
      if (runner.pendingNative === pending) runner.pendingNative = undefined;
    }
  }

  async function attach(command, connection) {
    guard(command, connection, true);
    const id = command.args.tabId;
    const shared=attachments.get(id);
    if(shared){await shared.promise;guard(command,connection,true);return;}
    const work={runner:runners.get(command)};attachments.set(id,work);
    work.promise=(async()=>{
      if (!attached.has(id)) {
        await debuggerCall(command, connection, () => chrome.debugger.attach({ tabId: id }, '1.3'));
        attached.add(id);
      }
      // Only initialization is shared with out-of-band dialog control; a page
      // action waiting in prompt/alert never becomes this initialization barrier.
      guard(command, connection, true);
      if (emulateFocus && !focusInitialized.has(id)) {
        await debuggerCall(command, connection, () => chrome.debugger.sendCommand(
          { tabId: id }, 'Emulation.setFocusEmulationEnabled', { enabled: true }));
        focusInitialized.add(id);guard(command,connection,true);
      }
      if(!pageInitialized.has(id)){
        await debuggerCall(command,connection,()=>chrome.debugger.sendCommand({tabId:id},'Page.enable',{}));
        pageInitialized.add(id);guard(command,connection,true);
      }
      if (fallbackScripts.length && !fallbackRegistrations.has(id)) {
        await applyFallback(id, (method, params) => debuggerCall(command, connection,
          () => chrome.debugger.sendCommand({ tabId: id }, method, params)));
      }
    })();
    try{await work.promise;guard(command,connection,true);}
    finally{if(attachments.get(id)===work)attachments.delete(id);}
  }

  async function clearFallback(id) {
    const previous = fallbackRegistrations.get(id) ?? [];
    fallbackRegistrations.delete(id);
    await Promise.all(previous.map(({ identifier }) => chrome.debugger.sendCommand({ tabId: id },
      'Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {})));
  }
  // Re-checked after every await: a lease change or clearFallback during registration wins,
  // and a failed registration leaves no entry, so the next action in the tab retries it.
  async function applyFallback(id, call) {
    const previous = fallbackRegistrations.get(id) ?? [];
    const identifiers = [];
    fallbackRegistrations.set(id, identifiers);
    const current = () => fallbackRegistrations.get(id) === identifiers;
    const wanted = () => current() ? scriptsForTab(fallbackScripts, id, latestConnection?.leases.get(id), now()) : [];
    // Cleanup bypasses the lease guard in `call`: it must work after the lease is gone.
    const remove = identifier => chrome.debugger.sendCommand({ tabId: id }, 'Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
    try {
      for (const { identifier } of previous) {
        try { await call('Page.removeScriptToEvaluateOnNewDocument', { identifier }); } catch {}
      }
      for (const script of wanted()) {
        if (!wanted().includes(script)) return;
        const expression = fallbackExpression(script); const worldName = fallbackWorldName(script);
        try { await call('Runtime.addBinding', { name: fallbackBinding(script.name), ...(worldName ? { executionContextName: worldName } : {}) }); } catch {}
        if (!wanted().includes(script)) return;
        const added = await call('Page.addScriptToEvaluateOnNewDocument', { source: expression, ...(worldName ? { worldName } : {}) });
        if (!current()) {
          if (added?.identifier) await remove(added.identifier);
          return;
        }
        if (added?.identifier) identifiers.push({ identifier: added.identifier, name: script.name });
        if (!wanted().includes(script)) return;
        if (!worldName) { await call('Runtime.evaluate', { expression, returnByValue: true }); continue; }
        const { frameTree } = await call('Page.getFrameTree', {});
        const world = await call('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName });
        try { await call('Runtime.addBinding', { name: fallbackBinding(script.name), executionContextId: world.executionContextId }); } catch {}
        if (wanted().includes(script)) await call('Runtime.evaluate', { expression, contextId: world.executionContextId, returnByValue: true });
      }
    } catch (error) {
      if (current()) {
        fallbackRegistrations.delete(id);
        await Promise.all(identifiers.map(({ identifier }) => remove(identifier)));
      }
      throw error;
    }
  }
  async function syncScripts(scripts) {
    fallbackScripts = scripts;
    await Promise.all([...attached].map(id => (latestConnection?.leases.get(id)?.expiresAt > now() ? applyFallback(id,
      (method, params) => chrome.debugger.sendCommand({ tabId: id }, method, params)) : clearFallback(id)).catch(() => {})));
  }

  async function cdp(command, connection, method, params = {}, { sessionId, cleanup = false } = {}) {
    if(!cleanup)await policy.check(command,connection);
    if (!cleanup) await attach(command, connection);
    guard(command, connection, true, { cleanup });
    const target = { tabId: command.args.tabId, ...(sessionId ? { sessionId } : {}) };
    const expression = projectCursor && !cleanup && cursorExpression(method, params);
    if (expression) {
      try {
        const feedback = await debuggerCall(command, connection, () => chrome.debugger.sendCommand(target,
          'Runtime.evaluate', { expression, returnByValue: true, silent: true, disableBreaks: true, timeout: 150 }));
        // A foreground click may navigate immediately. Allow one visible beat
        // for its marker; hidden tabs and ordinary keyboard input never wait.
        if (feedback?.result?.value === true && method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
          await new Promise(resolve => setTimeout(resolve, 80));
        }
      } catch {
        // Some targets do not support a page overlay. CDP input still works.
      }
      guard(command, connection, true);
    }
    const result = await debuggerCall(command, connection, () => chrome.debugger.sendCommand(
      target, method, params), { cleanup });
    guard(command, connection, true, { cleanup });
    return result;
  }

  async function evaluate(command, connection, expression, awaitPromise = false) {
    const response = await cdp(command, connection, 'Runtime.evaluate', {
      expression, awaitPromise, returnByValue: true,
    });
    if (response?.exceptionDetails) fail('EVALUATION_ERROR',
      response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'JavaScript evaluation failed.',
      response.exceptionDetails);
    return response;
  }

  function rememberInput(command, connection, value) {
    guard(command, connection, true);
    const id = command.args.tabId;
    const values = heldInputs.get(id) ?? [];
    values.push(value); heldInputs.set(id, values);
    inputOwners.set(value, runners.get(command));
  }
  function forgetInput(id, value) {
    const values = heldInputs.get(id);
    if (!values) return;
    const index = values.indexOf(value);
    if (index !== -1) values.splice(index, 1);
    if (!values.length) heldInputs.delete(id);
  }
  function releaseInput(command, connection, value) {
    // Cleanup is allowed after cooperative cancellation, but never after lease loss.
    const previous = inputReleases.get(value);
    if (previous) return previous;
    const id = command.args.tabId;
    if (!(heldInputs.get(id) ?? []).includes(value)) return Promise.resolve();
    // Install the promise before dispatch: interrupt() and the original finally
    // can converge on this release, but must never send it twice.
    const work = Promise.resolve().then(async () => {
      try {
        await cdp(command, connection, value.method, value.params, { cleanup: true });
        forgetInput(id, value);
      } catch (error) {
        const runner = runners.get(command);
        if (runner && runningTabs.get(id) === runner && (heldInputs.get(id) ?? []).includes(value)) {
          // On lease/epoch loss no release is dispatched. Detach the old runner
          // while it still owns the tab queue, before a replacement can attach.
          runner.error ??= error;
          beginRecovery(runner);
        }
        throw error;
      }
    });
    inputReleases.set(value, work);
    return work;
  }
  async function resetHeldInputs(command, connection) {
    for (const value of [...(heldInputs.get(command.args.tabId) ?? [])]) {
      await releaseInput(command, connection, value);
    }
  }
  async function dispatchKey(command, connection, description) {
    const { text: keyText, unmodifiedText, ...up } = description;
    const release = { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...up } };
    rememberInput(command, connection, release);
    try {
      await cdp(command, connection, 'Input.dispatchKeyEvent', { type: 'keyDown', ...description });
    } finally {
      await releaseInput(command, connection, release);
    }
  }

  async function run(command, connection) {
    const args = command.args ?? {};
    const leased = TAB_OPERATIONS.has(command.operation);
    // This check runs AFTER the tab queue, immediately before execution.
    guard(command, connection, leased);
    if(command.operation==='tool.call') {
      const tool=tabTools.get(args.name);
      if(!tool)fail('UNKNOWN_TOOL','Tab tool is not registered');
      return tool.execute((operation,input)=>{
        if(operation==='tool.call'||!TAB_OPERATIONS.has(operation))fail('UNKNOWN_OPERATION','Expected tab operation');
        const child={...command,operation,args:{...input,tabId:args.tabId}};
        runners.set(child,runners.get(command));
        return run(child,connection).finally(()=>runners.delete(child));
      },args.arguments);
    }
    await policy.check(command,connection);
    if(command.operation!=='policy.manage')await policy.settle?.();
    if(leased){features.prepare?.(command,connection);await features.settle?.(args.tabId);}
    if (leased&&!DIALOG_CONTROL.has(command.operation)) await resetHeldInputs(command, connection);
    const module=DOM_OPERATIONS.has(command.operation)?dom:
      TAB_FEATURE_OPERATIONS.has(command.operation)||PROFILE_FEATURE_OPERATIONS.has(command.operation)?features:
      CONTENT_OPERATIONS.has(command.operation)?content:CONTROL_TAB_OPERATIONS.has(command.operation)?control:
      CHAT_OPERATIONS.has(command.operation)?ui:undefined;
    if(module){const value=await module.run(command,connection);guard(command,connection,leased);return value??null;}
    if(command.operation==='policy.manage'){const value=await policy.manage(args);guard(command,connection,false);return value;}
    let result;
    switch (command.operation) {
      case 'status':
        result = { extensionId: chrome.runtime.id, runtimeCodeVersion: RUNTIME_CODE_VERSION, extensionVersion: chrome.runtime.getManifest().version,
          protocol: 1, epoch: connection.epoch, attachedTabs: [...attached],
          activeLeases: [...connection.leases.values()].filter(lease => lease.expiresAt > now()).length };
        break;
      case 'tabs.list':
        await waitForLeaseGroups(chrome);
        {
          let observed;
          try { observed = routeEpochs ? await routeEpochs.snapshot(() => chrome.tabs.query(args), () => guard(command, connection, false)) : await chrome.tabs.query(args); }
          catch { guard(command, connection, false); observed = await chrome.tabs.query(args); }
          result = observed.map(tab => ({ ...metadata(tab), ...(tab.tabEpoch ? { tabEpoch: tab.tabEpoch } : {}) }));
        }
        break;
      case 'tabs.create': {
        const { tab, groupingError } = await createSessionTab(chrome, { ...args, active: args.active ?? false },
          command.sessionGroup, () => guard(command, connection, false), connection.epoch);
        result = { ...metadata(tab), ...(groupingError ? { groupingError } : {}) };
        break;
      }
      case 'tabs.update':
        guard(command, connection, true);
        result = metadata(await chrome.tabs.update(args.tabId, args.update ?? {}));
        break;
      case 'tabs.close':
        guard(command, connection, true);
        await chrome.tabs.remove(args.tabId); result = { closed: true, tabId: args.tabId };
        break;
      case 'cdp':
        result = await cdp(command, connection, text(args.method, 'method'), args.params ?? {},
          { sessionId: args.sessionId });
        break;
      case 'evaluate':
        result = await evaluate(command, connection, text(args.expression, 'expression'), args.awaitPromise ?? false);
        break;
      case 'script.run':
        {
          const script = text(args.script, 'script');
          const identity = `run:${command.id}`;
          const binding = `__bezbrowserEmit:${identity}`;
          const registrations = runRegistrations.get(args.tabId) ?? new Map();
          registrations.set(identity, script); runRegistrations.set(args.tabId, registrations);
          const prelude = `const bezbrowser=Object.freeze({script:${JSON.stringify(script)},url:location.href,emit(name,data){globalThis[${JSON.stringify(binding)}](JSON.stringify({name,data,url:location.href,ts:Date.now()}))}});\n`;
          try {
            runners.get(command).recoveryCleanup = () => chrome.debugger.sendCommand(
              { tabId: args.tabId }, 'Runtime.removeBinding', { name: binding });
            await cdp(command, connection, 'Runtime.addBinding', { name: binding });
            result = await evaluate(command, connection, `(()=>{${prelude}${text(args.code, 'code')}\n})()`, true);
          } finally {
            registrations.delete(identity); if (!registrations.size) runRegistrations.delete(args.tabId);
            await cdp(command, connection, 'Runtime.removeBinding', { name: binding }, { cleanup: true }).catch(() => {});
          }
        }
        break;
      case 'navigate':
        result = await cdp(command, connection, 'Page.navigate', { url: text(args.url, 'url') });
        break;
      case 'snapshot': {
        const tree = await cdp(command, connection, 'Accessibility.getFullAXTree');
        const document = await evaluate(command, connection,
          '({url:location.href,title:document.title,readyState:document.readyState})');
        const all = tree.nodes ?? [];
        const nodes = [];
        let size = 0;
        for (const node of all) {
          if (node.ignored) continue;
          const item = { nodeId: node.nodeId, parentId: node.parentId,
            role: short(node.role?.value), name: short(node.name?.value), value: short(node.value?.value),
            description: short(node.description?.value), backendDOMNodeId: node.backendDOMNodeId,
            childIds: node.childIds?.slice(0, 400),
            properties: node.properties?.slice(0, 24).map(property => ({ name: property.name,
              value: short(property.value?.value) })) };
          size += JSON.stringify(item).length;
          if (nodes.length >= 400 || size > 200000) break;
          nodes.push(item);
        }
        result = { tabId: args.tabId, url: short(document.result?.value?.url, 8192),
          title: short(document.result?.value?.title, 4096), readyState: short(document.result?.value?.readyState, 32),
          ...actions.snapshot(nodes, all.length, all.filter(node => !node.ignored).length) };
        break;
      }
      case 'screenshot': {
        const params = { format: args.format ?? 'png', fromSurface: true,
          captureBeyondViewport: Boolean(args.fullPage||args.clip),
          ...(args.quality !== undefined ? { quality: args.quality } : {}) };
        if(args.clip){
          const c=args.clip;
          if(!['x','y','width','height'].every(k=>Number.isFinite(c[k]))||c.x<0||c.y<0||c.width<=0||c.height<=0||c.scale!==undefined&&(!Number.isFinite(c.scale)||c.scale<=0||c.scale>4))fail('INVALID_CLIP','Screenshot clip needs nonnegative x/y and positive width/height/scale.');
          params.clip={x:c.x,y:c.y,width:c.width,height:c.height,scale:c.scale??1};
        }else if (args.fullPage) {
          const metrics = await cdp(command, connection, 'Page.getLayoutMetrics');
          const size = metrics.cssContentSize ?? metrics.contentSize;
          if (size) params.clip = { x: size.x ?? 0, y: size.y ?? 0, width: size.width, height: size.height, scale: 1 };
        }
        result = { ...(await cdp(command, connection, 'Page.captureScreenshot', params)),
          format: params.format, tabId: args.tabId };
        if(args.scale==='css'&&typeof OffscreenCanvas!=='undefined'&&typeof createImageBitmap==='function'){
          const ratio=await evaluate(command,connection,'devicePixelRatio');
          const dpr=ratio.result?.value??1;
          if(dpr!==1&&result.data){
            const bytes=Uint8Array.from(atob(result.data),c=>c.charCodeAt(0));
            const bitmap=await createImageBitmap(new Blob([bytes],{type:`image/${params.format}`}));
            const canvas=new OffscreenCanvas(Math.max(1,Math.round(bitmap.width/dpr)),Math.max(1,Math.round(bitmap.height/dpr)));
            canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);bitmap.close();
            const output=new Uint8Array(await(await canvas.convertToBlob({type:`image/${params.format}`,quality:(args.quality??90)/100})).arrayBuffer());
            let binary='';for(let i=0;i<output.length;i+=32768)binary+=String.fromCharCode(...output.subarray(i,i+32768));result.data=btoa(binary);
          }
        }
        break;
      }
      case 'click': {
        const { button, buttons } = inputPlan('click', args);
        let x = args.x; let y = args.y;
        if (args.selector !== undefined) {
          const response = await evaluate(command, connection, `(() => {
            const el = document.querySelector(${JSON.stringify(text(args.selector, 'selector'))});
            if (!el) throw new Error('Selector did not match an element');
            (${actions.checkTarget})('click', {disabled:el.matches(':disabled')});
            el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) throw new Error('Element has no visible box');
            return {x:r.x+r.width/2,y:r.y+r.height/2};
          })()`);
          ({ x, y } = response.result?.value ?? {});
        }
        finite(x, 'x'); finite(y, 'y');
        await cdp(command, connection, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
        const release = { method: 'Input.dispatchMouseEvent',
          params: { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 } };
        rememberInput(command, connection, release);
        try {
          await cdp(command, connection, 'Input.dispatchMouseEvent',
            { type: 'mousePressed', x, y, button, buttons, clickCount: 1 });
        } finally {
          await releaseInput(command, connection, release);
        }
        result = { clicked: true, tabId: args.tabId, x, y };
        break;
      }
      case 'type': {
        // Legacy focused-input calls insert at the caret. Targeted fills replace by default.
        const { text: value, clear } = inputPlan('type', {clear:args.selector!==undefined,...args});
        if (args.selector !== undefined || clear) {
          const selector = args.selector === undefined ? null : text(args.selector, 'selector');
          await evaluate(command, connection, `(() => {
            const selector = ${JSON.stringify(selector)};
            const el = selector === null ? document.activeElement : document.querySelector(selector);
            if (!el) throw new Error('No element to type into');
            (${actions.checkTarget})('type', {disabled:el.matches(':disabled'),readOnly:el.readOnly});
            el.scrollIntoView({block:'center',inline:'center',behavior:'instant'}); el.focus();
            if (${clear}) {
              if (typeof el.select === 'function') el.select();
              else { const r=document.createRange();r.selectNodeContents(el);
                const s=window.getSelection();s.removeAllRanges();s.addRange(r); }
            }
            return true;
          })()`);
        }
        if (clear) await dispatchKey(command, connection, keyDescription('Backspace'));
        await cdp(command, connection, 'Input.insertText', { text: value });
        result = { typed: true, tabId: args.tabId, characters: value.length };
        break;
      }
      case 'key':
        await dispatchKey(command, connection, keyDescription(args.key, args.code, args.modifiers));
        result = { pressed: true, tabId: args.tabId };
        break;
      case 'extensions.list': result = await chrome.management.getAll(); break;
      case 'extensions.get': result = await chrome.management.get(text(args.extensionId, 'extensionId')); break;
      case 'extensions.enable':
        if (typeof args.enabled !== 'boolean') fail('INVALID_ARGUMENT', 'enabled must be boolean.');
        guard(command, connection, false);
        await chrome.management.setEnabled(text(args.extensionId, 'extensionId'), args.enabled);
        result = await chrome.management.get(args.extensionId);
        break;
      case 'extensions.uninstall':
        guard(command, connection, false);
        await chrome.management.uninstall(text(args.extensionId, 'extensionId'));
        result = { uninstalled: true, extensionId: args.extensionId };
        break;
      default: fail('UNKNOWN_OPERATION', `Unknown operation: ${command.operation}`);
    }
    // A cancelled or disconnected call must not report a fresh success.
    guard(command, connection, false);
    return result ?? null;
  }

  async function runQueued(command, connection) {
    const leased = TAB_OPERATIONS.has(command.operation);
    guard(command, connection, leased);
    const id = leased ? command.args.tabId : undefined;
    if (leased && recoveries.has(id)) {
      fail('DEBUGGER_RECOVERY_PENDING', 'Chrome has not confirmed the previous debugger detach.',
        { tabId: id, dispatched: false });
    }
    const active = leased && runningTabs.get(id);
    if (DIALOG_CONTROL.has(command.operation) && active &&
        (active.connection !== connection || active.command.lease?.leaseId !== command.lease?.leaseId ||
          active.command.lease?.fence !== command.lease?.fence)) {
      // Out-of-band control belongs to the blocked command's exact authority.
      // A replacement owner must not start native work that old-runner recovery
      // could subsequently detach.
      fail('DEBUGGER_RECOVERY_PENDING', 'The previous tab lease still has an active command.',
        { tabId: id, dispatched: false });
    }
    let abort;
    const aborted = new Promise(resolve => { abort = resolve; });
    const runner = { command, connection, aborted, abort, dispatched: false, finished: false };
    runners.set(command, runner);
    connection.runners.set(command.id, runner);
    if (leased&&!DIALOG_CONTROL.has(command.operation)) runningTabs.set(id, runner);
    function armDeadline() {
      const remaining = command.deadline - now();
      if (remaining <= 0) interrupt(runner, 'DEADLINE_EXCEEDED', 'The command deadline elapsed.');
      else runner.deadlineTimer = setTimeout(armDeadline, Math.min(remaining, 2147483647));
    }
    if (command.deadline !== undefined) armDeadline();
    try {
      const result = await run(command, connection);
      if (runner.error) throw runner.error;
      return result;
    }
    catch (error) { throw runner.error ?? error; }
    finally {
      if (runner.deadlineTimer !== undefined) clearTimeout(runner.deadlineTimer);
      try {
        if (runner.inputCleanup) await runner.inputCleanup;
        if (runner.recovery) {
          let timer;
          const recovery = await Promise.race([runner.recovery.done, new Promise(resolve => {
            timer = setTimeout(() => resolve({ detached: false, code: 'DEBUGGER_DETACH_TIMEOUT' }), recoveryTimeoutMs);
          })]);
          clearTimeout(timer);
          if (!recovery.detached) {
            runner.error.details = { ...runner.error.details, recoveryCode: recovery.code, tabId: id };
            emit('debugger.recovery', { tabId: id, commandId: command.id, code: recovery.code,
              message: recovery.message ?? 'Chrome did not confirm debugger detach before the recovery deadline.' });
          }
        }
      } finally {
        runner.finished = true;
        runners.delete(command);
        if (connection.runners.get(command.id) === runner) connection.runners.delete(command.id);
        if (leased && runningTabs.get(id) === runner) runningTabs.delete(id);
      }
    }
  }

  async function execute(command, connection) {
    if (!command || typeof command.id !== 'string' || !command.id) fail('INVALID_COMMAND', 'Command id is required.');
    // Dialog control must bypass a tab queue blocked on that very dialog.
    if(command.operation==='tool.call'){
      const operation=tabTools.get(command.args?.name)?.operation;
      if(DIALOG_CONTROL.has(operation))command={...command,operation,args:{...command.args.arguments,tabId:command.args.tabId}};
    }
    const leased = TAB_OPERATIONS.has(command.operation);
    guard(command, connection, leased);
    const queueKey = DIALOG_CONTROL.has(command.operation)?(command.operation==='dialogs.handle'?`dialog:${tabId(command.args?.tabId)}`:undefined):leased ? `tab:${tabId(command.args?.tabId)}` :
      PROFILE_MUTATIONS.has(command.operation) ? 'profile' : undefined;
    const previous = queueKey === undefined ? undefined : queues.get(queueKey);
    const result = (previous ?? Promise.resolve()).catch(() => {}).then(() => runQueued(command, connection));
    if (queueKey !== undefined) queues.set(queueKey, result);
    try { return await result; }
    finally {
      connection.cancelled.delete(command.id);
      if (queueKey !== undefined && queues.get(queueKey) === result) queues.delete(queueKey);
    }
  }

  function dispose() {
    disconnect(latestConnection);
    disposed = true;
    dom.dispose?.();features.dispose?.();content.dispose?.();control.dispose?.();ui.dispose?.();void policy.dispose().catch(()=>{});
    chrome.debugger.onEvent.removeListener(onDebuggerEvent);
    chrome.debugger.onDetach.removeListener(onDetach);
    chrome.tabs.onCreated?.removeListener(onCreated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
    chrome.tabs.onReplaced?.removeListener(onReplaced);
  }

  return { createConnection, updateLease, execute, cancel, disconnect, syncScripts, dispose };
}
