// Durable tab-lease history. Pure core: entry construction, JSONL encode/decode,
// index fold, rotation planning and queries. No I/O, clocks or environment here;
// the thin adapter is lease-history-store.mjs.
import { createHash } from 'node:crypto';

export const HISTORY_VERSION = 1;
export const HISTORY_FILE = 'lease-history.jsonl';
export const DEFAULT_MAX_BYTES = 1024 * 1024;
export const DEFAULT_KEEP_ROTATED = 4;
export const HISTORY_EVENTS = ['acquire', 'release', 'revoke', 'expire'];

export const tabKey = (browserId, tabId) => `${browserId}\u0000${tabId}`;

// The lease token is a secret, so the journal keeps only a short digest of it.
export const leaseRef = leaseId => typeof leaseId === 'string' && leaseId
  ? createHash('sha256').update(leaseId).digest('hex').slice(0, 16) : null;

const STATUS_BY_EVENT = { acquire: 'active', release: 'released', revoke: 'revoked', expire: 'expired' };

export function makeEntry({ event, lease, now, holder, origin = null }) {
  if (!HISTORY_EVENTS.includes(event)) return null;
  if (!lease || typeof lease.browserId !== 'string' || !Number.isSafeInteger(lease.tabId)) return null;
  return { v: HISTORY_VERSION, at: now, event, status: STATUS_BY_EVENT[event],
    browserId: lease.browserId, tabId: lease.tabId, lease: leaseRef(lease.leaseId),
    fence: lease.fence ?? null, holder: holder ?? lease.owner ?? null, owner: lease.owner ?? null,
    origin, expiresAt: lease.expiresAt ?? null };
}

export const encodeLine = entry => `${JSON.stringify(entry)}\n`;

const validEntry = value => value && typeof value === 'object' && value.v === HISTORY_VERSION
  && HISTORY_EVENTS.includes(value.event) && typeof value.browserId === 'string'
  && Number.isSafeInteger(value.tabId) && Number.isFinite(value.at);

// Fail open: a torn or foreign line is skipped, never fatal.
export function parseJournal(text) {
  const entries = []; let skipped = 0;
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    try { const value = JSON.parse(line); if (validEntry(value)) entries.push(value); else skipped++; }
    catch { skipped++; }
  }
  return { entries, skipped };
}

// Index: per tab, the last entry plus a compact summary. Pure fold over entries.
export function foldEntry(index, entry) {
  const key = tabKey(entry.browserId, entry.tabId);
  const prior = index.get(key);
  const holders = prior ? prior.holders : [];
  const holder = entry.holder ?? null;
  const nextHolders = entry.event === 'acquire' && holder !== null && !holders.includes(holder)
    ? [...holders, holder].slice(-20) : holders;
  const next = new Map(index);
  next.set(key, { browserId: entry.browserId, tabId: entry.tabId, last: entry, holders: nextHolders,
    firstAt: prior?.firstAt ?? entry.at, acquisitions: (prior?.acquisitions ?? 0) + (entry.event === 'acquire' ? 1 : 0) });
  return next;
}

export const foldEntries = (entries, index = new Map()) => entries.reduce(foldEntry, index);

export const shouldRotate = (currentBytes, nextBytes, maxBytes = DEFAULT_MAX_BYTES) =>
  currentBytes > 0 && currentBytes + nextBytes > maxBytes;

// Names oldest → newest so a restart replays them in order. n = 0 is the live file.
export const journalNames = (keep = DEFAULT_KEEP_ROTATED) =>
  [...Array.from({ length: keep }, (_, i) => keep - i), 0].map(n => n === 0 ? HISTORY_FILE : `${HISTORY_FILE}.${n}`);

// Renames to run (in order) to rotate; the oldest slot is dropped by the adapter first.
export const rotationPlan = (keep = DEFAULT_KEEP_ROTATED) => ({
  drop: `${HISTORY_FILE}.${keep}`,
  renames: Array.from({ length: keep }, (_, i) => keep - 1 - i)
    .map(n => ({ from: n === 0 ? HISTORY_FILE : `${HISTORY_FILE}.${n}`, to: `${HISTORY_FILE}.${n + 1}` })),
});

const summarize = row => ({ browserId: row.browserId, tabId: row.tabId, everLeased: true,
  acquisitions: row.acquisitions, holders: row.holders, firstAt: row.firstAt, last: row.last });

export function queryTab(index, browserId, tabId) {
  const row = index.get(tabKey(browserId, tabId));
  return row ? summarize(row) : { browserId, tabId, everLeased: false, acquisitions: 0, holders: [], firstAt: null, last: null };
}

export function queryAll(index, browserId) {
  return [...index.values()].filter(row => !browserId || row.browserId === browserId)
    .map(summarize).sort((a, b) => b.last.at - a.last.at);
}

// A lease that simply ran out leaves no event of its own; note it once when it is observed.
export const shouldRecordExpiry = (last, row, now) =>
  Boolean(row) && row.expires_at > 0 && row.expires_at <= now && last?.event === 'acquire' && last.fence === row.fence;
