/**
 * MCP orchestration for Account Transfer. Thin shell: resolves browsers on the
 * bridge, registers devices, validates envelopes at the trust boundary and
 * moves queue records through their one-shot lifecycle. All decisions come
 * from the pure format module and the queue's decisions.
 */
import { AccountQueue } from './account-queue.mjs';
import { fail } from './leases.mjs';
import { validateIncomingEnvelope, resolveTargetProfile, SNAPSHOT_LIMIT_BYTES } from '../extension/account-transfer-format.js';
import { sha256Hex } from '../extension/account-transfer-crypto.js';

const subtle = globalThis.crypto.subtle;
const NAMES = new Set(['browser_account_save', 'browser_account_list', 'browser_account_apply', 'browser_account_revoke_device']);
const encoder = new TextEncoder();
const originIdOf = async origin => sha256Hex({ subtle }, encoder.encode(origin));
const asId = (value, ...aliases) => [value, ...aliases].find(candidate => typeof candidate === 'string' && candidate.length) ?? value;

export function createAccountTools({ bridge, stateDir, requestTimeoutMs, now = Date.now }) {
  const queue = new AccountQueue(stateDir, { now });
  const timeout = args => args?.timeoutMs ?? requestTimeoutMs;
  const deviceOf = async browserId => bridge.command({ browserId, operation: 'account.device', args: {}, recordReceipt: false, timeoutMs: requestTimeoutMs });

  async function save(args, context) {
    const connection = bridge.resolve(args.browserId);
    const device = await deviceOf(connection.browserId);
    const registered = queue.registerDevice(device);
    const recipients = queue.recipientsFor(registered.keyId);
    if (!recipients.length)
      fail('NO_TRUSTED_DEVICES', 'No other trusted device is paired. Pair the target first with browser_account_list {browserId}, then compare fingerprints.');
    const collected = await bridge.command({ browserId: connection.browserId, operation: 'account.collect',
      args: { origin: args.origin, ttlMs: args.ttlMs, recipients: recipients.map(({ keyId, publicKey }) => ({ keyId, publicKey })) },
      signal: context.signal, timeoutMs: timeout(args) });
    const envelope = collected?.envelope;
    if (envelope?.originId !== await originIdOf(String(args.origin ?? '')))
      fail('ORIGIN_MISMATCH', 'The collected snapshot does not match the requested origin.');
    const shape = validateIncomingEnvelope(envelope, { recipientKeyId: null, now: now() });
    if (!shape.ok) fail(shape.code, shape.message);
    // Trust boundary: the reported cumulative payload (cookies + storage) must fit the limit.
    if (Number(collected.bytes) > SNAPSHOT_LIMIT_BYTES)
      fail('SNAPSHOT_TOO_LARGE', `The snapshot is ${collected.bytes} bytes; the limit is ${SNAPSHOT_LIMIT_BYTES}.`);
    if (envelope.senderKeyId !== registered.keyId)
      fail('RECIPIENT_MISMATCH', 'The snapshot was not encrypted by the source device.');
    const wrapIds = new Set(envelope.wraps.map(wrap => wrap.keyId));
    if (!recipients.every(recipient => wrapIds.has(recipient.keyId)) || wrapIds.size !== envelope.wraps.length)
      fail('RECIPIENT_MISMATCH', 'Envelope wraps do not match the trusted recipients.');
    const record = queue.saveEnvelope({ envelope, bytes: Number(collected.bytes) || 0 });
    return { snapshotId: record.snapshotId, originId: record.envelope.originId, bytes: record.bytes,
      recipients: recipients.map(({ keyId, fingerprint }) => ({ keyId, fingerprint })), expiresAt: record.envelope.expiresAt,
      ttlMs: record.envelope.expiresAt - record.envelope.issuedAt };
  }

  async function list(args) {
    let paired = null;
    const target = args.browserId ?? args.target_profile ?? args.targetProfile;
    if (typeof target === 'string' && target.length) {
      const connection = bridge.resolve(target);
      const device = await deviceOf(connection.browserId);
      const registered = queue.registerDevice(device);
      paired = { browserId: connection.browserId, keyId: registered.keyId, fingerprint: registered.fingerprint, added: registered.added,
        verified: 'Compare this fingerprint against the one shown on the device before trusting it.' };
    }
    return { paired, devices: queue.listDevices().map(({ keyId, publicKey, fingerprint, label, addedAt }) =>
      ({ keyId, label, fingerprint, addedAt, publicKey })), snapshots: queue.list(now()) };
  }

  async function apply(args, context) {
    const snapshotId = asId(args.snapshot_id, args.snapshotId);
    const target = resolveTargetProfile(args.target_profile ?? args.targetProfile, bridge.list());
    if (!target)
      fail('TARGET_PROFILE_UNKNOWN', 'Name the connected target browserId (or a unique browser label) from browser_status.');
    const dryRun = args.dry_run === undefined ? true : args.dry_run !== false;
    const record = queue.getRecord(snapshotId, now());
    if (!record || record.state !== 'pending')
      fail(record ? 'ALREADY_CLAIMED' : 'UNKNOWN_SNAPSHOT', record
        ? 'The snapshot was already delivered once; save a new one.'
        : 'No live snapshot carries this id.', { snapshotId });
    const sender = queue.device(record.envelope.senderKeyId);
    if (!sender)
      fail('SENDER_UNTRUSTED', 'The source device is no longer trusted; pair it again and save a fresh snapshot.');
    // Claim happens outside the dispatch try: a failed claim (someone else
    // claimed first) must never release their claim.
    if (!dryRun) queue.claim(snapshotId);
    let result;
    try {
      result = await bridge.command({ browserId: target, operation: 'account.apply',
        args: { envelope: record.envelope, sender: { keyId: sender.keyId, publicKey: sender.publicKey }, dryRun },
        signal: context.signal, timeoutMs: timeout(args) });
    } catch (error) {
      // Outcome unknown (timeout counts): the claimed snapshot is consumed, not re-queued.
      if (!dryRun) queue.discard(snapshotId, 'apply_failed');
      throw error;
    }
    if (!dryRun && result?.applied !== true) {
      queue.discard(snapshotId, 'apply_rolled_back');
      fail('APPLY_INCOMPLETE', 'The target could not fully apply the snapshot and consumed its one-shot delivery; save a fresh snapshot.',
        { status: result?.status ?? 'unknown', failedCookies: result?.failedCookies ?? [] });
    }
    if (!dryRun) queue.consume(snapshotId);
    return { snapshotId, targetBrowserId: target, dryRun, ...result };
  }

  return {
    queue,
    handles: name => NAMES.has(name),
    handle(name, args = {}, context = {}) {
      if (name === 'browser_account_save') return save(args, context);
      if (name === 'browser_account_list') return list(args);
      if (name === 'browser_account_apply') return apply(args, context);
      if (name === 'browser_account_revoke_device') {
        const keyId = asId(args.key_id, args.keyId);
        const result = queue.revokeDevice(keyId);
        return { ...result, devices: queue.listDevices().map(device => device.keyId) };
      }
      fail('UNKNOWN_TOOL', `Unknown account tool: ${name}`);
    },
    purge: () => queue.purge(now()),
  };
}
