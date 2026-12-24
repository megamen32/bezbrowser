export const scriptPrelude = name => `const bezbrowser=Object.freeze({script:${JSON.stringify(name)},world:"USER_SCRIPT",url:location.href,emit(name,data){chrome.runtime.sendMessage({type:"bezbrowser.scriptEvent",script:${JSON.stringify(name)},name,data,url:location.href,ts:Date.now(),world:"USER_SCRIPT"})}});\n`;

// MAIN world has no chrome.runtime. Its emit() dispatches a string CustomEvent on a channel
// name known only to this registration; a paired USER_SCRIPT relay forwards it. The intrinsics
// are captured at document_start, before page code can replace them.
export const mainPrelude = (name, channel) => `const bezbrowser=(()=>{const d=document,D=EventTarget.prototype.dispatchEvent,C=CustomEvent,S=JSON.stringify,n=Date.now;return Object.freeze({script:${JSON.stringify(name)},world:"MAIN",url:location.href,emit(name,data){D.call(d,new C(${JSON.stringify(channel)},{detail:S({name,data,url:location.href,ts:n()})}))}})})();\n`;
export const mainRelay = (name, channel) => `document.addEventListener(${JSON.stringify(channel)},e=>{try{if(typeof e.detail!=="string"||e.detail.length>65536)return;const p=JSON.parse(e.detail);chrome.runtime.sendMessage({type:"bezbrowser.scriptEvent",script:${JSON.stringify(name)},name:p.name,data:p.data,url:p.url,ts:p.ts,world:"MAIN"})}catch{}},true);`;

export const relayId = name => `bz-~relay-${name}`;
const isMain = script => script.world === 'MAIN';
const isScoped = script => Boolean(script.scope);
const wrap = code => `(()=>{${code}\n})();`;
const common = script => ({ matches: script.matches,
  ...(script.excludeMatches?.length ? { excludeMatches: script.excludeMatches } : {}), allFrames: script.allFrames });

/** Pure: chrome.userScripts registrations for one unscoped script. channel is chosen by the caller. */
export function registrations(script, channel) {
  if (!isMain(script)) return [{ id: `bz-${script.name}`, world: 'USER_SCRIPT', ...common(script), runAt: script.runAt,
    js: [{ code: wrap(scriptPrelude(script.name) + script.code) }] }];
  return [
    { id: relayId(script.name), world: 'USER_SCRIPT', ...common(script), runAt: 'document_start', js: [{ code: mainRelay(script.name, channel) }] },
    { id: `bz-${script.name}`, world: 'MAIN', ...common(script), runAt: script.runAt, js: [{ code: wrap(mainPrelude(script.name, channel) + script.code) }] },
  ];
}

/** Pure: which scripts go to chrome.userScripts and which to the per-tab CDP path.
 * Tab- or lease-scoped scripts always take the CDP path: Chrome cannot register a user script
 * for one tab, while CDP scripts live exactly as long as that tab's debugger session. */
export function deliveryPlan(scripts, userScriptsAvailable) {
  if (!userScriptsAvailable) return { register: [], fallback: scripts };
  return { register: scripts.filter(script => !isScoped(script)), fallback: scripts.filter(isScoped) };
}

/** Pure: the CDP-path scripts for one tab given its current lease as the extension sees it.
 * A tab-scoped script stays armed without a lease, so its events keep flowing; a leaseId-scoped
 * script and an unscoped one need the tab's live lease, as before. */
export function scriptsForTab(scripts, tabId, lease, now) {
  const live = lease?.expiresAt > now;
  return scripts.filter(script => {
    if (!script.scope) return live;
    if (script.scope.tabId !== tabId) return false;
    if (script.scope.leaseId === undefined) return true;
    return live && script.scope.leaseId === lease.leaseId;
  });
}

/** Pure: does a lease change alter which CDP scripts a tab should have? Tab-scoped scripts do not
 * depend on the lease, so when the set is unchanged their registrations are left alone. */
export const armingChanged = (scripts, tabId, before, after, now) => {
  const names = lease => scriptsForTab(scripts, tabId, lease, now).map(script => script.name).join('\u0000');
  return names(before) !== names(after);
};

