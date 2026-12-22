// Runs in a worker thread. Owns its own SQLite connection so checkpoint fsyncs never block the main thread.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { CHECKPOINT_MODES } from './wal-checkpoint-policy.mjs';

const db = new DatabaseSync(workerData.dbPath);
db.exec('PRAGMA busy_timeout=5000; PRAGMA wal_autocheckpoint=0;');

parentPort.on('message', message => {
  if (message.type === 'close') { db.close(); parentPort.close(); return; }
  try {
    if (!CHECKPOINT_MODES.includes(message.mode)) throw new Error('Unknown checkpoint mode: ' + message.mode);
    const row = db.prepare('PRAGMA wal_checkpoint(' + message.mode + ')').get();
    parentPort.postMessage({ id: message.id, ok: true, row: { busy: row.busy, log: row.log, checkpointed: row.checkpointed } });
  } catch (error) {
    parentPort.postMessage({ id: message.id, ok: false, message: error.message });
  }
});
