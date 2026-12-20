import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccountTools } from '../src/account-service.mjs';
import { generateDeviceKeys, encryptSnapshot, sha256Hex } from '../extension/account-transfer-crypto.js';
import { expiryPlan } from '../extension/account-transfer-format.js';

const subtle = globalThis.crypto.subtle;
const origin = 'https://app.example.com';

/** Fake bridge: two connected profiles whose extensions speak the account protocol. */
async function fakeBridge() {
  const devices = new Map();
  for (const browserId of ['src-browser', 'tgt-browser']) {
    const device = await generateDeviceKeys({ subtle, random: n => globalThis.crypto.getRandomValues(new Uint8Array(n)) });
    devices.set(browserId, { ...device, label: browserId });
  }
  const connections = new Map(devices);
  let collectOriginOverride = null;
  let applyOverride = null;
  const currentApplyArgs = [];
  return {
    devices,
    setCollectOrigin(value) { collectOriginOverride = value; },
    setApplyOverride(handler) { applyOverride = handler; },
    applyCalls: currentApplyArgs,
    list: () => [...connections.keys()].map(browserId => ({ browserId, browserLabel: browserId })),
    resolve: browserId => {
      const id = browserId ?? [...connections.keys()][0];
      if (!connections.has(id)) { const error = new Error('offline'); error.code = 'BROWSER_OFFLINE'; throw error; }
      return { browserId: id };
    },
    async command({ browserId, operation, args }) {
      const device = devices.get(browserId);
      if (operation === 'account.device')
        return { keyId: device.keyId, publicKey: device.publicKey, fingerprint: device.fingerprint, label: device.label };
      if (operation === 'account.collect') {
        const target = args.recipients[0];
        const built = { cookies: [{ name: 'sid', value: 'v', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'lax' }],
          origins: [{ origin, localStorage: [], sessionStorage: [] }] };
        const header = { ...expiryPlan({ now: 1000, ttlMs: 60000 }), snapshotId: '33333333-3333-4333-8333-333333333333',
          originId: await sha256Hex({ subtle }, new TextEncoder().encode(collectOriginOverride ?? origin)), senderKeyId: device.keyId };
        const envelope = await encryptSnapshot({ subtle, random: n => globalThis.crypto.getRandomValues(new Uint8Array(n)),
          header, storageState: built, recipients: args.recipients, senderPrivateKey: device.keyPair.privateKey });
        return { envelope, bytes: 512 };
      }
      if (operation === 'account.apply') {
        currentApplyArgs.push(args);
        if (applyOverride) return applyOverride(args);
        return args.dryRun
          ? { dryRun: true, applied: false, cookiesSet: 1, cookiesRemoved: 0, storageSet: 0, conflicts: { cookies: 0, localStorage: 0, sessionStorage: 0 } }
          : { dryRun: false, applied: true, status: 'applied', rollbackStored: true, cookiesSet: 1, cookiesRemoved: 0, storageSet: 0, failedCookies: [] };
      }
      throw new Error('unexpected operation ' + operation);
    },
  };
}

function service(bridge) {
  const dir = mkdtempSync(join(tmpdir(), 'bezbrowser-account-tools-'));
  return { dir, tools: createAccountTools({ bridge, stateDir: dir, requestTimeoutMs: 5000, now: () => 1000 }) };
}

