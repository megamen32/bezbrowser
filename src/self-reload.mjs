import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserError } from './leases.mjs';
import { reloadStartAction, reloadStartPlan, requireReloadConnection, reloadTabState, reloadReadinessPlan,
  reloadDispatchPhase, reloadFailureCode, reloadCleanupPlan, requireReloadCloseReceipt } from './self-reload-policy.mjs';

const unknown = reason => new BrowserError('OUTCOME_UNKNOWN', reason,
  { outcomeUnknown: true, actionMayHaveOccurred: true });

// Called only inside the existing native profile gate. The caller persists
// every checkpoint to its durable native command before the next mutation.
export async function reloadOwnExtension({ bridge, store, profile, extensionId, principal, result, save, readinessTimeoutMs = 5000 }) {
  const action = reloadStartAction(result.runtimeReload);
  if (action === 'return') return result.runtimeReload;
  const connection = bridge.resolve(profile.browserId);
  const plan = reloadStartPlan({ state: result.runtimeReload, bootId: connection.bootId,
    epoch: connection.epoch, extensionId, marker: action === 'create' ? randomUUID() : undefined });
  const state = plan.state;
  const fresh = plan.action === 'create';
  if (fresh) {
    result.runtimeReload = state;
    await save();
  }
  const same = () => bridge.resolve(profile.browserId) === connection;
  const command = (operation, args, lease) => {
    requireReloadConnection(same(), 'The worker changed before the scheduled self reload.');
    return bridge.command({ browserId: profile.browserId, operation, args, lease,
      principal, recordReceipt: false, timeoutMs: 10000 });
  };
  try {
    if (fresh) {
      const tab = await command('tabs.create', { url: state.url, active: false });
      Object.assign(state, reloadTabState({ state, created: tab ?? null })); await save();
    } else {
      const rows = await command('tabs.list', {});
      Object.assign(state, reloadTabState({ state, rows })); await save();
    }
    const existing = store.owned(profile.browserId, state.tabId, principal);
    const lease = store.acquire({ browserId: profile.browserId, tabId: state.tabId, principal,
      ...(existing ? { leaseId: existing.leaseId } : {}), owner: 'bezbrowser updater', ttlMs: 60000 });
    const check = `typeof chrome !== 'undefined' && chrome.runtime?.id === ${JSON.stringify(extensionId)} && location.href === ${JSON.stringify(state.url)}`;
    const deadline = Date.now() + readinessTimeoutMs;
    let readiness;
    do {
      let response, failed = false;
      try {
        response = await command('evaluate', { tabId: state.tabId,
          expression: `Boolean(${check})`, awaitPromise: false }, lease);
      } catch { failed = true; }
      const sameConnection = failed ? same() : undefined;
      readiness = reloadReadinessPlan({ response, failed, sameConnection, now: Date.now(), deadline });
      if (readiness.retry) await delay(readiness.waitMs);
      readiness = reloadReadinessPlan({ response, failed, sameConnection, now: Date.now(), deadline });
    } while (readiness.retry);
    if (!readiness.ready) throw unknown('The owned self reload page is not ready; the original update can resume this tab.');
    state.phase = 'dispatching'; await save();
    // The durable phase is written before dispatch. A lost response is never
    // permission to issue this command again, including after daemon restart.
    try {
      await command('evaluate', { tabId: state.tabId,
        expression: `(()=>{if(!(${check}))throw Error('UPDATE_TARGET_CHANGED');chrome.runtime.reload();return true})()`,
        awaitPromise: false }, lease);
      state.phase = reloadDispatchPhase(); await save();
    } catch (error) {
      state.phase = reloadDispatchPhase(error); await save();
    }
    return state;
  } catch (error) {
    state.error = reloadFailureCode(error);
    await save();
    throw unknown('The self reload attempt requires read-only reconciliation.');
  }
}

export async function cleanupReloadTab({ bridge, store, profile, principal, result, save }) {
  const state = result.runtimeReload;
  if (reloadCleanupPlan({ state }).action === 'return') return;
  const connection = bridge.resolve(profile.browserId);
  const rows = await bridge.command({ browserId: profile.browserId, operation: 'tabs.list', args: {},
    principal: 'native-verifier', recordReceipt: false, timeoutMs: 10000 });
  // An unknown create may have lost the numeric tab ID. The random URL is a
  // second exact binding, never an active-tab or first-tab fallback.
  const plan = reloadCleanupPlan({ state, rows, inspect: true, sameConnection: bridge.resolve(profile.browserId) === connection });
  if (plan.action === 'save') {
    state.cleanup = plan.cleanup;
    await save(); return;
  }
  const tab = { tabId: plan.tabId };
  state.tabId = tab.tabId;
  const existing = store.owned(profile.browserId, tab.tabId, principal);
  if (existing) store.release({ browserId: profile.browserId, tabId: tab.tabId, leaseId: existing.leaseId, principal });
  const lease = store.acquire({ browserId: profile.browserId, tabId: tab.tabId, principal,
    owner: 'bezbrowser updater cleanup', ttlMs: 30000 });
  state.cleanup = 'closing'; await save();
  const closed = await bridge.command({ browserId: profile.browserId, operation: 'tabs.close', args: { tabId: tab.tabId },
    lease, principal, recordReceipt: false, timeoutMs: 10000 });
  requireReloadCloseReceipt(closed, tab.tabId);
  const own = store.owned(profile.browserId, tab.tabId, principal);
  if (own?.leaseId === lease.leaseId) store.release({ browserId: profile.browserId, tabId: tab.tabId, leaseId: lease.leaseId, principal });
  state.cleanup = 'closed'; await save();
}
