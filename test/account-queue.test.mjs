import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountQueue } from '../src/account-queue.mjs';

const device = (keyId, publicKey = 'A'.repeat(43) + '=', fingerprint = 'ABCD EFGH IJKL MNOP', label = 'target') =>
  ({ keyId, publicKey, fingerprint, label });
const envelopeFor = snapshotId => ({
  version: 1, kind: 'account-snapshot', snapshotId, originId: 'c'.repeat(64), senderKeyId: 'a'.repeat(64),
  issuedAt: 0, expiresAt: 60_000, salt: 'AAAAAAAAAAAAAAAAAAAAAA==',
  wraps: [{ keyId: 'b'.repeat(64), iv: 'AAAAAAAAAAAAAAAA', wrapped: 'AAAA' }],
  body: { iv: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAA' },
});

test('queue lifecycle: save, claim once, release, consume; expired records are purged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-account-queue-'));
  try {
    const queue = new AccountQueue(dir, { now: () => 1000 });
    const record = queue.saveEnvelope({ envelope: envelopeFor('snap-1'), bytes: 42 });
    assert.equal(record.snapshotId, 'snap-1');
    assert.equal(record.state, 'pending');
    // Re-saving the same snapshotId is idempotent.
    assert.equal(queue.saveEnvelope({ envelope: envelopeFor('snap-1'), bytes: 42 }).snapshotId, 'snap-1');

    const claimed = queue.claim('snap-1');
    assert.equal(claimed.state, 'claimed');
    assert.equal(existsSync(join(dir, 'account-transfer', 'queue', 'snap-1.claimed.json')), true);
    assert.throws(() => queue.claim('snap-1'), /already delivered/i);
    queue.release('snap-1');
    assert.equal(queue.readRecord('snap-1').state, 'pending');
    queue.claim('snap-1');
    queue.consume('snap-1');
    assert.equal(queue.readRecord('snap-1'), null);
    assert.equal(queue.list(1000).length, 0);
    assert.equal(queue.getRecord('snap-1', 1000), null);

    const later = new AccountQueue(dir, { now: () => 2000 });
    later.saveEnvelope({ envelope: { ...envelopeFor('snap-2'), issuedAt: 1900, expiresAt: 2100 }, bytes: 1 });
    assert.equal(later.list(2600).length, 0, 'expired snapshots disappear from reads');
    assert.equal(existsSync(join(dir, 'account-transfer', 'queue', 'snap-2.json')), false);
    assert.equal(readFileSync(join(dir, 'account-transfer', 'audit.jsonl'), 'utf8').includes('"event":"expired"'), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('device registry: register, list, recipients exclude source, revoke errors on unknown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-account-devices-'));
  try {
    const queue = new AccountQueue(dir, { now: () => 1000 });
    const source = 'a'.repeat(64), target = 'b'.repeat(64);
    queue.registerDevice(device(source, 'S'.repeat(43) + '=', 'AAAA BBBB CCCC DDDD', 'source'));
    const added = queue.registerDevice(device(target, 'T'.repeat(43) + '=', 'DDDD CCCC BBBB AAAA'));
    assert.equal(added.added, true);
    const recipients = queue.recipientsFor(source);
    assert.deepEqual(recipients.map(entry => entry.keyId), [target]);
    assert.deepEqual(queue.recipientsFor(source).map(entry => entry.fingerprint), ['DDDD CCCC BBBB AAAA']);
    queue.revokeDevice(target);
    assert.deepEqual(queue.recipientsFor(source), []);
    assert.throws(() => queue.revokeDevice(target), /No paired device/);
    // Registry survives a queue instance restart in the same stateDir.
    const restarted = new AccountQueue(dir, { now: () => 1001 });
    assert.deepEqual(restarted.listDevices().map(entry => entry.keyId), [source]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
