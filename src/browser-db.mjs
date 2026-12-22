import { DatabaseSync } from 'node:sqlite';

// Pragmas for browser.sqlite. Main-thread connections never fsync: they only append to the WAL.
// Only the checkpointer worker (its own thread) checkpoints with synchronous=FULL, which fsyncs the WAL and the database.
// Trade-off: on power loss, writes after the last checkpoint (at most ~30 s) may be lost.
// A process crash loses nothing, because the OS page cache survives it.
export const MAIN_THREAD_PRAGMAS = 'PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=5000;';
export const CHECKPOINTER_PRAGMAS = 'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=5000;';

export function openBrowserDb(path) {
  const db = new DatabaseSync(path);
  db.exec(MAIN_THREAD_PRAGMAS);
  return db;
}
