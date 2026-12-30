import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const STORE_ORIGIN = 'https://chromewebstore.google.com';
const EXTENSION_ID = /^[a-p]{32}$/;
const VERSION = /^\d+(?:\.\d+){1,3}$/;
const defaults = Object.freeze({
  archiveBytes: 128 * 1024 * 1024, unpackedBytes: 512 * 1024 * 1024,
  fileBytes: 128 * 1024 * 1024, entries: 50000, headerBytes: 1024 * 1024,
  searchBytes: 8 * 1024 * 1024, timeoutMs: 60000, redirects: 6,
});
const utf8 = new TextDecoder('utf-8', { fatal: true });
const sha256 = data => createHash('sha256').update(data).digest('hex');

export class ExtensionSourceError extends Error {
  constructor(code, message, details = {}) {
    super(message); this.name = 'ExtensionSourceError'; this.code = code; this.details = details;
  }
}
const fail = (code, message, details) => { throw new ExtensionSourceError(code, message, details); };
function checkAbort(signal) {
  if (signal?.aborted) fail('ABORTED', 'Extension source preparation was cancelled.', { dispatched: false });
}
function limitsFor(input = {}) {
  const result = { ...defaults, ...input };
  for (const [key, value] of Object.entries(result)) {
    if (!(key in defaults) || !Number.isSafeInteger(value) || value < 1) fail('INVALID_SOURCE_LIMIT', 'Source limits must be positive integers.', { field: key });
  }
  return result;
}
function safeUrl(input) {
  try { const u = new URL(input); u.username = ''; u.password = ''; u.search = ''; u.hash = ''; return u.href; }
  catch { return String(input); }
}
function allowedUrl(input) {
  let u; try { u = new URL(input); } catch { fail('INVALID_SOURCE_URL', 'Expected an absolute HTTPS URL.'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.username || u.password || u.hash || (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback))) {
    fail('INVALID_SOURCE_URL', 'Package URLs require HTTPS, or HTTP on loopback; credentials and fragments must be separate.');
  }
  return u;
}
function expectedId(input) {
  if (input !== undefined && !EXTENSION_ID.test(input)) fail('INVALID_EXTENSION_ID', 'Expected a 32-character Chrome extension ID.');
  return input;
}
export function extensionIdFromKey(key) {
  let bytes;
  if (Buffer.isBuffer(key)) bytes = key;
  else {
    if (typeof key !== 'string' || !key.length) fail('INVALID_MANIFEST_KEY', 'Extension key must be base64 or PEM.');
    let text = key;
    if (text.startsWith('-----BEGIN')) {
      const match = text.match(/^-----BEGIN [^-]+-----([\s\S]+?)-----END [^-]+-----\s*$/);
      if (!match) fail('INVALID_MANIFEST_KEY', 'Extension PEM key is malformed.');
      text = match[1];
    }
    text = text.replace(/[\t\n\r\f ]/g, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 === 1 || /=[^=]/.test(text)) fail('INVALID_MANIFEST_KEY', 'Extension key is not valid base64.');
    bytes = Buffer.from(text, 'base64');
  }
  if (!bytes.length) fail('INVALID_MANIFEST_KEY', 'Extension key cannot be empty.');
  // Chromium hashes decoded manifest key bytes. CRX proof validation is separate.
  return createHash('sha256').update(bytes).digest().subarray(0, 16).toString('hex').replace(/[0-9a-f]/g, x => String.fromCharCode(97 + parseInt(x, 16)));
}
export function extensionIdFromPath(path) {
  if (!isAbsolute(path)) fail('INVALID_SOURCE_PATH', 'A path-bound extension requires an absolute path.');
  const normalized = process.platform === 'win32' ? path.replace(/^[a-z]:/, x => x.toUpperCase()) : path;
  const bytes = Buffer.from(normalized, process.platform === 'win32' ? 'utf16le' : 'utf8');
  return createHash('sha256').update(bytes).digest().subarray(0, 16).toString('hex').replace(/[0-9a-f]/g, x => String.fromCharCode(97 + parseInt(x, 16)));
}

