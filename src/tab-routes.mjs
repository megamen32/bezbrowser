export const parseRouteKey = value => typeof value === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/.test(value);

const origin = url => { try { const value = new URL(url).origin; return value === 'null' ? null : value; } catch { return null; } };

// A tab created with a URL reports an empty URL until its navigation commits, so the requested
// URL names the origin its lease will be checked against.
export const createdTabOrigin = (requestedUrl, reportedUrl) => origin(reportedUrl) ?? origin(requestedUrl);

export function bindingState(row, snapshot) {
  if (!snapshot?.reliable) return 'unknown';
  return row && ['browserId', 'windowId', 'tabId', 'epoch', 'origin'].every(key => row[key] === snapshot[key]) ? 'live' : 'stale';
}

export function bindDecision(state, row, principal, key, leaseOK) {
  if (!leaseOK || state === 'unknown') return 'deny';
  if (!row || state === 'stale') return 'insert';
  return row.principal === principal && row.routeKey === key ? 'noop' : 'conflict';
}

export function projectTab(tab, activeLease, liveRow, principal, version) {
  const { tabEpoch, ...publicTab } = tab;
  return { ...publicTab, leased: Boolean(activeLease), owner: activeLease?.owner ?? null,
    ...(version === 1 && liveRow?.principal === principal ? { routeKey: liveRow.routeKey } : {}) };
}

export function claimGuard(expected, snapshot, row, principal, current, now, options) {
  if (!expected) return 'legacy';
  if (options.force || options.leaseId !== undefined || !parseRouteKey(expected.routeKey) || !Number.isSafeInteger(expected.windowId) || expected.windowId < 0) return 'invalid';
  if (bindingState(row, snapshot) !== 'live' || row.principal !== principal || row.routeKey !== expected.routeKey || snapshot.windowId !== expected.windowId) return 'mismatch';
  return current?.expires_at > now ? 'busy' : 'allow';
}
