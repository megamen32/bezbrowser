import test from 'node:test';
import assert from 'node:assert/strict';
import { createAccountTransfer } from '../extension/account-transfer.js';
import { generateDeviceKeys, encryptSnapshot, sha256Hex } from '../extension/account-transfer-crypto.js';
import { expiryPlan } from '../extension/account-transfer-format.js';

const subtle = globalThis.crypto.subtle;
const random = n => globalThis.crypto.getRandomValues(new Uint8Array(n));
const origin = 'https://app.example.com';

/**
 * Chrome effects mock: a cookie jar with per-name failure injection, tab list,
 * scripting storage on two fake areas, and chrome.storage.local. No IndexedDB:
 * the device identity is injected instead.
 */
function fakeChrome({ initialCookies = [], failCookieNames = new Set(), initialLocal = {} } = {}) {
  const jar = new Map();
  for (const cookie of initialCookies) jar.set(`${cookie.name}|${cookie.domain}|${cookie.path}`, { ...cookie });
  const localStore = { ...initialLocal };
  const sessionStore = {};
  const storageLocal = {};
  const cookieCalls = { sets: [], removes: [] };
  const matchesHost = (cookie, url) => {
    const domain = (cookie.domain || '').replace(/^\./, '').toLowerCase();
    const host = new URL(url).hostname.toLowerCase();
    return host === domain || host.endsWith('.' + domain);
  };
  const chrome = {
    cookies: {
      async getAll(query) {
        const partitioned = cookie => cookie.partitionKey !== undefined;
        const wanted = query.partitionKey !== undefined ? partitioned : cookie => !partitioned(cookie);
        return [...jar.values()].filter(cookie => wanted(cookie) && matchesHost(cookie, query.url));
      },
      async set(details) {
        cookieCalls.sets.push(details.name);
        if (failCookieNames.has(details.name)) throw new Error('cookie quota exceeded');
        jar.set(`${details.name}|${details.domain || ''}|${details.path || '/'}`,
          { name: details.name, value: details.value, domain: details.domain || '', path: details.path || '/',
            secure: details.secure === true, httpOnly: details.httpOnly === true, sameSite: details.sameSite,
            ...(details.expirationDate ? { expirationDate: details.expirationDate } : {}) });
        return details;
      },
      async remove(details) {
        cookieCalls.removes.push(details.name);
        let removed = null;
        for (const [key, cookie] of [...jar]) {
          if (cookie.name !== details.name) continue;
          if (details.domain && cookie.domain !== details.domain) continue;
          jar.delete(key);
          removed = details;
        }
        return removed;
      },
    },
    tabs: {
      async query() { return [{ id: 7, url: origin + '/' }]; },
      async create(options) { return { id: 8, ...options }; },
      async remove() {},
      async reload() {},
      onUpdated: { addListener() {}, removeListener() {} },
    },
    scripting: {
      async executeScript({ func, args }) {
        if (args) {
          const payload = JSON.parse(args[0]);
          for (const [name, value] of payload.set.localStorage) localStore[name] = value;
          for (const name of payload.remove.localStorage) delete localStore[name];
          for (const [name, value] of payload.set.sessionStorage) sessionStore[name] = value;
          for (const name of payload.remove.sessionStorage) delete sessionStore[name];
          return [{ result: true }];
        }
        return [{ result: { localStorage: Object.entries(localStore), sessionStorage: Object.entries(sessionStore) } }];
      },
    },
    storage: { local: {
      async get(keys) {
        if (typeof keys === 'string') keys = [keys];
        return Object.fromEntries((keys ?? Object.keys(storageLocal)).filter(key => key in storageLocal).map(key => [key, storageLocal[key]]));
      },
      async set(values) { Object.assign(storageLocal, values); },
      async remove(keys) { for (const key of [].concat(keys)) delete storageLocal[key]; },
    } },
  };
  return { chrome, jar, localStore, sessionStore, storageLocal, cookieCalls };
}

async function envelopeFor(storageState, source, target) {
  const header = { ...expiryPlan({ now: Date.now(), ttlMs: 60_000 }), snapshotId: crypto.randomUUID(),
    originId: await sha256Hex({ subtle }, new TextEncoder().encode(origin)), senderKeyId: source.keyId };
  return encryptSnapshot({ subtle, random, header, storageState,
    recipients: [{ keyId: target.keyId, publicKey: target.publicKey }], senderPrivateKey: source.keyPair.privateKey });
}

const savedSnapshot = { cookies: [{ name: 'sid', value: 'v1', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'lax' }],
  origins: [{ origin, localStorage: [{ name: 'theme', value: 'dark' }], sessionStorage: [] }] };

async function setup({ failCookieNames, initialCookies, initialLocal }) {
  const source = await generateDeviceKeys({ subtle, random });
  const target = await generateDeviceKeys({ subtle, random });
  const fake = fakeChrome({ failCookieNames, initialCookies, initialLocal });
  globalThis.chrome = fake.chrome;
  try {
    const transfer = createAccountTransfer({ device: target });
    const envelope = await envelopeFor(savedSnapshot, source, target);
    return { fake, apply: args => transfer.run({ operation: 'account.apply', args: { ...args, envelope,
      sender: { keyId: source.keyId, publicKey: source.publicKey } } }) };
  } finally { delete globalThis.chrome; }
}

