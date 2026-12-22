// Pure decisions for the WAL checkpointer. No I/O, no clocks: inputs come in as arguments.
// Always PASSIVE: TRUNCATE waits for readers and holds the write lock, so main-thread writes
// would block on busy_timeout. PASSIVE never blocks writers, whatever the WAL size.
export const CHECKPOINT_MODES = ['PASSIVE'];
export const CHECKPOINT_INTERVAL_MS = 30000;
export const MIN_RESTART_INTERVAL_MS = 60000;

export function checkpointMode({ walBytes }) {
  return 'PASSIVE';
}

export function isFullyCheckpointed({ busy, log, checkpointed }) {
  return busy === 0 && log === checkpointed;
}

export function mayRestartWorker({ lastStartedAt, now, minIntervalMs = MIN_RESTART_INTERVAL_MS }) {
  return lastStartedAt === null || now - lastStartedAt >= minIntervalMs;
}
