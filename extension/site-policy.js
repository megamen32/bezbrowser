import {ExecutorError} from './common.js';

export const POLICY_KEY = 'bezbrowser.policy.v1';
export const PAUSED_KEY = 'bezbrowser.pausedTabs.v1';
const RULE_FIRST = 700000;
const RULE_LAST = 710000;
// Chrome excludes main_frame when neither resourceTypes nor excludedResourceTypes
// is supplied. Include navigation explicitly as well as subresources.
const NETWORK_RESOURCE_TYPES = ['main_frame','sub_frame','stylesheet','script','image','font','object',
  'xmlhttprequest','ping','csp_report','media','websocket','webtransport','webbundle','other'];
const defaults = () => ({version:1,defaultDecision:'allow',rules:[],operations:{}});
const error = (code,message) => { throw new ExecutorError(code,message,{dispatched:false}); };
const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function parseOriginPattern(value) {
  if (value === '*') return {any:true};
  if (typeof value !== 'string' || value.length > 2048 || value !== value.trim()) error('INVALID_POLICY','Invalid policy origin.');
  if (!/^https?:\/\//i.test(value)||/[\s\\]/.test(value)) error('INVALID_POLICY','Use an explicit HTTP(S) origin.');
  const wildcard = /^https?:\/\/\*\./i.test(value);
  let url;
  try { url = new URL(value.replace(/^(https?:\/\/)\*\./i,'$1policy-wildcard.')); }
  catch { error('INVALID_POLICY','Use an HTTP(S) origin, optionally https://*.example.com.'); }
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !['','/'].includes(url.pathname))
    error('INVALID_POLICY','Policy rules use origins, without paths, credentials, query or fragment.');
  const host = wildcard ? url.hostname.slice('policy-wildcard.'.length) : url.hostname;
  if (host.includes('*') || (wildcard && (!host.includes('.') || host.includes(':') || host.startsWith('.') || host.endsWith('.'))))
    error('INVALID_POLICY','A wildcard must replace whole subdomain labels, for example https://*.example.com.');
  return {protocol:url.protocol,host,port:url.port,wildcard};
}

function parsedUrl(value) {
  let url; try { url = new URL(value); } catch { return undefined; }
  if (url.protocol === 'blob:') { try { url = new URL(url.origin); } catch { return undefined; } }
  return url;
}

export function originMatches(pattern,value) {
  const parsed = parseOriginPattern(pattern);
  if (parsed.any) return true;
  const url = parsedUrl(value);
  return Boolean(url && url.protocol === parsed.protocol && url.port === parsed.port &&
    (url.hostname === parsed.host || parsed.wildcard && url.hostname.endsWith('.'+parsed.host)));
}

