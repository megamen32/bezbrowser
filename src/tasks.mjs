import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export class TaskError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export function taskExecutionError(error) {
  return {
    code: Number.isInteger(error?.code) && error.code < 0 ? error.code : -32603,
    message: error instanceof Error ? error.message : String(error),
    ...(error?.data || error?.details || typeof error?.code === 'string'
      ? { data: { ...(typeof error?.code === 'string' ? { code: error.code } : {}),
          ...(error?.data ?? error?.details ?? {}) } } : {}),
  };
}

/** One durable task owner per standalone daemon. MCP sessions never own jobs. */
export class TaskStore extends EventEmitter {
  constructor({ stateDir, now = Date.now, ttlMs = DEFAULT_TTL_MS } = {}) {
    super();
    if (!stateDir) throw new TypeError('TaskStore requires stateDir');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const filename = join(stateDir, 'tasks.sqlite');
    this.db = new DatabaseSync(filename);
    chmodSync(filename, 0o600);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_tasks (
        task_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT NOT NULL DEFAULT 'queued',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ttl_ms INTEGER,
        poll_interval_ms INTEGER NOT NULL DEFAULT 500,
        status_message TEXT,
        request_json TEXT NOT NULL,
        result_json TEXT,
        error_json TEXT,
        input_requests_json TEXT,
        cancel_requested INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS mcp_tasks_owner_created ON mcp_tasks(owner, created_at, task_id);
    `);
    this.now = now;
    this.defaultTtlMs = ttlMs;
    this.active = new Map();
    this.closed = false;
    this.closing = false;
    this.recoverInterrupted();
  }

  recoverInterrupted() {
    const interrupted = this.db.prepare("SELECT * FROM mcp_tasks WHERE status NOT IN ('completed','failed','cancelled')").all();
    for (const row of interrupted) {
      const uncertain = row.phase !== 'queued';
      const error = {
        code: -32603,
        message: uncertain
          ? 'Server restarted during execution; the browser action outcome may be unknown. Inspect state before retrying.'
          : 'Server restarted before this task was dispatched.',
        data: { code: uncertain ? 'OUTCOME_UNKNOWN' : 'SERVER_RESTARTED', actionMayHaveOccurred: uncertain },
      };
      this.db.prepare('UPDATE mcp_tasks SET status=?, updated_at=?, error_json=?, status_message=? WHERE task_id=?')
        .run('failed', this.now(), JSON.stringify(error), error.message, row.task_id);
    }
  }

  create({ owner, request, ttlMs = this.defaultTtlMs }) {
    if (this.closing || this.closed) throw new TaskError(-32603, 'Server is shutting down');
    if (!owner || typeof owner !== 'string') throw new TypeError('Task owner is required');
    if (ttlMs !== null && (!Number.isSafeInteger(ttlMs) || ttlMs < 0)) throw new TaskError(-32602, 'Invalid task TTL');
    // The receiver may adjust retention. A nonzero floor makes immediate polling useful.
    const retention = ttlMs === null ? null : Math.max(1000, Math.min(ttlMs, 30 * DEFAULT_TTL_MS));
    const taskId = randomUUID();
    const now = this.now();
    this.db.prepare(`INSERT INTO mcp_tasks
      (task_id,owner,status,phase,created_at,updated_at,ttl_ms,request_json)
      VALUES (?,?,'working','queued',?,?,?,?)`).run(taskId, owner, now, now, retention, JSON.stringify(request));
    const task = this.get(taskId, owner);
    this.emit('task', { owner, task });
    return task;
  }

  row(taskId, owner) {
    if (this.closed) throw new TaskError(-32603, 'Task store is closed');
    const row = this.db.prepare('SELECT * FROM mcp_tasks WHERE task_id=? AND owner=?').get(taskId, owner);
    if (!row || (row.ttl_ms !== null && this.now() >= row.created_at + row.ttl_ms)) {
      // Unknown and foreign IDs have the same error surface.
      throw new TaskError(-32602, 'Task not found');
    }
    return row;
  }

  get(taskId, owner) { return this.toTask(this.row(taskId, owner)); }

  toTask(row) {
    const task = {
      taskId: row.task_id,
      status: row.status,
      createdAt: new Date(row.created_at).toISOString(),
      lastUpdatedAt: new Date(row.updated_at).toISOString(),
      ttlMs: row.ttl_ms,
      pollIntervalMs: row.poll_interval_ms,
    };
    if (row.status_message) task.statusMessage = row.status_message;
    if (row.status === 'completed') task.result = JSON.parse(row.result_json);
    if (row.status === 'failed') task.error = JSON.parse(row.error_json);
    if (row.status === 'input_required') task.inputRequests = JSON.parse(row.input_requests_json ?? '{}');
    return task;
  }

  list(owner, { cursor, limit = 100 } = {}) {
    let after = '';
    if (cursor !== undefined) {
      try { after = Buffer.from(cursor, 'base64url').toString('utf8'); } catch { throw new TaskError(-32602, 'Invalid cursor'); }
      if (!/^[0-9a-f-]{36}$/i.test(after)) throw new TaskError(-32602, 'Invalid cursor');
    }
    const rows = this.db.prepare(`SELECT * FROM mcp_tasks
      WHERE owner=? AND task_id>? AND (ttl_ms IS NULL OR created_at+ttl_ms>?)
      ORDER BY task_id LIMIT ?`).all(owner, after, this.now(), limit + 1);
    return {
      tasks: rows.slice(0, limit).map(row => this.toTask(row)),
      ...(rows.length > limit ? { nextCursor: Buffer.from(rows[limit - 1].task_id).toString('base64url') } : {}),
    };
  }

  transition(taskId, owner, status, { result, error, message } = {}) {
    if (this.closed) return;
    const row = this.row(taskId, owner);
    if (TERMINAL.has(row.status)) return this.toTask(row);
    const changed = this.db.prepare(`UPDATE mcp_tasks SET status=?, updated_at=?, result_json=?, error_json=?, status_message=?
      WHERE task_id=? AND owner=? AND status NOT IN ('completed','failed','cancelled')`)
      .run(status, this.now(), result === undefined ? null : JSON.stringify(result),
        error === undefined ? null : JSON.stringify(error), message ?? null, taskId, owner);
    const task = this.get(taskId, owner);
    if (changed.changes) this.emit('task', { owner, task });
    return task;
  }

  /** Schedule work after durable creation. The incoming HTTP signal is deliberately not inherited. */
  run(taskId, owner, execute) {
    if (this.active.has(taskId)) return this.active.get(taskId).promise;
    const row = this.row(taskId, owner);
    if (TERMINAL.has(row.status)) return Promise.resolve(this.toTask(row));
    const controller = new AbortController();
    const entry = { controller, promise: undefined };
    const promise = new Promise(resolve => setImmediate(resolve)).then(async () => {
      if (this.closed) return;
      const before = this.row(taskId, owner);
      if (TERMINAL.has(before.status)) return this.toTask(before);
      this.db.prepare("UPDATE mcp_tasks SET phase='dispatched', updated_at=? WHERE task_id=? AND owner=?").run(this.now(), taskId, owner);
      try {
        const result = await execute({ signal: controller.signal, taskId, requestId: taskId });
        return this.transition(taskId, owner, 'completed', { result });
      } catch (error) {
        if (this.closed) return;
        const knownNotExecuted = error?.details?.actionMayHaveOccurred === false || error?.data?.actionMayHaveOccurred === false
          || error?.details?.dispatched === false || error?.data?.dispatched === false;
        if (controller.signal.aborted && knownNotExecuted && ['ABORTED', 'CANCELLED', 'CANCELED'].includes(error?.code)) {
          return this.transition(taskId, owner, 'cancelled', { message: 'Cancelled before the browser action executed.' });
        }
        return this.transition(taskId, owner, 'failed', { error: taskExecutionError(error) });
      }
    }).finally(() => this.active.delete(taskId));
    entry.promise = promise;
    this.active.set(taskId, entry);
    // A scheduler error must not become an unhandled rejection.
    void promise.catch(error => this.emit('schedulerError', error));
    return promise;
  }

  cancel(taskId, owner) {
    const row = this.row(taskId, owner);
    if (TERMINAL.has(row.status)) return this.toTask(row);
    this.db.prepare('UPDATE mcp_tasks SET cancel_requested=1, updated_at=? WHERE task_id=? AND owner=?')
      .run(this.now(), taskId, owner);
    if (row.phase === 'queued') return this.transition(taskId, owner, 'cancelled', { message: 'Cancelled before dispatch.' });
    this.active.get(taskId)?.controller.abort(new Error('Task cancellation requested'));
    // Cooperative intent is acknowledged; no claim that an in-flight mutation stopped.
    return this.get(taskId, owner);
  }

  update(taskId, owner, inputResponses) {
    const row = this.row(taskId, owner);
    if (!inputResponses || typeof inputResponses !== 'object' || Array.isArray(inputResponses)) {
      throw new TaskError(-32602, 'inputResponses must be an object');
    }
    // Current browser operations do not issue inputRequests. Unknown/already
    // satisfied keys are ignored, as the Tasks extension permits.
    return this.toTask(row);
  }

  wait(taskId, owner, { signal } = {}) {
    const first = this.get(taskId, owner);
    if (TERMINAL.has(first.status)) return Promise.resolve(first);
    return new Promise((resolve, reject) => {
      const cleanup = () => { this.off('task', onTask); signal?.removeEventListener('abort', onAbort); };
      const onTask = event => {
        if (event.owner === owner && event.task.taskId === taskId && TERMINAL.has(event.task.status)) {
          cleanup(); resolve(event.task);
        }
      };
      const onAbort = () => { cleanup(); reject(signal.reason ?? new Error('Request aborted')); };
      this.on('task', onTask);
      if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
      // Registration and the second read close the read/subscribe race.
      try {
        const current = this.get(taskId, owner);
        if (TERMINAL.has(current.status)) { cleanup(); resolve(current); }
      } catch (error) { cleanup(); reject(error); }
    });
  }

  prune() {
    const expired = this.db.prepare('SELECT task_id FROM mcp_tasks WHERE ttl_ms IS NOT NULL AND created_at+ttl_ms<=?').all(this.now());
    let deleted = 0;
    for (const row of expired) {
      if (!this.active.has(row.task_id)) deleted += this.db.prepare('DELETE FROM mcp_tasks WHERE task_id=?').run(row.task_id).changes;
    }
    return deleted;
  }

  async close() {
    if (this.closed || this.closing) return;
    this.closing = true;
    for (const entry of this.active.values()) entry.controller.abort(new Error('Server shutting down'));
    let timer;
    await Promise.race([
      Promise.allSettled([...this.active.values()].map(entry => entry.promise)),
      new Promise(resolve => { timer = setTimeout(resolve, 1000); }),
    ]);
    clearTimeout(timer);
    this.closed = true;
    this.removeAllListeners();
    this.db.close();
  }
}

export const isTerminalTask = task => TERMINAL.has(task.status);
