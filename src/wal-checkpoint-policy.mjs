// Pure decisions for the WAL checkpointer. No I/O, no clocks: inputs come in as arguments.
export const CHECKPOINT_MODES = ['PASSIVE', 'TRUNCATE'];
export const WAL_TRUNCATE_THRESHOLD_BYTES = 64 * 1024 * 1024;
export const CHECKPOINT_INTERVAL_MS = 30000;
export const MIN_RESTART_INTERVAL_MS = 60000;

export function checkpointMode({ walBytes, thresholdBytes = WAL_TRUNCATE_THRESHOLD_BYTES }) {
  return walBytes > thresholdBytes ? 'TRUNCATE' : 'PASSIVE';
}

export function isFullyCheckpointed({ busy, log, checkpointed }) {
  return busy === 0 && log === checkpointed;
}

export function mayRestartWorker({ lastStartedAt, now, minIntervalMs = MIN_RESTART_INTERVAL_MS }) {
  return lastStartedAt === null || now - lastStartedAt >= minIntervalMs;
}
