/**
 * Account Transfer server-side storage: the one-shot snapshot queue with TTL
 * and the trusted device registry, both under stateDir. Every decision
 * (claimability, upsert, revocation, recipient selection) comes from the pure
 * format module; this class only reads and writes files.
 */
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, appendFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fail } from './leases.mjs';
import { claimDecision, registerDeviceDecision, revokeDeviceDecision, recipientsFor, MAX_DEVICES } from '../extension/account-transfer-format.js';

const AUDIT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const AUDIT_MAX_BYTES = 1 << 20;

export class AccountQueue {
  constructor(stateDir, { now = Date.now } = {}) {
    this.dir = join(stateDir, 'account-transfer');
    this.queueDir = join(this.dir, 'queue');
    mkdirSync(this.queueDir, { recursive: true, mode: 0o700 });
    this.devicesPath = join(this.dir, 'devices.json');
    this.auditPath = join(this.dir, 'audit.jsonl');
    this.now = now;
    this.purge(now());
  }

  audit(event, fields = {}) {
    // Audit carries identifiers and transitions only — never bodies, origins in
    // clear or key material.
    try { appendFileSync(this.auditPath, JSON.stringify({ at: this.now(), event, ...fields }) + '\n'); } catch {}
  }

  writeJson(path, value) {
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, path);
  }

  loadDevices() { try { return JSON.parse(readFileSync(this.devicesPath, 'utf8')); } catch { return []; } }

  registerDevice(candidate) {
    const decision = registerDeviceDecision(this.loadDevices(), candidate, { now: this.now(), max: MAX_DEVICES });
    if (!decision.ok) fail(decision.code, decision.message);
    this.writeJson(this.devicesPath, decision.devices);
    this.audit(decision.added ? 'registered' : 'device_seen', { keyId: candidate.keyId });
    return { keyId: candidate.keyId, fingerprint: candidate.fingerprint, added: decision.added };
  }

  listDevices() {
    return this.loadDevices().map(({ keyId, publicKey, fingerprint, label, addedAt }) => ({ keyId, publicKey, fingerprint, label, addedAt }));
  }

  device(senderKeyId) { return this.listDevices().find(device => device.keyId === senderKeyId) ?? null; }

  revokeDevice(keyId) {
    const decision = revokeDeviceDecision(this.loadDevices(), keyId);
    if (!decision.ok) fail(decision.code, decision.message);
    this.writeJson(this.devicesPath, decision.devices);
    this.audit('revoked', { keyId });
    return { ok: true, revoked: keyId };
  }

  recipientsFor(sourceKeyId) { return recipientsFor(sourceKeyId, this.loadDevices()); }

  pendingPath(snapshotId) { return join(this.queueDir, `${snapshotId}.json`); }
  claimedPath(snapshotId) { return join(this.queueDir, `${snapshotId}.claimed.json`); }

  saveEnvelope({ envelope, bytes }) {
    const snapshotId = envelope.snapshotId;
    const path = this.pendingPath(snapshotId);
    if (this.readRecord(snapshotId)) return this.getRecord(snapshotId, this.now());
    const record = { snapshotId, envelope, bytes, createdAt: this.now(), expiresAt: envelope.expiresAt,
      state: 'pending', wraps: envelope.wraps.map(wrap => wrap.keyId) };
    this.writeJson(path, record);
    this.audit('saved', { snapshotId, originId: envelope.originId, bytes, wraps: record.wraps.length });
    return record;
  }

  readRecord(snapshotId) {
    for (const path of [this.pendingPath(snapshotId), this.claimedPath(snapshotId)]) {
      try { return { ...JSON.parse(readFileSync(path, 'utf8')), path, state: path.endsWith('.claimed.json') ? 'claimed' : 'pending' }; }
      catch (error) { if (error.code !== 'ENOENT') fail('QUEUE_READ_FAILED', 'A snapshot record could not be read.'); }
    }
    return null;
  }

  getRecord(snapshotId, now) {
    const record = this.readRecord(snapshotId);
    if (!record) return null;
    if (now >= record.expiresAt) { this.purge(now); return null; }
    return record;
  }

  list(now) {
    this.purge(now);
    return readdirSync(this.queueDir).filter(name => name.endsWith('.json')).map(name => {
      const record = this.readRecord(name.replace(/\.claimed\.json$|\.json$/, ''));
      return record ? { snapshotId: record.snapshotId, originId: record.originId ?? record.envelope?.originId,
        bytes: record.bytes, createdAt: record.createdAt, expiresAt: record.expiresAt, state: record.state, wraps: record.wraps } : null;
    }).filter(Boolean);
  }

  claim(snapshotId) {
    const record = this.getRecord(snapshotId, this.now());
    if (!record) fail('UNKNOWN_SNAPSHOT', 'No live snapshot carries this id.', { snapshotId });
    const decision = claimDecision(record, this.now());
    if (!decision.ok) fail(decision.code, decision.message);
    renameSync(this.pendingPath(snapshotId), this.claimedPath(snapshotId));
    return this.readRecord(snapshotId);
  }

  release(snapshotId, reason = 'apply_failed') {
    try { renameSync(this.claimedPath(snapshotId), this.pendingPath(snapshotId)); } catch {}
    this.audit(reason, { snapshotId });
  }

  consume(snapshotId) {
    try { unlinkSync(this.claimedPath(snapshotId)); } catch {}
    this.audit('consumed', { snapshotId });
  }

  purge(now = this.now()) {
    let removed = 0;
    for (const name of readdirSync(this.queueDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const record = JSON.parse(readFileSync(join(this.queueDir, name), 'utf8'));
        if (now >= record.expiresAt) {
          unlinkSync(join(this.queueDir, name));
          this.audit('expired', { snapshotId: record.snapshotId, originId: record.envelope?.originId });
          removed += 1;
        }
      } catch {}
    }
    this.pruneAudit();
    return removed;
  }

  pruneAudit() {
    let size = 0;
    try { size = statSync(this.auditPath).size; } catch { return; }
    if (size <= AUDIT_MAX_BYTES) return;
    try {
      const cutoff = this.now() - AUDIT_KEEP_MS;
      const kept = readFileSync(this.auditPath, 'utf8').split('\n').filter(line => {
        if (!line) return false;
        try { return JSON.parse(line).at >= cutoff; } catch { return false; }
      });
      const temp = `${this.auditPath}.${process.pid}.tmp`;
      writeFileSync(temp, kept.join('\n') + (kept.length ? '\n' : ''), { mode: 0o600 });
      renameSync(temp, this.auditPath);
    } catch {}
  }
}
