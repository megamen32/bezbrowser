/**
 * Pure decisions for Account Transfer snapshots and envelopes.
 * No I/O, no chrome.* APIs, no network, no clock, no randomness: callers pass
 * time, randomness and crypto as arguments. Shared by the extension service
 * worker and the server.
 */

export const SNAPSHOT_FORMAT_VERSION = 1;
export const SNAPSHOT_KIND = 'account-snapshot';
export const SNAPSHOT_LIMIT_BYTES = 256 * 1024;
export const SNAPSHOT_COOKIE_LIMIT = 1024;
export const SNAPSHOT_ENTRY_LIMIT = 512;
export const SNAPSHOT_VALUE_LIMIT = 65536;
export const MAX_RECIPIENTS = 3;
export const MAX_DEVICES = 8;
export const DEFAULT_SNAPSHOT_TTL_MS = 15 * 60 * 1000;
export const MAX_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
export const HKDF_INFO = 'bezbrowser:account-transfer:v1';
export const KEY_ID_PATTERN = /^[0-9a-f]{64}$/;
export const FINGERPRINT_PATTERN = /^[A-Z0-9]{4}( [A-Z0-9]{4}){3}$/;
/** Snapshot ids are UUIDs (crypto.randomUUID); they are used as queue file names. */
export const SNAPSHOT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const encoder = new TextEncoder();
export const byteLength = text => encoder.encode(text).length;
export const encodeUtf8 = text => encoder.encode(text);

/** Deterministic JSON: sorted keys, no whitespace. Envelope AAD encoding. */
export const canonicalJson = value => Array.isArray(value) ? '[' + value.map(canonicalJson).join(',') + ']'
  : value && typeof value === 'object'
    ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
    : JSON.stringify(value);

/** Header fields bound as AES-GCM additional data. */
export const headerFields = envelope => ({
  version: envelope.version, kind: envelope.kind, snapshotId: envelope.snapshotId,
  originId: envelope.originId, senderKeyId: envelope.senderKeyId,
  issuedAt: envelope.issuedAt, expiresAt: envelope.expiresAt, salt: envelope.salt,
});
export const encodeHeader = header => encodeUtf8(canonicalJson(header));

/** Exact HTTPS origin of a public named host; no path, query, credentials or wildcards. */
export function normalizeOrigin(input) {
  if (typeof input !== 'string' || !input.length || input.length > 2048)
    return { ok: false, code: 'INVALID_ORIGIN', message: 'Origin must be a bounded string.' };
  let url;
  try { url = new URL(input); }
  catch { return { ok: false, code: 'INVALID_ORIGIN', message: 'Origin is not a valid URL.' }; }
  if (url.protocol !== 'https:')
    return { ok: false, code: 'UNSUPPORTED_ORIGIN', message: 'Only exact HTTPS origins are transferable.' };
  if (url.username || url.password)
    return { ok: false, code: 'INVALID_ORIGIN', message: 'Origins with embedded credentials are not allowed.' };
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash)
    return { ok: false, code: 'INVALID_ORIGIN', message: 'Provide the bare origin without path, query or fragment.' };
  const host = url.hostname.toLowerCase();
  if (host.includes('*') || host.includes(',') || host.includes('_') || host.includes(' '))
    return { ok: false, code: 'INVALID_ORIGIN', message: 'Wildcard or malformed host names are not allowed.' };
  if (!host.includes('.') || /(^|\.)localhost$/.test(host) || /\.(local|internal|localdomain|onion)$/.test(host) ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':'))
    return { ok: false, code: 'UNSUPPORTED_ORIGIN', message: 'Internal, single-label and literal hosts are not transferable.' };
  return { ok: true, origin: `https://${host}${url.port ? ':' + url.port : ''}` };
}

