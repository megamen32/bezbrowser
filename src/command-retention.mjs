// Pure retention policy for command receipts. No I/O, no clock reads.
export const DEFAULT_COMMAND_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
export const PRUNE_BATCH = 2000;
export const PRUNE_MAX_PASSES = 3;
export const PRUNE_BUDGET_MS = 10;

export const pruneCutoff = (now, retentionMs) => now - retentionMs;

// Another pass only when the last one was full (more old rows may remain),
// the per-tick pass cap is not reached, and the time budget is not spent.
export const shouldContinuePrune = ({ deleted, batch, passes, elapsedMs }) =>
  deleted === batch && passes < PRUNE_MAX_PASSES && elapsedMs < PRUNE_BUDGET_MS;
