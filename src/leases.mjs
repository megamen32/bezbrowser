import { openBrowserDb } from './browser-db.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { bindingState, bindDecision, claimGuard } from './tab-routes.mjs';
import { LeaseHistory } from './lease-history-store.mjs';
import { shouldRecordExpiry, tabKey } from './lease-history.mjs';
import { claimAction } from './lease-claim.mjs';
import { DEFAULT_COMMAND_RETENTION_MS, pruneCutoff } from './command-retention.mjs';

export class BrowserError extends Error {
  constructor(code, message, details = {}) {
    super(message); this.name = 'BrowserError'; this.code = code; this.details = details;
  }
}

export const fail = (code, message, details) => { throw new BrowserError(code, message, details); };
const tokenEqual = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const DEFAULT_LEASE_TTL_MS = 6 * 60 * 60 * 1000;

export class LeaseStore {
  constructor(stateDir, { now = Date.now, ttlMs = DEFAULT_LEASE_TTL_MS, history } = {}) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000) fail('INVALID_TTL', 'ttlMs must be an integer of at least 1000 milliseconds.');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.now = now;
    this.ttlMs = ttlMs;
    this.history = history ?? new LeaseHistory(stateDir);
    this.db = openBrowserDb(join(stateDir, 'browser.sqlite'));
    // Pragmas come from browser-db.mjs: no fsync on this thread; wal-checkpointer.mjs checkpoints in a worker.
    this.db.exec(`CREATE TABLE IF NOT EXISTS leases (
        browser_id TEXT NOT NULL, tab_id INTEGER NOT NULL, lease_id TEXT NOT NULL,
        fence INTEGER NOT NULL, principal TEXT NOT NULL, owner_label TEXT NOT NULL,
        expires_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL, origin TEXT,
        PRIMARY KEY(browser_id,tab_id));
      CREATE TABLE IF NOT EXISTS commands (
        id TEXT PRIMARY KEY, request_id TEXT, request_hash TEXT, principal TEXT NOT NULL,
        browser_id TEXT NOT NULL, tab_id INTEGER, operation TEXT NOT NULL,
        task_id TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, result_json TEXT, error_json TEXT, connection_epoch TEXT, file_scope_json TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS command_request ON commands(principal,request_id)
        WHERE request_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS tab_routes (browser_id TEXT NOT NULL, window_id INTEGER NOT NULL, tab_id INTEGER NOT NULL,
        epoch TEXT NOT NULL, origin TEXT NOT NULL, principal TEXT NOT NULL, route_key TEXT NOT NULL, PRIMARY KEY(browser_id,tab_id));`);
    const commandColumns = this.db.prepare('PRAGMA table_info(commands)').all();
    if (!commandColumns.some(column => column.name === 'connection_epoch'))
      this.db.exec('ALTER TABLE commands ADD COLUMN connection_epoch TEXT');
    if (!commandColumns.some(column => column.name === 'file_scope_json'))
      this.db.exec('ALTER TABLE commands ADD COLUMN file_scope_json TEXT');
    if (!this.db.prepare('PRAGMA table_info(leases)').all().some(column => column.name === 'origin'))
      this.db.exec('ALTER TABLE leases ADD COLUMN origin TEXT');
    const error = JSON.stringify({ code: 'OUTCOME_UNKNOWN', message: 'Server restarted after dispatch; inspect the browser before retrying.', details: { outcomeUnknown: true } });
    this.db.prepare("UPDATE commands SET status='unknown',updated_at=?,error_json=? WHERE status='sent'").run(now(), error);
  }

  // Journal writes never throw (LeaseHistory fails open), so they cannot break a lease operation.
  journal(event, lease, holder, origin) {
    this.history.record({ event, lease, now: this.now(), holder, origin });
  }

  journalExpiry(row) {
    const last = this.history.index.get(tabKey(row.browser_id, row.tab_id))?.last;
    if (shouldRecordExpiry(last, row, this.now())) this.journal('expire', this.publicLease(row), row.principal, row.origin);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  row(browserId, tabId) {
    return this.db.prepare('SELECT * FROM leases WHERE browser_id=? AND tab_id=?').get(browserId, tabId);
  }

  route(browserId, tabId) {
    const row = this.db.prepare('SELECT * FROM tab_routes WHERE browser_id=? AND tab_id=?').get(browserId, tabId);
    return row && { browserId: row.browser_id, windowId: row.window_id, tabId: row.tab_id, epoch: row.epoch,
      origin: row.origin, principal: row.principal, routeKey: row.route_key };
  }

  reconcileRoutes(browserId, snapshots) {
    this.transaction(() => {
      for (const row of this.db.prepare('SELECT tab_id FROM tab_routes WHERE browser_id=?').all(browserId)) {
        const snapshot = snapshots.find(item => item.tabId === row.tab_id);
        if (!snapshot || bindingState(this.route(browserId, row.tab_id), snapshot) === 'stale')
          this.db.prepare('DELETE FROM tab_routes WHERE browser_id=? AND tab_id=?').run(browserId, row.tab_id);
      }
    });
  }

  bindRoute({ snapshot, principal, routeKey, leaseId }) {
    return this.transaction(() => {
      const lease = this.row(snapshot.browserId, snapshot.tabId);
      const leaseOK = lease && tokenEqual(lease.lease_id, leaseId) && lease.principal === principal &&
        lease.expires_at > this.now() && lease.origin === snapshot.origin;
      const row = this.route(snapshot.browserId, snapshot.tabId);
      const decision = bindDecision(bindingState(row, snapshot), row, principal, routeKey, leaseOK);
      if (decision === 'deny') fail('LEASE_REQUIRED', 'A live lease at the observed origin is required.');
      if (decision === 'conflict') fail('ROUTE_CONFLICT', 'This tab already has an immutable route.');
      if (decision === 'insert') this.db.prepare('INSERT OR REPLACE INTO tab_routes VALUES (?,?,?,?,?,?,?)')
        .run(snapshot.browserId, snapshot.windowId, snapshot.tabId, snapshot.epoch, snapshot.origin, principal, routeKey);
      return { bound: true };
    });
  }

  publicLease(row, includeToken = true) {
    if (!row) return null;
    return { browserId: row.browser_id, tabId: row.tab_id, ...(includeToken ? { leaseId: row.lease_id } : {}),
      fence: row.fence, owner: row.owner_label, expiresAt: row.expires_at, ttlMs: row.ttl_ms };
  }

  acquire({ browserId, tabId, principal = 'owner', owner = '', ttlMs = this.ttlMs, leaseId, force = false, origin = null, expectedRoute, snapshot }) {
    if (!Number.isSafeInteger(tabId) || tabId < 0) fail('INVALID_TAB', 'tabId must be a nonnegative integer.');
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000) fail('INVALID_TTL', 'ttlMs must be an integer of at least 1000 milliseconds.');
    return this.transaction(() => {
      const current = this.row(browserId, tabId);
      const guard = claimGuard(expectedRoute, snapshot, expectedRoute ? this.route(browserId, tabId) : null, principal, current, this.now(), { force, leaseId });
      if (guard === 'invalid') fail('INVALID_ARGUMENT', 'Conditional claim cannot use force or leaseId.');
      if (guard === 'mismatch') fail('ROUTE_MISMATCH', 'The expected route is not present on this tab.');
      if (guard === 'busy') fail('LEASE_BUSY', 'This tab has an active lease.');
      const leaseIdMatches = Boolean(current) && tokenEqual(current.lease_id, leaseId);
      const action = claimAction({ current, now: this.now(), principal, owner, leaseIdMatches, force });
      if (action === 'deny') fail('TAB_LEASED', 'This tab has an active lease held by another owner. Use its leaseId, wait for expiry, or explicitly request force:true.',
        { ...this.publicLease(current, false), holder: current.principal });
      const renewing = action === 'renew';
      const keepsLabel = renewing || (leaseIdMatches && current.principal === principal);
      const next = {
        browser_id: browserId, tab_id: tabId,
        lease_id: renewing ? current.lease_id : randomUUID(),
        fence: renewing ? current.fence : (current?.fence ?? 0) + 1,
        principal, owner_label: owner || (keepsLabel ? current.owner_label : principal),
        expires_at: this.now() + ttlMs, ttl_ms: ttlMs, origin,
      };
      this.db.prepare(`INSERT INTO leases (browser_id,tab_id,lease_id,fence,principal,owner_label,expires_at,ttl_ms,origin) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(browser_id,tab_id) DO UPDATE SET lease_id=excluded.lease_id,
        fence=excluded.fence,principal=excluded.principal,owner_label=excluded.owner_label,
        expires_at=excluded.expires_at,ttl_ms=excluded.ttl_ms,origin=excluded.origin`).run(
        next.browser_id, next.tab_id, next.lease_id, next.fence, next.principal,
        next.owner_label, next.expires_at, next.ttl_ms, next.origin);
      if (current) this.journalExpiry(current);
      const granted = this.publicLease(next);
      this.journal('acquire', granted, principal, origin);
      return granted;
    });
  }

  check({ browserId, tabId, leaseId, principal = 'owner', renew = true }) {
    return this.transaction(() => {
      const current = this.row(browserId, tabId);
      if (!current || !tokenEqual(current.lease_id, leaseId) || current.principal !== principal)
        fail('LEASE_REQUIRED', 'Claim this exact tab and supply its leaseId.', { browserId, tabId });
      if (current.expires_at <= this.now()) fail('LEASE_EXPIRED', 'The tab lease has expired. Claim it again.', this.publicLease(current, false));
      if (renew) {
        current.expires_at = this.now() + current.ttl_ms;
        this.db.prepare('UPDATE leases SET expires_at=? WHERE browser_id=? AND tab_id=? AND fence=?')
          .run(current.expires_at, browserId, tabId, current.fence);
      }
      return this.publicLease(current);
    });
  }

  release({ browserId, tabId, leaseId, principal = 'owner' }) {
    return this.transaction(() => {
      const current = this.row(browserId, tabId);
      if (!current || !tokenEqual(current.lease_id, leaseId) || current.principal !== principal)
        fail('LEASE_REQUIRED', 'The current leaseId is required to release a tab.', { browserId, tabId });
      current.expires_at = 0; current.fence++;
      this.db.prepare('UPDATE leases SET expires_at=0,fence=? WHERE browser_id=? AND tab_id=?')
        .run(current.fence, browserId, tabId);
      this.journal('release', this.publicLease(current), principal, current.origin);
      return this.publicLease(current);
    });
  }

  revokeTab(browserId, tabId) {
    const current = this.row(browserId, tabId);
    if (!current) return null;
    const wasActive = current.expires_at > this.now();
    this.db.prepare('UPDATE leases SET expires_at=0,fence=fence+1 WHERE browser_id=? AND tab_id=?').run(browserId, tabId);
    const revoked = this.publicLease(this.row(browserId, tabId));
    if (wasActive) this.journal('revoke', revoked, current.principal, current.origin);
    return revoked;
  }

  revokeBrowser(browserId) {
    const rows = browserId ? this.db.prepare('SELECT * FROM leases WHERE browser_id=? AND expires_at>?').all(browserId, this.now())
      : this.db.prepare('SELECT * FROM leases WHERE expires_at>?').all(this.now());
    if (browserId) this.db.prepare('UPDATE leases SET expires_at=0,fence=fence+1 WHERE browser_id=? AND expires_at>0').run(browserId);
    else this.db.prepare('UPDATE leases SET expires_at=0,fence=fence+1 WHERE expires_at>0').run();
    for (const row of rows) this.journal('revoke', this.publicLease({ ...row, fence: row.fence + 1, expires_at: 0 }), row.principal, row.origin);
  }

  list(browserId) {
    const rows = browserId ? this.db.prepare('SELECT * FROM leases WHERE browser_id=?').all(browserId)
      : this.db.prepare('SELECT * FROM leases').all();
    return rows.filter(row => row.expires_at > this.now()).map(row => this.publicLease(row, false));
  }

  /** The live lease with this id, or null. */
  byLeaseId(leaseId) {
    const row = this.db.prepare('SELECT * FROM leases WHERE lease_id=? AND expires_at>?').get(leaseId, this.now());
    return row ?? null;
  }

  owned(browserId, tabId, principal) {
    const row = this.row(browserId, tabId);
    return row && row.principal === principal && row.expires_at > this.now() ? this.publicLease(row) : null;
  }

  commandStart({ id, requestId, requestHash, principal = 'owner', browserId, tabId, operation, taskId, connectionEpoch, fileScope }) {
    this.db.prepare(`INSERT INTO commands
      (id,request_id,request_hash,principal,browser_id,tab_id,operation,task_id,status,created_at,updated_at,file_scope_json,error_json,connection_epoch)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, requestId ?? null, requestHash ?? null, principal, browserId, tabId ?? null,
      operation, taskId ?? null, 'sent', this.now(), this.now(), fileScope ? JSON.stringify(fileScope) : null, null, connectionEpoch ?? null);
  }

  commandFinish(id, result, error) {
    const status = error ? (error.code === 'OUTCOME_UNKNOWN' || error.details?.outcomeUnknown ? 'unknown' : 'failed') : 'completed';
    this.db.prepare('UPDATE commands SET status=?,updated_at=?,result_json=?,error_json=? WHERE id=? AND status=\'sent\'')
      .run(status, this.now(), result === undefined ? null : JSON.stringify(result), error ? JSON.stringify({ code: error.code || 'EXECUTOR_ERROR', message: error.message, details: error.details }) : null, id);
  }

  commandVerifyNative(id, principal, result) {
    this.db.prepare(`UPDATE commands SET result_json=?, updated_at=? WHERE id=? AND principal=?
      AND operation LIKE 'extensions.native.%' AND status='completed'
      AND json_extract(result_json,'$.verification.live') IN ('pending','not_rechecked','verified')`)
      .run(JSON.stringify(result), this.now(), id, principal);
  }

  commandCheckpointNative(id, principal, result) {
    return this.transaction(() => {
      const prior = this.commandGet(id, principal);
      if (!prior.operation.startsWith('extensions.native.') || !['sent', 'unknown'].includes(prior.status))
        fail('INVALID_RECONCILIATION', 'Only an unfinished native command may record a runtime checkpoint.');
      this.db.prepare('UPDATE commands SET result_json=?,updated_at=? WHERE id=? AND principal=?')
        .run(JSON.stringify(result), this.now(), id, principal);
      return this.commandGet(id, principal);
    });
  }

  /** Reconcile only native operations from the authenticated worker's durable receipt. */
  commandReconcile(id, principal, result, error) {
    return this.transaction(() => {
      const prior = this.commandGet(id, principal);
      if (!prior.operation.startsWith('extensions.native.'))
        fail('INVALID_RECONCILIATION', 'Only a native worker receipt can reconcile this operation.');
      if (!['sent', 'unknown'].includes(prior.status)) return prior;
      const status = error ? (error.code === 'OUTCOME_UNKNOWN' || error.details?.outcomeUnknown ? 'unknown' : 'failed') : 'completed';
      this.db.prepare('UPDATE commands SET status=?,updated_at=?,result_json=?,error_json=? WHERE id=? AND principal=?')
        .run(status, this.now(), result === undefined ? null : JSON.stringify(result),
          error ? JSON.stringify({ code: error.code || 'EXECUTOR_ERROR', message: error.message, details: error.details }) : null, id, principal);
      return this.commandGet(id, principal);
    });
  }

  decodeCommand(row) {
    return row && { commandId: row.id, requestId: row.request_id, requestHash: row.request_hash, principal: row.principal,
      browserId: row.browser_id, tabId: row.tab_id, operation: row.operation, taskId: row.task_id,
      connectionEpoch: row.connection_epoch,
      ...(row.file_scope_json ? { fileScope: JSON.parse(row.file_scope_json) } : {}),
      status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
      result: row.result_json ? JSON.parse(row.result_json) : undefined,
      error: row.error_json ? JSON.parse(row.error_json) : undefined };
  }

  commandGet(commandId, principal) {
    const row = this.db.prepare('SELECT * FROM commands WHERE id=? AND principal=?').get(commandId, principal);
    if (!row) fail('COMMAND_NOT_FOUND', 'No command receipt exists for this caller.', { commandId });
    return this.decodeCommand(row);
  }

  commandFind(requestId, principal) {
    return this.decodeCommand(this.db.prepare('SELECT * FROM commands WHERE request_id=? AND principal=?').get(requestId, principal));
  }

  commandOutstandingNative() {
    return this.db.prepare("SELECT * FROM commands WHERE operation LIKE 'extensions.native.%' AND status IN ('sent','unknown') ORDER BY created_at,id").all()
      .map(row => this.decodeCommand(row));
  }

  /** Deletes up to one batch of finished receipts older than the retention window. Sent and unknown rows are never pruned. */
  pruneCommands({ now, retentionMs = DEFAULT_COMMAND_RETENTION_MS, batch = 2000 }) {
    return this.db.prepare(`DELETE FROM commands WHERE rowid IN (
        SELECT rowid FROM commands WHERE updated_at < ? AND status NOT IN ('sent','unknown')
        ORDER BY rowid LIMIT ?)`).run(pruneCutoff(now, retentionMs), batch).changes;
  }

  close() { this.db.close(); }
}