/** A cookie collected at the source applies to the origin when its domain covers the host. */
export function cookieApplies(cookie, origin) {
  const parsed = normalizeOrigin(origin);
  if (!parsed.ok) return false;
  const host = new URL(parsed.origin).hostname;
  const domain = typeof cookie?.domain === 'string' ? cookie.domain.replace(/^\./, '').toLowerCase() : '';
  return typeof cookie?.name === 'string' && !!domain && (domain === host || host.endsWith('.' + domain));
}

const storageEntries = (list, cap) => {
  if (list === undefined || list === null) return { ok: true, entries: [] };
  if (!Array.isArray(list) || list.length > cap) return { ok: false, code: 'SNAPSHOT_TOO_LARGE', message: `Storage entries exceed the ${cap} entry cap.` };
  const entries = [];
  for (const item of list) {
    const name = Array.isArray(item) ? item[0] : item?.name;
    const value = Array.isArray(item) ? item[1] : item?.value;
    if (typeof name !== 'string' || name.length > 1024 || typeof value !== 'string' || value.length > SNAPSHOT_VALUE_LIMIT)
      return { ok: false, code: 'INVALID_SNAPSHOT_DATA', message: 'Storage entries must be bounded name/value strings.' };
    entries.push({ name, value });
  }
  return { ok: true, entries };
};

const snapshotCookies = (cookies, cap) => {
  if (cookies === undefined || cookies === null) return { ok: true, cookies: [] };
  if (!Array.isArray(cookies) || cookies.length > cap) return { ok: false, code: 'SNAPSHOT_TOO_LARGE', message: `Cookie count exceeds the ${cap} cap.` };
  const picked = [];
  for (const cookie of cookies) {
    if (typeof cookie?.name !== 'string' || cookie.name.length > 1024 ||
      typeof cookie?.value !== 'string' || cookie.value.length > SNAPSHOT_VALUE_LIMIT)
      return { ok: false, code: 'INVALID_SNAPSHOT_DATA', message: 'Cookies must carry bounded string name and value.' };
    const entry = { name: cookie.name, value: cookie.value,
      domain: typeof cookie.domain === 'string' ? cookie.domain : '',
      path: typeof cookie.path === 'string' && cookie.path ? cookie.path : '/',
      secure: cookie.secure === true, httpOnly: cookie.httpOnly === true,
      sameSite: ['no_restriction', 'lax', 'strict', 'unspecified'].includes(cookie.sameSite) ? cookie.sameSite : 'unspecified' };
    if (Number.isFinite(cookie.expirationDate)) entry.expirationDate = cookie.expirationDate;
    if (cookie.partitionKey && typeof cookie.partitionKey === 'object' && !Array.isArray(cookie.partitionKey) &&
      Object.keys(cookie.partitionKey).length) entry.partitionKey = cookie.partitionKey;
    picked.push(entry);
  }
  return { ok: true, cookies: picked };
};

/** Build and size-check the storageState snapshot for one explicit origin. */
export function buildStorageState({ origin, cookies, localStorage, sessionStorage,
  limitBytes = SNAPSHOT_LIMIT_BYTES, cookieCap = SNAPSHOT_COOKIE_LIMIT, entryCap = SNAPSHOT_ENTRY_LIMIT } = {}) {
  const parsed = normalizeOrigin(origin);
  if (!parsed.ok) return parsed;
  const cookieResult = snapshotCookies(cookies, cookieCap);
  if (!cookieResult.ok) return cookieResult;
  const matching = cookieResult.cookies.filter(cookie => cookieApplies(cookie, parsed.origin));
  const localResult = storageEntries(localStorage, entryCap);
  if (!localResult.ok) return localResult;
  const sessionResult = storageEntries(sessionStorage, entryCap);
  if (!sessionResult.ok) return sessionResult;
  const storageState = { cookies: matching, origins: [{ origin: parsed.origin, localStorage: localResult.entries, sessionStorage: sessionResult.entries }] };
  const json = canonicalJson(storageState);
  const bytes = byteLength(json);
  if (bytes > limitBytes) return { ok: false, code: 'SNAPSHOT_TOO_LARGE', message: `Snapshot is ${bytes} bytes; the limit is ${limitBytes}.` };
  return { ok: true, storageState, json, bytes };
}

