/**
 * Account Transfer effects: device key storage (IndexedDB), snapshot
 * collection and application through chrome.cookies/chrome.scripting.
 * Every decision (origin validation, size limits, diffs, envelope checks)
 * lives in account-transfer-format.js / account-transfer-crypto.js; this
 * module only performs effects in the order those decisions prescribe.
 */
import { ExecutorError } from './common.js';
import { normalizeOrigin, buildStorageState, validateSnapshotShape, diffForApply, stateAfterApplyAttempt,
  validateIncomingEnvelope, expiryPlan, snapshotByteSize, SNAPSHOT_LIMIT_BYTES, SNAPSHOT_ID_PATTERN, MAX_RECIPIENTS } from './account-transfer-format.js';
import { generateDeviceKeys, encryptSnapshot, decryptSnapshot, sha256Hex } from './account-transfer-crypto.js';

export const ACCOUNT_OPERATIONS = new Set(['account.device', 'account.collect', 'account.apply']);
const DB_NAME = 'bezbrowser-account-transfer';
const ROLLBACK_PREFIX = 'accountRollback.';
const TAB_OPEN_TIMEOUT_MS = 15000;
const fail = (code, message, details) => { throw new ExecutorError(code, message, details); };
const subtle = crypto.subtle;
const random = length => crypto.getRandomValues(new Uint8Array(length));

function idb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('device');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
const idbGet = async key => {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const request = db.transaction('device').objectStore('device').get(key);
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
};
const idbPut = async (key, value) => {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const request = db.transaction('device', 'readwrite').objectStore('device').put(value, key);
    request.onsuccess = () => resolve(true); request.onerror = () => reject(request.error);
  });
};

/** One device identity per extension profile, kept in IndexedDB. */
async function loadOrCreateDevice() {
  const existing = await idbGet('device');
  if (existing) return existing;
  const device = await generateDeviceKeys({ subtle, random });
  await idbPut('device', device);
  return device;
}

const readStorageEntries = tabId => chrome.scripting.executeScript({
  target: { tabId, allFrames: false },
  func: () => ({ localStorage: Object.entries(localStorage), sessionStorage: Object.entries(sessionStorage) }),
}).then(frames => frames?.[0]?.result ?? { localStorage: [], sessionStorage: [] });

async function tabAtOrigin(origin, { openIfMissing = true } = {}) {
  const tabs = await chrome.tabs.query({});
  const existing = (tabs ?? []).find(tab => typeof tab.url === 'string' && tab.url.startsWith(origin + '/') || tab.url === origin);
  if (existing) return { tabId: existing.id, opened: false };
  if (!openIfMissing) return null;
  const created = await chrome.tabs.create({ url: origin + '/', active: false });
  const opened = tabId => new Promise(resolve => {
    const listener = (id, change) => { if (id === tabId && change.status === 'complete') { chrome.tabs.onUpdated.removeListener(listener); resolve(true); } };
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve(false); }, TAB_OPEN_TIMEOUT_MS);
  });
  const complete = await opened(created.id);
  if (!complete) fail('ORIGIN_TAB_TIMEOUT', `The origin tab did not finish loading within ${TAB_OPEN_TIMEOUT_MS} ms.`, { origin });
  return { tabId: created.id, opened: true };
}