export function parseExtensionSource(source) {
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    if (typeof source.query === 'string' && Object.keys(source).every(k => k === 'query')) {
      const query = source.query.trim(); if (!query) fail('INVALID_SOURCE', 'The extension search query is empty.');
      return { kind: 'query', value: query };
    }
    fail('INVALID_SOURCE', 'A structured extension source must contain only query.');
  }
  if (typeof source !== 'string' || !source.trim()) fail('INVALID_SOURCE', 'An extension source is required.');
  let value = source.trim();
  if (value.startsWith('file:')) {
    try { value = fileURLToPath(value); } catch { fail('INVALID_SOURCE_PATH', 'Invalid file URL.'); }
  }
  if (value.startsWith('~/')) value = join(homedir(), value.slice(2));
  if (isAbsolute(value)) return { kind: 'path', value };
  if (EXTENSION_ID.test(value)) return { kind: 'store', value, extensionId: value };
  if (/^https?:/i.test(value)) {
    const url = allowedUrl(value);
    if (['chromewebstore.google.com', 'chrome.google.com'].includes(url.hostname)) {
      const found = url.pathname.match(/\/(?:webstore\/)?detail\/(?:[^/]+\/)?([a-p]{32})(?:\/|$)/);
      if (!found) fail('INVALID_STORE_URL', 'The Chrome Web Store link must identify one extension.');
      return { kind: 'store', value: safeUrl(url.href), extensionId: found[1] };
    }
    return { kind: 'url', value: url.href };
  }
  return { kind: 'query', value };
}

