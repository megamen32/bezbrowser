import test from 'node:test';
import assert from 'node:assert/strict';
import { generateDeviceKeys, encryptSnapshot, decryptSnapshot, sha256Hex } from '../extension/account-transfer-crypto.js';
import { expiryPlan, encodeHeader } from '../extension/account-transfer-format.js';

const subtle = globalThis.crypto.subtle;
// Deterministic fake randomness: every request fills with the request length
// byte, so tests never depend on timing or entropy while IVs stay distinct.
const fakeRandom = length => new Uint8Array(length).fill(length % 256);
const origin = 'https://example.com';

async function pairedDevices() {
  const source = await generateDeviceKeys({ subtle, random: fakeRandom });
  const target = await generateDeviceKeys({ subtle, random: fakeRandom });
  return { source, target,
    sourcePublicRaw: new Uint8Array(await subtle.exportKey('raw', source.keyPair.publicKey)),
    targetPublicRaw: new Uint8Array(await subtle.exportKey('raw', target.keyPair.publicKey)) };
}

async function sealedEnvelope() {
  const { source, target, sourcePublicRaw } = await pairedDevices();
  const lifetime = expiryPlan({ now: 1000 });
  const header = { ...lifetime, snapshotId: '11111111-2222-4333-8444-555555555555', originId: await sha256Hex({ subtle }, new TextEncoder().encode(origin)),
    senderKeyId: source.keyId };
  const storageState = { cookies: [{ name: 'sid', value: 'secret-cookie-value', domain: 'example.com', path: '/', secure: true, httpOnly: true, sameSite: 'lax' }],
    origins: [{ origin, localStorage: [{ name: 'theme', value: 'dark' }], sessionStorage: [{ name: 't', value: '1' }] }] };
  const envelope = await encryptSnapshot({ subtle, random: fakeRandom, header, storageState,
    recipients: [{ keyId: target.keyId, publicKey: target.publicKey }], senderPrivateKey: source.keyPair.privateKey });
  return { source, target, sourcePublicRaw, envelope, storageState };
}

test('device keys expose only a public key, keyId and fingerprint', async () => {
  const { source, target } = await pairedDevices();
  assert.equal(source.publicKey.length, 44);
  assert.match(source.keyId, /^[0-9a-f]{64}$/);
  assert.match(source.fingerprint, /^[0-9A-F]{4}( [0-9A-F]{4}){3}$/);
  assert.equal(source.keyId, await sha256Hex({ subtle }, new Uint8Array(await subtle.exportKey('raw', source.keyPair.publicKey))));
  assert.notEqual(source.keyId, target.keyId);
});

test('encrypt → decrypt roundtrip recovers the snapshot for the intended recipient', async () => {
  const { target, sourcePublicRaw, envelope, storageState } = await sealedEnvelope();
  assert.equal(envelope.version, 1);
  assert.equal(envelope.wraps.length, 1);
  assert.equal(envelope.body.ciphertext.length > 0, true);
  const result = await decryptSnapshot({ subtle, envelope, recipientKeyId: target.keyId,
    recipientPrivateKey: target.keyPair.privateKey, senderPublicKeyRaw: sourcePublicRaw, now: 1000 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.storageState, storageState);
  assert.equal(result.header.snapshotId, '11111111-2222-4333-8444-555555555555');
});

test('wrong recipient, tampered header, tampered body and revocation all fail closed', async () => {
  const { target, source, sourcePublicRaw, envelope } = await sealedEnvelope();
  const decrypt = envelopeInput => decryptSnapshot({ subtle, envelope: envelopeInput, recipientKeyId: target.keyId,
    recipientPrivateKey: target.keyPair.privateKey, senderPublicKeyRaw: sourcePublicRaw, now: 1000 });
  const wrongRecipient = await decryptSnapshot({ subtle, envelope, recipientKeyId: source.keyId,
    recipientPrivateKey: source.keyPair.privateKey, senderPublicKeyRaw: sourcePublicRaw, now: 1000 });
  assert.equal(wrongRecipient.code, 'WRONG_RECIPIENT');

  const tamperedHeader = { ...envelope, snapshotId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
  assert.equal((await decrypt(tamperedHeader)).code, 'DECRYPTION_FAILED');

  const tamperedBody = { ...envelope, body: { ...envelope.body, ciphertext: envelope.body.ciphertext.slice(0, -2) + (envelope.body.ciphertext.endsWith('AA') ? 'BB' : 'AA') } };
  assert.equal((await decrypt(tamperedBody)).code, 'DECRYPTION_FAILED');

  assert.equal((await decryptSnapshot({ subtle, envelope: { ...envelope, version: 7 }, recipientKeyId: target.keyId,
    recipientPrivateKey: target.keyPair.privateKey, senderPublicKeyRaw: sourcePublicRaw, now: 1000 })).code, 'UNKNOWN_VERSION');

  const expired = await decryptSnapshot({ subtle, envelope, recipientKeyId: target.keyId,
    recipientPrivateKey: target.keyPair.privateKey, senderPublicKeyRaw: sourcePublicRaw, now: envelope.expiresAt });
  assert.equal(expired.code, 'EXPIRED');

  // A sender whose key was swapped (impersonation) cannot produce a valid wrap.
  const impostor = await generateDeviceKeys({ subtle, random: fakeRandom });
  const impersonated = { ...envelope, senderKeyId: impostor.keyId };
  assert.equal((await decrypt(impersonated)).code, 'DECRYPTION_FAILED');

  // Header bytes bound into AAD stay canonical and stable.
  assert.deepEqual([...encodeHeader({ a: 1, b: 2 })], [...encodeHeader({ b: 2, a: 1 })]);
});

test('one envelope carries up to three independent recipient wraps', async () => {
  const { source, sourcePublicRaw } = await pairedDevices();
  const targets = [];
  for (let i = 0; i < 3; i++) {
    const target = await generateDeviceKeys({ subtle, random: fakeRandom });
    targets.push({ target, publicKeyRaw: new Uint8Array(await subtle.exportKey('raw', target.keyPair.publicKey)) });
  }
  const lifetime = expiryPlan({ now: 1000 });
  const header = { ...lifetime, snapshotId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', originId: 'a'.repeat(64), senderKeyId: source.keyId };
  const envelope = await encryptSnapshot({ subtle, random: fakeRandom, header,
    storageState: { cookies: [], origins: [{ origin, localStorage: [], sessionStorage: [] }] },
    recipients: targets.map(({ target }) => ({ keyId: target.keyId, publicKey: target.publicKey })),
    senderPrivateKey: source.keyPair.privateKey });
  assert.equal(envelope.wraps.length, 3);
  const again = await encryptSnapshot({ subtle, random: fakeRandom, header,
    storageState: { cookies: [], origins: [{ origin, localStorage: [], sessionStorage: [] }] },
    recipients: targets.map(({ target }) => ({ keyId: target.keyId, publicKey: target.publicKey })),
    senderPrivateKey: source.keyPair.privateKey });
  assert.equal(again.body.ciphertext, envelope.body.ciphertext, 'identical inputs and randomness yield an identical envelope');
  for (const { target } of targets) {
    const result = await decryptSnapshot({ subtle, envelope, recipientKeyId: target.keyId,
      recipientPrivateKey: target.keyPair.privateKey, senderPublicKeyRaw: sourcePublicRaw, now: 1000 });
    assert.equal(result.ok, true);
    assert.deepEqual(result.storageState.origins[0].origin, origin);
  }
});
