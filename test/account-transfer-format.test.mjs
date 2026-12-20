import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOrigin, cookieApplies, buildStorageState, validateSnapshotShape, encodeHeader,
  validateIncomingEnvelope, diffForApply, stateAfterApplyAttempt, snapshotByteSize, claimDecision, recipientsFor,
  registerDeviceDecision, revokeDeviceDecision, fingerprintFromBytes, resolveTargetProfile, expiryPlan, canonicalJson,
  MAX_SNAPSHOT_TTL_MS, SNAPSHOT_LIMIT_BYTES, SNAPSHOT_VALUE_LIMIT } from '../extension/account-transfer-format.js';

const KEY = 'a'.repeat(64);
const device = (keyId, publicKey, fingerprint = 'ABCD EFGH IJKL MNOP') => ({ keyId, publicKey, fingerprint });

test('normalizeOrigin accepts only exact public HTTPS origins', () => {
  for (const [input, expected] of [
    ['https://example.com', 'https://example.com'],
    ['https://Example.COM/', 'https://example.com'],
    ['https://app.example.com:8443', 'https://app.example.com:8443'],
  ]) assert.deepEqual(normalizeOrigin(input), { ok: true, origin: expected });
  for (const input of ['http://example.com', 'https://example.com/path', 'https://example.com/?a=1',
    'https://user:pass@example.com', 'https://*.example.com', 'https://localhost', 'https://127.0.0.1',
    'https://10.0.0.1', 'https://box.local', 'https://thing.internal', 'https://intranet', 'chrome://settings',
    'https://[::1]/', 'not a url', '', null, 42])
    assert.equal(normalizeOrigin(input).ok, false, input);
  assert.equal(normalizeOrigin('http://x.io').code, 'UNSUPPORTED_ORIGIN');
  assert.equal(normalizeOrigin('https://x.io/a').code, 'INVALID_ORIGIN');
});

test('cookieApplies matches host and parent domains only', () => {
  const applies = (domain, origin = 'https://app.example.com') => cookieApplies({ name: 'sid', domain }, origin);
  assert.equal(applies('app.example.com'), true);
  assert.equal(applies('.example.com'), true);
  assert.equal(applies('example.com'), true);
  assert.equal(applies('other.com'), false);
  assert.equal(applies('app.other.com'), false);
  assert.equal(applies(''), false);
  assert.equal(cookieApplies({ name: 'sid', domain: 'example.com' }, 'https://bad').ok === undefined, true);
  assert.equal(cookieApplies({ name: 'sid', domain: 'example.com' }, 'not-a-url'), false);
});

test('buildStorageState filters foreign cookies and enforces the size limit', () => {
  const built = buildStorageState({
    origin: 'https://app.example.com',
    cookies: [
      { name: 'sid', value: 'v1', domain: '.example.com', path: '/', secure: true, httpOnly: true, sameSite: 'lax', expirationDate: 1900000000 },
      { name: 'other', value: 'x', domain: 'other.com', path: '/', secure: true, httpOnly: false, sameSite: 'lax' },
      { name: 'host', value: 'h', domain: 'app.example.com', path: '/deep', secure: false, httpOnly: false },
      { name: 'bad', value: 'b', domain: '.example.com', path: '/', secure: true, sameSite: 'weird' },
    ],
    localStorage: [['theme', 'dark'], ['nested', '{"a":1}']],
    sessionStorage: [['tab', '1']],
  });
  assert.equal(built.ok, true);
  assert.deepEqual(built.storageState.cookies.map(cookie => cookie.name), ['sid', 'host', 'bad']);
  assert.deepEqual(built.storageState.origins[0].localStorage, [{ name: 'theme', value: 'dark' }, { name: 'nested', value: '{"a":1}' }]);
  assert.equal(built.storageState.origins[0].sessionStorage.length, 1);
  assert.equal(built.bytes, built.json.length);
  assert.equal(normalizeOrigin('https://app.example.com').origin, 'https://app.example.com');

  const huge = buildStorageState({ origin: 'https://example.com',
    cookies: Array.from({ length: 5 }, (_, i) => ({ name: `c${i}`, value: 'x'.repeat(SNAPSHOT_VALUE_LIMIT), domain: 'example.com', path: '/' })) });
  assert.equal(huge.ok, false);
  assert.equal(huge.code, 'SNAPSHOT_TOO_LARGE');
  assert.equal(buildStorageState({ origin: 'https://example.com', localStorage: [['k', 'v']], cookieCap: 1, cookies: [{ name: 'a', value: '1', domain: 'example.com' }, { name: 'b', value: '2', domain: 'example.com' }] }).code, 'SNAPSHOT_TOO_LARGE');
  assert.equal(buildStorageState({ origin: 'https://example.com', localStorage: [['k', 5]] }).code, 'INVALID_SNAPSHOT_DATA');
  assert.equal(buildStorageState({ origin: 'http://example.com' }).code, 'UNSUPPORTED_ORIGIN');
});

