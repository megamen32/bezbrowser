import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const fail = code => { throw Object.assign(new Error(code), { code }); };

// The stage's physical profile gate stays held throughout. This smaller CAS
// serializes receipt confirmation and can be recovered after its owner exits.
export async function withConfirmationLock(filename, owner, isOwnerAlive, run) {
  if (!owner?.fingerprint || !Number.isSafeInteger(owner.pid)) fail('PROFILE_OPERATION_UNKNOWN');
  try {
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.isSymbolicLink()) fail('FILE_OWNER_MISMATCH');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const db = new DatabaseSync(filename), nonce = randomUUID();
  let acquired = false;
  try {
    await fs.chmod(filename, 0o600);
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS confirmation (id INTEGER PRIMARY KEY CHECK(id=1), nonce TEXT NOT NULL, owner TEXT NOT NULL);`);
    for (let attempt = 0; attempt < 3 && !acquired; attempt++) {
      const observed = db.prepare('SELECT nonce,owner FROM confirmation WHERE id=1').get();
      if (observed && await isOwnerAlive(JSON.parse(observed.owner))) fail('PROFILE_OPERATION_IN_PROGRESS');
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = db.prepare('SELECT nonce FROM confirmation WHERE id=1').get();
        if (current?.nonce === observed?.nonce) {
          db.prepare('INSERT INTO confirmation VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET nonce=excluded.nonce,owner=excluded.owner')
            .run(nonce, JSON.stringify(owner));
          acquired = true;
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    if (!acquired) fail('PROFILE_OPERATION_IN_PROGRESS');
    return await run();
  } finally {
    if (acquired) db.prepare('DELETE FROM confirmation WHERE id=1 AND nonce=?').run(nonce);
    db.close();
  }
}
