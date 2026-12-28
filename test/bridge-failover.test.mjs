import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseBridge, recordBridgeFailure, recordBridgeSuccess, pruneRetryState,
  bridgeBackoffMs, isUsableBootstrap } from '../extension/common.js';

const A = 'wss://a.test/bridge';
const B = 'wss://b.test/bridge';
const C = 'wss://c.test/bridge';

test('chooseBridge picks the first address in order whose backoff has expired', () => {
  const cases = [
    [[A, B], {}, 1000, { url: A }],
    [[A, B], { [A]: { failures: 1, notBefore: 1500 } }, 1000, { url: B }],
    [[A, B], { [A]: { failures: 1, notBefore: 1500 } }, 1500, { url: A }],
    [[A, B], { [A]: { failures: 1, notBefore: 1500 }, [B]: { failures: 2, notBefore: 1000 } }, 1000, { url: B }],
    [[A, B, C], { [A]: { failures: 1, notBefore: 1500 }, [B]: { failures: 1, notBefore: 1800 } }, 1000, { url: C }],
    [[A, B], { [A]: { failures: 1, notBefore: 1500 }, [B]: { failures: 1, notBefore: 1800 } }, 1000, { waitMs: 500 }],
    [[A, B], { [A]: { failures: 1, notBefore: 1900 }, [B]: { failures: 1, notBefore: 1800 } }, 1700, { waitMs: 100 }],
    [[], {}, 1000, { waitMs: null }],
  ];
  for (const [urls, state, now, expected] of cases) {
    assert.deepEqual(chooseBridge(urls, state, now), expected, JSON.stringify({ urls, state, now }));
  }
});

test('bridgeBackoffMs doubles to a 30 second cap with a 0.8 to 1.2 jitter factor', () => {
  const cases = [
    [0, 0, 400], [0, 0.5, 500], [2, 0.5, 2000], [6, 0, 24000], [20, 0.5, 30000],
  ];
  for (const [failures, random, expected] of cases) {
    assert.equal(bridgeBackoffMs(failures, () => random), expected, JSON.stringify({ failures, random }));
  }
});

test('recordBridgeFailure counts failures per url and schedules notBefore without mutating its input', () => {
  const start = {};
  assert.deepEqual(recordBridgeFailure(start, A, 1000, () => 0.5), { [A]: { failures: 1, notBefore: 1500 } });
  assert.deepEqual(start, {});
  const before = { [A]: { failures: 2, notBefore: 2000 }, [B]: { failures: 1, notBefore: 1200 } };
  const snapshot = JSON.parse(JSON.stringify(before));
  assert.deepEqual(recordBridgeFailure(before, A, 3000, () => 0), {
    [A]: { failures: 3, notBefore: 4600 }, [B]: { failures: 1, notBefore: 1200 } });
  assert.deepEqual(before, snapshot);
});

test('recordBridgeSuccess forgets only the given url and does not mutate its input', () => {
  const state = { [A]: { failures: 1, notBefore: 1500 }, [B]: { failures: 2, notBefore: 2000 } };
  assert.deepEqual(recordBridgeSuccess(state, A), { [B]: { failures: 2, notBefore: 2000 } });
  assert.deepEqual(recordBridgeSuccess({}, A), {});
  assert.equal(state[A].failures, 1);
});

test('pruneRetryState keeps state only for urls that are still configured', () => {
  const state = { [A]: { failures: 1, notBefore: 1500 }, [B]: { failures: 2, notBefore: 2000 } };
  assert.deepEqual(pruneRetryState(state, [B, C]), { [B]: { failures: 2, notBefore: 2000 } });
  assert.deepEqual(pruneRetryState(state, []), {});
});

test('isUsableBootstrap accepts a managed document with serverUrl or a non-empty serverUrls array', () => {
  const cases = [
    [{ serverUrl: 'wss://a.test' }, true],
    [{ serverUrls: [A] }, true],
    [{ serverUrls: ['  ', 7] }, false],
    [{ serverUrls: [] }, false],
    [{ serverUrl: '' }, false],
    [{}, false],
    [null, false],
  ];
  for (const [document, expected] of cases) assert.equal(isUsableBootstrap(document), expected, JSON.stringify(document));
});