/** Cumulative snapshot size in bytes: cookies plus both storage areas of every origin. */
export const snapshotByteSize = storageState => byteLength(canonicalJson(storageState));

/** Structural validation of an incoming storageState before it is applied. */
export function validateSnapshotShape(value, { cookieCap = SNAPSHOT_COOKIE_LIMIT, entryCap = SNAPSHOT_ENTRY_LIMIT } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { ok: false, code: 'INVALID_SNAPSHOT', message: 'Snapshot must be an object.' };
  const cookieResult = snapshotCookies(value.cookies, cookieCap);
  if (!cookieResult.ok) return { ok: false, code: 'INVALID_SNAPSHOT', message: cookieResult.message };
  if (!Array.isArray(value.origins) || value.origins.length !== 1)
    return { ok: false, code: 'INVALID_SNAPSHOT', message: 'Snapshot carries exactly one origin.' };
  const parsed = normalizeOrigin(value.origins[0]?.origin);
  if (!parsed.ok) return { ok: false, code: 'INVALID_SNAPSHOT', message: parsed.message };
  const localResult = storageEntries(value.origins[0]?.localStorage, entryCap);
  if (!localResult.ok) return { ok: false, code: 'INVALID_SNAPSHOT', message: localResult.message };
  const sessionResult = storageEntries(value.origins[0]?.sessionStorage, entryCap);
  if (!sessionResult.ok) return { ok: false, code: 'INVALID_SNAPSHOT', message: sessionResult.message };
  return { ok: true, storageState: { cookies: cookieResult.cookies,
    origins: [{ origin: parsed.origin, localStorage: localResult.entries, sessionStorage: sessionResult.entries }] } };
}

/** TTL window for a new snapshot. */
export function expiryPlan({ now, ttlMs } = {}) {
  if (ttlMs !== undefined && (!Number.isSafeInteger(ttlMs) || ttlMs < 60_000 || ttlMs > MAX_SNAPSHOT_TTL_MS))
    return { ok: false, code: 'INVALID_TTL', message: `ttlMs must be between 60000 and ${MAX_SNAPSHOT_TTL_MS}.` };
  const ttl = ttlMs ?? DEFAULT_SNAPSHOT_TTL_MS;
  return { ok: true, issuedAt: now, expiresAt: now + ttl };
}

/**
 * Validate an incoming envelope. Unknown versions are rejected before anything
 * else. recipientKeyId:null skips the recipient check (server-side shape check).
 */