test('apply success: every cookie set lands and the plan is reported as applied', async () => {
  const { fake, apply } = await setup({ initialCookies: [{ name: 'old', value: 'keep', domain: '.example.com', path: '/' }], initialLocal: { pre: '1' } });
  globalThis.chrome = fake.chrome;
  try {
    const result = await apply({ dryRun: false });
    assert.equal(result.applied, true);
    assert.equal(result.status, 'applied');
    assert.deepEqual(result.failedCookies, []);
    assert.equal(result.cookiesSet, 1);
    assert.equal(result.cookiesRemoved, 1);
    assert.equal([...fake.jar.values()].some(cookie => cookie.name === 'sid' && cookie.value === 'v1'), true);
    assert.equal([...fake.jar.values()].some(cookie => cookie.name === 'old'), false, 'replaced cookie removed');
    assert.equal(fake.localStore.theme, 'dark');
    // The tool contract promises a stored rollback copy; it outlives a successful apply.
    assert.equal(Object.keys(fake.storageLocal).some(key => key.startsWith('accountRollback.')), true);
  } finally { delete globalThis.chrome; }
});

test('partial cookie failure rolls the origin back to the saved state', async () => {
  const { fake, apply } = await setup({ failCookieNames: new Set(['sid']),
    initialCookies: [{ name: 'old', value: 'keep', domain: '.example.com', path: '/' }], initialLocal: { pre: '1' } });
  globalThis.chrome = fake.chrome;
  try {
    const result = await apply({ dryRun: false });
    assert.equal(result.applied, false);
    assert.equal(result.status, 'rolled_back');
    assert.deepEqual(result.failedCookies, ['sid']);
    // The saved state is restored: failed set is absent, removed cookie is back.
    assert.equal([...fake.jar.values()].some(cookie => cookie.name === 'sid'), false, 'failed cookie not applied');
    const restored = [...fake.jar.values()].find(cookie => cookie.name === 'old');
    assert.equal(restored?.value, 'keep');
    assert.deepEqual(fake.localStore, { pre: '1' }, 'storage restored to the saved values');
    assert.equal(fake.cookieCalls.sets.filter(name => name === 'old').length >= 1, true, 'rollback re-set the saved cookie');
    assert.equal(Object.keys(fake.storageLocal).some(key => key.startsWith('accountRollback.')), false, 'rollback copy removed after a complete rollback');
  } finally { delete globalThis.chrome; }
});

test('a failed rollback keeps the saved copy and reports rollback_incomplete', async () => {
  const { fake, apply } = await setup({ failCookieNames: new Set(['sid']),
    initialCookies: [{ name: 'old', value: 'keep', domain: '.example.com', path: '/' }], initialLocal: { pre: '1' } });
  globalThis.chrome = fake.chrome;
  try {
    // Break rollback restores: every restore-time cookie set also fails.
    fake.cookieCalls.sets.length = 0;
    fake.chrome.cookies.set = async details => { throw new Error('store is shutting down'); };
    const result = await apply({ dryRun: false });
    assert.equal(result.applied, false);
    assert.equal(result.status, 'rollback_incomplete');
    assert.equal(result.rollbackOk, false);
    assert.equal(result.rollbackStored, true, 'the saved copy survives an incomplete rollback');
    assert.equal(Object.keys(fake.storageLocal).some(key => key.startsWith('accountRollback.')), true);
  } finally { delete globalThis.chrome; }
});

test('a decrypted payload over the size limit is rejected before any effect', async () => {
  const source = await generateDeviceKeys({ subtle, random });
  const target = await generateDeviceKeys({ subtle, random });
  const huge = { cookies: [], origins: [{ origin, localStorage: [
    ['a', 'x'.repeat(60 * 1024)], ['b', 'x'.repeat(60 * 1024)], ['c', 'x'.repeat(60 * 1024)],
    ['d', 'x'.repeat(60 * 1024)], ['e', 'x'.repeat(60 * 1024)] ], sessionStorage: [] }] };
  const fake = fakeChrome({ initialCookies: [{ name: 'old', value: 'keep', domain: '.example.com', path: '/' }] });
  globalThis.chrome = fake.chrome;
  try {
    const transfer = createAccountTransfer({ device: target });
    const envelope = await envelopeFor(huge, source, target);
    await assert.rejects(transfer.run({ operation: 'account.apply',
      args: { envelope, sender: { keyId: source.keyId, publicKey: source.publicKey }, dryRun: false } }),
      error => error.code === 'SNAPSHOT_TOO_LARGE');
    assert.equal(fake.cookieCalls.sets.length, 0, 'no cookie was written');
    assert.equal(fake.cookieCalls.removes.length, 0, 'no cookie was removed');
  } finally { delete globalThis.chrome; }
});