const escapeRegex = value => value.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
const splitPort = host => { const match = /^(.*?)(?::(\*|\d+))?$/.exec(host); return [match[1], match[2]]; };
export function matchRegex(pattern) {
  if (pattern === '<all_urls>') return '^(?:https?|file|ftp|urn):';
  const [, scheme, host, path] = /^(\*|http|https|file|ftp|urn):\/\/([^/]*)(\/.*)$/.exec(pattern);
  const schemePart = scheme === '*' ? 'https?' : escapeRegex(scheme);
  const [hostname, port] = splitPort(host);
  const hostPart = hostname === '*' ? '[^/:]+' : hostname.startsWith('*.')
    ? `(?:[^/:]+\\.)?${escapeRegex(hostname.slice(2))}` : escapeRegex(hostname);
  const portPart = port && port !== '*' ? `:${port}` : '(?::\\d+)?';
  const pathPart = escapeRegex(path).replaceAll('*', '.*');
  return `^${schemePart}:\\/\\/${hostPart}${portPart}${pathPart}$`;
}

export const fallbackBinding = name => `__bezbrowserEmit:${name}`;
/** Pure: the script names whose emits this tab delivers: unscoped scripts and those scoped to this tab.
 * A lease only arms a script; it never gates the events of a script that is still saved for the tab. */
export const eventNames = (scripts, tabId) => (scripts ?? []).filter(script => !script.scope || script.scope.tabId === tabId)
  .map(script => script.name);
/** Pure: the registration a script needs in the page, keyed by what would change the page's code. */
export const fallbackEntry = script => ({ name: script.name, expression: fallbackExpression(script),
  worldName: fallbackWorldName(script), script });
/** Pure: which CDP-path registrations to keep, remove and add. A registration whose script and
 * expression are unchanged is kept as it is, so a refresh neither re-registers nor re-evaluates it. */
export function planFallback(existing, wanted) {
  const same = (entry, want) => entry.name === want.name && entry.expression === want.expression && entry.worldName === want.worldName;
  const keep = existing.filter(entry => wanted.some(want => same(entry, want)));
  const add = wanted.filter(want => !existing.some(entry => same(entry, want)));
  const remove = existing.filter(entry => !keep.includes(entry));
  return { keep, remove, add };
}
/** Pure: a scoped USER_SCRIPT gets its own isolated CDP world; every other CDP-path script runs in
 * the page's main world (unscoped scripts always did, before world existed). */
export const fallbackWorldName = script => script.scope && (script.world ?? 'USER_SCRIPT') === 'USER_SCRIPT' ? 'bezbrowser-scripts' : undefined;
/** The CDP-path emit queue: events wait for the binding, which can arrive a moment after a new
 * document starts or after a lease change. Retries back off from firstRetryMs to maxRetryMs with
 * no give-up; events beyond capacity are counted and reported once when the binding returns. */
export const EMIT_QUEUE = Object.freeze({ capacity: 200, firstRetryMs: 50, maxRetryMs: 2000 });
/** Pure: the CDP-path source. */
export function fallbackExpression(script) {
  const include = script.matches.map(matchRegex); const exclude = (script.excludeMatches ?? []).map(matchRegex);
  const binding = fallbackBinding(script.name); const world = fallbackWorldName(script) ? 'USER_SCRIPT' : 'MAIN';
  const { capacity, firstRetryMs, maxRetryMs } = EMIT_QUEUE;
  const prelude = `const bezbrowser=(()=>{const b=${JSON.stringify(binding)},W=${JSON.stringify(world)},q=[],S=JSON.stringify,T=setTimeout;let dropped=0,wait=${firstRetryMs},timer=0;const flush=()=>{timer=0;const f=globalThis[b];if(typeof f!=="function"){if(q.length||dropped){timer=T(flush,wait);wait=Math.min(wait*2,${maxRetryMs})}return}wait=${firstRetryMs};while(q.length)f(q.shift());if(dropped){const n=dropped;dropped=0;f(S({name:"bezbrowser.dropped",data:{count:n},url:location.href,ts:Date.now(),world:W}))}};return Object.freeze({script:${JSON.stringify(script.name)},world:W,url:location.href,emit(name,data){if(q.length<${capacity})q.push(S({name,data,url:location.href,ts:Date.now(),world:W}));else dropped++;if(!timer)flush()}})})();\n`;
  return `(()=>{const u=location.href;if(${script.allFrames ? 'true' : 'window===window.top'}&&${JSON.stringify(include)}.some(p=>new RegExp(p).test(u))&&!${JSON.stringify(exclude)}.some(p=>new RegExp(p).test(u))){${prelude}${script.code}\n}})();`;
}

