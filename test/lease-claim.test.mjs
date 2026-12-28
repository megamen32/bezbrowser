import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimAction, implicitLeaseNote, isImplicit, sameCredential } from '../src/lease-claim.mjs';
import { LeaseStore } from '../src/leases.mjs';

const holder = { principal: 'owner/client:a', owner_label: 'herder', expires_at: 1000 };

test('claimAction decides issue, renew or deny from the current lease, the caller and force (pure table)', () => {
  const cases = [
    ['no lease', { current: null, principal: 'owner/client:a', owner: 'herder' }, 'issue'],
    ['expired lease, same holder', { current: { ...holder, expires_at: 100 }, principal: 'owner/client:a', owner: 'herder', now: 100 }, 'issue'],
    ['expired lease, other principal', { current: { ...holder, expires_at: 50 }, principal: 'owner/client:b', owner: 'x', now: 100 }, 'issue'],
    ['active, presents its leaseId', { current: holder, principal: 'owner/client:a', leaseIdMatches: true, now: 500 }, 'renew'],
    ['active, presents a leaseId of another principal', { current: holder, principal: 'owner/client:b', leaseIdMatches: true, now: 500 }, 'deny'],
    ['active, same principal and same owner label', { current: holder, principal: 'owner/client:a', owner: 'herder', now: 500 }, 'renew'],
    ['active, same principal and same owner label with force is an explicit transfer', { current: holder, principal: 'owner/client:a', owner: 'herder', force: true, now: 500 }, 'issue'],
    ['active, same principal, other owner label', { current: holder, principal: 'owner/client:a', owner: 'rc2-inspect', now: 500 }, 'deny'],
    ['active, same principal, no owner label, lease labelled herder', { current: holder, principal: 'owner/client:a', now: 500 }, 'renew'],
    ['active, same principal, no owner label, lease labelled by principal', { current: { ...holder, owner_label: 'owner/client:a' }, principal: 'owner/client:a', now: 500 }, 'renew'],
    ['active, other principal, no owner label', { current: holder, principal: 'owner/client:b', now: 500 }, 'deny'],
    ['active, other principal, same owner label', { current: holder, principal: 'owner/client:b', owner: 'herder', now: 500 }, 'deny'],
    ['active, other principal, force', { current: holder, principal: 'owner/client:b', owner: 'herder', force: true, now: 500 }, 'issue'],
    ['active, other principal, leaseId matches but principal differs, force', { current: holder, principal: 'owner/client:b', leaseIdMatches: true, force: true, now: 500 }, 'issue'],
    ['implicit lease, same principal claims with an owner label', { current: { ...holder, owner_label: 'owner/client:a' }, principal: 'owner/client:a', owner: 'runner', now: 500 }, 'issue'],
    ['implicit lease, other client of the same credential claims with an owner label', { current: { ...holder, owner_label: 'owner/client:a' }, principal: 'owner/client:b', owner: 'runner', now: 500 }, 'issue'],
    ['implicit lease, other client claims without an owner label', { current: { ...holder, owner_label: 'owner/client:a' }, principal: 'owner/client:b', now: 500 }, 'deny'],
    ['implicit lease, other credential claims with an owner label', { current: { ...holder, principal: 'other/client:a', owner_label: 'other/client:a' }, principal: 'owner/client:b', owner: 'runner', now: 500 }, 'deny'],
    ['lease expiring exactly now is expired', { current: { ...holder, expires_at: 500 }, principal: 'owner/client:b', owner: 'x', now: 500 }, 'issue'],
  ];
  for (const [name, input, expected] of cases) {
    const { now = 0, ...rest } = input;
    assert.equal(claimAction({ now, ...rest }), expected, name);
  }
});

test('claimAction is deterministic for the same input', () => {
  const input = { current: holder, principal: 'owner/client:a', owner: 'herder', now: 500 };
  assert.equal(claimAction(input), claimAction(input));
});

test('an expired lease is reissued with a new id and fence+1 even for the same owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-lease-claim-'));
  let now = 10_000;
  const store = new LeaseStore(dir, { now: () => now, ttlMs: 1000 });
  try {
    const first = store.acquire({ browserId: 'b', tabId: 1, principal: 'p', owner: 'herder' });
    now += 1000;
    const second = store.acquire({ browserId: 'b', tabId: 1, principal: 'p', owner: 'herder' });
    assert.notEqual(second.leaseId, first.leaseId);
    assert.equal(second.fence, first.fence + 1);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('implicit lease helpers (pure table)', () => {
  for (const [row, expected] of [[{ principal: 'p/client:a', owner_label: 'p/client:a' }, true], [{ principal: 'p/client:a', owner_label: 'herder' }, false]])
    assert.equal(isImplicit(row), expected);
  for (const [a, b, expected] of [['owner/client:a', 'owner/client:b', true], ['owner', 'owner/client:b', true], ['owner/client:a', 'other/client:a', false]])
    assert.equal(sameCredential(a, b), expected, `${a} ${b}`);
  assert.deepEqual(implicitLeaseNote({ leaseId: 'secret', fence: 3, expiresAt: 9, ttlMs: 300000, owner: 'p' }), { fence: 3, expiresAt: 9, ttlMs: 300000, owner: 'p' });
});
