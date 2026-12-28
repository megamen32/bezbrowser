import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { foldEntries, journalNames, leaseRef, makeEntry, parseJournal, encodeLine, queryAll, queryTab,
  rotationPlan, shouldRecordExpiry, shouldRotate } from '../src/lease-history.mjs';
import { LeaseHistory } from '../src/lease-history-store.mjs';
import { LeaseStore } from '../src/leases.mjs';

const lease = (o = {}) => ({ browserId: 'b1', tabId: 7, leaseId: 'secret-token', fence: 1, owner: 'alice', expiresAt: 100, ...o });
const entry = (event, o = {}) => makeEntry({ event, lease: lease(o), now: o.now ?? 10, holder: o.holder ?? 'alice' });

test('leaseRef hides the token and is stable', () => {
  assert.equal(leaseRef('secret-token'), leaseRef('secret-token'));
  assert.notEqual(leaseRef('secret-token'), 'secret-token');
  assert.equal(leaseRef(undefined), null);
});

test('makeEntry validates input and never stores the token', () => {
  assert.equal(makeEntry({ event: 'nope', lease: lease(), now: 1 }), null);
  assert.equal(makeEntry({ event: 'acquire', lease: { tabId: 1 }, now: 1 }), null);
  const e = entry('release');
  assert.equal(e.status, 'released');
  assert.ok(!JSON.stringify(e).includes('secret-token'));
});

test('parseJournal skips torn and foreign lines', () => {
  const text = encodeLine(entry('acquire')) + 'not json\n{"v":9}\n' + encodeLine(entry('release')) + '{"v":1,"event":"acq';
  const { entries, skipped } = parseJournal(text);
  assert.deepEqual(entries.map(e => e.event), ['acquire', 'release']);
  assert.equal(skipped, 3);
});

test('fold and queries: ever leased survives release, holders accumulate', () => {
  const index = foldEntries([entry('acquire', { now: 1 }), entry('release', { now: 2 }),
    entry('acquire', { now: 3, holder: 'bob', fence: 3 }), entry('acquire', { tabId: 8, now: 4 })]);
  const q = queryTab(index, 'b1', 7);
  assert.deepEqual([q.everLeased, q.acquisitions, q.holders, q.firstAt, q.last.holder], [true, 2, ['alice', 'bob'], 1, 'bob']);
  assert.equal(queryTab(index, 'b1', 99).everLeased, false);
  assert.deepEqual(queryAll(index, 'b1').map(r => r.tabId), [8, 7]);
  assert.equal(queryAll(index, 'other').length, 0);
});

test('shouldRotate and rotation plan', () => {
  assert.deepEqual([shouldRotate(0, 10, 5), shouldRotate(5, 1, 10), shouldRotate(10, 1, 10)], [false, false, true]);
  assert.deepEqual(journalNames(2), ['lease-history.jsonl.2', 'lease-history.jsonl.1', 'lease-history.jsonl']);
  assert.deepEqual(rotationPlan(2), { drop: 'lease-history.jsonl.2', renames: [
    { from: 'lease-history.jsonl.1', to: 'lease-history.jsonl.2' }, { from: 'lease-history.jsonl', to: 'lease-history.jsonl.1' }] });
});

test('shouldRecordExpiry only once per acquisition', () => {
  const last = { event: 'acquire', fence: 2 };
  const row = (o = {}) => ({ expires_at: 50, fence: 2, ...o });
  assert.deepEqual([shouldRecordExpiry(last, row(), 60), shouldRecordExpiry(last, row(), 40),
    shouldRecordExpiry({ event: 'expire', fence: 2 }, row(), 60), shouldRecordExpiry(last, row({ expires_at: 0 }), 60),
    shouldRecordExpiry(last, row({ fence: 3 }), 60), shouldRecordExpiry(last, null, 60)],
    [true, false, false, false, false, false]);
});

// One end-to-end path with a unique tempdir: records survive restart, rotation keeps history.
test('journal persists through restart and rotates near the size limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-history-'));
  try {
    let t = 1000; const now = () => t;
    const store = new LeaseStore(dir, { now });
    const a = store.acquire({ browserId: 'b1', tabId: 3, principal: 'alice', owner: 'alice' });
    store.release({ browserId: 'b1', tabId: 3, leaseId: a.leaseId, principal: 'alice' });
    t += 10; store.acquire({ browserId: 'b1', tabId: 4, principal: 'bob', owner: 'bob', ttlMs: 1000 });
    t += 5000; store.acquire({ browserId: 'b1', tabId: 4, principal: 'carol', owner: 'carol' });
    store.revokeBrowser('b1'); store.close();
    const events = readFileSync(join(dir, 'lease-history.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l).event);
    assert.deepEqual(events, ['acquire', 'release', 'acquire', 'expire', 'acquire', 'revoke']);
    const reopened = new LeaseHistory(dir);
    assert.deepEqual([reopened.tab('b1', 3).everLeased, reopened.tab('b1', 3).last.status, reopened.tab('b1', 4).holders],
      [true, 'released', ['bob', 'carol']]);
    assert.equal(reopened.tab('b1', 5).everLeased, false);
    const small = new LeaseHistory(dir, { maxBytes: 400, keep: 2 });
    for (let i = 0; i < 12; i++) small.record({ event: 'acquire', lease: lease({ tabId: 100 + i }), now: i, holder: 'x' });
    assert.ok(readdirSync(dir).filter(n => n.startsWith('lease-history.jsonl')).length <= 3);
    assert.equal(new LeaseHistory(dir, { maxBytes: 400, keep: 2 }).tab('b1', 111).everLeased, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