/** Cookie query covers unpartitioned and partitioned (CHIPS) cookies. */
async function cookiesAtOrigin(origin) {
  const base = await chrome.cookies.getAll({ url: origin }).catch(() => []);
  const partitioned = await chrome.cookies.getAll({ url: origin, partitionKey: {} }).catch(() => []);
  const seen = new Set();
  return [...base, ...partitioned].filter(cookie => {
    const identity = `${cookie.name}\u0000${cookie.domain}\u0000${cookie.path}\u0000${JSON.stringify(cookie.partitionKey ?? null)}`;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

async function collectAtOrigin(origin) {
  const parsed = normalizeOrigin(origin);
  if (!parsed.ok) fail(parsed.code, parsed.message, { origin: 'redacted' });
  const tab = await tabAtOrigin(parsed.origin);
  try {
    const [cookies, storage] = await Promise.all([cookiesAtOrigin(parsed.origin), readStorageEntries(tab.tabId)]);
    return { cookies, storage };
  } finally {
    if (tab.opened) await chrome.tabs.remove(tab.tabId).catch(() => {});
  }
}

const cookieSetDetails = (origin, cookie) => ({
  url: origin + (cookie.path || '/'), name: cookie.name, value: cookie.value,
  ...(cookie.domain?.startsWith('.') ? { domain: cookie.domain } : {}),
  path: cookie.path || '/', secure: cookie.secure, httpOnly: cookie.httpOnly,
  sameSite: cookie.sameSite === 'unspecified' ? 'unspecified' : cookie.sameSite,
  ...(Number.isFinite(cookie.expirationDate) && cookie.expirationDate > 0 ? { expirationDate: cookie.expirationDate } : {}),
  ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
});

const writeStorageEntries = tabId => async ({ set, remove }) => {
  const result = await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    func: payload => {
      for (const [name, value] of JSON.parse(payload).set.localStorage) localStorage.setItem(name, value);
      for (const name of JSON.parse(payload).remove.localStorage) localStorage.removeItem(name);
      for (const [name, value] of JSON.parse(payload).set.sessionStorage) sessionStorage.setItem(name, value);
      for (const name of JSON.parse(payload).remove.sessionStorage) sessionStorage.removeItem(name);
      return true;
    },
    args: [JSON.stringify({ set, remove })],
  });
  return result?.[0]?.result === true;
};

export function createAccountTransfer({ device: injectedDevice = null } = {}) {
  const ensureDevice = async () => injectedDevice ?? loadOrCreateDevice();
  async function run(command) {
    const args = command.args ?? {};
    if (command.operation === 'account.device') {
      const device = await ensureDevice();
      let label = '';
      try { label = String((await chrome.storage.local.get('browserLabel')).browserLabel ?? ''); } catch {}
      return { keyId: device.keyId, publicKey: device.publicKey, fingerprint: device.fingerprint, label };
    }
    if (command.operation === 'account.collect') {
      const parsed = normalizeOrigin(args.origin);
      if (!parsed.ok) fail(parsed.code, parsed.message);
      if (!Array.isArray(args.recipients) || args.recipients.length < 1 || args.recipients.length > MAX_RECIPIENTS)
        fail('NO_TRUSTED_DEVICES', 'At least one and at most three trusted recipient devices are required.');
      const device = await ensureDevice();
      if (args.recipients.some(recipient => recipient.keyId === device.keyId))
        fail('INVALID_ARGUMENT', 'The source device cannot be its own recipient.');
      const collected = await collectAtOrigin(parsed.origin);
      const built = buildStorageState({ origin: parsed.origin, cookies: collected.cookies,
        localStorage: collected.storage.localStorage, sessionStorage: collected.storage.sessionStorage,
        limitBytes: SNAPSHOT_LIMIT_BYTES });
      if (!built.ok) fail(built.code, built.message);
      const lifetime = expiryPlan({ now: Date.now(), ttlMs: args.ttlMs });
      if (!lifetime.ok) fail(lifetime.code, lifetime.message);
      const header = { ...lifetime, snapshotId: crypto.randomUUID(), originId: await sha256Hex({ subtle }, new TextEncoder().encode(parsed.origin)), senderKeyId: device.keyId };
      const envelope = await encryptSnapshot({ subtle, random, header, storageState: built.storageState,
        recipients: args.recipients, senderPrivateKey: device.keyPair.privateKey });
      return { envelope, bytes: built.bytes };
    }
    if (command.operation === 'account.apply') {
      const device = await ensureDevice();
      const valid = validateIncomingEnvelope(args.envelope, { recipientKeyId: device.keyId, now: Date.now() });
      if (!valid.ok) fail(valid.code, valid.message);
      if (!args.sender || args.sender.keyId !== args.envelope.senderKeyId || typeof args.sender.publicKey !== 'string')
        fail('SENDER_UNTRUSTED', 'The sender device is not in the trusted registry.');
      const decrypted = await decryptSnapshot({ subtle, envelope: args.envelope, recipientKeyId: device.keyId,
        recipientPrivateKey: device.keyPair.privateKey, senderPublicKeyRaw: args.sender.publicKey, now: Date.now() });
      if (!decrypted.ok) fail(decrypted.code, decrypted.message);
      // Trust boundary: a decrypted payload is untrusted input; enforce the cumulative limit here too.
      if (snapshotByteSize(decrypted.storageState) > SNAPSHOT_LIMIT_BYTES)
        fail('SNAPSHOT_TOO_LARGE', `The decrypted snapshot exceeds the ${SNAPSHOT_LIMIT_BYTES}-byte limit.`);
      if (!SNAPSHOT_ID_PATTERN.test(args.envelope.snapshotId))
        fail('INVALID_SNAPSHOT_ID', 'The envelope snapshot id is malformed.');
      const origin = decrypted.storageState.origins[0].origin;
      const current = await collectAtOrigin(origin);
      const currentShape = validateSnapshotShape({ cookies: current.cookies, origins: [{ origin,
        localStorage: current.storage.localStorage, sessionStorage: current.storage.sessionStorage }] });
      const plan = diffForApply(currentShape.ok ? currentShape.storageState : null, decrypted.storageState);
      const summary = { originId: args.envelope.originId, cookiesSet: plan.toSet.length, cookiesRemoved: plan.toRemove.length,
        storageSet: plan.storagePlan.localStorage.length + plan.storagePlan.sessionStorage.length,
        conflicts: { cookies: plan.conflicts.cookies.length, localStorage: plan.conflicts.localStorage.length, sessionStorage: plan.conflicts.sessionStorage.length } };
      if (args.dryRun) return { dryRun: true, applied: false, ...summary };
      const savedState = currentShape.ok ? currentShape.storageState : { cookies: [], origins: [{ origin, localStorage: [], sessionStorage: [] }] };
      // Rollback first: the current state of the target origin, wrapped for this
      // device only and kept in chrome.storage.local under the origin id.
      const rollbackHeader = { issuedAt: Date.now(), expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
        snapshotId: crypto.randomUUID(), originId: summary.originId, senderKeyId: device.keyId };
      const rollback = await encryptSnapshot({ subtle, random, header: rollbackHeader,
        storageState: savedState, recipients: [{ keyId: device.keyId, publicKey: device.publicKey }],
        senderPrivateKey: device.keyPair.privateKey });
      await chrome.storage.local.set({ [ROLLBACK_PREFIX + summary.originId]: rollback });
      const tab = await tabAtOrigin(origin);
      const setResults = [];
      const removeResults = [];
      for (const cookie of plan.toSet) {
        try { await chrome.cookies.set(cookieSetDetails(origin, cookie)); setResults.push({ cookie, ok: true }); }
        catch { setResults.push({ cookie, ok: false }); }
      }
      for (const cookie of plan.toRemove) {
        const url = origin + (cookie.path || '/');
        try {
          await chrome.cookies.remove({ name: cookie.name, url,
            ...(cookie.domain?.startsWith('.') ? { domain: cookie.domain } : {}),
            ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}) });
          removeResults.push({ cookie, ok: true });
        } catch { removeResults.push({ cookie, ok: false }); }
      }
      const storageSet = { localStorage: plan.storagePlan.localStorage.map(entry => [entry.name, entry.value]),
        sessionStorage: plan.storagePlan.sessionStorage.map(entry => [entry.name, entry.value]) };
      let storageOk = true;
      try { storageOk = await writeStorageEntries(tab.tabId)({ set: storageSet, remove: { localStorage: [], sessionStorage: [] } }) === true; }
      catch { storageOk = false; }
      await chrome.tabs.reload(tab.tabId).catch(() => {});
      const failedCookies = [...setResults, ...removeResults].filter(result => !result.ok).map(result => result.cookie.name);
      if (failedCookies.length || !storageOk) {
        // All-or-nothing: replay the saved state over whatever the attempt changed.
        const after = stateAfterApplyAttempt(savedState, setResults, removeResults);
        const undo = diffForApply(after, savedState);
        let rollbackOk = true;
        for (const cookie of undo.toSet) {
          try { await chrome.cookies.set(cookieSetDetails(origin, cookie)); } catch { rollbackOk = false; }
        }
        for (const cookie of undo.toRemove) {
          try { await chrome.cookies.remove({ name: cookie.name, url: origin + (cookie.path || '/'),
            ...(cookie.domain?.startsWith('.') ? { domain: cookie.domain } : {}),
            ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}) }); } catch { rollbackOk = false; }
        }
        const savedAreas = savedState.origins?.[0] ?? {};
        const undoStorage = await writeStorageEntries(tab.tabId)({ set: {
          localStorage: (savedAreas.localStorage ?? []).map(entry => [entry.name, entry.value]),
          sessionStorage: (savedAreas.sessionStorage ?? []).map(entry => [entry.name, entry.value]) },
          remove: {
            localStorage: storageSet.localStorage.map(([name]) => name).filter(name => !(savedAreas.localStorage ?? []).some(entry => entry.name === name)),
            sessionStorage: storageSet.sessionStorage.map(([name]) => name).filter(name => !(savedAreas.sessionStorage ?? []).some(entry => entry.name === name)) } }).catch(() => null);
        if (undoStorage !== true) rollbackOk = false;
        await chrome.tabs.reload(tab.tabId).catch(() => {});
        // Only a proven-complete rollback may discard the saved copy; otherwise
        // the backup stays so the origin can still be recovered from it.
        if (rollbackOk) await chrome.storage.local.remove(ROLLBACK_PREFIX + summary.originId).catch(() => {});
        return { dryRun: false, applied: false, status: rollbackOk ? 'rolled_back' : 'rollback_incomplete',
          rollbackStored: true, rollbackOk, failedCookies, ...summary };
      }
      return { dryRun: false, applied: true, status: 'applied', rollbackStored: true, failedCookies: [], ...summary };
    }
    fail('UNKNOWN_OPERATION', 'Unknown account transfer operation: ' + command.operation);
  }
  return { run, OPERATIONS: ACCOUNT_OPERATIONS };
}
