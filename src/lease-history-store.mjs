// Thin effect adapter for the lease history journal: append, rotate, reload.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_KEEP_ROTATED, DEFAULT_MAX_BYTES, HISTORY_FILE, encodeLine, foldEntries, foldEntry,
  journalNames, makeEntry, parseJournal, queryAll, queryTab, rotationPlan, shouldRotate } from './lease-history.mjs';

export class LeaseHistory {
  constructor(stateDir, { maxBytes = DEFAULT_MAX_BYTES, keep = DEFAULT_KEEP_ROTATED, warn = () => {} } = {}) {
    this.dir = stateDir; this.maxBytes = maxBytes; this.keep = keep; this.warn = warn;
    this.index = new Map(); this.skipped = 0;
    try { this.reload(); } catch (error) { this.warn(`lease history unreadable: ${error.message}`); }
  }

  reload() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    let index = new Map();
    for (const name of journalNames(this.keep)) {
      const file = join(this.dir, name);
      if (!existsSync(file)) continue;
      const { entries, skipped } = parseJournal(readFileSync(file, 'utf8'));
      this.skipped += skipped; index = foldEntries(entries, index);
    }
    this.index = index;
  }

  // Never throws: a journal failure must not block a lease operation (fail open).
  record(input) {
    try {
      const entry = makeEntry(input); if (!entry) return;
      const line = encodeLine(entry); const file = join(this.dir, HISTORY_FILE);
      const size = existsSync(file) ? statSync(file).size : 0;
      if (shouldRotate(size, Buffer.byteLength(line), this.maxBytes)) this.rotate();
      appendFileSync(file, line, { mode: 0o600 });
      this.index = foldEntry(this.index, entry);
    } catch (error) { this.warn(`lease history write failed: ${error.message}`); }
  }

  rotate() {
    const plan = rotationPlan(this.keep);
    rmSync(join(this.dir, plan.drop), { force: true });
    for (const { from, to } of plan.renames) if (existsSync(join(this.dir, from))) renameSync(join(this.dir, from), join(this.dir, to));
  }

  tab(browserId, tabId) { return queryTab(this.index, browserId, tabId); }
  list(browserId) { return queryAll(this.index, browserId); }
}
