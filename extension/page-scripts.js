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

/** Pure: the CDP-path scripts for one tab given its current lease as the extension sees it. */
export function scriptsForTab(scripts, tabId, lease, now) {
  if (!(lease?.expiresAt > now)) return [];
  return scripts.filter(script => !script.scope || (script.scope.tabId === tabId &&
    (script.scope.leaseId === undefined || script.scope.leaseId === lease.leaseId)));
}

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
/** Pure: a scoped USER_SCRIPT gets its own isolated CDP world; every other CDP-path script runs in
 * the page's main world (unscoped scripts always did, before world existed). */
export const fallbackWorldName = script => script.scope && (script.world ?? 'USER_SCRIPT') === 'USER_SCRIPT' ? 'bezbrowser-scripts' : undefined;
/** Pure: the CDP-path source. The binding can arrive a moment after a new document starts, so emits
 * wait in a bounded queue served by one retry timer (at most 100 events, about 5 s). */
export function fallbackExpression(script) {
  const include = script.matches.map(matchRegex); const exclude = (script.excludeMatches ?? []).map(matchRegex);
  const binding = fallbackBinding(script.name); const world = fallbackWorldName(script) ? 'USER_SCRIPT' : 'MAIN';
  const prelude = `const bezbrowser=(()=>{const b=${JSON.stringify(binding)},q=[],S=JSON.stringify,T=setTimeout;let tries=0,timer=0;const flush=()=>{timer=0;const f=globalThis[b];if(typeof f==="function"){tries=0;while(q.length)f(q.shift());return}if(++tries>100){q.length=0;tries=0;return}if(q.length)timer=T(flush,50)};return Object.freeze({script:${JSON.stringify(script.name)},world:${JSON.stringify(world)},url:location.href,emit(name,data){if(q.length<100)q.push(S({name,data,url:location.href,ts:Date.now(),world:${JSON.stringify(world)}}));if(!timer)flush()}})})();\n`;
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
