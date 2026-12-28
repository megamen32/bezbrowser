import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAIN_THREAD_PRAGMAS, CHECKPOINTER_PRAGMAS, openBrowserDb } from '../src/browser-db.mjs';

test('main-thread pragmas disable fsync and automatic checkpoints', () => {
  assert.match(MAIN_THREAD_PRAGMAS, /synchronous=OFF/);
  assert.match(MAIN_THREAD_PRAGMAS, /wal_autocheckpoint=0/);
});

test('checkpointer pragmas keep full fsync for the worker connection', () => {
  assert.match(CHECKPOINTER_PRAGMAS, /synchronous=FULL/);
});

test('openBrowserDb applies the main-thread pragmas to its connection', () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-db-durability-'));
  const db = openBrowserDb(join(dir, 'browser.sqlite'));
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 0);
    assert.equal(db.prepare('PRAGMA wal_autocheckpoint').get().wal_autocheckpoint, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
