import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LeaseStore } from '../src/leases.mjs';

const DAY = 24 * 60 * 60 * 1000;

function openStore(clock) {
  const dir = mkdtempSync(join(tmpdir(), 'prune-commands-'));
  const store = new LeaseStore(dir, { now: () => clock.t, ttlMs: 60000 });
  return { store, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function receipt(store, id, outcome, requestId = null) {
  store.commandStart({ id, requestId, principal: 'owner', browserId: 'b1', tabId: 1, operation: 'tabs.list', taskId: null });
  if (outcome === 'sent') return;
  if (outcome === 'unknown') return store.commandFinish(id, undefined, { code: 'OUTCOME_UNKNOWN', message: 'x', details: { outcomeUnknown: true } });
  if (outcome === 'failed') return store.commandFinish(id, undefined, { code: 'X', message: 'boom' });
  store.commandFinish(id, { ok: true }, undefined);
}

test('prune deletes old finished receipts and keeps sent, unknown and fresh ones', () => {
  const clock = { t: 1000 };
  const { store, close } = openStore(clock);
  try {
    receipt(store, 'old-done', 'completed');
    receipt(store, 'old-fail', 'failed');
    receipt(store, 'old-sent', 'sent');
    receipt(store, 'old-unknown', 'unknown');
    clock.t = 10 * DAY;
    receipt(store, 'fresh-done', 'completed', 'req-fresh');
    const deleted = store.pruneCommands({ now: clock.t, retentionMs: 3 * DAY, batch: 2000 });
    assert.equal(deleted, 2);
    const ids = store.db.prepare('SELECT id FROM commands ORDER BY id').all().map(row => row.id);
    assert.deepEqual(ids, ['fresh-done', 'old-sent', 'old-unknown']);
    assert.equal(store.commandFind('req-fresh', 'owner').status, 'completed');
  } finally { close(); }
});

test('prune works in bounded batches until no old finished receipt remains', () => {
  const clock = { t: 1000 };
  const { store, close } = openStore(clock);
  try {
    for (let i = 0; i < 5; i++) receipt(store, 'old-' + i, 'completed');
    clock.t = 10 * DAY;
    const passes = [0, 1, 2, 3].map(() => store.pruneCommands({ now: clock.t, retentionMs: 3 * DAY, batch: 2 }));
    assert.deepEqual(passes, [2, 2, 1, 0]);
  } finally { close(); }
});