export function validateIncomingEnvelope(envelope, { recipientKeyId = null, now, maxTtlMs = MAX_SNAPSHOT_TTL_MS, skewMs = CLOCK_SKEW_MS } = {}) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope))
    return { ok: false, code: 'INVALID_ENVELOPE', message: 'Envelope must be an object.' };
  if (envelope.version !== SNAPSHOT_FORMAT_VERSION)
    return { ok: false, code: 'UNKNOWN_VERSION', message: `Unknown envelope version: ${JSON.stringify(envelope.version)}.` };
  if (envelope.kind !== SNAPSHOT_KIND)
    return { ok: false, code: 'INVALID_ENVELOPE', message: 'Unknown envelope kind.' };
  if (typeof envelope.snapshotId !== 'string' || !SNAPSHOT_ID_PATTERN.test(envelope.snapshotId) ||
    typeof envelope.originId !== 'string' || !/^[0-9a-f]{64}$/.test(envelope.originId) ||
    typeof envelope.senderKeyId !== 'string' || !KEY_ID_PATTERN.test(envelope.senderKeyId))
    return { ok: false, code: 'INVALID_ENVELOPE', message: 'Envelope identifiers are malformed.' };
  if (!Number.isSafeInteger(envelope.issuedAt) || !Number.isSafeInteger(envelope.expiresAt) ||
    envelope.expiresAt <= envelope.issuedAt)
    return { ok: false, code: 'INVALID_ENVELOPE', message: 'Envelope lifetime bounds are malformed.' };
  if (envelope.expiresAt - envelope.issuedAt > maxTtlMs)
    return { ok: false, code: 'TTL_TOO_LONG', message: 'Envelope lifetime exceeds the protocol maximum.' };
  if (typeof envelope.salt !== 'string' || !/^[A-Za-z0-9+/]{22,24}={0,2}$/.test(envelope.salt))
    return { ok: false, code: 'INVALID_ENVELOPE', message: 'Envelope salt is malformed.' };
  if (!Array.isArray(envelope.wraps) || envelope.wraps.length < 1 || envelope.wraps.length > MAX_RECIPIENTS ||
    envelope.wraps.some(wrap => !wrap || typeof wrap.keyId !== 'string' || !KEY_ID_PATTERN.test(wrap.keyId) ||
      typeof wrap.iv !== 'string' || typeof wrap.wrapped !== 'string'))
    return { ok: false, code: 'INVALID_ENVELOPE', message: 'Envelope key wraps are malformed.' };
  if (!envelope.body || typeof envelope.body.iv !== 'string' || typeof envelope.body.ciphertext !== 'string')
    return { ok: false, code: 'INVALID_ENVELOPE', message: 'Envelope body is malformed.' };
  if (recipientKeyId !== null && !envelope.wraps.some(wrap => wrap.keyId === recipientKeyId))
    return { ok: false, code: 'WRONG_RECIPIENT', message: 'No key wrap targets this device.' };
  if (now < envelope.issuedAt - skewMs)
    return { ok: false, code: 'NOT_YET_VALID', message: 'Envelope is dated in the future beyond the allowed clock skew.' };
  if (now >= envelope.expiresAt)
    return { ok: false, code: 'EXPIRED', message: 'Envelope has expired.' };
  return { ok: true, header: headerFields(envelope) };
}

const cookieKey = cookie => `${cookie.name}\u0000${(cookie.domain || '').toLowerCase()}\u0000${cookie.path || '/'}`;

/** Apply plan: what to set, what to remove, and which current values would be replaced. */
export function diffForApply(current, incoming) {
  const currentByKey = new Map((current?.cookies ?? []).map(cookie => [cookieKey(cookie), cookie]));
  const incomingKeys = new Set((incoming?.cookies ?? []).map(cookieKey));
  const conflicts = { cookies: [], localStorage: [], sessionStorage: [] };
  for (const cookie of incoming?.cookies ?? []) {
    const existing = currentByKey.get(cookieKey(cookie));
    if (existing && existing.value !== cookie.value) conflicts.cookies.push(cookie.name);
  }
  const plan = {
    toSet: incoming?.cookies ?? [],
    toRemove: (current?.cookies ?? []).filter(cookie => !incomingKeys.has(cookieKey(cookie))),
    storagePlan: { localStorage: [], sessionStorage: [] },
    conflicts,
  };
  const incomingOrigin = incoming?.origins?.[0] ?? {};
  const currentOrigin = current?.origins?.[0] ?? {};
  for (const area of ['localStorage', 'sessionStorage']) {
    const byName = new Map((currentOrigin[area] ?? []).map(entry => [entry.name, entry.value]));
    for (const entry of incomingOrigin[area] ?? []) {
      if (byName.has(entry.name) && byName.get(entry.name) !== entry.value) conflicts[area].push(entry.name);
      plan.storagePlan[area].push(entry);
    }
  }
  return plan;
}

/**
 * Origin state after an apply attempt: successful writes are in, failed writes
 * are absent. Input for computing the rollback plan back to `saved`.
 */