export function createPageScripts({ chrome = globalThis.chrome, send = () => false, fallback = async () => {},
  channel = () => `bezbrowser-${crypto.randomUUID()}` } = {}) {
  let availability = 'disabled';
  const onMessage = (payload, sender) => {
    if (sender?.id !== chrome.runtime.id || payload?.type !== 'bezbrowser.scriptEvent') return;
    let serialized; try { serialized = JSON.stringify(payload); } catch { return; }
    if (new TextEncoder().encode(serialized).byteLength > 64 * 1024 || typeof payload.script !== 'string' || typeof payload.name !== 'string') return;
    send({ event: 'script', data: { script: payload.script, name: payload.name, data: payload.data, url: payload.url,
      ...(Number.isSafeInteger(sender.tab?.id) ? { tabId: sender.tab.id } : {}),
      ...(Number.isSafeInteger(sender.frameId) ? { frameId: sender.frameId } : {}), ts: payload.ts,
      ...(payload.world === 'MAIN' || payload.world === 'USER_SCRIPT' ? { world: payload.world } : {}) } });
  };
  chrome.runtime.onUserScriptMessage?.addListener(onMessage);
  async function available() {
    try { if (!chrome.userScripts) return false; await chrome.userScripts.getScripts(); return true; } catch { return false; }
  }
  async function apply(document, { cache = true } = {}) {
    if (!document || !Array.isArray(document.scripts)) return;
    if (cache) await chrome.storage.local.set({ pageScripts: document });
    availability = await available() ? 'available' : 'disabled';
    const plan = deliveryPlan(document.scripts, availability === 'available');
    await fallback(plan.fallback);
    if (availability !== 'available') return;
    await chrome.userScripts.configureWorld({ messaging: true });
    const owned = (await chrome.userScripts.getScripts()).filter(item => item.id.startsWith('bz-')).map(item => item.id);
    if (owned.length) await chrome.userScripts.unregister({ ids: owned });
    const items = plan.register.flatMap(script => registrations(script, channel()));
    if (items.length) await chrome.userScripts.register(items);
  }
  async function start() {
    availability = await available() ? 'available' : 'disabled';
    const { pageScripts } = await chrome.storage.local.get('pageScripts');
    if (pageScripts) await apply(pageScripts, { cache: false });
  }
  function dispose() { chrome.runtime.onUserScriptMessage?.removeListener(onMessage); }
  return { start, sync: apply, status: () => availability, dispose };
}

const EMIT_PREFIX = '__bezbrowserEmit:';
const MAX_EMIT_BYTES = 64 * 1024;

/** Pure: a Runtime.bindingCalled from a saved (CDP path) or one-shot script -> the 'script' event, else null. */
export function bindingScriptEvent(params, { tabId, frameId, fallbackNames = [], runs } = {}) {
  if (!params?.name?.startsWith(EMIT_PREFIX) || typeof params.payload !== 'string' || params.payload.length > MAX_EMIT_BYTES) return null;
  let data; try { data = JSON.parse(params.payload); } catch { return null; }
  const identity = params.name.slice(EMIT_PREFIX.length);
  const script = fallbackNames.includes(identity) ? identity : runs?.get(identity);
  if (!script || typeof data?.name !== 'string') return null;
  return { script, name: data.name, data: data.data, url: data.url, ts: data.ts,
    ...(data.world === 'USER_SCRIPT' || data.world === 'MAIN' ? { world: data.world } : {}),
    ...(tabId !== undefined ? { tabId } : {}), ...(frameId ? { frameId } : {}) };
}

/** Pure: identity, emit binding and wrapped expression for one browser_script_run call. */
export function scriptRunPlan(script, commandId, code) {
  const identity = `run:${commandId}`;
  const binding = EMIT_PREFIX + identity;
  const prelude = `const bezbrowser=Object.freeze({script:${JSON.stringify(script)},url:location.href,emit(name,data){globalThis[${JSON.stringify(binding)}](JSON.stringify({name,data,url:location.href,ts:Date.now()}))}});\n`;
  return { identity, binding, expression: `(()=>{${prelude}${code}\n})()` };
}
