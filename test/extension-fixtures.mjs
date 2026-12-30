export function event() {
  const listeners = new Set();
  return { addListener: listener => listeners.add(listener), removeListener: listener => listeners.delete(listener),
    emit: (...args) => { for (const listener of listeners) listener(...args); } };
}

export function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export function mockChrome({ stored = {}, managed = {}, sendCommand, detach } = {}) {
  const calls = [];
  const storage = { ...stored };
  const tabRows = new Map([[1, { id: 1, windowId: 1, title: 'One', url: 'https://example.test/', active: true, incognito: false }]]);
  const extensions = new Map([['example-extension', { id: 'example-extension', enabled: true, name: 'Example' }]]);
  const record = (api, args) => { calls.push({ api, args }); };
  const sessionStorage = {};
  const chrome = {
    runtime: { id: 'bezbrowser-test', getManifest: () => ({ version: '0.2.0' }),
      getURL: path => `chrome-extension://bezbrowser-test/${path}` },
    storage: { managed: { async get() { return { ...managed }; } }, session: { async get(keys) { if (keys == null) return { ...sessionStorage }; if (typeof keys === 'string') keys = [keys]; return Object.fromEntries((keys ?? Object.keys(sessionStorage)).filter(key => key in sessionStorage).map(key => [key, sessionStorage[key]])); }, async set(values) { Object.assign(sessionStorage, values); }, async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete sessionStorage[key]; } }, local: {
      async get(keys) {
        if (typeof keys === 'string') keys = [keys];
        return Object.fromEntries((keys ?? Object.keys(storage)).filter(key => key in storage).map(key => [key, storage[key]]));
      },
      async set(values) { Object.assign(storage, values); },
      async setAccessLevel(options) { record('storage.setAccessLevel', [options]); },
    } },
    alarms: { async create(...args) { record('alarms.create', args); } },
    debugger: {
      onEvent: event(), onDetach: event(),
      async attach(...args) { record('debugger.attach', args); },
      async detach(...args) { record('debugger.detach', args); return detach?.(...args); },
      async sendCommand(...args) {
        record('debugger.sendCommand', args);
        if (sendCommand) return sendCommand(...args);
        if (args[1] === 'Accessibility.getFullAXTree') return { nodes: [] };
        if (args[1] === 'Runtime.evaluate') return { result: { value: { url: 'https://example.test/', title: 'One', readyState: 'complete' } } };
        return {};
      },
    },
    tabs: {
      onRemoved: event(), onReplaced: event(),
      async query(...args) { record('tabs.query', args); return [...tabRows.values()]; },
      async create(options) { record('tabs.create', [options]); const id = Math.max(0, ...tabRows.keys()) + 1;
        const tab = { id, windowId: 1, title: '', incognito: false, ...options }; tabRows.set(id, tab); return tab; },
      async update(id, update) { record('tabs.update', [id, update]);
        const tab = { ...tabRows.get(id), id, ...update }; tabRows.set(id, tab); return tab; },
      async remove(id) { record('tabs.remove', [id]); tabRows.delete(id); chrome.tabs.onRemoved.emit(id, { windowId: 1, isWindowClosing: false }); },
    },
    management: {
      async getAll() { record('management.getAll', []); return [...extensions.values()]; },
      async get(id) { record('management.get', [id]); return extensions.get(id); },
      async setEnabled(id, enabled) { record('management.setEnabled', [id, enabled]); extensions.get(id).enabled = enabled; },
      async uninstall(id) { record('management.uninstall', [id]); extensions.delete(id); },
    },
  };
  return { chrome, calls, storage, sessionStorage, tabRows };
}

export async function until(predicate, message = 'Condition did not become true') {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(message);
}

export class FakeSocket {
  static instances = [];
  constructor(url) { this.url = url; this.readyState = 1; this.sent = []; FakeSocket.instances.push(this); }
  send(data) { if (this.readyState !== 1) throw new Error('closed'); this.sent.push(JSON.parse(data)); }
  receive(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
  close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
}

export function fakeTimers() {
  let clock = 1000, id = 0;
  const timers = new Map();
  return {
    now: () => clock,
    setTimeout: (fn, delay) => { timers.set(++id, { fn, delay, due: clock + delay, interval: false }); return id; },
    clearTimeout: key => timers.delete(key),
    setInterval: (fn, delay) => { timers.set(++id, { fn, delay, interval: true }); return id; },
    clearInterval: key => timers.delete(key),
    fireInterval(delay) { clock += delay; for (const timer of [...timers.values()]) if (timer.interval && timer.delay === delay) timer.fn(); },
    advance(ms) {
      const end = clock + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, timer]) => !timer.interval && timer.due <= end)
          .sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) break;
        clock = next[1].due; timers.delete(next[0]); next[1].fn();
      }
      clock = end;
    },
    timers,
  };
}
