import { createHash, randomUUID } from 'node:crypto';
import { RUNTIME_CODE_VERSION } from '../extension/executor.js';
import { BrowserBridge } from './bridge.mjs';
import { LeaseStore, BrowserError, fail } from './leases.mjs';
import { IMPLICIT_LEASE_TTL_MS, implicitLeaseNote } from './lease-claim.mjs';
import { parseRouteKey, bindingState, projectTab, createdTabOrigin } from './tab-routes.mjs';
import { createExtensionManager } from './extension-manager.mjs';
import { searchExtensionSources } from './extension-sources.mjs';
import { PageScriptStore, leaseScope, scriptsFrameSupported, understandsScriptScope } from './page-scripts.mjs';

import { definitions } from './browser-tools.mjs';
import {DOM_TOOL_OPERATIONS} from './dom-tools.mjs';
import {FEATURE_TOOL_OPERATIONS,featureOperationMutates} from './feature-tools.mjs';
import {contentOperation} from './content-tools.mjs';
import {CONTROL_TOOL_OPERATIONS} from './control-tools.mjs';
import {createChatResources} from './chat-resources.mjs';
import {createAccountTools} from './account-service.mjs';


const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');

// A shared bearer alone cannot distinguish sessions on a stateless gateway.
function tabSession(args, context, requestId) {
  const principal = context.principal || 'owner';
  const sessionId = args.sessionId ?? hash([principal, context.sessionHint || requestId]).slice(0, 32);
  return { sessionId, sessionGroup: { id: hash([principal, sessionId]),
    ...(args.owner ? { label: args.owner.slice(0, 80) } : {}) } };
}

import {leavesField,paintFirst,sendsInput} from '../extension/first-frame.js';
import {repeatable,suggestionsSettled} from '../extension/foreign-frames.js';
import {assertSite,checkedSites,writeGuarded} from '../extension/site-guard.js';
import {attentionExpression,focusExpression,submit,typeText} from '../extension/tab-tools.js';
export {submissionConfirmationPlan} from '../extension/tab-tools.js';

// Login fields are tagged so later steps address them by a stable selector.
// The page reports only whether a field holds a value, never the value.
const USER_FIELD = '[data-bezbrowser-login="user"]';
const PASS_FIELD = '[data-bezbrowser-login="pass"]';
const loginLocateExpression = ({ usernameSelector, passwordSelector }) => `(() => {
  for (const el of document.querySelectorAll('[data-bezbrowser-login]')) el.removeAttribute('data-bezbrowser-login');
  const visible = el => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const pick = (selector, fallback) => selector === null ? fallback() : document.querySelector(selector);
  const pass = pick(${JSON.stringify(passwordSelector ?? null)},
    () => [...document.querySelectorAll('input[type=password]')].find(visible) ?? null);
  const user = pick(${JSON.stringify(usernameSelector ?? null)}, () => {
    const scope = pass?.form ?? document;
    const fields = [...scope.querySelectorAll('input')].filter(el => visible(el)
      && ['text', 'email', 'tel'].includes(el.type) && !el.readOnly && !el.disabled);
    const before = pass ? fields.filter(el => el.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING) : fields;
    return before.at(-1) ?? null;
  });
  if (!pass && !user) throw new Error('No login field found on this page');
  user?.setAttribute('data-bezbrowser-login', 'user');
  pass?.setAttribute('data-bezbrowser-login', 'pass');
  return location.hostname;
})()`;
const evaluated = response => response?.result?.value;
export function multiEventWaitPlan(args) {
  const waitMs=args.waitMs ?? 5000;
  if (!Array.isArray(args.tabs) || args.tabs.length<1 || args.tabs.length>32 ||
      !Array.isArray(args.methods) || !args.methods.length || args.methods.length>32 ||
      args.methods.some(method=>typeof method!=='string' || !method.length || method.length>128) ||
      !Number.isSafeInteger(waitMs) || waitMs<1 || waitMs>29000 ||
      args.tabs.some(tab=>!tab || !Number.isSafeInteger(tab.tabId) || tab.tabId<0 || !Number.isSafeInteger(tab.cursor) || tab.cursor<0) ||
      new Set(args.tabs.map(tab=>tab.tabId)).size!==args.tabs.length)
    fail('INVALID_ARGUMENT', 'Supply distinct tabs, cursors, event methods and a bounded wait.');
  return args.tabs.map(tab=>({...tab,browserId:args.browserId,methods:args.methods,domains:args.domains,waitMs,timeoutMs:waitMs+1000}));
}
const LOGIN_STATE = `(() => {
  const autofill = el => { try { return el.matches(':autofill') || el.matches(':-webkit-autofill'); } catch { return false; } };
  const state = el => el ? { filled: el.value.length > 0 || autofill(el), autofill: autofill(el) } : null;
  return { username: state(document.querySelector('${USER_FIELD}')), password: state(document.querySelector('${PASS_FIELD}')) };
})()`;

const PAUSE = ms => ({ expression: `new Promise(resolve => setTimeout(() => resolve(true), ${ms}))`, awaitPromise: true });
const fieldFilled = field => field?.filled === true;