async function fetchBytes(url, { signal, limits, maximum, accept = '*/*' }) {
  const deadline = AbortSignal.timeout(limits.timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let current = allowedUrl(url);
  try {
    for (let redirect = 0; redirect <= limits.redirects; redirect++) {
      checkAbort(signal);
      const response = await fetch(current, {
        redirect: 'manual', signal: combined,
        headers: { accept, 'accept-language': 'en-US,en;q=0.8', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36' },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (!location || redirect === limits.redirects) fail('SOURCE_REDIRECT_LIMIT', 'The package URL has an invalid or excessive redirect chain.');
        current = allowedUrl(new URL(location, current).href); continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        fail('SOURCE_HTTP_ERROR', 'The extension source returned HTTP ' + response.status + '.', { status: response.status, url: safeUrl(current.href) });
      }
      const announced = Number(response.headers.get('content-length'));
      if (Number.isFinite(announced) && announced > maximum) {
        await response.body?.cancel(); fail('SOURCE_TOO_LARGE', 'The extension source exceeds the configured byte limit.', { maximum });
      }
      const reader = response.body?.getReader();
      if (!reader) fail('SOURCE_EMPTY', 'The extension source returned no data.');
      const chunks = []; let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read(); if (done) break;
          size += value.byteLength;
          if (size > maximum) fail('SOURCE_TOO_LARGE', 'The extension source exceeds the configured byte limit.', { maximum });
          chunks.push(Buffer.from(value)); checkAbort(signal);
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (!size) fail('SOURCE_EMPTY', 'The extension source returned no data.');
      return { bytes: Buffer.concat(chunks, size), url: safeUrl(current.href), contentType: response.headers.get('content-type') };
    }
  } catch (error) {
    if (error instanceof ExtensionSourceError) throw error;
    checkAbort(signal);
    if (deadline.aborted) fail('SOURCE_TIMEOUT', 'The extension source did not finish before the download timeout.');
    fail('SOURCE_NETWORK_ERROR', 'Could not retrieve the extension source.', { url: safeUrl(current.href), causeCode: error?.cause?.code || error?.code });
  }
}

function htmlDecode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi, (all, entity) => {
    if (entity[0] === '#') {
      const value = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '';
    }
    return ({ amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' })[entity.toLowerCase()] || all;
  });
}
const plainText = text => htmlDecode(text.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const attribute = (tag, name) => {
  const match = tag.match(new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\\x27([^\\x27]*)\\x27)', 'i'));
  return match ? htmlDecode(match[1] ?? match[2]) : undefined;
};
function parseSearchHtml(html, limit) {
  const candidates = []; const seen = new Set();
  for (const match of html.matchAll(/<a\b[^>]*>/gi)) {
    const href = attribute(match[0], 'href'); if (!href) continue;
    let url; try { url = new URL(href, STORE_ORIGIN + '/'); } catch { continue; }
    if (url.origin !== STORE_ORIGIN) continue;
    const id = url.pathname.match(/^\/detail\/(?:[^/]+\/)?([a-p]{32})\/?$/)?.[1];
    if (!id || seen.has(id)) continue;
    let name = attribute(match[0], 'aria-label');
    const labelled = attribute(match[0], 'aria-labelledby')?.split(/\s+/)[0];
    if (!name && labelled && /^[A-Za-z0-9_-]+$/.test(labelled)) {
      const labelMatch = new RegExp('<[^>]+\\bid=["\\x27]' + labelled + '["\\x27][^>]*>([\\s\\S]{0,5000}?)<\\/h[1-6]>', 'i').exec(html);
      if (labelMatch) name = plainText(labelMatch[1]);
    }
    if (!name) {
      const tail = html.slice(match.index + match[0].length, match.index + match[0].length + 6000);
      const heading = tail.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i);
      if (heading) name = plainText(heading[1]);
    }
    if (!name) continue;
    seen.add(id); candidates.push({ extensionId: id, name: plainText(name), url: STORE_ORIGIN + url.pathname });
    if (candidates.length >= limit) break;
  }
  return candidates;
}
export async function searchExtensionSources({ query, signal, limit = 10, limits: customLimits } = {}) {
  if (typeof query !== 'string' || !query.trim() || query.trim().length > 500) fail('INVALID_SOURCE_QUERY', 'Provide an extension name or a search query of at most 500 characters.');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) fail('INVALID_SOURCE_LIMIT', 'Search limit must be between 1 and 50.');
  const limits = limitsFor(customLimits);
  const sourceUrl = STORE_ORIGIN + '/search/' + encodeURIComponent(query.trim());
  const { bytes } = await fetchBytes(sourceUrl, { signal, limits, maximum: limits.searchBytes, accept: 'text/html' });
  const html = bytes.toString('utf8');
  const candidates = parseSearchHtml(html, limit);
  if (!candidates.length && !/(?:No results|no matching|Try different|No extensions found)/i.test(html)) {
    fail('SOURCE_SEARCH_UNAVAILABLE', 'The Web Store search response did not contain readable extension candidates.', { sourceUrl });
  }
  return { query: query.trim(), candidates, sourceUrl };
}

function readVarint(bytes, cursor) {
  let value = 0n; let shift = 0n;
  for (let count = 0; count < 10 && cursor.offset < bytes.length; count++) {
    const byte = bytes[cursor.offset++]; value |= BigInt(byte & 127) << shift;
    if (!(byte & 128)) {
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail('INVALID_CRX', 'A CRX protobuf value exceeds the supported range.');
      return Number(value);
    }
    shift += 7n;
  }
  fail('INVALID_CRX', 'Malformed CRX protobuf varint.');
}
function protobufFields(bytes) {
  const fields = []; const cursor = { offset: 0 };
  while (cursor.offset < bytes.length) {
    const tag = readVarint(bytes, cursor); const number = Math.floor(tag / 8); const type = tag & 7;
    if (!number) fail('INVALID_CRX', 'Malformed CRX protobuf field.');
    let value;
    if (type === 0) value = readVarint(bytes, cursor);
    else if (type === 2) {
      const size = readVarint(bytes, cursor);
      if (size > bytes.length - cursor.offset) fail('INVALID_CRX', 'Truncated CRX protobuf field.');
      value = bytes.subarray(cursor.offset, cursor.offset + size); cursor.offset += size;
    } else if (type === 1 || type === 5) {
      const size = type === 1 ? 8 : 4;
      if (size > bytes.length - cursor.offset) fail('INVALID_CRX', 'Truncated CRX protobuf field.');
      value = bytes.subarray(cursor.offset, cursor.offset + size); cursor.offset += size;
    } else fail('INVALID_CRX', 'Unsupported CRX protobuf wire type.');
    fields.push({ number, type, value });
  }
  return fields;
}
function oneBytes(fields, number) {
  const selected = fields.filter(x => x.number === number);
  if (selected.length !== 1 || selected[0].type !== 2) fail('INVALID_CRX', 'A required CRX field is missing or ambiguous.', { field: number });
  return selected[0].value;
}
function verifyProof(key, signature, data, algorithm, kind) {
  let publicKey;
  try { publicKey = createPublicKey({ key, format: 'der', type: 'spki' }); }
  catch { fail('INVALID_CRX_SIGNATURE', 'The CRX signing key is invalid.'); }
  if (publicKey.asymmetricKeyType !== kind) fail('INVALID_CRX_SIGNATURE', 'The CRX signing key does not match its proof algorithm.');
  let valid = false;
  try { valid = verifySignature(algorithm, data, publicKey, signature); } catch {}
  if (!valid) fail('INVALID_CRX_SIGNATURE', 'The CRX package signature could not be verified.');
}
export function verifyCrx(bytes, { expectedExtensionId, limits: customLimits } = {}) {
  const limits = limitsFor(customLimits); const expected = expectedId(expectedExtensionId);
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  if (bytes.length > limits.archiveBytes) fail('SOURCE_TOO_LARGE', 'CRX exceeds the configured byte limit.');
  if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'Cr24') fail('INVALID_CRX', 'The file is not a CRX package.');
  const version = bytes.readUInt32LE(4); let key, archive, extensionId, proofs;
  if (version === 2) {
    if (bytes.length < 16) fail('INVALID_CRX', 'Truncated CRX2 header.');
    const keySize = bytes.readUInt32LE(8), signatureSize = bytes.readUInt32LE(12);
    const end = 16 + keySize + signatureSize;
    if (!keySize || !signatureSize || end >= bytes.length || keySize + signatureSize > limits.headerBytes) fail('INVALID_CRX', 'Invalid CRX2 header lengths.');
    key = bytes.subarray(16, 16 + keySize);
    const signature = bytes.subarray(16 + keySize, end); archive = bytes.subarray(end);
    verifyProof(key, signature, archive, 'sha1', 'rsa'); extensionId = extensionIdFromKey(key); proofs = 1;
  } else if (version === 3) {
    const headerSize = bytes.readUInt32LE(8);
    if (!headerSize || headerSize > limits.headerBytes || headerSize > bytes.length - 13) fail('INVALID_CRX', 'Invalid CRX3 header length.');
    const header = bytes.subarray(12, 12 + headerSize);
    for (const token of ['504b0506', '504b0606', '504b0607']) {
      if (header.includes(Buffer.from(token, 'hex'))) fail('INVALID_CRX', 'CRX header contains an ambiguous ZIP record.');
    }
    const fields = protobufFields(header);
    const signed = oneBytes(fields, 10000);
    const declared = oneBytes(protobufFields(signed), 1);
    if (declared.length !== 16) fail('INVALID_CRX', 'The signed CRX ID is not 16 bytes.');
    extensionId = declared.toString('hex').replace(/[0-9a-f]/g, x => String.fromCharCode(97 + parseInt(x, 16)));
    archive = bytes.subarray(12 + headerSize);
    const length = Buffer.alloc(4); length.writeUInt32LE(signed.length);
    const data = Buffer.concat([Buffer.from('CRX3 SignedData\0', 'utf8'), length, signed, archive]);
    proofs = 0;
    for (const field of fields.filter(x => x.number === 2 || x.number === 3)) {
      if (field.type !== 2) fail('INVALID_CRX', 'Malformed CRX signing proof.');
      const proof = protobufFields(field.value); const candidate = oneBytes(proof, 1);
      const signature = oneBytes(proof, 2);
      verifyProof(candidate, signature, data, 'sha256', field.number === 2 ? 'rsa' : 'ec');
      if (extensionIdFromKey(candidate) === extensionId) key = candidate;
      proofs++;
    }
    if (!proofs || !key) fail('INVALID_CRX_SIGNATURE', 'The CRX has no verified proof matching its declared extension ID.');
  } else fail('UNSUPPORTED_CRX_VERSION', 'Unsupported CRX package version.', { version });
  if (expected && extensionId !== expected) fail('EXTENSION_ID_MISMATCH', 'The signed extension ID differs from the requested extension.', { expected, actual: extensionId });
  return { archive, extensionId, publicKey: key.toString('base64'), signature: { verified: true, format: 'crx' + version, proofs, keySha256: sha256(key) } };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(data) { let value = 0xffffffff; for (const byte of data) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8); return (value ^ 0xffffffff) >>> 0; }
function zipName(bytes, flags) {
  if (bytes.includes(0)) fail('INVALID_ZIP_PATH', 'Archive entry names cannot contain NUL.');
  let name;
  try { name = utf8.decode(bytes); }
  catch { fail('UNSUPPORTED_ZIP_ENCODING', 'Archive entry names must use UTF-8 or ASCII.'); }
  if (name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').some(x => x === '..' || x === '.')) {
    fail('INVALID_ZIP_PATH', 'Archive entries must stay inside the extension directory.');
  }
  if (!name || name.split('/').slice(0, -1).some(x => !x)) fail('INVALID_ZIP_PATH', 'Malformed archive entry path.');
  return name;
}
export function unpackZip(bytes, { limits: customLimits, includeMode = false } = {}) {
  const limits = limitsFor(customLimits);
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  if (bytes.length > limits.archiveBytes) fail('SOURCE_TOO_LARGE', 'ZIP exceeds the configured byte limit.');
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { end = i; break; }
  }
  if (end < 0) fail('INVALID_ZIP', 'ZIP end-of-directory record was not found.');
  const disk = bytes.readUInt16LE(end + 4), centralDisk = bytes.readUInt16LE(end + 6);
  const diskCount = bytes.readUInt16LE(end + 8), count = bytes.readUInt16LE(end + 10);
  const centralSize = bytes.readUInt32LE(end + 12), centralOffset = bytes.readUInt32LE(end + 16);
  if (disk || centralDisk || diskCount !== count) fail('UNSUPPORTED_ZIP', 'Multi-disk ZIP archives are not supported.');
  if (count === 65535 || centralSize === 0xffffffff || centralOffset === 0xffffffff) fail('UNSUPPORTED_ZIP', 'ZIP64 packages exceed this extractor format.');
  if (count > limits.entries || centralOffset + centralSize !== end) fail('INVALID_ZIP', 'Invalid ZIP central directory.', { entries: count, maximum: limits.entries });
  const entries = []; const names = new Set(); let offset = centralOffset; let total = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) fail('INVALID_ZIP', 'Malformed ZIP central directory entry.');
    const flags = bytes.readUInt16LE(offset + 8), method = bytes.readUInt16LE(offset + 10);
    const crc = bytes.readUInt32LE(offset + 16), compressed = bytes.readUInt32LE(offset + 20), size = bytes.readUInt32LE(offset + 24);
    const nameSize = bytes.readUInt16LE(offset + 28), extraSize = bytes.readUInt16LE(offset + 30), commentSize = bytes.readUInt16LE(offset + 32);
    const entryDisk = bytes.readUInt16LE(offset + 34), attributes = bytes.readUInt32LE(offset + 38), localOffset = bytes.readUInt32LE(offset + 42);
    if (offset + 46 + nameSize + extraSize + commentSize > end) fail('INVALID_ZIP', 'Truncated ZIP entry.');
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameSize); const name = zipName(nameBytes, flags);
    offset += 46 + nameSize + extraSize + commentSize;
    if (flags & 1 || entryDisk || ![0, 8].includes(method)) fail('UNSUPPORTED_ZIP', 'Encrypted, multi-disk or unsupported ZIP compression.');
    if (((attributes >>> 16) & 0xf000) === 0xa000) fail('INVALID_ZIP_PATH', 'Archive symbolic links are not extracted.');
    const canonical = name.normalize('NFC').replace(/\/$/, '');
    if (names.has(canonical)) fail('INVALID_ZIP_PATH', 'Archive has duplicate entry paths.');
    names.add(canonical);
    if (size > limits.fileBytes || total + size > limits.unpackedBytes) fail('SOURCE_TOO_LARGE', 'Expanded extension exceeds the configured byte limit.', { maximum: limits.unpackedBytes });
    total += size;
    if (localOffset + 30 > centralOffset || bytes.readUInt32LE(localOffset) !== 0x04034b50) fail('INVALID_ZIP', 'Malformed ZIP local header.');
    const localFlags = bytes.readUInt16LE(localOffset + 6), localMethod = bytes.readUInt16LE(localOffset + 8);
    const localNameSize = bytes.readUInt16LE(localOffset + 26), localExtraSize = bytes.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameSize + localExtraSize;
    if (start + compressed > centralOffset || localMethod !== method || localFlags !== flags ||
        !bytes.subarray(localOffset + 30, localOffset + 30 + localNameSize).equals(nameBytes)) fail('INVALID_ZIP', 'ZIP local and central records disagree.');
    if (!(flags & 8) && (bytes.readUInt32LE(localOffset + 14) !== crc || bytes.readUInt32LE(localOffset + 18) !== compressed || bytes.readUInt32LE(localOffset + 22) !== size)) fail('INVALID_ZIP', 'ZIP entry lengths or checksum disagree.');
    let data;
    try { data = method === 0 ? Buffer.from(bytes.subarray(start, start + compressed)) : inflateRawSync(bytes.subarray(start, start + compressed), { maxOutputLength: Math.max(1, size) }); }
    catch { fail('INVALID_ZIP', 'ZIP entry could not be decompressed within its declared length.'); }
    if (data.length !== size || crc32(data) !== crc) fail('INVALID_ZIP_CHECKSUM', 'ZIP entry checksum or length is invalid.');
    if (name.endsWith('/') && size) fail('INVALID_ZIP', 'ZIP directory entries must be empty.');
    entries.push({ name, directory: name.endsWith('/'), data,
      ...(includeMode ? { executable: Boolean((attributes >>> 16) & 0o111) } : {}) });
  }
  if (offset !== end) fail('INVALID_ZIP', 'ZIP central directory size is inconsistent.');
  return entries;
}

