import { RECONNECT_ALARM } from './common.js';

export const LEASE_TAB_PREFIX = 'bezbrowser.leaseTab.';
const schedulers = new WeakMap();

export function scheduleLeaseExpiry(chrome, tabId, expiresAt) {
  schedulers.get(chrome)?.(tabId, expiresAt);
}

// The regular transport alarm already wakes a suspended worker. Timers give
// short leases their actual deadline while that worker is running.
export function listenForLeaseExpiry(chrome, reconcile, {
  now = Date.now, setTimeout = globalThis.setTimeout, clearTimeout = globalThis.clearTimeout,
} = {}) {
  const timers = new Map();
  const check = tabId => Promise.resolve().then(() => reconcile(tabId)).catch(() => {});
  function schedule(tabId, expiresAt) {
    const previous = timers.get(tabId);
    if (previous?.expiresAt === expiresAt) return;
    if (previous) clearTimeout(previous.timer);
    timers.delete(tabId);
    if (!(Number.isFinite(expiresAt) && expiresAt > 0)) return;
    const entry = { expiresAt };
    timers.set(tabId, entry);
    function arm() {
      const delay = Math.max(0, Math.min(2147483647, expiresAt - now()));
      entry.timer = setTimeout(() => {
        if (timers.get(tabId) !== entry) return;
        if (now() < expiresAt) { arm(); return; }
        timers.delete(tabId);
        void check(tabId);
      }, delay);
    }
    arm();
  }
  schedulers.set(chrome, schedule);
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name !== RECONNECT_ALARM) return;
    // Read current records after sleep. The serialized reconciler reads again
    // before touching the tab, so an overlapping renewal or handoff wins.
    void chrome.storage.session.get(null).then(records => Promise.all(
      Object.entries(records).filter(([key, lease]) =>
        key.startsWith(LEASE_TAB_PREFIX) && lease?.expiresAt <= now())
        .map(([key]) => Number(key.slice(LEASE_TAB_PREFIX.length)))
        .filter(tabId => Number.isSafeInteger(tabId) && tabId >= 0)
        .map(check)
    )).catch(() => {});
  });
}