test('validateSnapshotShape accepts well-formed snapshots and rejects the rest', () => {
  const good = buildStorageState({ origin: 'https://example.com', cookies: [{ name: 'a', value: '1', domain: 'example.com' }], localStorage: [['k', 'v']] });
  assert.equal(validateSnapshotShape(good.storageState).ok, true);
  for (const value of [null, 'x', [], {}, { cookies: [] }, { cookies: [], origins: [] },
    { cookies: [], origins: [{ origin: 'http://x.io' }] },
    { cookies: [{ name: 'a' }], origins: [{ origin: 'https://x.io' }] },
    { cookies: [], origins: [{ origin: 'https://x.io', localStorage: [['k']] }] },
    { cookies: [], origins: [{ origin: 'https://x.io', localStorage: 'nope' }] }])
    assert.equal(validateSnapshotShape(value).ok, false, JSON.stringify(value));
});

test('encodeHeader is deterministic across key order', () => {
  const a = encodeHeader({ version: 1, snapshotId: 's', kind: 'account-snapshot' });
  const b = encodeHeader({ kind: 'account-snapshot', version: 1, snapshotId: 's' });
  assert.deepEqual([...a], [...b]);
  assert.equal(canonicalJson({ b: 2, a: { d: 1, c: [true, null] } }), '{"a":{"c":[true,null],"d":1},"b":2}');
});