export function stateAfterApplyAttempt(saved, setResults = [], removeResults = []) {
  const removed = new Set(removeResults.filter(result => result.ok).map(result => cookieKey(result.cookie)));
  const overwritten = new Set(setResults.filter(result => result.ok).map(result => cookieKey(result.cookie)));
  const cookies = [
    ...(saved?.cookies ?? []).filter(cookie => !removed.has(cookieKey(cookie)) && !overwritten.has(cookieKey(cookie))),
    ...setResults.filter(result => result.ok).map(result => result.cookie),
  ];
  return { cookies, origins: saved?.origins ?? [{ origin: '', localStorage: [], sessionStorage: [] }] };
}

/** Queue item state machine: pending → claimed (atomic, one-shot) or expired/revoked. */
export function claimDecision(item, now) {
  if (!item || item.state === 'claimed') return { ok: false, code: 'ALREADY_CLAIMED', message: 'Snapshot was already delivered once.' };
  if (item.state === 'revoked') return { ok: false, code: 'REVOKED', message: 'Snapshot was revoked.' };
  if (now >= item.expiresAt) return { ok: false, code: 'EXPIRED', message: 'Snapshot has expired.' };
  return { ok: true, decision: 'claim' };
}

/** Trusted recipients for a source device: everyone else, oldest first, capped. */
export function recipientsFor(sourceKeyId, devices, max = MAX_RECIPIENTS) {
  return devices.filter(device => device.keyId !== sourceKeyId).slice(0, max)
    .map(device => ({ keyId: device.keyId, publicKey: device.publicKey, fingerprint: device.fingerprint }));
}

const publicShapeOk = device => device && KEY_ID_PATTERN.test(device.keyId ?? '') &&
  /^[A-Za-z0-9+/]{42,44}={0,2}$/.test(device.publicKey ?? '') && FINGERPRINT_PATTERN.test(device.fingerprint ?? '');

/** Upsert a device key after its fingerprint was verified by the owner. */
export function registerDeviceDecision(devices, candidate, { max = MAX_DEVICES, now } = {}) {
  if (!publicShapeOk(candidate) || (candidate.label !== undefined && typeof candidate.label !== 'string'))
    return { ok: false, code: 'INVALID_DEVICE', message: 'Device keyId, publicKey or fingerprint is malformed.' };
  const label = (candidate.label ?? '').replace(/[^\w .-]/g, '').slice(0, 128);
  const existing = devices.find(device => device.keyId === candidate.keyId);
  if (existing) return { ok: true, added: false, devices: devices.map(device => device.keyId === candidate.keyId ? { ...device, label: label || device.label } : device) };
  if (devices.length >= max) return { ok: false, code: 'DEVICE_LIMIT', message: `At most ${max} paired devices are supported.` };
  return { ok: true, added: true, devices: [...devices, { keyId: candidate.keyId, publicKey: candidate.publicKey, fingerprint: candidate.fingerprint, label, addedAt: now }] };
}

/** Revocation removes the key from the trusted list; future snapshots skip it. */
export function revokeDeviceDecision(devices, keyId) {
  if (typeof keyId !== 'string' || !KEY_ID_PATTERN.test(keyId))
    return { ok: false, code: 'INVALID_DEVICE', message: 'keyId is malformed.' };
  if (!devices.some(device => device.keyId === keyId))
    return { ok: false, code: 'UNKNOWN_DEVICE', message: 'No paired device carries this keyId.' };
  return { ok: true, devices: devices.filter(device => device.keyId !== keyId) };
}

/** Visual key fingerprint: first 8 digest bytes as four hex groups. */
export function fingerprintFromBytes(bytes) {
  if (!bytes || bytes.length < 8) return '';
  const hex = Array.from(bytes.slice(0, 8), byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
  return hex.replace(/(.{4})(?=.)/g, '$1 ');
}

/** target_profile accepts the browserId or a unique connected browser label. */
export function resolveTargetProfile(candidate, browsers) {
  if (typeof candidate !== 'string' || !candidate.length) return null;
  const byId = browsers.find(browser => browser.browserId === candidate);
  if (byId) return byId.browserId;
  const byLabel = browsers.filter(browser => browser.browserLabel === candidate);
  return byLabel.length === 1 ? byLabel[0].browserId : null;
}
