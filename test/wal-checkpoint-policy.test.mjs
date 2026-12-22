import test from 'node:test';
import assert from 'node:assert/strict';
import { checkpointMode, isFullyCheckpointed, mayRestartWorker, WAL_TRUNCATE_THRESHOLD_BYTES, MIN_RESTART_INTERVAL_MS } from '../src/wal-checkpoint-policy.mjs';

test('checkpointMode uses TRUNCATE only when the WAL is above the threshold', () => {
  const table = [
    [{ walBytes: 0 }, 'PASSIVE'],
    [{ walBytes: WAL_TRUNCATE_THRESHOLD_BYTES }, 'PASSIVE'],
    [{ walBytes: WAL_TRUNCATE_THRESHOLD_BYTES + 1 }, 'TRUNCATE'],
    [{ walBytes: 5, thresholdBytes: 5 }, 'PASSIVE'],
    [{ walBytes: 6, thresholdBytes: 5 }, 'TRUNCATE'],
  ];
  for (const [input, expected] of table) assert.equal(checkpointMode(input), expected, JSON.stringify(input));
});

test('isFullyCheckpointed requires no busy pages and every WAL frame moved', () => {
  const table = [
    [{ busy: 0, log: 10, checkpointed: 10 }, true],
    [{ busy: 0, log: -1, checkpointed: -1 }, true],
    [{ busy: 0, log: 10, checkpointed: 7 }, false],
    [{ busy: 1, log: 10, checkpointed: 10 }, false],
  ];
  for (const [input, expected] of table) assert.equal(isFullyCheckpointed(input), expected, JSON.stringify(input));
});

test('mayRestartWorker allows a restart only after the minimum interval', () => {
  const table = [
    [{ lastStartedAt: null, now: 5 }, true],
    [{ lastStartedAt: 1000, now: 1000 + MIN_RESTART_INTERVAL_MS - 1 }, false],
    [{ lastStartedAt: 1000, now: 1000 + MIN_RESTART_INTERVAL_MS }, true],
    [{ lastStartedAt: 1000, now: 1000, minIntervalMs: 0 }, true],
  ];
  for (const [input, expected] of table) assert.equal(mayRestartWorker(input), expected, JSON.stringify(input));
});