const envelope = overrides => ({
  version: 1, kind: 'account-snapshot', snapshotId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', originId: 'c'.repeat(64), senderKeyId: KEY,
  issuedAt: 1000, expiresAt: 2000, salt: 'AAAAAAAAAAAAAAAAAAAAAA==',
  wraps: [{ keyId: 'b'.repeat(64), iv: 'AAAAAAAAAAAAAAAA', wrapped: 'AAAA' }],
  body: { iv: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAA' }, ...overrides,
});

test('validateIncomingEnvelope rejects unknown versions before anything else', () => {
  const result = validateIncomingEnvelope(envelope({ version: 2 }), { recipientKeyId: 'b'.repeat(64), now: 1500 });
  assert.equal(result.code, 'UNKNOWN_VERSION');
  assert.equal(validateIncomingEnvelope(envelope({ version: '1' }), { now: 1500 }).code, 'UNKNOWN_VERSION');
});

test('validateIncomingEnvelope enforces recipient, lifetime and shape', () => {
  const recipient = 'b'.repeat(64);
  const check = (overrides, options, expected) =>
    assert.equal(validateIncomingEnvelope(envelope(overrides), { recipientKeyId: recipient, ...options }).code, expected, JSON.stringify(overrides));
  assert.equal(validateIncomingEnvelope(envelope(), { recipientKeyId: recipient, now: 1500 }).ok, true);
  check({ wraps: [{ keyId: 'd'.repeat(64), iv: 'AA', wrapped: 'AA' }] }, { now: 1500 }, 'WRONG_RECIPIENT');
  check({ issuedAt: 1000, expiresAt: 1000 }, { now: 1500 }, 'INVALID_ENVELOPE');
  check({ issuedAt: 0, expiresAt: MAX_SNAPSHOT_TTL_MS + 5000 }, { now: 1 }, 'TTL_TOO_LONG');
  check({ issuedAt: 400000, expiresAt: 460000 }, { now: 1500 }, 'NOT_YET_VALID');
  check({ issuedAt: 1000, expiresAt: 3000 }, { now: 4000 }, 'EXPIRED');
  check({ salt: 'short' }, { now: 1500 }, 'INVALID_ENVELOPE');
  check({ wraps: [] }, { now: 1500 }, 'INVALID_ENVELOPE');
  check({ wraps: [{ keyId: 'zz', iv: 'AA', wrapped: 'AA' }] }, { now: 1500 }, 'INVALID_ENVELOPE');
  check({ body: { iv: 'AA' } }, { now: 1500 }, 'INVALID_ENVELOPE');
  check({ originId: 'zz' }, { now: 1500 }, 'INVALID_ENVELOPE');
  assert.equal(validateIncomingEnvelope(null, { now: 1500 }).code, 'INVALID_ENVELOPE');
  // Server-side shape check with no expected recipient still passes.
  assert.equal(validateIncomingEnvelope(envelope(), { now: 1500 }).ok, true);
});

test('diffForApply plans toSet/toRemove and names conflicting values', () => {  const current = {
    cookies: [
      { name: 'sid', value: 'old', domain: '.example.com', path: '/' },
      { name: 'gone', value: 'x', domain: 'example.com', path: '/' },
      { name: 'same', value: 'keep', domain: 'example.com', path: '/' },
    ],
    origins: [{ origin: 'https://example.com', localStorage: [{ name: 'theme', value: 'light' }], sessionStorage: [] }],
  };
  const incoming = {
    cookies: [
      { name: 'sid', value: 'new', domain: '.example.com', path: '/' },
      { name: 'same', value: 'keep', domain: 'example.com', path: '/' },
    ],
    origins: [{ origin: 'https://example.com', localStorage: [{ name: 'theme', value: 'dark' }], sessionStorage: [{ name: 't', value: '1' }] }],
  };
  const plan = diffForApply(current, incoming);
  assert.deepEqual(plan.toSet, incoming.cookies);
  assert.deepEqual(plan.toRemove.map(cookie => cookie.name), ['gone']);
  assert.deepEqual(plan.conflicts, { cookies: ['sid'], localStorage: ['theme'], sessionStorage: [] });
  assert.deepEqual(plan.storagePlan.sessionStorage, [{ name: 't', value: '1' }]);
  assert.deepEqual(diffForApply(null, incoming).toRemove, []);
});

test('claimDecision allows exactly one claim before expiry', () => {
  const item = { state: 'pending', expiresAt: 2000 };
  assert.deepEqual(claimDecision(item, 1999), { ok: true, decision: 'claim' });
  assert.equal(claimDecision(item, 2000).code, 'EXPIRED');
  assert.equal(claimDecision({ ...item, state: 'claimed' }, 100).code, 'ALREADY_CLAIMED');
  assert.equal(claimDecision({ ...item, state: 'revoked' }, 100).code, 'REVOKED');
});

test('expiryPlan clamps TTL and rejects out-of-range values', () => {
  assert.deepEqual(expiryPlan({ now: 1000 }), { ok: true, issuedAt: 1000, expiresAt: 1000 + 15 * 60 * 1000 });
  assert.deepEqual(expiryPlan({ now: 1000, ttlMs: 24 * 60 * 60 * 1000 }).expiresAt, 1000 + 24 * 60 * 60 * 1000);
  assert.equal(expiryPlan({ now: 1000, ttlMs: 500 }).code, 'INVALID_TTL');
  assert.equal(expiryPlan({ now: 1000, ttlMs: 25 * 60 * 60 * 1000 }).code, 'INVALID_TTL');
});

test('recipientsFor excludes the source and caps at three', () => {
  const devices = [device(KEY), device('b'.repeat(64), 'pub-b'), device('c'.repeat(64), 'pub-c'), device('d'.repeat(64), 'pub-d'), device('e'.repeat(64), 'pub-e')];
  const chosen = recipientsFor(KEY, devices);
  assert.equal(chosen.length, 3);
  assert.deepEqual(chosen.map(entry => entry.keyId), ['b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64)]);
  assert.deepEqual(recipientsFor(KEY, [device(KEY)]), []);
});

test('device registry upserts, caps and revokes', () => {
  const now = 1000;
  const registered = registerDeviceDecision([], device(KEY, 'A'.repeat(43) + '=', 'ABCD EFGH IJKL MNOP'), { now });
  assert.equal(registered.ok, true);
  assert.equal(registered.added, true);
  const relabel = registerDeviceDecision(registered.devices, { ...device(KEY, 'A'.repeat(43) + '=', 'ABCD EFGH IJKL MNOP'), label: 'Mac Book' }, { now });
  assert.equal(relabel.added, false);
  assert.equal(relabel.devices[0].label, 'Mac Book');
  assert.equal(registerDeviceDecision([], { keyId: 'zz', publicKey: 'A'.repeat(43) + '=' }, { now }).code, 'INVALID_DEVICE');
  assert.equal(registerDeviceDecision([], device(KEY, 'short'), { now }).code, 'INVALID_DEVICE');
  const full = Array.from({ length: 8 }, (_, i) => device(String(i).repeat(64), 'B'.repeat(43) + '=', 'ABCD EFGH IJKL MNOP'));
  assert.equal(registerDeviceDecision(full, device('9'.repeat(64), 'C'.repeat(43) + '='), { now }).code, 'DEVICE_LIMIT');
  assert.equal(registerDeviceDecision(full, full[0], { now }).ok, true);
  const revoked = revokeDeviceDecision(relabel.devices, KEY);
  assert.deepEqual(revoked.devices, []);
  assert.equal(revokeDeviceDecision([], KEY).code, 'UNKNOWN_DEVICE');
  assert.equal(revokeDeviceDecision([], 'nope').code, 'INVALID_DEVICE');
});

test('fingerprintFromBytes renders eight digest bytes as four hex groups', () => {
  assert.equal(fingerprintFromBytes(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x23, 0x45, 0x67, 0x99])), 'DEAD BEEF 0123 4567');
  assert.equal(fingerprintFromBytes(new Uint8Array(8)), '0000 0000 0000 0000');
  assert.equal(fingerprintFromBytes(new Uint8Array(4)), '');
});

test('resolveTargetProfile matches by id or unique label', () => {
  const browsers = [{ browserId: 'abc', browserLabel: 'Mac' }, { browserId: 'def', browserLabel: 'Mac' }, { browserId: 'ghi', browserLabel: 'Linux' }];
  assert.equal(resolveTargetProfile('abc', browsers), 'abc');
  assert.equal(resolveTargetProfile('Linux', browsers), 'ghi');
  assert.equal(resolveTargetProfile('Mac', browsers), null);
  assert.equal(resolveTargetProfile('nope', browsers), null);
  assert.equal(resolveTargetProfile('', browsers), null);
});

test('envelope snapshot ids must be lowercase UUIDs (they become queue file names)', () => {
  const recipient = 'b'.repeat(64);
  for (const bad of ['snap-1', '../../evil', 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'.toUpperCase(),
    'a1b2c3d4e5f64a7b8c9d0e1f2a3b4c5d', `ok${'\u0000'}`, '', null, 42])
    assert.equal(validateIncomingEnvelope(envelope({ snapshotId: bad }), { recipientKeyId: recipient, now: 1500 }).code,
      'INVALID_ENVELOPE', String(bad));
  assert.equal(validateIncomingEnvelope(envelope(), { recipientKeyId: recipient, now: 1500 }).ok, true);
});

test('size limit covers the cumulative payload before encryption, not a single field', () => {
  // One field far under the cap: only the total crosses the limit.
  const piece = 'x'.repeat(60 * 1024); // 60 KiB per entry: under the per-entry cap, five entries cross 256 KiB
  const combined = buildStorageState({ origin: 'https://example.com', localStorage: [
    ['a', piece], ['b', piece], ['c', piece], ['d', piece], ['e', piece] ] });
  assert.equal(combined.ok, false);
  assert.equal(combined.code, 'SNAPSHOT_TOO_LARGE');
  const three = buildStorageState({ origin: 'https://example.com', localStorage: [['a', piece], ['b', piece], ['c', piece]] });
  assert.equal(three.ok, true, `three pieces are ${three.ok ? three.bytes : '?'} bytes, under the limit`);
  assert.equal(snapshotByteSize(three.storageState), three.bytes);
  assert.equal(snapshotByteSize(three.storageState) <= SNAPSHOT_LIMIT_BYTES, true);
});

test('stateAfterApplyAttempt reconstructs the origin state for rollback', () => {
  const saved = {
    cookies: [
      { name: 'sid', value: 'old', domain: '.example.com', path: '/' },
      { name: 'gone', value: 'x', domain: 'example.com', path: '/' },
    ],
    origins: [{ origin: 'https://example.com', localStorage: [{ name: 'theme', value: 'light' }], sessionStorage: [] }],
  };
  const setResults = [
    { cookie: { name: 'sid', value: 'new', domain: '.example.com', path: '/' }, ok: true },
    { cookie: { name: 'extra', value: 'e', domain: 'example.com', path: '/' }, ok: false },
  ];
  const removeResults = [{ cookie: saved.cookies[1], ok: true }];
  const after = stateAfterApplyAttempt(saved, setResults, removeResults);
  // Successfully set cookie is in; failed set and successful removal are absent.
  assert.deepEqual(after.cookies.map(cookie => `${cookie.name}=${cookie.value}`), ['sid=new']);
  const undo = diffForApply(after, saved);
  assert.deepEqual(undo.toSet.map(cookie => `${cookie.name}=${cookie.value}`), ['sid=old', 'gone=x']);
  assert.deepEqual(undo.toRemove.map(cookie => cookie.name), []);
  assert.deepEqual(undo.storagePlan.localStorage, [{ name: 'theme', value: 'light' }]);
});
