import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import {
  ExtensionSourceError, carriedPreparedKey, extensionIdFromKey, extensionIdFromPath, parseExtensionSource,
  prepareExtensionSource, searchExtensionSources, unpackZip, verifyCrx,
} from '../src/extension-sources.mjs';

const ID = 'bcjindcccaagfpapjjmafapmmgkkhgoa';
const WRONG_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const manifest = { name: 'Resolver test', version: '1.0.0', manifest_version: 3 };
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const keyBytes = key => key.publicKey.export({ type: 'spki', format: 'der' });
const code = expected => error => error instanceof ExtensionSourceError && error.code === expected;

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
// These are real stored/deflated ZIP records and real asymmetric signatures.
// No extraction, signature verifier or network transport is mocked.
function zip(files = [{ name: 'manifest.json', data: JSON.stringify(manifest) }]) {
  const local = [], central = []; let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name), data = Buffer.from(file.data || '');
    const method = file.deflate ? 8 : 0;
    const packed = method === 8 ? deflateRawSync(data) : data;
    const checksum = file.crc ?? crc32(data), size = file.size ?? data.length;
    const flags = file.flags ?? 0x800;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6); header.writeUInt16LE(method, 8);
    header.writeUInt32LE(checksum, 14); header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(size, 22); header.writeUInt16LE(name.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(0x314, 4);
    directory.writeUInt16LE(20, 6); directory.writeUInt16LE(flags, 8);
    directory.writeUInt16LE(method, 10); directory.writeUInt32LE(checksum, 16);
    directory.writeUInt32LE(packed.length, 20); directory.writeUInt32LE(size, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(((file.mode ?? 0o100644) << 16) >>> 0, 38);
    directory.writeUInt32LE(offset, 42);
    local.push(header, name, packed); central.push(directory, name);
    offset += header.length + name.length + packed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10); end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
function varint(value) {
  const result = [];
  do { const byte = value & 127; value = Math.floor(value / 128); result.push(byte | (value ? 128 : 0)); } while (value);
  return Buffer.from(result);
}
const field = (number, value) => Buffer.concat([varint(number * 8 + 2), varint(value.length), value]);
function crx2(archive, key = rsa) {
  const publicKey = keyBytes(key), signature = sign('sha1', archive, key.privateKey);
  const header = Buffer.alloc(16); header.write('Cr24'); header.writeUInt32LE(2, 4);
  header.writeUInt32LE(publicKey.length, 8); header.writeUInt32LE(signature.length, 12);
  return Buffer.concat([header, publicKey, signature, archive]);
}
function crx3(archive, key = rsa, { additional = [], declaredKey = key, corruptProof = false } = {}) {
  const signed = field(1, createHash('sha256').update(keyBytes(declaredKey)).digest().subarray(0, 16));
  const size = Buffer.alloc(4); size.writeUInt32LE(signed.length);
  const data = Buffer.concat([Buffer.from('CRX3 SignedData\0'), size, signed, archive]);
  const proofs = [key, ...additional].map((item, index) => {
    const signature = sign('sha256', data, item.privateKey);
    if (corruptProof && index === additional.length) signature[0] ^= 1;
    return field(item.publicKey.asymmetricKeyType === 'ec' ? 3 : 2,
      Buffer.concat([field(1, keyBytes(item)), field(2, signature)]));
  });
  const headerData = Buffer.concat([...proofs, field(10000, signed)]);
  const header = Buffer.alloc(12); header.write('Cr24'); header.writeUInt32LE(3, 4);
  header.writeUInt32LE(headerData.length, 8);
  return Buffer.concat([header, headerData, archive]);
}
async function fixture(t) {
  const parent = fileURLToPath(new URL('../.tmp/', import.meta.url));
  await fs.mkdir(parent, { recursive: true });
  const directory = await fs.mkdtemp(join(parent, 'extension-source-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}
async function save(root, name, data) { const path = join(root, name); await fs.writeFile(path, data); return path; }

test('source forms include Store IDs, current/legacy Store URLs, local paths and names', () => {
  assert.deepEqual(parseExtensionSource(ID), { kind: 'store', value: ID, extensionId: ID });
  for (const url of [
    'https://chromewebstore.google.com/detail/json-formatter/' + ID,
    'https://chromewebstore.google.com/detail/' + ID,
    'https://chrome.google.com/webstore/detail/json-formatter/' + ID,
  ]) assert.equal(parseExtensionSource(url).extensionId, ID);
  assert.equal(parseExtensionSource('/tmp/a folder').kind, 'path');
  assert.equal(parseExtensionSource(pathToFileURL('/tmp/a folder').href).value, '/tmp/a folder');
  assert.deepEqual(parseExtensionSource({ query: ' JSON Formatter ' }), { kind: 'query', value: 'JSON Formatter' });
  assert.equal(parseExtensionSource('ColorZilla').kind, 'query');
  assert.equal(parseExtensionSource('https://example.com/a.zip?token=private').kind, 'url');
  assert.throws(() => parseExtensionSource('https://user:secret@example.com/a.zip'), code('INVALID_SOURCE_URL'));
  assert.throws(() => parseExtensionSource('http://example.com/a.zip'), code('INVALID_SOURCE_URL'));
  assert.throws(() => parseExtensionSource({ path: '/tmp/x' }), code('INVALID_SOURCE'));
});

test('identity matches Chromium published POSIX path vector and decoded PEM keys', () => {
  if (process.platform !== 'win32') assert.equal(extensionIdFromPath('/path/to/file.ext'), 'lnkgfdknojmdambfcanadbhmfjfljobb');
  const pem = rsa.publicKey.export({ type: 'spki', format: 'pem' });
  assert.equal(extensionIdFromKey(pem), extensionIdFromKey(keyBytes(rsa)));
  assert.equal(extensionIdFromKey(keyBytes(rsa).toString('base64')), extensionIdFromKey(keyBytes(rsa)));
  assert.throws(() => extensionIdFromKey('%%%'), code('INVALID_MANIFEST_KEY'));
  assert.throws(() => extensionIdFromKey(''), code('INVALID_MANIFEST_KEY'));
});

test('CRX2 RSA signature and CRX3 RSA/ECDSA signatures verify package identity', () => {
  const archive = zip();
  for (const [bytes, kind, key] of [[crx2(archive), 'crx2', rsa], [crx3(archive), 'crx3', rsa], [crx3(archive, ec), 'crx3', ec]]) {
    const id = extensionIdFromKey(keyBytes(key));
    const result = verifyCrx(bytes, { expectedExtensionId: id });
    assert.equal(result.extensionId, id); assert.equal(result.signature.verified, true);
    assert.equal(result.signature.format, kind); assert.deepEqual(result.archive, archive);
    assert.throws(() => verifyCrx(bytes, { expectedExtensionId: WRONG_ID }), code('EXTENSION_ID_MISMATCH'));
    const changed = Buffer.from(bytes); changed[changed.length - 30] ^= 1;
    assert.throws(() => verifyCrx(changed), code('INVALID_CRX_SIGNATURE'));
  }
});

test('CRX3 verifies every proof and requires proof matching signed ID', () => {
  const archive = zip(), both = verifyCrx(crx3(archive, rsa, { additional: [ec] }));
  assert.equal(both.signature.proofs, 2);
  assert.throws(() => verifyCrx(crx3(archive, rsa, { additional: [ec], corruptProof: true })), code('INVALID_CRX_SIGNATURE'));
  assert.throws(() => verifyCrx(crx3(archive, rsa, { declaredKey: ec })), code('INVALID_CRX_SIGNATURE'));
  const truncated = crx3(archive).subarray(0, 100);
  assert.throws(() => verifyCrx(truncated), code('INVALID_CRX'));
  assert.throws(() => verifyCrx(zip()), code('INVALID_CRX'));
});

test('ZIP supports stored/deflate files and rejects traversal, symlinks and duplicate names', () => {
  const entries = unpackZip(zip([
    { name: 'manifest.json', data: JSON.stringify(manifest), deflate: true },
    { name: 'assets/', mode: 0o40755 }, { name: 'assets/hello.txt', data: 'hello' },
  ]));
  assert.equal(entries[0].data.toString(), JSON.stringify(manifest));
  assert.equal(entries[1].directory, true); assert.equal(entries[2].data.toString(), 'hello');
  for (const name of ['../outside', '/outside', 'C:/outside', 'a/../../outside', 'a\\outside', 'a//b', 'a/./b', 'nul\0name']) {
    assert.throws(() => unpackZip(zip([{ name, data: 'bad' }])), code('INVALID_ZIP_PATH'), name);
  }
  assert.throws(() => unpackZip(zip([{ name: 'link', mode: 0o120777, data: '/outside' }])), code('INVALID_ZIP_PATH'));
  assert.throws(() => unpackZip(zip([{ name: 'a', data: '1' }, { name: 'a', data: '2' }])), code('INVALID_ZIP_PATH'));
  assert.throws(() => unpackZip(zip([{ name: 'café', data: '1' }, { name: 'cafe\u0301', data: '2' }])), code('INVALID_ZIP_PATH'));
});

test('ZIP checks CRC, local/central consistency, byte limits and decompression length', () => {
  assert.throws(() => unpackZip(zip([{ name: 'x', data: 'hello', crc: 1 }])), code('INVALID_ZIP_CHECKSUM'));
  const mismatch = zip([{ name: 'name', data: 'a' }]); mismatch[30] = 0x78;
  assert.throws(() => unpackZip(mismatch), code('INVALID_ZIP'));
  assert.throws(() => unpackZip(zip([{ name: 'x', data: 'hello' }]), { limits: { fileBytes: 3 } }), code('SOURCE_TOO_LARGE'));
  assert.throws(() => unpackZip(zip([{ name: 'x', data: 'hello' }, { name: 'y', data: 'hello' }]), { limits: { unpackedBytes: 8 } }), code('SOURCE_TOO_LARGE'));
  assert.throws(() => unpackZip(zip([{ name: 'x', data: 'a'.repeat(100000), deflate: true, size: 1 }])), code('INVALID_ZIP'));
  assert.throws(() => unpackZip(zip([{ name: 'x', data: 'a', flags: 1 }])), code('UNSUPPORTED_ZIP'));
  assert.throws(() => unpackZip(Buffer.alloc(10)), code('INVALID_ZIP'));
});

test('unpacked sources retain original path identity and allow a manifest key', async t => {
  const root = await fixture(t), unpacked = join(root, 'local');
  await fs.mkdir(unpacked); await save(unpacked, 'manifest.json', JSON.stringify(manifest));
  const first = await prepareExtensionSource({ source: unpacked });
  assert.equal(first.directory, await fs.realpath(unpacked)); assert.equal(first.managed, false);
  assert.equal(first.identity.pathBound, true);
  assert.equal(first.extensionId, extensionIdFromPath(first.directory));
  const again = await prepareExtensionSource({ source: unpacked, expectedExtensionId: first.extensionId });
  assert.equal(again.extensionId, first.extensionId);
  await assert.rejects(prepareExtensionSource({ source: unpacked, expectedExtensionId: WRONG_ID }), code('EXTENSION_ID_MISMATCH'));
  await save(unpacked, 'manifest.json', JSON.stringify({ ...manifest, key: keyBytes(rsa).toString('base64') }));
  const keyed = await prepareExtensionSource({ source: unpacked });
  assert.equal(keyed.extensionId, extensionIdFromKey(keyBytes(rsa)));
  assert.equal(keyed.identity.pathBound, false);
  await save(unpacked, 'manifest.json', JSON.stringify({ ...manifest, key: false }));
  await assert.rejects(prepareExtensionSource({ source: unpacked }), code('INVALID_MANIFEST_KEY'));
});

test('prepared signed packages preserve ID, support reload cache and detect cache tampering', async t => {
  const root = await fixture(t), destinationRoot = join(root, 'prepared');
  const packageFile = await save(root, 'extension.crx', crx3(zip([
    { name: 'manifest.json', data: JSON.stringify(manifest) },
    { name: 'sub/a.txt', data: 'a' }, { name: '_metadata/verified_contents.json', data: '{}' },
  ])));
  const expectedExtensionId = extensionIdFromKey(keyBytes(rsa));
  const args = { source: packageFile, destinationRoot, expectedExtensionId };
  const first = await prepareExtensionSource(args), second = await prepareExtensionSource(args);
  assert.equal(first.directory, second.directory); assert.equal(first.identity.kind, 'crx-key');
  assert.equal(first.manifest.key, keyBytes(rsa).toString('base64'));
  assert.equal(first.managed, true); assert.equal(first.provenance.signature.verified, true);
  assert.deepEqual(first.provenance.omittedPaths, ['_metadata/verified_contents.json']);
  await assert.rejects(fs.access(join(first.directory, '_metadata')));
  const diskManifest = JSON.parse(await fs.readFile(join(first.directory, 'manifest.json'), 'utf8'));
  assert.equal(extensionIdFromKey(diskManifest.key), expectedExtensionId);
  await fs.symlink(join(root, 'missing'), join(first.directory, 'sub', 'unexpected-link'));
  await assert.rejects(prepareExtensionSource(args), code('SOURCE_CACHE_CONFLICT'));
  await fs.unlink(join(first.directory, 'sub', 'unexpected-link'));
  await fs.writeFile(join(first.directory, 'sub', 'a.txt'), 'tampered');
  await assert.rejects(prepareExtensionSource(args), code('SOURCE_CACHE_CONFLICT'));
  assert.deepEqual((await fs.readdir(destinationRoot)).filter(x => x.startsWith('.prepare-')), []);
});

test('versioned signed updates preserve ID; unsigned ZIP update cannot silently change an expected ID', async t => {
  const root = await fixture(t), destinationRoot = join(root, 'prepared');
  const v1 = zip(), v2 = zip([{ name: 'manifest.json', data: JSON.stringify({ ...manifest, version: '2.0.0' }) }]);
  const signed1 = await save(root, 'one.crx', crx3(v1)), signed2 = await save(root, 'two.crx', crx3(v2));
  const a = await prepareExtensionSource({ source: signed1, destinationRoot });
  const b = await prepareExtensionSource({ source: signed2, destinationRoot, expectedExtensionId: a.extensionId });
  assert.notEqual(a.directory, b.directory); assert.equal(a.extensionId, b.extensionId);
  const unsigned1 = await save(root, 'one.zip', v1), unsigned2 = await save(root, 'two.zip', v2);
  const c = await prepareExtensionSource({ source: unsigned1, destinationRoot });
  assert.equal(c.identity.pathBound, true);
  await assert.rejects(prepareExtensionSource({ source: unsigned2, destinationRoot, expectedExtensionId: c.extensionId }), code('EXTENSION_ID_MISMATCH'));
});

test('single ZIP wrapper is stripped and signed manifest key conflicts are rejected', async t => {
  const root = await fixture(t), destinationRoot = join(root, 'prepared');
  const wrapped = await save(root, 'wrapper.zip', zip([
    { name: 'project/' }, { name: 'project/manifest.json', data: JSON.stringify(manifest) },
    { name: 'project/a.txt', data: 'a' },
  ]));
  const prepared = await prepareExtensionSource({ source: wrapped, destinationRoot });
  assert.equal(await fs.readFile(join(prepared.directory, 'a.txt'), 'utf8'), 'a');
  const wrongKey = await save(root, 'bad-key.crx', crx3(zip([
    { name: 'manifest.json', data: JSON.stringify({ ...manifest, key: keyBytes(ec).toString('base64') }) },
  ])));
  await assert.rejects(prepareExtensionSource({ source: wrongKey, destinationRoot }), code('EXTENSION_ID_MISMATCH'));
  const noManifest = await save(root, 'no-manifest.zip', zip([{ name: 'a.txt', data: 'a' }]));
  await assert.rejects(prepareExtensionSource({ source: noManifest, destinationRoot }), code('INVALID_EXTENSION_MANIFEST'));
});

test('real HTTP stream handles redirects, private query removal, limits and cancellation', async t => {
  const root = await fixture(t), data = crx3(zip());
  const server = createServer((req, res) => {
    if (req.url.startsWith('/redirect')) { res.writeHead(302, { location: '/package?token=also-private' }); res.end(); }
    else if (req.url.startsWith('/loop')) { res.writeHead(302, { location: '/loop' }); res.end(); }
    else if (req.url.startsWith('/large')) { res.writeHead(200, { 'content-length': 999999 }); res.end(); }
    else if (req.url.startsWith('/missing')) { res.writeHead(404); res.end(); }
    else { res.writeHead(200); res.end(data); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port, destinationRoot = join(root, 'prepared');
  const prepared = await prepareExtensionSource({ source: base + '/redirect?token=private', destinationRoot });
  assert.equal(prepared.provenance.input, base + '/redirect');
  assert.equal(prepared.provenance.url, base + '/package');
  assert.equal(prepared.extensionId, extensionIdFromKey(keyBytes(rsa)));
  await assert.rejects(prepareExtensionSource({ source: base + '/large', destinationRoot, limits: { archiveBytes: 1000 } }), code('SOURCE_TOO_LARGE'));
  await assert.rejects(prepareExtensionSource({ source: base + '/loop', destinationRoot, limits: { redirects: 2 } }), code('SOURCE_REDIRECT_LIMIT'));
  await assert.rejects(prepareExtensionSource({ source: base + '/missing?secret=private', destinationRoot }), error => {
    assert.equal(error.code, 'SOURCE_HTTP_ERROR'); assert.equal(error.details.url, base + '/missing'); return true;
  });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(prepareExtensionSource({ source: base + '/package', destinationRoot, signal: controller.signal }), code('ABORTED'));
});

test('real Web Store search and CRX package verify end to end', { skip: !process.env.BEZBROWSER_TEST_WEBSTORE, timeout: 60000 }, async t => {
  const root = await fixture(t);
  const candidates = await searchExtensionSources({ query: 'JSON Formatter' });
  assert.ok(candidates.candidates.some(x => x.extensionId === ID && x.name === 'JSON Formatter'));
  assert.ok(candidates.candidates.filter(x => x.name === 'JSON Formatter').length > 1);
  await assert.rejects(prepareExtensionSource({ source: { query: 'JSON Formatter' }, destinationRoot: join(root, 'ambiguous') }), error => {
    assert.equal(error.code, 'SOURCE_AMBIGUOUS'); assert.ok(error.details.candidates.length > 1); return true;
  });
  const prepared = await prepareExtensionSource({
    source: 'https://chromewebstore.google.com/detail/json-formatter/' + ID,
    expectedExtensionId: ID, destinationRoot: join(root, 'live'),
  });
  assert.equal(prepared.extensionId, ID); assert.equal(prepared.manifest.name, 'JSON Formatter');
  assert.equal(prepared.provenance.kind, 'chrome-web-store');
  assert.equal(prepared.provenance.signature.verified, true);
  assert.equal(extensionIdFromKey(prepared.manifest.key), ID);
  t.diagnostic(JSON.stringify({ extensionId: ID, version: prepared.manifest.version, sha256: prepared.sha256, signature: prepared.provenance.signature }));
});

test('carryover rewrites only a package whose ID would change', () => {
  const carry = keyBytes(rsa).toString('base64'), other = keyBytes(ec).toString('base64');
  const carryId = extensionIdFromKey(carry), otherId = extensionIdFromKey(other);
  assert.equal(carriedPreparedKey(carry, other, carryId), carry);
  assert.equal(carriedPreparedKey(other, carry, carryId), carry);
  assert.equal(carriedPreparedKey(undefined, carry, carryId), carry);
  for (const [prepared, carryKey, expected] of [[other, carry, otherId], [other, undefined, otherId], [other, 'junk', carryId], [carry, carry, carryId]])
    assert.equal(carriedPreparedKey(prepared, carryKey, expected), prepared);
});

test('a release package keeps the previous manifest key when updating a pre-0.6.0 copy', async t => {
  const root = await fixture(t);
  const legacyKey = keyBytes(rsa).toString('base64'), releasedKey = keyBytes(ec).toString('base64');
  const legacyId = extensionIdFromKey(legacyKey);
  const released = { ...manifest, version: '0.6.0', key: releasedKey };
  const source = await save(root, 'released.zip', zip([
    { name: 'manifest.json', data: JSON.stringify(released) }, { name: 'worker.js', data: 'const generation = 2;' }]));
  await assert.rejects(prepareExtensionSource({ source, expectedExtensionId: legacyId, destinationRoot: root }),
    { code: 'EXTENSION_ID_MISMATCH' });
  const prepared = await prepareExtensionSource({ source, expectedExtensionId: legacyId, destinationRoot: root, carryKey: legacyKey });
  assert.equal(prepared.extensionId, legacyId);
  assert.equal(prepared.manifest.key, legacyKey);
  assert.equal(JSON.parse(await fs.readFile(join(prepared.directory, 'manifest.json'), 'utf8')).key, legacyKey);
  const crx = await save(root, 'released.crx', crx3(zip([{ name: 'manifest.json', data: JSON.stringify(released) }]), ec));
  const fromCrx = await prepareExtensionSource({ source: crx, expectedExtensionId: legacyId, destinationRoot: root, carryKey: legacyKey });
  assert.equal(fromCrx.extensionId, legacyId);
  assert.equal(fromCrx.manifest.key, legacyKey);
});
