import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeLease } from '../extension/lease-judge.js';

test('lease judge allows separate tabs and rejects a foreign holder with purpose', () => {
  const base = { tabId: 7, expiresAt: 200, owner: 'agent-a', purpose: 'checkout', serverUrl: 'a' };
  const cases = [
    [{ leases: [], candidate: { ...base, serverUrl: 'b' }, now: 100 }, { allowed: true }],
    [{ leases: [base], candidate: { ...base, tabId: 8, serverUrl: 'b' }, now: 100 }, { allowed: true }],
    [{ leases: [base], candidate: { tabId: 7, expiresAt: 300, owner: 'agent-b', serverUrl: 'b' }, now: 100 },
      { allowed: false, holder: { owner: 'agent-a', purpose: 'checkout' } }],
    [{ leases: [{ ...base, expiresAt: 100 }], candidate: { tabId: 7, owner: 'agent-b', serverUrl: 'b', expiresAt: 300 }, now: 100 }, { allowed: true }],
  ];
  for (const [input, expected] of cases) assert.deepEqual(judgeLease(input), expected);
});