function validOperation(value) {
  return typeof value === 'string' && /^(?:\*|[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*(?:\.\*)?)$/.test(value) && value.length <= 100;
}
function operationMatches(pattern,operation) {
  if (pattern === '*') return true;
  const group = pattern.endsWith('.*') ? pattern.slice(0,-2) : pattern;
  return operation === group || operation.startsWith(group+'.');
}
function operationDecision(policy,operation) {
  const matches = Object.entries(policy.operations).filter(([pattern]) => operationMatches(pattern,operation));
  if (matches.some(([,decision]) => decision === 'deny')) return 'deny';
  if (matches.some(([,decision]) => decision === 'allow')) return 'allow';
  return undefined;
}
function appliesTo(rule,operation) {
  return !rule.operations || rule.operations.some(pattern => operationMatches(pattern,operation));
}

export function normalizePolicy(value={}) {
  if (!record(value)) error('INVALID_POLICY','Policy must be an object.');
  const result = defaults();
  if (value.defaultDecision !== undefined) {
    if (!['allow','deny'].includes(value.defaultDecision)) error('INVALID_POLICY','Invalid default decision.');
    result.defaultDecision = value.defaultDecision;
  }
  if (value.rules !== undefined) {
    if (!Array.isArray(value.rules) || value.rules.length > 100) error('INVALID_POLICY','At most 100 origin rules are allowed.');
    result.rules = value.rules.map(rule => {
      if (!record(rule)) error('INVALID_POLICY','Each origin rule must be an object.');
      parseOriginPattern(rule.origin);
      if (!['allow','deny'].includes(rule.decision)) error('INVALID_POLICY','Invalid rule decision.');
      if (rule.operations !== undefined && (!Array.isArray(rule.operations) || rule.operations.length > 100 || rule.operations.some(x => !validOperation(x))))
        error('INVALID_POLICY','Invalid operation rules.');
      return {origin:rule.origin,decision:rule.decision,...(rule.operations ? {operations:[...new Set(rule.operations)]} : {})};
    });
  }
  if (value.operations !== undefined) {
    if (!record(value.operations) || Object.keys(value.operations).length > 100) error('INVALID_POLICY','Operation policy must be an object with at most 100 entries.');
    const entries = Object.entries(value.operations);
    for (const [key,decision] of entries)
      if (!validOperation(key) || !['allow','deny'].includes(decision)) error('INVALID_POLICY','Invalid operation policy.');
    result.operations = Object.fromEntries(entries);
  }
  return result;
}

/** All applicable denies win, including a broad deny and a more specific allow. */
export function policyDecision(policy,operation,url) {
  const explicit = operationDecision(policy,operation);
  if (explicit === 'deny') return 'deny';
  const matches = policy.rules.filter(rule => appliesTo(rule,operation) && originMatches(rule.origin,url));
  if (matches.some(rule => rule.decision === 'deny')) return 'deny';
  if (matches.some(rule => rule.decision === 'allow')) return 'allow';
  return explicit ?? policy.defaultDecision;
}

function originRegex(pattern) {
  const parsed = parseOriginPattern(pattern);
  if (parsed.any) return undefined;
  const escape = value => value.replace(/[.*+?^\x24{}()|[\]\\]/g,'\\$&');
  const port = parsed.port ? ':'+parsed.port : parsed.protocol === 'https:' ? '(?::443)?' : '(?::80)?';
  // Host labels cannot consume a port, path, credentials or a query string.
  return '^'+parsed.protocol+'//'+(parsed.wildcard ? '(?:[^./:@?#]+\\.)*' : '')+escape(parsed.host)+port+'(?:[/?#]|$)';
}

function normalizedPaused(value) {
  if (!record(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([id,item]) => /^\d+$/.test(id) && record(item)));
}

/**
 * Cooperative browser policy, not an adversarial JavaScript sandbox. Native
 * network rules cover only active leased tabs and future matching requests.
 * Unknown arbitrary CDP/JS targets are rejected when origin restrictions exist.
 */
export function createSitePolicy({chrome,emit=()=>{},now=Date.now}) {
  let policy=defaults(), paused={}, ready, disposed=false, policyRevision=0, pauseRevision=0;
  let queue=Promise.resolve(), networkError;
  const leasedTabs=new Map();
  const nativeNetwork=Boolean(chrome.declarativeNetRequest?.getSessionRules && chrome.declarativeNetRequest?.updateSessionRules);
  const init=()=>ready??=(async()=>{
    const policyVersion=policyRevision, pauseVersion=pauseRevision;
    const saved=await chrome.storage?.local?.get([POLICY_KEY,PAUSED_KEY])??{};
    if (policyVersion===policyRevision) policy=normalizePolicy(saved[POLICY_KEY]??{});
    if (pauseVersion===pauseRevision) paused=normalizedPaused(saved[PAUSED_KEY]);
  })();

  function compileNetworkRules() {
    const tabIds=[...leasedTabs].filter(([,expiresAt])=>expiresAt>now()).map(([id])=>id).sort((a,b)=>a-b);
    if (!tabIds.length) return [];
    const rules=[]; let id=RULE_FIRST;
    const add=(decision,priority,origin='*')=>{
      const regexFilter=originRegex(origin);
      rules.push({id:id++,priority,action:{type:decision==='deny'?'block':'allow'},
        condition:{tabIds,resourceTypes:[...NETWORK_RESOURCE_TYPES],...(regexFilter ? {regexFilter,isUrlFilterCaseSensitive:true} : {urlFilter:'*'})}});
    };
    const globalDecision=operationDecision(policy,'network');
    if (globalDecision==='deny') { add('deny',40); return rules; }
    if ((globalDecision??policy.defaultDecision)==='deny') add('deny',10);
    for (const rule of policy.rules) if (appliesTo(rule,'network')) add(rule.decision,rule.decision==='deny'?30:20,rule.origin);
    return rules;
  }
  async function applyNetworkRules() {
    if (!nativeNetwork) return;
    const old=await chrome.declarativeNetRequest.getSessionRules();
    const removeRuleIds=old.filter(rule=>rule.id>=RULE_FIRST&&rule.id<RULE_LAST).map(rule=>rule.id);
    // Build after the read: a revoke/disconnect that arrives while Chrome is
    // pending must not reintroduce a stale lease. Queued updates are atomic.
    await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds,addRules:compileNetworkRules()});
  }
  function schedule(change,{cleanup=false}={}) {
    const result=queue.then(async()=>{
      try { await init(); } catch (cause) { if (!cleanup) throw cause; }
      if (change) await change();
      await applyNetworkRules();
      networkError=undefined;
    });
    queue=result.catch(cause=>{networkError=cause;});
    return result;
  }
  async function settle() {
    await init();
    let pending;
    do { pending=queue; await pending; } while (pending!==queue);
    if (networkError) error('POLICY_NETWORK_UNAVAILABLE','Browser policy could not be applied: '+(networkError.message??String(networkError)));
  }
  const report=cause=>emit('policy.error',{message:cause.message??String(cause)});
  const changed=(changes,area)=>{
    if (disposed || area!=='local') return;
    if (changes[POLICY_KEY]) {
      try {
        const next=normalizePolicy(changes[POLICY_KEY].newValue??{});
        policyRevision++; policy=next;
        void schedule().catch(report);
      } catch (cause) { report(cause); }
    }
    if (changes[PAUSED_KEY]) {
      const previous=paused;
      pauseRevision++; paused=normalizedPaused(changes[PAUSED_KEY].newValue);
      for (const id of new Set([...Object.keys(previous),...Object.keys(paused)]))
        if (Boolean(previous[id]?.paused)!==Boolean(paused[id]?.paused))
          emit('ui.control',{tabId:Number(id),action:paused[id]?.paused?'pause':'resume',reason:paused[id]?.reason??previous[id]?.reason??'user'});
    }
  };
  chrome.storage?.onChanged?.addListener(changed);
  // Session DNR rules survive a worker restart; no previous worker's leases do.
  void schedule().catch(report);

  function checkPaused(command) {
    const {operation,args={}}=command;
    const exempt=operation==='policy.manage'||operation==='session.takeover'||operation==='session.mark'||
      operation==='auth.manage'&&['status','cancel'].includes(args.action);
    if (paused[args.tabId]?.paused&&!exempt) error('USER_PAUSED','The user paused this tab. Resume it in the BezBrowser sidepanel.');
  }
  const originRestricted=()=>policy.defaultDecision==='deny'||policy.rules.some(rule=>rule.decision==='deny');
  function checkUrl(operation,url,message) {
    if (typeof url==='string' && policyDecision(policy,operation,url)==='deny') error('POLICY_DENIED',message);
  }
  async function check(command,connection) {
    if (command.operation==='policy.manage') { await init(); return; }
    await settle();
    if (disposed) error('POLICY_DISPOSED','Browser policy is no longer active.');
    const {operation,args={}}=command;
    checkPaused(command);
    if (operationDecision(policy,operation)==='deny') error('POLICY_DENIED','This operation is disabled in browser policy.');
    if ((operation==='cdp'||operation==='evaluate'||operation==='script.run')&&originRestricted())
      error('POLICY_UNSCOPED_AUTOMATION','Arbitrary CDP and JavaScript are unavailable while origin restrictions are configured. Use frame-aware browser tools.');
    if(operation==='files.download'&&(args.action??'start')==='start'&&originRestricted())
      error('POLICY_UNSCOPED_DOWNLOAD','An extension-initiated download cannot enforce leased-tab origin rules on redirects. Use a page download under the configured policy.');
    if (operation==='cdp'&&operationDecision(policy,'rawCdp')==='deny') error('POLICY_DENIED','Raw CDP is disabled in browser policy.');
    if (Number.isInteger(args.tabId)&&chrome.tabs?.get) {
      const tab=await chrome.tabs.get(args.tabId);
      checkUrl(operation,tab.url,'The configured policy denies this operation on the current origin.');
    }
    const destinations=[args.url,args.update?.url,args.create?.url,args.urls,args.fromOrigins].flat(1).filter(value=>value!==undefined);
    for (const url of destinations) checkUrl(operation,url,'The configured policy denies this destination or operation.');
    if (operation==='cdp') checkUrl('network',args.params?.url,'CDP URL is denied by browser policy.');
    checkPaused(command);
  }
  async function checkFrame(command,connection,frame) {
    await check(command,connection);
    const url=parsedUrl(frame?.url), securityOrigin=parsedUrl(frame?.securityOrigin);
    const effective=['http:','https:'].includes(url?.protocol)?url.href:
      ['http:','https:'].includes(securityOrigin?.protocol)?securityOrigin.href:undefined;
    if (!effective) {
      if (originRestricted()) error('POLICY_FRAME_UNKNOWN','This frame has no verifiable HTTP(S) origin under the configured policy.');
      return;
    }
    checkUrl(command.operation,effective,'The configured policy denies this operation in the target frame.');
  }
  return {
    check,checkFrame,checkPaused,settle,
    async manage(args) {
      await init();
      if (disposed) error('POLICY_DISPOSED','Browser policy is no longer active.');
      if (args.action==='set') {
        const next=normalizePolicy(args.policy);
        await schedule(async()=>{
          policyRevision++; policy=next;
          await chrome.storage.local.set({[POLICY_KEY]:next});
        });
      }
      await settle();
      return {policy:structuredClone(policy),networkEnforcement:nativeNetwork,
        networkScope:'active leased tabs; future requests only',unscopedAutomation:originRestricted()?'blocked':'available'};
    },
    isPaused:tabId=>Boolean(paused[tabId]?.paused),
    lease(lease) {
      if (disposed) return Promise.reject(new ExecutorError('POLICY_DISPOSED','Browser policy is no longer active.'));
      if (!Number.isInteger(lease?.tabId)||lease.tabId<0||!Number.isFinite(lease.expiresAt))
        return Promise.reject(new ExecutorError('INVALID_LEASE','Policy requires a tab ID and lease expiration.'));
      if (lease.expiresAt>now()) leasedTabs.set(lease.tabId,lease.expiresAt); else leasedTabs.delete(lease.tabId);
      return schedule();
    },
    forgetTab(tabId) { leasedTabs.delete(tabId); return schedule(undefined,{cleanup:true}); },
    clear() { leasedTabs.clear(); return schedule(undefined,{cleanup:true}); },
    dispose() {
      disposed=true; leasedTabs.clear();
      chrome.storage?.onChanged?.removeListener(changed);
      return schedule(undefined,{cleanup:true});
    },
  };
}