// Fills a login form. A supplied password (resolved by the hub from a secret_ref)
// is typed and never echoed; otherwise Chrome's saved-password suggestion is used.
// Enter is pressed on a suggestion only when Chrome previews it in the field, so a
// missing suggestion cannot submit an empty form.
// With expectedHosts nothing is typed or submitted unless the tab shows one of those sites.
async function login(step, args) {
  const sites = checkedSites(args.expectedHosts);
  // Looking and filling with clear may be done twice; clicks, keys and the submit may not.
  const state = async () => evaluated(await repeatable(() => step('evaluate', { expression: LOGIN_STATE, awaitPromise: false }))) ?? {};
  const located = await repeatable(() => step('evaluate', { expression: loginLocateExpression(args), awaitPromise: false }));
  if (sites) assertSite(evaluated(located), sites);
  const type = (selector, text) => sites ? writeGuarded(step, { find: `document.querySelector(${JSON.stringify(selector)})`, sites, text })
    : repeatable(() => step('type', { selector, text, clear: true })).then(() => suggestionsSettled(step));
  let current = await state();
  if (args.username !== undefined && current.username)
    await type(USER_FIELD, args.username);
  let source = 'page';
  if (args.password !== undefined) {
    if (!current.password) fail('LOGIN_FIELD_MISSING', 'No password field on this page. Fill the username first and submit, then call again on the password page.');
    await type(PASS_FIELD, args.password);
    source = 'supplied';
  } else {
    const target = current.username && args.username === undefined ? USER_FIELD : current.password ? PASS_FIELD : USER_FIELD;
    // A trusted click releases a value Chrome already autofilled and opens its account list.
    await step('click', { selector: target });
    await step('evaluate', PAUSE(300));
    current = await state();
    const wanted = current.password ?? current.username;
    if (!fieldFilled(wanted)) {
      await step('key', { key: 'ArrowDown' });
      await step('evaluate', PAUSE(300));
      const preview = await state();
      const previewed = (preview.password ?? preview.username)?.autofill === true;
      await step('key', { key: previewed ? 'Enter' : 'Escape' });
      await step('evaluate', PAUSE(200));
    }
    current = await state();
    source = fieldFilled(current.password ?? current.username) ? 'chrome' : 'none';
  }
  current = await state();
  const ready = current.password ? fieldFilled(current.password) : fieldFilled(current.username);
  let submitted = false;
  if (args.submit && ready) {
    await submit(step, current.password ? PASS_FIELD : USER_FIELD);
    submitted = true;
  }
  return { usernameFilled: current.username ? fieldFilled(current.username) : null,
    passwordFilled: current.password ? fieldFilled(current.password) : null, source, submitted,
    ...(source === 'none' ? { next: 'Chrome has no saved password for this site. Call gptadmin secret_request({label}), give the human its input_url, then call browser_login again with password:{"$secret":"<secret_ref>"}.' } : {}) };
}

