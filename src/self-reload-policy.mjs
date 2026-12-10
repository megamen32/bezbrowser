import { BrowserError } from './leases.mjs';

const unknown = reason => new BrowserError('OUTCOME_UNKNOWN', reason,
  { outcomeUnknown: true, actionMayHaveOccurred: true });

export function reloadStartAction(state) {
  return state ? ['opening', 'created'].includes(state.phase) ? 'recover' : 'return' : 'create';
}

export function reloadStartPlan({ state, bootId, epoch, extensionId, marker }) {
  const action = reloadStartAction(state);
  if (action === 'return') return { action, state };
  if (!bootId) throw unknown('The current extension worker has no boot identity.');
  if (action === 'recover') return { action, state };
  return { action: 'create', state: { phase: 'opening', marker,
    url: `chrome-extension://${extensionId}/options.html#bezbrowser-update-${marker}`,
    previousBootId: bootId, previousEpoch: epoch } };
}

export function requireReloadConnection(same, reason) {
  if (!same) throw unknown(reason);
}

export function reloadTabState({ state, created, rows }) {
  if (created !== undefined) {
    if (!Number.isSafeInteger(created?.tabId)) throw unknown('The self reload tab has no creation receipt.');
    return { ...state, tabId: created.tabId, phase: 'created' };
  }
  const matches = Array.isArray(rows) ? rows.filter(tab => tab.url === state.url) : [];
  if (matches.length !== 1 || state.tabId !== undefined && matches[0].tabId !== state.tabId)
    throw unknown('The pre-dispatch reload tab cannot be recovered by its exact marker.');
  return { ...state, tabId: matches[0].tabId, phase: 'created' };
}

export function reloadReadinessPlan({ response, failed, sameConnection, now, deadline }) {
  if (failed && !sameConnection) throw unknown('The worker changed while the reload page was loading.');
  const ready = !failed && response?.result?.value === true;
  return { ready, retry: !ready && now < deadline, waitMs: ready ? 0 : Math.max(0, Math.min(100, deadline - now)) };
}

export function reloadDispatchPhase(error) {
  if (!error) return 'dispatched';
  if (!error?.details?.outcomeUnknown && error.code !== 'OUTCOME_UNKNOWN') throw error;
  return 'dispatch_unknown';
}

export function reloadFailureCode(error) {
  return /^[A-Z0-9_]{1,80}$/.test(error?.code ?? '') ? error.code : 'SELF_RELOAD_FAILED';
}

export function reloadCleanupPlan({ state, rows, sameConnection, inspect = false }) {
  if (!state || ['closed', 'absent', 'no_longer_owned'].includes(state.cleanup)) return { action: 'return' };
  if (!inspect) return { action: 'inspect' };
  if (!sameConnection || !Array.isArray(rows)) throw unknown('The extension connection changed during reload-tab cleanup.');
  const matches = rows.filter(tab => tab.url === state.url);
  if (matches.length > 1) throw unknown('More than one tab matches the owned reload marker.');
  if (!matches.length) return { action: 'save', cleanup: state.tabId !== undefined && rows.some(tab => tab.tabId === state.tabId)
    ? 'no_longer_owned' : 'absent' };
  const tabId = matches[0].tabId;
  if (state.tabId !== undefined && state.tabId !== tabId) throw unknown('The reload marker moved to another tab.');
  if (state.cleanup === 'closing') throw unknown('The previous cleanup close has no confirmed outcome.');
  return { action: 'close', tabId };
}

export function requireReloadCloseReceipt(closed, tabId) {
  if (closed?.closed !== true || closed.tabId !== tabId) throw unknown('The owned reload tab has no close receipt.');
}