function parseManifest(bytes) {
  let manifest; try { manifest = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { fail('INVALID_EXTENSION_MANIFEST', 'Extension manifest.json is not valid JSON.'); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      typeof manifest.name !== 'string' || !manifest.name || typeof manifest.version !== 'string' || !/^\d+(?:\.\d+){0,3}$/.test(manifest.version) ||
      !Number.isInteger(manifest.manifest_version)) fail('INVALID_EXTENSION_MANIFEST', 'Extension manifest requires name, version and manifest_version.');
  if (Object.hasOwn(manifest, 'key')) extensionIdFromKey(manifest.key);
  return manifest;
}
function identity(manifest, directory, signingKey) {
  const key = signingKey || manifest.key;
  return key ? { extensionId: extensionIdFromKey(key), kind: signingKey ? 'crx-key' : 'manifest-key', pathBound: false } :
    { extensionId: extensionIdFromPath(directory), kind: 'path', pathBound: true };
}
// A copy older than 0.6.0 registered a different manifest key; its update keeps that key so
// Chrome still sees the same extension. shortcut: an unpacked directory source is never
// rewritten and still requires an exact ID match.
export function carriedPreparedKey(preparedKey, carryKey, expectedExtensionId) {
  if (typeof carryKey !== 'string' || typeof expectedExtensionId !== 'string') return preparedKey;
  try {
    if (extensionIdFromKey(carryKey) !== expectedExtensionId) return preparedKey;
    if (preparedKey == null || extensionIdFromKey(preparedKey) !== expectedExtensionId) return carryKey;
    return preparedKey;
  } catch { return preparedKey; }
}
function assertIdentity(actual, expected) {
  if (expected && actual !== expected) fail('EXTENSION_ID_MISMATCH', 'The extension ID differs from the requested extension.', { expected, actual });
}
async function validateDirectory(directory, expected, signal) {
  checkAbort(signal);
  const real = await fs.realpath(directory); const stat = await fs.stat(real);
  if (!stat.isDirectory()) fail('INVALID_SOURCE_PATH', 'The unpacked extension path is not a directory.');
  const manifestFile = join(real, 'manifest.json');
  const ms = await fs.stat(manifestFile);
  if (!ms.isFile() || ms.size > 4 * 1024 * 1024) fail('INVALID_EXTENSION_MANIFEST', 'Extension manifest.json is missing or too large.');
  const raw = await fs.readFile(manifestFile); const manifest = parseManifest(raw);
  const id = identity(manifest, real); assertIdentity(id.extensionId, expected);
  return { directory: real, extensionId: id.extensionId, identity: id, manifest, managed: false,
    sha256: sha256(raw), provenance: { kind: 'unpacked', input: real, sha256: sha256(raw), digestKind: 'manifest', signature: { verified: false } } };
}
async function directoryMatches(directory, expected) {
  const actual = new Map();
  async function walk(folder, prefix) {
    for (const ent of await fs.readdir(folder, { withFileTypes: true })) {
      const name = prefix ? prefix + '/' + ent.name : ent.name; const path = join(folder, ent.name);
      if (ent.isDirectory()) { if (!await walk(path, name)) return false; }
      else if (ent.isFile()) {
        const expectedFile = expected.get(name);
        if (!expectedFile || (await fs.stat(path)).size !== expectedFile.size) return false;
        actual.set(name, sha256(await fs.readFile(path)));
      }
      else return false;
    }
    return true;
  }
  try {
    const stat = await fs.lstat(directory); if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (!await walk(directory, '')) return false;
    return actual.size === expected.size && [...expected].every(([name, file]) => actual.get(name) === file.digest);
  } catch { return false; }
}

export async function prepareExtensionSource({ source, expectedExtensionId, destinationRoot, browserVersion = '157.0.0.0', signal, limits: customLimits, carryKey } = {}) {
  const limits = limitsFor(customLimits); const expected = expectedId(expectedExtensionId); checkAbort(signal);
  let parsed = parseExtensionSource(source);
  if (parsed.kind === 'query') {
    const found = await searchExtensionSources({ query: parsed.value, signal, limits });
    const normalized = value => value.normalize('NFKC').trim().toLocaleLowerCase('en-US');
    const exact = found.candidates.filter(x => normalized(x.name) === normalized(parsed.value) && (!expected || x.extensionId === expected));
    if (exact.length !== 1) fail(found.candidates.length ? 'SOURCE_AMBIGUOUS' : 'SOURCE_NOT_FOUND',
      found.candidates.length ? 'Choose the intended extension ID from the Web Store candidates.' : 'No matching extension was found.', found);
    parsed = { kind: 'store', value: exact[0].url, extensionId: exact[0].extensionId };
  }
  let bytes, downloadedUrl;
  if (parsed.kind === 'path') {
    const path = await fs.realpath(parsed.value); const stat = await fs.stat(path);
    if (stat.isDirectory()) return validateDirectory(path, expected, signal);
    if (!stat.isFile()) fail('INVALID_SOURCE_PATH', 'The extension source is not a regular file or directory.');
    if (stat.size > limits.archiveBytes) fail('SOURCE_TOO_LARGE', 'Extension package exceeds the configured byte limit.');
    bytes = await fs.readFile(path); parsed.value = path;
  } else {
    let url;
    if (parsed.kind === 'store') {
      assertIdentity(parsed.extensionId, expected);
      if (!VERSION.test(browserVersion)) fail('INVALID_BROWSER_VERSION', 'Provide the installed browser version for Web Store package selection.');
      url = new URL('https://clients2.google.com/service/update2/crx');
      url.searchParams.set('response', 'redirect'); url.searchParams.set('prodversion', browserVersion);
      url.searchParams.set('acceptformat', 'crx2,crx3'); url.searchParams.set('x', 'id=' + parsed.extensionId + '&uc');
    } else url = new URL(parsed.value);
    const fetched = await fetchBytes(url.href, { signal, limits, maximum: limits.archiveBytes });
    bytes = fetched.bytes; downloadedUrl = fetched.url;
  }
  checkAbort(signal);
  if (!destinationRoot || !isAbsolute(destinationRoot)) fail('INVALID_DESTINATION', 'Package preparation requires an absolute destinationRoot.');
  // A CRX of the 0.6.0+ release key legitimately signs a different ID than a pre-0.6.0
  // registered copy; the carry keeps the registered key and the signature stays verified.
  const carryApplies = carriedPreparedKey(null, carryKey, expected || parsed.extensionId) === carryKey;
  const signed = bytes.subarray(0, 4).toString('ascii') === 'Cr24' ? verifyCrx(bytes, { expectedExtensionId: carryApplies ? undefined : (expected || parsed.extensionId), limits }) : undefined;
  if (parsed.kind === 'store' && !signed) fail('INVALID_CRX', 'The Web Store returned a package without a verified CRX signature.');
  const entries = unpackZip(signed ? signed.archive : bytes, { limits });
  let manifestEntry = entries.find(x => x.name === 'manifest.json' && !x.directory);
  let stripPrefix = '';
  if (!manifestEntry) {
    const manifests = entries.filter(x => /^[^/]+\/manifest\.json$/.test(x.name) && !x.directory);
    if (manifests.length === 1 && entries.every(x => x.name === manifests[0].name.split('/')[0] + '/' || x.name.startsWith(manifests[0].name.split('/')[0] + '/'))) {
      stripPrefix = manifests[0].name.slice(0, -'manifest.json'.length); manifestEntry = manifests[0];
    }
  }
  if (!manifestEntry) fail('INVALID_EXTENSION_MANIFEST', 'Package must contain one extension manifest at its root.');
  const manifest = parseManifest(manifestEntry.data);
  if (signed) {
    if (manifest.key && extensionIdFromKey(manifest.key) !== signed.extensionId) fail('EXTENSION_ID_MISMATCH', 'Manifest key differs from the verified CRX identity.');
    manifest.key = signed.publicKey;
  }
  await fs.mkdir(destinationRoot, { recursive: true, mode: 0o700 });
  const root = await fs.realpath(destinationRoot);
  const archiveHash = sha256(bytes);
  const directory = join(root, (signed?.extensionId || 'package') + '-' + archiveHash.slice(0, 32));
  const keyBeforeCarry = manifest.key;
  manifest.key = carriedPreparedKey(manifest.key, carryKey, expected || parsed.extensionId);
  const id = identity(manifest, directory, manifest.key === keyBeforeCarry ? signed?.publicKey : undefined); assertIdentity(id.extensionId, expected || parsed.extensionId);
  const stage = await fs.mkdtemp(join(root, '.prepare-')); const expectedFiles = new Map(); const omittedPaths = [];
  try {
    for (const entry of entries) {
      checkAbort(signal);
      const name = stripPrefix ? entry.name.slice(stripPrefix.length) : entry.name;
      if (!name) continue;
      // Packed-content verification metadata does not apply to an unpacked registration.
      if (name === '_metadata/' || name.startsWith('_metadata/')) { omittedPaths.push(name); continue; }
      const destination = resolve(stage, name);
      if (relative(stage, destination).startsWith('..' + sep) || destination === stage) fail('INVALID_ZIP_PATH', 'Archive path escapes its preparation directory.');
      if (entry.directory) { await fs.mkdir(destination, { recursive: true, mode: 0o700 }); continue; }
      await fs.mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      const data = name === 'manifest.json' ? Buffer.from(JSON.stringify(manifest, null, 2) + '\n') : entry.data;
      await fs.writeFile(destination, data, { flag: 'wx', mode: 0o600 }); expectedFiles.set(name, { digest: sha256(data), size: data.length });
    }
    checkAbort(signal);
    try { await fs.rename(stage, directory); }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !await directoryMatches(directory, expectedFiles)) {
        if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) fail('SOURCE_CACHE_CONFLICT', 'A managed package directory differs from the verified source.', { directory });
        throw error;
      }
      await fs.rm(stage, { recursive: true, force: true });
    }
    return { directory, extensionId: id.extensionId, identity: id, manifest, managed: true, sha256: archiveHash,
      provenance: { kind: parsed.kind === 'store' ? 'chrome-web-store' : signed ? 'crx' : 'zip', input: parsed.kind === 'path' ? parsed.value : safeUrl(parsed.value),
        ...(downloadedUrl ? { url: downloadedUrl } : {}), sha256: archiveHash, digestKind: 'archive',
        signature: signed?.signature || { verified: false }, ...(omittedPaths.length ? { omittedPaths } : {}) } };
  } catch (error) {
    await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
