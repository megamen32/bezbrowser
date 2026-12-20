import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountQueue } from '../src/account-queue.mjs';

const device = (keyId, publicKey = 'A'.repeat(43) + '=', fingerprint = 'ABCD EFGH IJKL MNOP', label = 'target') =>
  ({ keyId, publicKey, fingerprint, label });
const uuid = n => `${n}`.repeat(8) + '-1111-4111-8111-' + `${n}`.repeat(12);
const envelopeFor = snapshotId => ({
  version: 1, kind: 'account-snapshot', snapshotId, originId: 'c'.repeat(64), senderKeyId: 'a'.repeat(64),
  issuedAt: 0, expiresAt: 60_000, salt: 'AAAAAAAAAAAAAAAAAAAAAA==',
  wraps: [{ keyId: 'b'.repeat(64), iv: 'AAAAAAAAAAAAAAAA', wrapped: 'AAAA' }],
  body: { iv: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAA' },
});

test('queue lifecycle: save, claim once atomically, discard consumes; expired records are purged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-account-queue-'));
  try {
    const id = uuid('1');
    const queue = new AccountQueue(dir, { now: () => 1000 });
    const record = queue.saveEnvelope({ envelope: envelopeFor(id), bytes: 42 });
    assert.equal(record.snapshotId, id);
    assert.equal(record.state, 'pending');
    // Re-saving the same snapshotId is idempotent.
    assert.equal(queue.saveEnvelope({ envelope: envelopeFor(id), bytes: 42 }).snapshotId, id);

    const claimed = queue.claim(id);
    assert.equal(claimed.state, 'claimed');
    assert.equal(existsSync(join(dir, 'account-transfer', 'queue', `${id}.claimed.json`)), true);
    assert.throws(() => queue.claim(id), /already delivered/i);
    // One-shot: a claimed snapshot with a failed outcome is consumed, never re-queued.
    queue.discard(id, 'apply_failed');
    assert.equal(queue.readRecord(id), null);
    assert.equal(queue.getRecord(id, 1000), null);
    assert.equal(queue.list(1000).length, 0);

    const later = new AccountQueue(dir, { now: () => 2000 });
    const id2 = uuid('2');
    later.saveEnvelope({ envelope: { ...envelopeFor(id2), issuedAt: 1900, expiresAt: 2100 }, bytes: 1 });
    assert.equal(later.list(2600).length, 0, 'expired snapshots disappear from reads');
    assert.equal(existsSync(join(dir, 'account-transfer', 'queue', `${id2}.json`)), false);
    assert.equal(readFileSync(join(dir, 'account-transfer', 'audit.jsonl'), 'utf8').includes('"event":"expired"'), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('parallel claims of one snapshot: exactly one wins', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-account-race-'));
  try {
    const id = uuid('3');
    const queue = new AccountQueue(dir, { now: () => 1000 });
    queue.saveEnvelope({ envelope: envelopeFor(id), bytes: 1 });
    const results = await Promise.allSettled([
      Promise.resolve().then(() => queue.claim(id)),
      Promise.resolve().then(() => queue.claim(id)),
    ]);
    const won = results.filter(result => result.status === 'fulfilled');
    const lost = results.filter(result => result.status === 'rejected');
    assert.equal(won.length, 1, 'exactly one claim wins');
    assert.equal(lost.length, 1);
    assert.match(lost[0].reason.message, /already delivered/i);
    assert.equal(existsSync(join(dir, 'account-transfer', 'queue', `${id}.claimed.json`)), true);
    assert.equal(existsSync(join(dir, 'account-transfer', 'queue', `${id}.json`)), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('claim survives a crash between link and unlink (EEXIST wins)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-account-crash-'));
  try {
    const id = uuid('4');
    const queue = new AccountQueue(dir, { now: () => 1000 });
    queue.saveEnvelope({ envelope: envelopeFor(id), bytes: 1 });
    // Simulate the crash window: both files exist, as after link but before unlink.
    writeFileSync(join(dir, 'account-transfer', 'queue', `${id}.claimed.json`), readFileSync(join(dir, 'account-transfer', 'queue', `${id}.json`), 'utf8'));
    assert.throws(() => queue.claim(id), error => error.code === 'ALREADY_CLAIMED');
    // The listing shows one claimed record, not a duplicated pending pair.
    const listed = queue.list(1000);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].state, 'claimed');
    assert.equal(listed[0].snapshotId, id);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('malformed snapshot ids are rejected before any filesystem access', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-account-ids-'));
  try {
    const queue = new AccountQueue(dir, { now: () => 1000 });
    const before = () => readdirSync(join(dir, 'account-transfer', 'queue')).sort();
    for (const bad of ['../../evil', '../evil.json', `x${'1'.repeat(36)}`, '11111111-1111-4111-8111-11111111111',
      '11111111-1111-4111-8111-1111111111111', 'AAAAAAAA-1111-4111-8111-111111111111', 'a\0b', '', null, 42,
      '11111111_1111_4111_8111_111111111111']) {
      assert.throws(() => queue.getRecord(bad, 1000), error => error.code === 'INVALID_SNAPSHOT_ID', String(bad));
      assert.throws(() => queue.claim(bad), error => error.code === 'INVALID_SNAPSHOT_ID', String(bad));
    }
    // Nothing written, including outside the queue directory.
    assert.deepEqual(before(), []);
    assert.equal(existsSync(join(dir, 'account-transfer', 'evil.json')), false);
    assert.throws(() => queue.saveEnvelope({ envelope: envelopeFor('../evil'), bytes: 1 }),
      error => error.code === 'INVALID_SNAPSHOT_ID');
    assert.deepEqual(before(), []);
    // A stray non-UUID file in the queue directory is ignored by list(), not fatal.
    writeFileSync(join(dir, 'account-transfer', 'queue', 'notes.json'), '{}');
    assert.deepEqual(queue.list(1000), []);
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
