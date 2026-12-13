const originOf = url => {
  try { const parsed = new URL(url); return ['http:', 'https:'].includes(parsed.protocol) ? parsed.origin : null; }
  catch { return null; }
};

export function epochStep(previous, event, freshEpoch) {
  if (['removed', 'replaced', 'detached'].includes(event.type)) return { kind: 'drop' };
  if (event.type === 'committed') {
    if (event.frameId !== 0) return { kind: 'keep' };
    return previous && originOf(event.url) !== previous.origin ? { kind: 'drop' } : { kind: 'keep' };
  }
  const origin = originOf(event.url);
  if (event.pendingUrl || !origin || !Number.isSafeInteger(event.windowId)) return { kind: 'unknown' };
  if (previous?.windowId === event.windowId && previous.origin === origin) return { kind: 'keep' };
  return { kind: 'put', value: { windowId: event.windowId, origin, tabEpoch: freshEpoch } };
}

export function createRouteEpochs(chrome, uuid = () => crypto.randomUUID()) {
  const storage = chrome.storage.session;
  const prefix = 'bezbrowser.routeEpoch.';
  const dirty = 'bezbrowser.routeEpochDirty';
  let queue = Promise.resolve();
  let revision = 0;
  // A worker cannot persist an invalidation if session storage rejects every write.
  // Start untrusted after every worker activation rather than revive an old epoch.
  let untrusted = true;
  const run = fn => {
    const work = queue.then(async () => {
      if (untrusted || (await storage.get(dirty))[dirty]) {
        const all = await storage.get(null);
        await storage.remove(Object.keys(all).filter(key => key.startsWith(prefix)));
        await storage.remove(dirty);
        untrusted = false;
      }
      return fn();
    }).catch(error => { untrusted = true; throw error; });
    queue = work.catch(() => {});
    return work;
  };
  const changeNow = async (tabId, event) => {
    const key = prefix + tabId;
    const previous = (await storage.get(key))[key];
    const decision = epochStep(previous, event, uuid());
    if (decision.kind === 'drop') {
      await storage.set({ [dirty]: true });
      await storage.remove(key);
      await storage.remove(dirty);
    }
    if (decision.kind === 'put') await storage.set({ [key]: decision.value });
    return decision.kind === 'keep' ? previous?.tabEpoch : decision.value?.tabEpoch;
  };
  const change = (tabId, event) => run(() => changeNow(tabId, event));
  const listen = (event, fn) => event?.addListener((...args) => {
    if (args[0]?.frameId !== undefined && args[0].frameId !== 0) return;
    revision++;
    void fn(...args).catch(() => {});
  });
  listen(chrome.tabs.onRemoved, tabId => change(tabId, { type: 'removed' }));
  listen(chrome.tabs.onDetached, tabId => change(tabId, { type: 'detached' }));
  listen(chrome.tabs.onReplaced, (added, removed) => Promise.all([change(added, { type: 'replaced' }), change(removed, { type: 'replaced' })]));
  listen(chrome.webNavigation?.onCommitted, event => change(event.tabId, { type: 'committed', ...event }));
  return { async snapshot(query, guard = () => {}) {
    for (;;) {
      guard();
      const observed = revision;
      const result = await run(async () => {
        const tabs = [];
        for (const tab of await query()) {
          const tabEpoch = await changeNow(tab.id, { type: 'snapshot', ...tab });
          tabs.push(tabEpoch ? { ...tab, tabEpoch } : tab);
        }
        return tabs;
      });
      if (revision === observed) return result;
    }
  } };
}