test('account tools end to end: pair, save, dry-run apply, one-shot apply, mismatch and revocation', async () => {
  const bridge = await fakeBridge();
  const { dir, tools } = service(bridge);
  try {
    // Save before any target is paired: refused.
    await assert.rejects(tools.handle('browser_account_save', { origin }), error => error.code === 'NO_TRUSTED_DEVICES');

    // Pair the target through browser_account_list {browserId} and see its fingerprint.
    const listed = await tools.handle('browser_account_list', { browserId: 'tgt-browser' });
    assert.equal(listed.paired.added, true);
    assert.match(listed.paired.fingerprint, /^[0-9A-F]{4}( [0-9A-F]{4}){3}$/);
    assert.equal(listed.snapshots.length, 0);

    const saved = await tools.handle('browser_account_save', { origin, browserId: 'src-browser' });
    assert.equal(saved.snapshotId, '33333333-3333-4333-8333-333333333333');
    assert.deepEqual(saved.recipients.map(entry => entry.keyId), [bridge.devices.get('tgt-browser').keyId]);
    assert.equal(saved.bytes, 512);

    // Default apply is a dry run: the plan comes back, the snapshot stays pending.
    const preview = await tools.handle('browser_account_apply', { snapshot_id: saved.snapshotId, target_profile: 'tgt-browser' });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.cookiesSet, 1);
    assert.equal(tools.queue.getRecord(saved.snapshotId, 1000).state, 'pending');

    // A real apply consumes the snapshot exactly once.
    const applied = await tools.handle('browser_account_apply', { snapshot_id: saved.snapshotId, target_profile: 'tgt-browser', dry_run: false });
    assert.equal(applied.applied, true);
    assert.equal(applied.status, 'applied');
    assert.equal(applied.rollbackStored, true);
    assert.equal(tools.queue.getRecord(saved.snapshotId, 1000), null);
    await assert.rejects(tools.handle('browser_account_apply', { snapshot_id: saved.snapshotId, target_profile: 'tgt-browser' }),
      error => error.code === 'UNKNOWN_SNAPSHOT');

    // An envelope for a different origin is rejected at the trust boundary.
    bridge.setCollectOrigin('https://other.example');
    await assert.rejects(tools.handle('browser_account_save', { origin, browserId: 'src-browser' }), error => error.code === 'ORIGIN_MISMATCH');

    // Revoking the target removes it from future saves.
    const revoked = await tools.handle('browser_account_revoke_device', { key_id: bridge.devices.get('tgt-browser').keyId });
    assert.deepEqual(revoked.devices, [bridge.devices.get('src-browser').keyId]);
    await assert.rejects(tools.handle('browser_account_save', { origin, browserId: 'src-browser' }), error => error.code === 'NO_TRUSTED_DEVICES');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('two parallel applies of one snapshot: exactly one wins, the loser sees ALREADY_CLAIMED', async () => {
  const bridge = await fakeBridge();
  const { dir, tools } = service(bridge);
  try {
    await tools.handle('browser_account_list', { browserId: 'tgt-browser' });
    const saved = await tools.handle('browser_account_save', { origin, browserId: 'src-browser' });
    // Each dispatch takes at least a tick, so both pass the pending-state check.
    bridge.setApplyOverride(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      return { dryRun: false, applied: true, status: 'applied', rollbackStored: true, failedCookies: [] };
    });
    const results = await Promise.allSettled([
      tools.handle('browser_account_apply', { snapshot_id: saved.snapshotId, target_profile: 'tgt-browser', dry_run: false }),
      tools.handle('browser_account_apply', { snapshot_id: saved.snapshotId, target_profile: 'tgt-browser', dry_run: false }),
    ]);
    const won = results.filter(result => result.status === 'fulfilled');
    const lost = results.filter(result => result.status === 'rejected');
    assert.equal(won.length, 1, 'exactly one apply wins');
    assert.equal(lost.length, 1);
    assert.equal(lost[0].reason.code, 'ALREADY_CLAIMED');
    assert.equal(tools.queue.getRecord(saved.snapshotId, 1000), null, 'the winner consumed the snapshot');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a rolled-back apply reports the failed cookies and does not consume as success', async () => {
  const bridge = await fakeBridge();
  const { dir, tools } = service(bridge);
  try {
    await tools.handle('browser_account_list', { browserId: 'tgt-browser' });
    const saved = await tools.handle('browser_account_save', { origin, browserId: 'src-browser' });
    bridge.setApplyOverride(async () => ({ dryRun: false, applied: false, status: 'rolled_back',
      rollbackStored: false, failedCookies: ['sid'], cookiesSet: 1 }));
    await assert.rejects(
      tools.handle('browser_account_apply', { snapshot_id: saved.snapshotId, target_profile: 'tgt-browser', dry_run: false }),
      error => {
        assert.equal(error.code, 'APPLY_INCOMPLETE');
        assert.deepEqual(error.details?.failedCookies, ['sid']);
        return true;
      });
    // One-shot: the rolled-back snapshot is consumed, not silently reusable as success.
    assert.equal(tools.queue.getRecord(saved.snapshotId, 1000), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
