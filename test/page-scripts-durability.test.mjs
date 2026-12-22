import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PageScriptStore } from '../src/page-scripts.mjs';

test('PageScriptStore connection never fsyncs on the main thread and leaves checkpoints to the worker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-script-durability-'));
  const store = new PageScriptStore(dir);
  try {
    assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 0);
    assert.equal(store.db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint, 0);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
