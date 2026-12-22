import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LeaseStore } from '../src/leases.mjs';
import { startWalCheckpointer } from '../src/wal-checkpointer.mjs';
import { isFullyCheckpointed } from '../src/wal-checkpoint-policy.mjs';

const insertRoutes = (store, count) => {
  const insert = store.db.prepare('INSERT INTO tab_routes (browser_id,window_id,tab_id,epoch,origin,principal,route_key) VALUES (?,?,?,?,?,?,?)');
  for (let tab = 0; tab < count; tab++) insert.run('browser-1', 1, tab, 'epoch', 'https://example.test', 'owner', 'route-' + tab);
};

test('checkpointer worker moves every WAL frame written through LeaseStore and stops on close', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wal-checkpointer-'));
  const dbPath = join(dir, 'browser.sqlite');
  const store = new LeaseStore(dir, { ttlMs: 60000 });
  const errors = [];
  const checkpointer = startWalCheckpointer({ dbPath, timer: false, onError: error => errors.push(error) });
  try {
    insertRoutes(store, 500);
    assert.ok(statSync(dbPath + '-wal').size > 0, 'writes must land in the WAL first');
    const result = await checkpointer.checkpointNow();
    assert.equal(result.mode, 'PASSIVE');
    assert.equal(isFullyCheckpointed(result), true, JSON.stringify(result));
    assert.ok(result.log > 0, 'the WAL held frames to checkpoint');
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try { assert.equal(reader.prepare('SELECT count(*) AS n FROM tab_routes').get().n, 500); }
    finally { reader.close(); }
    assert.deepEqual(errors, []);
    await checkpointer.close();
    assert.equal(await checkpointer.checkpointNow(), null, 'a closed checkpointer does nothing');
  } finally {
    await checkpointer.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkpointer fails open when its database cannot be opened', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wal-checkpointer-missing-'));
  const errors = [];
  const checkpointer = startWalCheckpointer({ dbPath: join(dir, 'missing', 'browser.sqlite'), timer: false, onError: error => errors.push(error) });
  try {
    await assert.rejects(checkpointer.checkpointNow());
    assert.equal(errors.length, 1);
  } finally {
    await checkpointer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkpointNow skips a request while one is still in flight', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wal-checkpointer-busy-'));
  const dbPath = join(dir, 'browser.sqlite');
  const store = new LeaseStore(dir, { ttlMs: 60000 });
  const checkpointer = startWalCheckpointer({ dbPath, timer: false });
  try {
    insertRoutes(store, 10);
    const first = checkpointer.checkpointNow();
    assert.equal(await checkpointer.checkpointNow(), null, 'a second request while the first is pending is skipped');
    assert.equal((await first).mode, 'PASSIVE');
    assert.notEqual(await checkpointer.checkpointNow(), null, 'requests resume once the first has settled');
  } finally {
    await checkpointer.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
