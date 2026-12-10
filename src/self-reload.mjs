import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserError } from './leases.mjs';

const unknown = reason => new BrowserError('OUTCOME_UNKNOWN', reason,
  { outcomeUnknown: true, actionMayHaveOccurred: true });
const value = response => response?.result?.value;

// Called only inside the existing native profile gate. The caller persists
// every checkpoint to its durable native command before the next mutation.
export async function reloadOwnExtension({ bridge, store, profile, extensionId, principal, result, save, readinessTimeoutMs = 5000 }) {
  if (result.runtimeReload && !['opening', 'created'].includes(result.runtimeReload.phase)) return result.runtimeReload;
  const connection = bridge.resolve(profile.browserId);
  if (!connection.bootId) throw unknown('The current extension worker has no boot identity.');
  let state = result.runtimeReload;
  const fresh = !state;
  if (fresh) {
    const marker = randomUUID();
    state = result.runtimeReload = { phase: 'opening', marker,
      url: `chrome-extension://${extensionId}/options.html#bezbrowser-update-${marker}`,
      previousBootId: connection.bootId, previousEpoch: connection.epoch };
    await save();
  }
  const same = () => bridge.resolve(profile.browserId) === connection;
  const command = (operation, args, lease) => {
    if (!same()) throw unknown('The worker changed before the scheduled self reload.');
    return bridge.command({ browserId: profile.browserId, operation, args, lease,
      principal, recordReceipt: false, timeoutMs: 10000 });
  };
  try {
    if (fresh) {
      const tab = await command('tabs.create', { url: state.url, active: false });
      if (!Number.isSafeInteger(tab?.tabId)) throw unknown('The self reload tab has no creation receipt.');
      state.tabId = tab.tabId; state.phase = 'created'; await save();
    } else {
      const rows = await command('tabs.list', {});
      const matches = Array.isArray(rows) ? rows.filter(tab => tab.url === state.url) : [];
      if (matches.length !== 1 || state.tabId !== undefined && matches[0].tabId !== state.tabId)
        throw unknown('The pre-dispatch reload tab cannot be recovered by its exact marker.');
      state.tabId = matches[0].tabId; state.phase = 'created'; await save();
    }
    const existing = store.owned(profile.browserId, state.tabId, principal);
    const lease = store.acquire({ browserId: profile.browserId, tabId: state.tabId, principal,
      ...(existing ? { leaseId: existing.leaseId } : {}), owner: 'bezbrowser updater', ttlMs: 60000 });
    const check = `typeof chrome !== 'undefined' && chrome.runtime?.id === ${JSON.stringify(extensionId)} && location.href === ${JSON.stringify(state.url)}`;
    const deadline = Date.now() + readinessTimeoutMs;
    let ready = false;
    do {
      try {
        const observed = await command('evaluate', { tabId: state.tabId,
          expression: `Boolean(${check})`, awaitPromise: false }, lease);
        ready = value(observed) === true;
      } catch { if (!same()) throw unknown('The worker changed while the reload page was loading.'); }
      if (!ready && Date.now() < deadline) await delay(Math.min(100, deadline - Date.now()));
    } while (!ready && Date.now() < deadline);
    if (!ready) throw unknown('The owned self reload page is not ready; the original update can resume this tab.');
    state.phase = 'dispatching'; await save();
    // The durable phase is written before dispatch. A lost response is never
    // permission to issue this command again, including after daemon restart.
    try {
      await command('evaluate', { tabId: state.tabId,
        expression: `(()=>{if(!(${check}))throw Error('UPDATE_TARGET_CHANGED');chrome.runtime.reload();return true})()`,
        awaitPromise: false }, lease);
      state.phase = 'dispatched'; await save();
    } catch (error) {
      if (!error?.details?.outcomeUnknown && error.code !== 'OUTCOME_UNKNOWN') throw error;
      state.phase = 'dispatch_unknown'; await save();
    }
    return state;
  } catch (error) {
    state.error = /^[A-Z0-9_]{1,80}$/.test(error?.code ?? '') ? error.code : 'SELF_RELOAD_FAILED';
    await save();
    throw unknown('The self reload attempt requires read-only reconciliation.');
  }
}

export async function cleanupReloadTab({ bridge, store, profile, principal, result, save }) {
  const state = result.runtimeReload;
  if (!state || ['closed', 'absent', 'no_longer_owned'].includes(state.cleanup)) return;
  const connection = bridge.resolve(profile.browserId);
  const rows = await bridge.command({ browserId: profile.browserId, operation: 'tabs.list', args: {},
    principal: 'native-verifier', recordReceipt: false, timeoutMs: 10000 });
  if (bridge.resolve(profile.browserId) !== connection || !Array.isArray(rows))
    throw unknown('The extension connection changed during reload-tab cleanup.');
  // An unknown create may have lost the numeric tab ID. The random URL is a
  // second exact binding, never an active-tab or first-tab fallback.
  const matches = rows.filter(tab => tab.url === state.url);
  if (matches.length > 1) throw unknown('More than one tab matches the owned reload marker.');
  if (!matches.length) {
    state.cleanup = state.tabId !== undefined && rows.some(tab => tab.tabId === state.tabId)
      ? 'no_longer_owned' : 'absent';
    await save(); return;
  }
  const tab = matches[0];
  if (state.tabId !== undefined && state.tabId !== tab.tabId)
    throw unknown('The reload marker moved to another tab.');
  state.tabId = tab.tabId;
  if (state.cleanup === 'closing') throw unknown('The previous cleanup close has no confirmed outcome.');
  const existing = store.owned(profile.browserId, tab.tabId, principal);
  if (existing) store.release({ browserId: profile.browserId, tabId: tab.tabId, leaseId: existing.leaseId, principal });
  const lease = store.acquire({ browserId: profile.browserId, tabId: tab.tabId, principal,
    owner: 'bezbrowser updater cleanup', ttlMs: 30000 });
  state.cleanup = 'closing'; await save();
  const closed = await bridge.command({ browserId: profile.browserId, operation: 'tabs.close', args: { tabId: tab.tabId },
    lease, principal, recordReceipt: false, timeoutMs: 10000 });
  if (closed?.closed !== true || closed.tabId !== tab.tabId) throw unknown('The owned reload tab has no close receipt.');
  const own = store.owned(profile.browserId, tab.tabId, principal);
  if (own?.leaseId === lease.leaseId) store.release({ browserId: profile.browserId, tabId: tab.tabId, leaseId: lease.leaseId, principal });
  state.cleanup = 'closed'; await save();
}
