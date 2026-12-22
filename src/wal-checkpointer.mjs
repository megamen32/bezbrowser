// Main-thread adapter: picks the mode with the pure policy, asks the worker to checkpoint, fails open.
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkpointMode, mayRestartWorker, CHECKPOINT_INTERVAL_MS } from './wal-checkpoint-policy.mjs';

const WORKER_FILE = fileURLToPath(new URL('./wal-checkpoint-worker.mjs', import.meta.url));

export function startWalCheckpointer({ dbPath, intervalMs = CHECKPOINT_INTERVAL_MS, timer = true, now = Date.now, onError = () => {} }) {
  let worker = null, lastStartedAt = null, closed = false, seq = 0;
  const pending = new Map();
  const settleAll = error => {
    for (const [id, request] of pending) { pending.delete(id); request.reject(error); }
  };
  const walBytes = () => statSync(dbPath + '-wal', { throwIfNoEntry: false })?.size ?? 0;

  const ensureWorker = () => {
    if (worker) return worker;
    if (!mayRestartWorker({ lastStartedAt, now: now() })) return null;
    lastStartedAt = now();
    const started = new Worker(WORKER_FILE, { workerData: { dbPath } });
    started.on('message', reply => {
      const request = pending.get(reply.id);
      if (!request) return;
      pending.delete(reply.id);
      if (reply.ok) request.resolve(reply.row);
      else request.reject(new Error(reply.message));
    });
    const drop = error => {
      if (worker === started) worker = null;
      settleAll(error ?? new Error('WAL checkpoint worker exited'));
    };
    started.on('error', error => { onError(error); drop(error); });
    started.on('exit', () => drop());
    worker = started;
    return started;
  };

  const checkpointNow = async () => {
    // A request still in flight (e.g. a stalled fsync) blocks new ones so they cannot pile up.
    if (closed || pending.size > 0) return null;
    const started = ensureWorker();
    if (!started) return null;
    const mode = checkpointMode({ walBytes: walBytes() });
    const id = ++seq;
    const row = await new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      started.postMessage({ id, mode });
    });
    return { ...row, mode };
  };

  const handle = timer ? setInterval(() => { checkpointNow().catch(onError); }, intervalMs) : null;
  handle?.unref();

  return {
    checkpointNow,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(handle);
      const started = worker;
      worker = null;
      if (started) {
        const exited = once(started, 'exit').catch(() => {});
        started.postMessage({ type: 'close' });
        await exited;
      }
      settleAll(new Error('WAL checkpointer closed'));
    },
  };
}
