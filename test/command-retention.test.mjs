import test from 'node:test';
import assert from 'node:assert/strict';
import { pruneCutoff, shouldContinuePrune } from '../src/command-retention.mjs';

const DAY = 24 * 60 * 60 * 1000;

test('pruneCutoff subtracts the retention window from now', () => {
  const table = [
    [[10 * DAY, 3 * DAY], 7 * DAY],
    [[5, 5], 0],
    [[1, 10], -9],
  ];
  for (const [[now, retentionMs], expected] of table) assert.equal(pruneCutoff(now, retentionMs), expected);
});

test('shouldContinuePrune runs another batch only for a full batch within budget', () => {
  const base = { batch: 2000, passes: 1, elapsedMs: 0 };
  const table = [
    [{ deleted: 2000 }, true],
    [{ deleted: 1999 }, false],
    [{ deleted: 0 }, false],
    [{ deleted: 2000, passes: 3 }, false],
    [{ deleted: 2000, elapsedMs: 9.9 }, true],
    [{ deleted: 2000, elapsedMs: 10 }, false],
  ];
  for (const [input, expected] of table) assert.equal(shouldContinuePrune({ ...base, ...input }), expected, JSON.stringify(input));
});
