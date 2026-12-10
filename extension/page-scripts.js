export const scriptPrelude = name => `const bezbrowser=Object.freeze({script:${JSON.stringify(name)},url:location.href,emit(name,data){chrome.runtime.sendMessage({type:"bezbrowser.scriptEvent",script:${JSON.stringify(name)},name,data,url:location.href,ts:Date.now()})}});\n`;

const registration = script => ({ id: `bz-${script.name}`, world: 'USER_SCRIPT',
  js: [{ code: `(()=>{${scriptPrelude(script.name)}${script.code}\n})();` }], matches: script.matches,
  ...(script.excludeMatches?.length ? { excludeMatches: script.excludeMatches } : {}),
  runAt: script.runAt, allFrames: script.allFrames });

export function createPageScripts({ chrome = globalThis.chrome, send = () => false, fallback = async () => {} } = {}) {
  let availability = 'disabled'; let disposed = false;
  const onMessage = (payload, sender) => {
    if (sender?.id !== chrome.runtime.id || payload?.type !== 'bezbrowser.scriptEvent') return;
    let serialized; try { serialized = JSON.stringify(payload); } catch { return; }
    if (new TextEncoder().encode(serialized).byteLength > 64 * 1024 || typeof payload.script !== 'string' || typeof payload.name !== 'string') return;
    send({ event: 'script', data: { script: payload.script, name: payload.name, data: payload.data, url: payload.url,
      ...(Number.isSafeInteger(sender.tab?.id) ? { tabId: sender.tab.id } : {}),
      ...(Number.isSafeInteger(sender.frameId) ? { frameId: sender.frameId } : {}), ts: payload.ts } });
  };
  chrome.runtime.onUserScriptMessage?.addListener(onMessage);
  async function available() {
    try { if (!chrome.userScripts) return false; await chrome.userScripts.getScripts(); return true; } catch { return false; }
  }
  async function apply(document, { cache = true } = {}) {
    if (!document || !Array.isArray(document.scripts)) return;
    if (cache) await chrome.storage.local.set({ pageScripts: document });
    availability = await available() ? 'available' : 'disabled';
    if (availability === 'available') {
      await fallback([]);
      await chrome.userScripts.configureWorld({ messaging: true });
      const owned = (await chrome.userScripts.getScripts()).filter(item => item.id.startsWith('bz-')).map(item => item.id);
      if (owned.length) await chrome.userScripts.unregister({ ids: owned });
      if (document.scripts.length) await chrome.userScripts.register(document.scripts.map(registration));
    } else await fallback(document.scripts);
  }
  async function start() {
    availability = await available() ? 'available' : 'disabled';
    const { pageScripts } = await chrome.storage.local.get('pageScripts');
    if (pageScripts) await apply(pageScripts, { cache: false });
  }
  function dispose() { disposed = true; chrome.runtime.onUserScriptMessage?.removeListener(onMessage); }
  return { start, sync: apply, status: () => availability, dispose };
}
