import test from 'node:test';
import assert from 'node:assert/strict';
import { checkpointMode, isFullyCheckpointed, mayRestartWorker, MIN_RESTART_INTERVAL_MS } from '../src/wal-checkpoint-policy.mjs';

test('checkpointMode is always PASSIVE, even when the WAL is far above 64 MB', () => {
  const table = [
    [{ walBytes: 0 }, 'PASSIVE'],
    [{ walBytes: 64 * 1024 * 1024 }, 'PASSIVE'],
    [{ walBytes: 64 * 1024 * 1024 + 1 }, 'PASSIVE'],
    [{ walBytes: 1024 * 1024 * 1024 }, 'PASSIVE'],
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