export function createBrowserService({ stateDir, deviceKey, requestTimeoutMs = 60000, leaseTtlMs, extensionProfiles = [], bridge: suppliedBridge }) {
  const store = new LeaseStore(stateDir, { ttlMs: leaseTtlMs });
  const bridge = suppliedBridge ?? new BrowserBridge({ deviceKey, requestTimeoutMs,
    onCommand: command => store.commandStart(command), onOutcome: (id, result, error) => store.commandFinish(id, result, error) });
  const queues = new Map(); const profileGates = new Map(); const inFlight = new Map();
  // Visual session membership lives only for the current browser connection.
  // LeaseStore remains authoritative for fences, expiry and access.
  const tabSessions = new Map();
  // Session tab provenance is kept only for this observed browser connection.
  // It is never restored against potentially reused Chrome tab IDs after restart.
  const sessionTabs = new Map();
  const scripts = new PageScriptStore(stateDir);
  const resources = createChatResources({ bridge, requestTimeoutMs });
  const accounts = createAccountTools({ bridge, stateDir, requestTimeoutMs });
  const delivered = new Map(); const ackWaiters = new Set();
  const leaseLive = scope => store.byLeaseId(scope.leaseId)?.tab_id === scope.tabId;
  function syncScripts(connection) {
    if (!scriptsFrameSupported(connection)) return;
    const revision = scripts.revision();
    bridge.send(bridge.resolve(connection.browserId), { type: 'scripts', epoch: connection.epoch, revision,
      scripts: scripts.forBrowser(connection, leaseLive) });
  }
  function resolveScope(requested, args, context) {
    if (!requested.leaseId) return { browserId: bridge.resolve(args.browserId).browserId, tabId: requested.tabId };
    return leaseScope(requested, store.byLeaseId(requested.leaseId), caller(context));
  }
  const scriptAck = (browserId, revision, timeoutMs) => new Promise((resolve, reject) => {
    const done = () => delivered.get(browserId)?.revision >= revision;
    if (done()) return resolve();
    const waiter = () => { if (!done()) return; clearTimeout(timer); ackWaiters.delete(waiter); resolve(); };
    const timer = setTimeout(() => { ackWaiters.delete(waiter);
      reject(new BrowserError('SCRIPT_SYNC_TIMEOUT', 'The extension did not confirm the script yet; it applies on the next action in the tab.')); }, timeoutMs);
    ackWaiters.add(waiter);
  });
  // A lease-scoped script is installed in its tab right away: wait until the extension holds the
  // new revision, then run a no-op in the tab, which attaches it and applies the CDP-path scripts.
  // Failure here is reported, never thrown: the script stays saved and applies on the next action.
  async function armScript({ script, revision }, context, requestedLeaseId) {
    const leaseId = script.scope?.leaseId ?? requestedLeaseId;
    if (!script.scope || !leaseId || !script.enabled) return {};
    try {
      if (!understandsScriptScope(bridge.resolve(script.scope.browserId))) return { armed: false, armError: { code: 'EXTENSION_TOO_OLD',
        message: 'This browser runs a bezbrowser extension older than 0.7.0; it receives the script once it updates.' } };
      await scriptAck(script.scope.browserId, revision, 5000);
      await withLease(bridge.resolve(script.scope.browserId), { tabId: script.scope.tabId, leaseId },
        context, 'script.run', { code: 'true', script: 'arm' });
      if (scripts.revision() !== revision) return { armed: false, armError: { code: 'SCRIPT_CHANGED',
        message: 'Scripts changed while arming; the latest save reports its own armed state.' } };
      return { armed: true };
    } catch (error) { return { armed: false, armError: { code: error.code ?? 'ARM_FAILED', message: error.message } }; }
  }
  bridge.on('connected', connection => syncScripts(connection));
  function publishLease(connection, lease, session) {
    let tabs = tabSessions.get(connection.browserId);
    if (!tabs) {
      tabs = new Map();
      tabSessions.set(connection.browserId, tabs);
    }
    const existing = tabs.get(lease.tabId);
    if (existing?.fence === lease.fence) session = existing.session;
    tabs.set(lease.tabId, { fence: lease.fence, session });
    const key=`${connection.browserId}:${lease.tabId}`;
    const principal=store.row(connection.browserId,lease.tabId)?.principal;
    const old=sessionTabs.get(key);
    if(!old||old.principal!==principal||old.sessionId!==session.sessionId)sessionTabs.set(key,{browserId:connection.browserId,tabId:lease.tabId,principal,sessionId:session.sessionId,created:false,status:'user'});
    bridge.setLease(connection.browserId, lease, session.sessionGroup);
    return session.sessionId;
  }
  function forgetTab(browserId, tabId) {
    tabSessions.get(browserId)?.delete(tabId);
    sessionTabs.delete(`${browserId}:${tabId}`);
    store.revokeTab(browserId, tabId);
  }
  const tabOrigin = url => { try { const origin = new URL(url).origin; return origin === 'null' ? null : origin; } catch { return null; } };
  const routeSnapshot = (browserId, tab) => ({ browserId, tabId: tab?.tabId ?? tab?.id, windowId: tab?.windowId,
    origin: tabOrigin(tab?.url), epoch: tab?.tabEpoch,
    reliable: Number.isSafeInteger(tab?.windowId) && typeof tab?.tabEpoch === 'string' && /^https?:\/\//i.test(tab?.url ?? '') && Boolean(tabOrigin(tab?.url)) });
  async function routeTabs(connection, context, timeoutMs) {
    if (connection.routeLabelsVersion !== 1) fail('UNSUPPORTED', 'The connected extension does not support route labels.');
    const tabs = await bridge.command({ browserId: connection.browserId, operation: 'tabs.list', args: {}, recordReceipt: false, signal: context.signal, timeoutMs });
    if (bridge.resolve(connection.browserId) !== connection) fail('BROWSER_RECONNECTED', 'The browser changed during tab observation. Call browser_tabs with action "list", then browser_tab_claim for the current tab.', { next: 'browser_tabs:list -> browser_tab_claim' });
    if (!Array.isArray(tabs) || tabs.some(tab => !Number.isSafeInteger(tab?.tabId ?? tab?.id))) fail('INVALID_TAB_LIST', 'The browser returned an incomplete tab list.');
    store.reconcileRoutes(connection.browserId, tabs.map(tab => routeSnapshot(connection.browserId, tab)));
    return tabs;
  }
  const reconciliation = new Map();
  bridge.on('connected', connection => {
    if (!store.list(connection.browserId).length) {
      reconciliation.delete(connection.browserId);
      return;
    }
    const work = bridge.command({ browserId: connection.browserId, operation: 'tabs.list', args: {}, recordReceipt: false })
      .then(result => {
        if (bridge.resolve(connection.browserId).epoch !== connection.epoch) return;
        const tabs = Array.isArray(result) ? result : result?.tabs;
        if (!Array.isArray(tabs) || tabs.some(tab => !tab || !Number.isSafeInteger(tab.tabId ?? tab.id) || (tab.tabId ?? tab.id) < 0))
          throw new Error('Invalid tab list during lease reconciliation');
        const byId = new Map(tabs.map(tab => [tab.tabId ?? tab.id, tab]));
        for (const lease of store.list(connection.browserId)) {
          const tab = byId.get(lease.tabId);
          const origin = store.row(connection.browserId, lease.tabId).origin;
          if (!tab || (origin !== null && origin !== tabOrigin(tab.url))) store.revokeTab(connection.browserId, lease.tabId);
        }
      }).catch(() => {
        if (reconciliation.get(connection.browserId) === work) store.revokeBrowser(connection.browserId);
      });
    reconciliation.set(connection.browserId, work);
  });
  bridge.on('disconnected', connection => {
    tabSessions.delete(connection.browserId);
    for (const [key,record] of sessionTabs) if(record.browserId===connection.browserId) sessionTabs.delete(key);
  });
  bridge.on('browserEvent', event => {
    if(event.event==='ui.control'&&event.data?.action==='pause'&&event.data?.reason!=='handoff'){
      const tabId=event.data.tabId;
      if(Number.isSafeInteger(tabId)){
        const previous=store.row(event.browserId,tabId);
        store.revokeTab(event.browserId,tabId);
        if(previous)try{bridge.setLease(event.browserId,{tabId,leaseId:previous.lease_id,fence:previous.fence+1,expiresAt:0});}catch{}
      }
    }
    if (event.event === 'script') scripts.appendEvent(event);
    if (event.event === 'scripts.synced') { delivered.set(event.browserId, { browserId: event.browserId,
      revision: event.data?.revision, scripts: event.data?.scripts ?? [], userScripts: event.data?.userScripts });
      for (const waiter of [...ackWaiters]) waiter(); }
    if (event.event === 'tabClosed' || event.event === 'tab.closed' || event.event === 'tabRemoved') {
      const id = event.data?.tabId; if (Number.isSafeInteger(id)) forgetTab(event.browserId, id);
    }
    if (event.event === 'tab.replaced' && Number.isSafeInteger(event.data?.removedTabId))
      forgetTab(event.browserId, event.data.removedTabId);
  });

  function enqueue(key, run) {
    const previous = queues.get(key) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(run);
    queues.set(key, work);
    work.finally(() => { if (queues.get(key) === work) queues.delete(key); }).catch(() => {});
    return work;
  }

  function caller(context) { return context?.principal || 'owner'; }

  function profileOperation(browserIds, run, { waitForTabs = true, gate: nativeGate, timeoutMs, signal } = {}) {
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1))
      fail('INVALID_TIMEOUT', 'timeoutMs must be a positive integer.', { dispatched: false });
    if (signal?.aborted) fail('ABORTED', 'Cancelled before profile admission.', { dispatched: false });
    const ids = [...new Set(Array.isArray(browserIds) ? browserIds : [browserIds])];
    const waits = waitForTabs ? [...queues.entries()].filter(([key]) => ids.some(id => key.startsWith(id + ':tab:'))).map(([,work]) => work) : [];
    const barriers = ids.map(id => profileGates.get(id)).filter(Boolean);
    const blockingGate = barriers.find(gate => gate.gate)?.gate;
    waits.push(...barriers.map(gate => gate.promise));
    let admitted = false, expired;
    const work = Promise.allSettled(waits).then(() => {
      if (expired) throw expired;
      admitted = true;
      return run();
    });
    const gate = { promise: work, browserIds: ids.filter(id => !id.startsWith('native:')), gate: nativeGate ?? blockingGate };
    for (const id of ids) profileGates.set(id, gate);
    work.finally(() => {
      for (const id of ids) if (profileGates.get(id) === gate) profileGates.delete(id);
    }).catch(() => {});
    if (timeoutMs === undefined && !signal) return work;
    let timer, abort;
    const wait = new Promise((resolve, reject) => {
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (admitted) return;
          expired = new BrowserError('PROFILE_BUSY', 'The profile remained busy before the command deadline.', {
            dispatched: false, browserId: ids[0], ...(blockingGate ?? {}),
          });
          reject(expired);
        }, timeoutMs);
        timer.unref?.();
      }
      abort = () => {
        if (admitted) return;
        expired = new BrowserError('ABORTED', 'Cancelled before profile admission.', { dispatched: false, browserId: ids[0] });
        reject(expired);
      };
      signal?.addEventListener('abort', abort, { once: true });
    });
    return Promise.race([work, wait]).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    });
  }

  const extensions = createExtensionManager({ profiles: extensionProfiles, store, bridge, profileOperation });

  async function dispatch(connection, operation, args, context, lease, options = {}) {
    if (context.signal?.aborted) fail('ABORTED', 'Cancelled before dispatch.', { dispatched: false });
    if (bridge.resolve(connection.browserId) !== connection)
      fail('BROWSER_RECONNECTED', 'The browser connection changed before this command ran. Call browser_tabs with action "list", then browser_tab_claim for the intended tab, and retry the command.', { dispatched: false, next: 'browser_tabs:list -> browser_tab_claim -> retry' });
    const requestId = options.requestId ?? args.requestId ?? context.requestId ?? randomUUID();
    const requestFields = { browserId: connection.browserId, operation, args, leaseId: lease?.leaseId, fence: lease?.fence };
    const requestHash = hash({ ...requestFields, sessionGroup: options.sessionGroup });
    const principal = caller(context); const flightKey = `${principal}\0${requestId}`;
    const prior = store.commandFind(requestId, principal);
    if (prior) {
      // Releases before session groups hashed only Chrome's create arguments.
      // Their durable receipts still fence retries, including across an upgrade.
      const legacyCreate = operation === 'tabs.create' && prior.requestHash === hash(requestFields);
      if (prior.requestHash !== requestHash && !legacyCreate) fail('IDEMPOTENCY_CONFLICT', 'This requestId was already used for different arguments.', { commandId: prior.commandId });
      if (prior.status === 'completed') {
        if (operation === 'tabs.create' && prior.connectionEpoch !== connection.epoch)
          fail('BROWSER_RECONNECTED', 'This tab was created in an earlier connection. Call browser_tabs with action "list", then browser_tab_claim for the current tab, and retry.',
            { commandId: prior.commandId, historicalResult: prior.result, dispatched: false });
        return prior.result;
      }
      if (inFlight.has(flightKey)) return inFlight.get(flightKey);
      throw new BrowserError(prior.error?.code || 'OUTCOME_UNKNOWN', prior.error?.message || 'This command has no confirmed result. It will not be replayed.',
        { ...prior.error?.details, commandId: prior.commandId, status: prior.status });
    }
    const timeoutMs = options.timeoutMs ?? args.timeoutMs ?? requestTimeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) fail('INVALID_TIMEOUT', 'timeoutMs must be a positive integer.');
    const trustedGroup=options.sessionGroup??(lease?tabSessions.get(connection.browserId)?.get(lease.tabId)?.session.sessionGroup:undefined);
    const work = bridge.command({ browserId: connection.browserId, operation, args, lease, sessionGroup: trustedGroup,
      signal: context.signal, principal, taskId: context.taskId, requestId, requestHash, timeoutMs });
    inFlight.set(flightKey, work);
    try { return await work; } finally { if (inFlight.get(flightKey) === work) inFlight.delete(flightKey); }
  }

  // A tab action needs a lease. An explicit leaseId is checked as before; without one,
  // the caller's own live lease is used, or an unleased tab is claimed for the caller.
  // Client labels coordinate agents using one credential; they are not access boundaries.
  function sameCredential(a,b) { return a.split('/client:')[0] === b.split('/client:')[0]; }

  async function leaseFor(connection, args, context) {
    const principal = caller(context);
    const row = store.row(connection.browserId, args.tabId);
    if (row && row.expires_at > store.now()) {
      if (sameCredential(row.principal, principal))
        return store.check({ browserId: connection.browserId, tabId: args.tabId, leaseId: row.lease_id, principal: row.principal });
      if (args.leaseId) fail('LEASE_REQUIRED', 'This tab belongs to another credential.');
    }
    const result = await bridge.command({ browserId: connection.browserId, operation: 'tabs.list', args: {}, recordReceipt: false });
    if (bridge.resolve(connection.browserId) !== connection) fail('BROWSER_RECONNECTED', 'The browser changed while claiming this tab. Call browser_tabs with action "list", then browser_tab_claim for the current tab.', { next: 'browser_tabs:list -> browser_tab_claim' });
    if (context.signal?.aborted) fail('ABORTED', 'Cancelled before acquiring the tab lease.', { dispatched: false });
    const tabs = Array.isArray(result) ? result : result?.tabs;
    if (!Array.isArray(tabs)) fail('TAB_NOT_FOUND', 'Unable to verify tabs in this browser. Call browser_tabs with action "list" and use a tabId from its response.', { next: 'browser_tabs:list' });
    const tab = tabs.find(tab => (tab.tabId ?? tab.id) === args.tabId);
    const lease = store.acquire({ browserId: connection.browserId, tabId: args.tabId, principal, ttlMs: IMPLICIT_LEASE_TTL_MS, origin: tabOrigin(tab?.url) });
    publishLease(connection, lease, tabSession(args, context, context.requestId ?? randomUUID()));
    return { ...lease, implicit: true };
  }

  // Runs one or more leased operations as a single queued tab action. Every step
  // gets its own idempotency key derived from the caller's requestId.
  async function withLeaseSteps(connection, args, context, steps) {
    if (!Number.isSafeInteger(args.tabId)) fail('INVALID_TAB', 'An explicit integer tabId is required.');
    const timeoutMs = args.timeoutMs ?? requestTimeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
      fail('INVALID_TIMEOUT', 'timeoutMs must be a positive integer.', { dispatched: false });
    const profileGate = profileGates.get(connection.browserId);
    const deadline = Date.now() + timeoutMs;
    let admitted = false;
    let expired;
    const busy = () => new BrowserError('PROFILE_BUSY', 'The profile or tab queue remained busy before the command deadline.', {
      dispatched: false, browserId: connection.browserId, tabId: args.tabId, ...(profileGate?.gate ?? {})
    });
    const work = enqueue(`${connection.browserId}:tab:${args.tabId}`, async () => {
      await (profileGate?.promise ?? Promise.resolve()).catch(() => {});
      if (expired) throw expired;
      admitted = true;
      if (bridge.resolve(connection.browserId) !== connection) fail('BROWSER_RECONNECTED', 'The browser reconnected while this command was queued. Call browser_tabs with action "list", then browser_tab_claim for the current tab, and retry.', { next: 'browser_tabs:list -> browser_tab_claim -> retry' });
      const lease = await leaseFor(connection, args, context);
      const baseId = args.requestId ?? context.requestId;
      let index = 0;
      const remaining = () => deadline - Date.now();
      const left = () => { if (remaining() < 1) throw busy(); return remaining(); };
      let replaying = false;
      const step = async (operation, operationArgs) => {
        left();
        const requestId = baseId === undefined ? randomUUID() : index ? `${baseId}:${index}` : baseId;
        index++;
        // A repeated request gets its recorded answer, whatever state the page is in now.
        replaying = store.commandFind(requestId, caller(context)) !== undefined;
        if (!replaying && sendsInput(operation, operationArgs)) await paintFirst(step.check, leavesField(operation, operationArgs));
        return dispatch(connection, operation, { ...operationArgs, tabId: args.tabId },
          context, lease, { requestId, timeoutMs: left() });
      };
      // Looks at the page between the caller's steps. It takes none of their numbers and leaves no receipt.
      // What puts the page back may still run when the time of the action is over.
      step.check = async (operation, operationArgs, { cleanup = false } = {}) => replaying ? undefined : bridge.command({ browserId: connection.browserId,
        operation, args: { ...operationArgs, tabId: args.tabId }, lease, sessionGroup: tabSessions.get(connection.browserId)?.get(lease.tabId)?.session.sessionGroup,
        signal: context.signal, principal: caller(context), taskId: context.taskId, timeoutMs: cleanup ? 1000 : Math.min(left(), 3000), recordReceipt: false });
      step.remaining = remaining;
      const result = await steps(step);
      return lease.implicit && result && typeof result === 'object' && !Array.isArray(result)
        ? { ...result, implicitLease: implicitLeaseNote(lease) } : result;
    });
    let timer;
    const wait = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        if (admitted) return;
        expired = busy();
        reject(expired);
      }, timeoutMs);
      timer.unref?.();
    });
    try { return await Promise.race([work, wait]); }
    finally { clearTimeout(timer); }
  }

  const withLease = (connection, args, context, operation, operationArgs) =>
    withLeaseSteps(connection, args, context, step => step(operation, operationArgs));

  async function callTool(name, input = {}, context = {}) {
    const args = { ...input };
    const aliases = { list_pages: 'browser_tabs', new_page: 'browser_tabs', close_page: 'browser_tabs',
      navigate_page: 'browser_navigate', take_snapshot: 'browser_snapshot', take_screenshot: 'browser_screenshot', evaluate_script: 'browser_evaluate' };
    if (name === 'new_page') args.action = 'create';
    if (name === 'close_page') args.action = 'close';
    if (name === 'list_pages') args.action = 'list';
    name = aliases[name] || name;
    if (!definitions.some(def => def.name === name)) fail('UNKNOWN_TOOL', `Unknown browser tool: ${name}`);
    if (name === 'browser_script_save') {
      const { browserId: _browser, ...input } = args;
      const result = scripts.save(input, { resolveScope: requested => resolveScope(requested, args, context) });
      for (const connection of bridge.list()) syncScripts(connection);
      return { ...result, ...await armScript(result, context, input.scope?.leaseId) };
    }
    if (name === 'browser_script_list') return scripts.list().map(script => ({ ...script,
      deliveredTo: [...delivered.values()].filter(item => item.scripts.some(acked => acked.name === script.name && acked.revision === script.revision)) }));
    if (name === 'browser_script_get') return scripts.get(args.name);
    if (name === 'browser_script_delete') {
      const result = scripts.delete(args.name); for (const connection of bridge.list()) syncScripts(connection); return result;
    }
    if (name === 'browser_script_events') return scripts.events(args);
    if (accounts.handles(name)) return accounts.handle(name, args, context);
    if (name === 'browser_status') return { service: 'bezbrowser-server-mcp', protocol: 1, runtimeCodeVersion: RUNTIME_CODE_VERSION, runtimeVerification: 1,
      browsers: bridge.list(), leases: store.list(), pendingCommands: bridge.pending?.size ?? 0,
      profileGates: [...new Set(profileGates.values())].map(({ browserIds, gate }) => ({ browserIds, ...(gate ?? {}) })) };
    if (name === 'browser_events_wait_many') {
      const plans=multiEventWaitPlan(args);
      const outcomes=await Promise.all(plans.map(async plan=>{
        try {
          const result=await callTool('browser_events',plan,{...context,requestId:randomUUID()});
          return {tabId:plan.tabId,status:result.events.length?'event':'timeout',...result};
        } catch(error) { return {tabId:plan.tabId,status:'error',error:{code:error.code || 'WAIT_FAILED',message:error.message}}; }
      }));
      return {outcomes};
    }
    if (name === 'browser_command_status') {
      const result = store.commandGet(args.commandId, caller(context)); delete result.principal; delete result.requestHash; return result;
    }
    if (name === 'browser_profiles') {
      if ((args.action || 'list') === 'list') return extensions.inventory();
      if (args.action === 'probe') return extensions.call('probe', args, context);
      fail('INVALID_ACTION', 'Unsupported profile action.');
    }
    if (name === 'browser_extension_search') return searchExtensionSources({ query: args.query, limit: args.limit, signal: context.signal });
    if (name === 'browser_extensions') {
      const nativeTarget = args.profile !== undefined || args.profileId !== undefined || args.profileIds !== undefined ||
        (args.browserId !== undefined && extensions.descriptors().profiles.some(profile => profile.browserId === args.browserId));
      if (['install', 'update', 'reload', 'connect', 'bootstrap', 'status', 'fleet_update'].includes(args.action) ||
          (nativeTarget && ['enable', 'disable', 'uninstall'].includes(args.action))) return extensions.call(args.action, args, context);
      if (args.profileId !== undefined) {
        const profile = extensions.select(args);
        if (!profile.browserId) fail('BROWSER_NOT_BOUND', 'This native profile has no browserId binding. Native operations remain available.');
        args.browserId = profile.browserId;
      }
    }
    if (name === 'browser_chat' && args.action === 'wait') return resources.waitPending({ principal: caller(context), waitMs: args.waitMs, signal: context.signal });
    const connection = bridge.resolve(args.browserId);
    await reconciliation.get(connection.browserId);
    if (bridge.resolve(connection.browserId) !== connection) fail('BROWSER_RECONNECTED', 'The browser reconnected during lease reconciliation. Call browser_tabs with action "list", then browser_tab_claim for the current tab.', { next: 'browser_tabs:list -> browser_tab_claim' });
    if (name === 'browser_script_run') {
      const code = args.name !== undefined ? scripts.get(args.name).code : args.code;
      if (typeof code !== 'string') fail('INVALID_SCRIPT', 'Supply exactly one of name or code.');
      if ((args.name !== undefined) === (args.code !== undefined)) fail('INVALID_SCRIPT', 'Supply exactly one of name or code.');
      return withLease(connection, args, context, 'script.run', { code, script: args.name ?? 'run-once' });
    }
    const extendedOperation=DOM_TOOL_OPERATIONS[name]??FEATURE_TOOL_OPERATIONS[name]??contentOperation(name,args)??CONTROL_TOOL_OPERATIONS[name];
    if(extendedOperation){
      const operationArgs={...args};for(const key of ['browserId','leaseId','requestId'])delete operationArgs[key];
      if(extendedOperation==='chat.manage'){
        const action=args.action??'poll';
        if(!['poll','claim','get','reply','cancel'].includes(action))fail('INVALID_ACTION','Unknown chat action.');
        if(action==='poll'||action==='get')return bridge.command({browserId:connection.browserId,operation:`chat.${action}`,
          args:{...operationArgs,agentId:caller(context)},principal:caller(context),signal:context.signal,
          timeoutMs:args.timeoutMs??requestTimeoutMs,recordReceipt:false});
        return dispatch(connection,`chat.${action}`,{...operationArgs,agentId:caller(context)},context,undefined,{requestId:args.requestId??context.requestId,timeoutMs:args.timeoutMs});
      }
      if(extendedOperation==='policy.manage')return profileOperation(connection.browserId,()=>dispatch(connection,extendedOperation,operationArgs,context,undefined,{requestId:args.requestId??context.requestId,timeoutMs:args.timeoutMs}),{waitForTabs:false});
      // A page command may be waiting inside alert/confirm/prompt. The exact
      // same owner's dialog control must not wait behind that command.
      if(extendedOperation==='dialogs.get'||extendedOperation==='dialogs.handle'){
        const run=async()=>{const lease=await leaseFor(connection,args,context);return dispatch(connection,extendedOperation,operationArgs,context,lease,{requestId:args.requestId??context.requestId,timeoutMs:args.timeoutMs});};
        return extendedOperation==='dialogs.handle'?enqueue(`${connection.browserId}:dialog:${args.tabId}`,run):run();
      }
      if(extendedOperation.startsWith('browser.')){
        // A profile mutation must not silently take a tab away from another agent.
        if(featureOperationMutates(extendedOperation,args)){
          const others=store.list(connection.browserId).filter(lease=>!store.owned(connection.browserId,lease.tabId,caller(context)));
          if(others.length&&['browser.windows','browser.groups','browser.sessions'].includes(extendedOperation))
            fail('PROFILE_BUSY','Another agent owns tabs in this profile. Release those leases before browser organization.',{tabs:others.map(l=>l.tabId)});
        }
        return profileOperation(connection.browserId,()=>dispatch(connection,extendedOperation,operationArgs,context,undefined,{requestId:args.requestId??context.requestId,timeoutMs:args.timeoutMs}),{waitForTabs:featureOperationMutates(extendedOperation,args)});
      }
      if(extendedOperation==='session.resume'){
        const old=sessionTabs.get(`${connection.browserId}:${args.tabId}`);
        if(old?.principal===caller(context)&&old.sessionId)args.sessionId=old.sessionId;
      }
      const result=await withLease(connection,args,context,extendedOperation,operationArgs);
      if(extendedOperation==='session.mark'){
        const membership=tabSessions.get(connection.browserId)?.get(args.tabId);
        const old=sessionTabs.get(`${connection.browserId}:${args.tabId}`);
        sessionTabs.set(`${connection.browserId}:${args.tabId}`,{...old,browserId:connection.browserId,tabId:args.tabId,principal:caller(context),sessionId:membership?.session.sessionId,created:old?.created??false,status:args.status});
      }
      if(extendedOperation==='session.takeover'){
        const own=store.owned(connection.browserId,args.tabId,caller(context));
        const old=sessionTabs.get(`${connection.browserId}:${args.tabId}`)??{};
        const membership=tabSessions.get(connection.browserId)?.get(args.tabId);
        sessionTabs.set(`${connection.browserId}:${args.tabId}`,{...old,browserId:connection.browserId,tabId:args.tabId,principal:caller(context),sessionId:membership?.session.sessionId,status:'handoff'});
        if(own){const released=store.release({...own,browserId:connection.browserId,principal:caller(context)});bridge.setLease(connection.browserId,released);}
      }
      return result;
    }
    if(name==='browser_session_finalize'){
      const finalizeId=args.requestId??context.requestId??randomUUID();
      const entries=[...sessionTabs.values()].filter(r=>r.browserId===connection.browserId&&r.principal===caller(context)&&r.sessionId===args.sessionId);
      const results=[];
      for(const entry of entries){
        const own=store.owned(connection.browserId,entry.tabId,caller(context));
        if(!own){results.push({tabId:entry.tabId,status:entry.status==='handoff'?'handoff':'not_owned'});continue;}
        try{
          if(entry.status==='handoff'){
            const released=store.release({...own,browserId:connection.browserId,principal:caller(context)});bridge.setLease(connection.browserId,released);
            tabSessions.get(connection.browserId)?.delete(entry.tabId);results.push({tabId:entry.tabId,status:'handoff'});continue;
          }
          if(entry.created&&entry.status!=='deliverable'&&entry.status!=='user'){
            await withLease(connection,{...own,requestId:`${finalizeId}:close:${entry.tabId}`,timeoutMs:args.timeoutMs},context,'tabs.close',{});
            forgetTab(connection.browserId,entry.tabId);results.push({tabId:entry.tabId,status:'closed'});
          }else{
            const released=store.release({...own,browserId:connection.browserId,principal:caller(context)});bridge.setLease(connection.browserId,released);
            tabSessions.get(connection.browserId)?.delete(entry.tabId);sessionTabs.delete(`${connection.browserId}:${entry.tabId}`);
            results.push({tabId:entry.tabId,status:entry.status==='deliverable'?'deliverable':'released'});
          }
        }catch(error){results.push({tabId:entry.tabId,status:'error',error:{code:error.code,message:error.message}});}
      }
      return {sessionId:args.sessionId,tabs:results};
    }
    if (name === 'browser_extensions' && args.action === 'uninstall'
      && extensions.descriptors().profiles.some(profile => profile.browserId === connection.browserId))
      return extensions.call('uninstall', { ...args, browserId: connection.browserId }, context);
    if (name === 'browser_tab_claim') {
      const timeoutMs = args.timeoutMs ?? requestTimeoutMs;
      const deadline = Date.now() + timeoutMs;
      return profileOperation(connection.browserId, async () => {
        // Verify this ID exists in the connected profile; never resolve an active/first tab.
        const remaining = deadline - Date.now();
        if (remaining < 1) fail('PROFILE_BUSY', 'The claim deadline expired before dispatch.', {
          dispatched: false, browserId: connection.browserId, tabId: args.tabId,
        });
        const tabs = args.expectedRoute ? await routeTabs(connection, context, remaining) : await bridge.command({ browserId: connection.browserId, operation: 'tabs.list', args: {},
          signal: context.signal, principal: caller(context), timeoutMs: remaining, recordReceipt: false });
        const list = Array.isArray(tabs) ? tabs : tabs?.tabs;
        const tab = Array.isArray(list) && list.find(tab => (tab.tabId ?? tab.id) === args.tabId);
        if (!tab && args.expectedRoute) fail('ROUTE_MISMATCH', 'The expected route is not present on this tab.');
        if (!tab) fail('TAB_NOT_FOUND', `Tab ${args.tabId} is not in this connected browser. Call browser_tabs with action "list", choose a returned tabId, then call browser_tab_claim.`, { tabId: args.tabId, next: 'browser_tabs:list -> browser_tab_claim' });
        if (bridge.resolve(connection.browserId) !== connection) fail('BROWSER_RECONNECTED', 'The browser changed while claiming this tab. Call browser_tabs with action "list", then browser_tab_claim for the current tab.', { next: 'browser_tabs:list -> browser_tab_claim' });
        if (context.signal?.aborted) fail('ABORTED', 'Cancelled before acquiring the tab lease.', {
          dispatched: false, browserId: connection.browserId, tabId: args.tabId,
        });
        if (Date.now() >= deadline) fail('PROFILE_BUSY', 'The claim deadline expired before acquiring the tab lease.', {
          dispatched: false, browserId: connection.browserId, tabId: args.tabId,
        });
        // Same full principal and owner label renews the live lease; anything else needs force:true.
        const lease = store.acquire({ ...args, browserId: connection.browserId, principal: caller(context), origin: tabOrigin(tab.url),
          ...(args.expectedRoute ? { snapshot: routeSnapshot(connection.browserId, tab) } : {}) });
        const session = tabSession(args, context, context.requestId ?? randomUUID());
        const sessionId=publishLease(connection,lease,session);
        if(!sessionTabs.has(`${connection.browserId}:${args.tabId}`))sessionTabs.set(`${connection.browserId}:${args.tabId}`,{browserId:connection.browserId,tabId:args.tabId,principal:caller(context),sessionId,created:false,status:'user'});
        return { ...lease, sessionId };
      }, { waitForTabs: false, timeoutMs, signal: context.signal });
    }

    if (name === 'browser_tab_label_set') return profileOperation(connection.browserId, async () => {
      if (!parseRouteKey(args.routeKey) || !Number.isSafeInteger(args.windowId) || typeof args.leaseId !== 'string' || !args.leaseId)
        fail('INVALID_ARGUMENT', 'A valid route key, window and explicit lease are required.');
      store.check({ browserId: connection.browserId, tabId: args.tabId, leaseId: args.leaseId, principal: caller(context), renew: false });
      const tabs = await routeTabs(connection, context);
      const tab = tabs.find(item => (item.tabId ?? item.id) === args.tabId);
      const snapshot = routeSnapshot(connection.browserId, tab);
      if (snapshot.windowId !== args.windowId) fail('ROUTE_MISMATCH', 'The requested window does not match the observed tab.');
      return store.bindRoute({ snapshot, principal: caller(context), routeKey: args.routeKey, leaseId: args.leaseId });
    }, { signal: context.signal });

    if (name === 'browser_tab_history') {
      const browserId = args.browserId ?? (bridge.list().length === 1 ? bridge.list()[0].browserId : undefined);
      if (args.tabId === undefined) return { tabs: store.history.list(browserId) };
      if (!browserId) fail('BROWSER_REQUIRED', 'browserId is required when several browsers or none are connected.');
      return store.history.tab(browserId, args.tabId);
    }
    if (name === 'browser_tab_release') {
      const lease = store.release({ ...args, browserId: connection.browserId, principal: caller(context) });
      tabSessions.get(connection.browserId)?.delete(lease.tabId);
      bridge.setLease(connection.browserId, lease); return { released: true, browserId: lease.browserId, tabId: lease.tabId, fence: lease.fence };
    }
    if (name === 'browser_tabs') {
      const action = args.action || 'list';
      if (action === 'list') {
        if (connection.routeLabelsVersion === 1) return profileOperation(connection.browserId, async () => {
          const tabs = await routeTabs(connection, context, args.timeoutMs);
          let leases = store.list(connection.browserId);
          const byTab = new Map(leases.map(lease => [lease.tabId, lease]));
          const annotated = tabs.map(tab => {
            const snapshot = routeSnapshot(connection.browserId, tab);
            const row = store.route(connection.browserId, snapshot.tabId);
            return projectTab(tab, byTab.get(snapshot.tabId), bindingState(row, snapshot) === 'live' ? row : null, caller(context), 1);
          });
          if (!args.sessionId) return { browserId: connection.browserId, routeLabelsVersion: 1, tabs: annotated, leases };
          const { sessionGroup } = tabSession(args, context); const membership = tabSessions.get(connection.browserId);
          leases = leases.filter(lease => { const record = membership?.get(lease.tabId); return record?.fence === lease.fence && record.session.sessionGroup.id === sessionGroup.id; });
          const ids = new Set(leases.map(lease => lease.tabId));
          return { browserId: connection.browserId, routeLabelsVersion: 1, tabs: annotated.filter(tab => ids.has(tab.tabId ?? tab.id)), leases };
        }, { signal: context.signal, timeoutMs: args.timeoutMs });
        const tabs = await dispatch(connection, 'tabs.list', {}, context, undefined,
          { requestId: args.requestId ?? context.requestId, timeoutMs: args.timeoutMs });
        let leases = store.list(connection.browserId);
        const byTab = new Map(leases.map(lease => [lease.tabId, lease]));
        const annotated = tabs.map(tab => {
          const lease = byTab.get(tab.tabId ?? tab.id);
          return { ...tab, leased: Boolean(lease), owner: lease?.owner ?? null };
        });
        if (!args.sessionId) return { browserId: connection.browserId, tabs: annotated, leases };
        const { sessionGroup } = tabSession(args, context);
        const membership = tabSessions.get(connection.browserId);
        leases = leases.filter(lease => {
          const record = membership?.get(lease.tabId);
          return record?.fence === lease.fence && record.session.sessionGroup.id === sessionGroup.id;
        });
        const ids = new Set(leases.map(lease => lease.tabId));
        return { browserId: connection.browserId, tabs: annotated.filter(tab => ids.has(tab.tabId ?? tab.id)), leases };
      }
      if (action === 'create') return profileOperation(connection.browserId, async () => {
        const requestId = args.requestId ?? context.requestId ?? randomUUID();
        const { sessionId, sessionGroup } = tabSession(args, context, requestId);
        const replay = store.commandFind(requestId, caller(context))?.status === 'completed';
        const result = await dispatch(connection, 'tabs.create', { url: args.url || 'about:blank', active: args.active ?? false,
          ...(args.windowId !== undefined ? { windowId: args.windowId } : {}) }, context, undefined,
          { requestId, sessionGroup, timeoutMs: args.timeoutMs });
        if (bridge.resolve(connection.browserId) !== connection) fail('BROWSER_RECONNECTED', 'The browser reconnected after creating the tab. Call browser_tabs with action "list", then browser_tab_claim for the current tab before continuing.', { next: 'browser_tabs:list -> browser_tab_claim' });
        const tabId = result.tabId ?? result.id;
        const owned = store.owned(connection.browserId, tabId, caller(context));
        const current = tabSessions.get(connection.browserId)?.get(tabId);
        if (replay && (!owned || current?.fence !== owned.fence || current.session.sessionGroup.id !== sessionGroup.id)) {
          fail('LEASE_LOST', `The lease for tab ${tabId} ended or changed. Call browser_tabs with action "list", then browser_tab_claim for the current tab before retrying.`, { tabId, next: 'browser_tabs:list -> browser_tab_claim -> retry' });
        }
        const lease = owned ?? store.acquire({ browserId: connection.browserId, tabId, principal: caller(context), owner: args.owner, ttlMs: args.ttlMs, origin: createdTabOrigin(args.url, result.url) });
        const priorTab=sessionTabs.get(`${connection.browserId}:${tabId}`);
        const activeSession = publishLease(connection, lease, { sessionId, sessionGroup });
        sessionTabs.set(`${connection.browserId}:${tabId}`,{browserId:connection.browserId,tabId,principal:caller(context),sessionId:activeSession,created:true,status:replay&&priorTab?.status?priorTab.status:'temporary'});
        return { browserId: connection.browserId, tab: result, lease, sessionId: activeSession };
      });
      if (action === 'update') return withLease(connection, args, context, 'tabs.update', { update: args.update || { ...(args.url ? { url: args.url } : {}), ...(args.active !== undefined ? { active: args.active } : {}) } });
      if (action === 'close') {
        const result = await withLease(connection, args, context, 'tabs.close', {});
        forgetTab(connection.browserId, args.tabId); return result;
      }
      fail('INVALID_ACTION', 'Unsupported tabs action.');
    }
    if (name === 'browser_extensions') {
      const operations = { list: 'extensions.list', get: 'extensions.get', enable: 'extensions.enable', disable: 'extensions.enable', uninstall: 'extensions.uninstall' };
      const operation = operations[args.action]; if (!operation) fail('INVALID_ACTION', 'Unsupported extensions action.');
      if (args.action !== 'list' && !args.extensionId) fail('EXTENSION_REQUIRED', 'An explicit extensionId is required.');
      return profileOperation(connection.browserId, () => dispatch(connection, operation,
        { ...(args.extensionId ? { extensionId: args.extensionId } : {}), ...(['enable','disable'].includes(args.action) ? { enabled: args.action === 'enable' } : {}) },
        context, undefined, { requestId: args.requestId ?? context.requestId, timeoutMs: args.timeoutMs }));
    }
    // UI attention tools reuse the existing leased evaluate operation. No extension upgrade is needed.
    if (['browser_highlight', 'browser_scroll', 'browser_selection'].includes(name)) {
      const expression=attentionExpression(name,args);
      const result = await withLease(connection, args, context, 'evaluate', { expression, awaitPromise: false });
      return result.result.value;
    }
    if (name === 'browser_key' && args.selector !== undefined) return withLeaseSteps(connection, args, context, async step => {
      await step('evaluate', { expression: focusExpression(args.selector), awaitPromise: false });
      return step('key', { key: args.key, ...(args.code !== undefined ? { code: args.code } : {}), ...(args.modifiers !== undefined ? { modifiers: args.modifiers } : {}) });
    });
    if (name === 'browser_type' && args.submit && (typeof args.requestId !== 'string' || !args.requestId.trim()))
      fail('REQUEST_ID_REQUIRED', 'A stable requestId is required for submit; reuse it after disconnect.', { dispatched: false });
    if (name === 'browser_type' && (args.submit || args.expectedHosts !== undefined)) return withLeaseSteps(connection, args, context, step => typeText(step, args));
    if (name === 'browser_login') return withLeaseSteps(connection, args, context, step => login(step, args));
    const operations = { browser_snapshot: 'snapshot', browser_screenshot: 'screenshot', browser_navigate: 'navigate',
      browser_evaluate: 'evaluate', browser_click: 'click', browser_type: 'type', browser_key: 'key', browser_cdp: 'cdp' };
    const operation = operations[name]; if (!operation) fail('UNKNOWN_TOOL', name);
    const operationArgs = { ...args }; for (const k of ['browserId','leaseId','requestId','timeoutMs','submit']) delete operationArgs[k];
    const result = await withLease(connection, args, context, operation, operationArgs);
    if (operation === 'screenshot') {
      if (result.image) return result;
      const data = typeof result === 'string' ? result : result.data;
      return { image: { data, mimeType: `image/${args.format === 'jpeg' ? 'jpeg' : args.format === 'webp' ? 'webp' : 'png'}` } };
    }
    return result;
  }

  return { bridge, store, scripts, extensions, resources, toolDefinitions: () => definitions, callTool,
    accounts: { purge: () => accounts.purge() },
    async close() { await extensions.close(); await bridge.close(); scripts.close(); store.close(); } };
}
