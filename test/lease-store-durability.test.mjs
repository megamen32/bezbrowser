import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LeaseStore } from '../src/leases.mjs';

test('LeaseStore uses WAL with synchronous=OFF so the main thread never fsyncs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-durability-'));
  const store = new LeaseStore(dir, { ttlMs: 60000 });
  try {
    assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LeaseStore leaves WAL checkpoints to the checkpointer worker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-durability-checkpoint-'));
  const store = new LeaseStore(dir, { ttlMs: 60000 });
  try {
    assert.equal(Object.values(store.db.prepare('PRAGMA wal_autocheckpoint').get())[0], 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
