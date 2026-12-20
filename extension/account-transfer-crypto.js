/**
 * Account Transfer cryptography: X25519 ECDH + HKDF-SHA-256 key wrapping and
 * AES-256-GCM payload encryption. WebCrypto `subtle` and the random source are
 * injected arguments — no globals are reached, so tests run on fixed inputs.
 * Device private keys are generated non-extractable; only the public key and
 * its fingerprint ever leave the device.
 */
import { canonicalJson, encodeHeader, encodeUtf8, validateIncomingEnvelope, validateSnapshotShape,
  fingerprintFromBytes, HKDF_INFO, SNAPSHOT_FORMAT_VERSION, SNAPSHOT_KIND } from './account-transfer-format.js';

const b64encode = bytes => btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
const b64decode = text => Uint8Array.from(atob(text), char => char.charCodeAt(0));
// Node 24 normalizes X25519 derive params with a `public` member while Chrome
// (and the WebCrypto spec) use `publicKey`. Supplying both works in both runtimes.
const ecdhParams = publicKey => ({ name: 'X25519', publicKey, public: publicKey });
const aesKey = (subtle, raw, usages) => subtle.importKey('raw', raw, 'AES-GCM', false, usages);
const hkdfBits = async (subtle, shared, salt) => {
  const key = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: encodeUtf8(HKDF_INFO) }, key, 256));
};

export async function sha256Hex({ subtle }, bytes) {
  const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** One device identity: non-extractable X25519 pair + stable keyId/fingerprint. */
export async function generateDeviceKeys({ subtle, random }) {
  const keyPair = await subtle.generateKey({ name: 'X25519' }, false, ['deriveKey', 'deriveBits']);
  const publicKey = new Uint8Array(await subtle.exportKey('raw', keyPair.publicKey));
  const keyId = await sha256Hex({ subtle }, publicKey);
  return { keyPair, keyId, publicKey: b64encode(publicKey), fingerprint: fingerprintFromBytes(new Uint8Array(await subtle.digest('SHA-256', publicKey))) };
}

/**
 * Encrypt the snapshot body under a fresh content key, then wrap that key for
 * every trusted recipient with ECDH(sender private, recipient public) + HKDF.
 * Both body and wraps bind the full header as AES-GCM additional data.
 */
export async function encryptSnapshot({ subtle, random, header, storageState, recipients, senderPrivateKey }) {
  // The salt is generated here and carried in the header so the whole header
  // doubles as the AES-GCM additional data for the body and every wrap.
  // Only the eight protocol fields are picked: caller extras (like expiryPlan's
  // ok flag) must never leak into the AAD the recipient reconstructs.
  const fullHeader = { version: SNAPSHOT_FORMAT_VERSION, kind: SNAPSHOT_KIND,
    snapshotId: header?.snapshotId, originId: header?.originId, senderKeyId: header?.senderKeyId,
    issuedAt: header?.issuedAt, expiresAt: header?.expiresAt, salt: b64encode(random(16)) };
  const contentKeyRaw = random(32);
  const salt = b64decode(fullHeader.salt);
  const bodyIv = random(12);
  const headerBytes = encodeHeader(fullHeader);
  const contentKey = await aesKey(subtle, contentKeyRaw, ['encrypt']);
  const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv: bodyIv, additionalData: headerBytes, tagLength: 128 },
    contentKey, encodeUtf8(canonicalJson(storageState)));
  const wraps = [];
  for (const recipient of recipients) {
    const imported = await subtle.importKey('raw', b64decode(recipient.publicKey), { name: 'X25519' }, false, []);
    const shared = await subtle.deriveBits(ecdhParams(imported), senderPrivateKey, 256);
    const wrapKeyRaw = await hkdfBits(subtle, new Uint8Array(shared), salt);
    const wrapIv = random(12);
    const wrapped = await subtle.encrypt({ name: 'AES-GCM', iv: wrapIv, additionalData: headerBytes, tagLength: 128 },
      await aesKey(subtle, wrapKeyRaw, ['encrypt']), contentKeyRaw);
    wraps.push({ keyId: recipient.keyId, iv: b64encode(wrapIv), wrapped: b64encode(new Uint8Array(wrapped)) });
  }
  return { version: SNAPSHOT_FORMAT_VERSION, kind: SNAPSHOT_KIND, ...fullHeader, wraps,
    body: { iv: b64encode(bodyIv), ciphertext: b64encode(new Uint8Array(ciphertext)) } };
}

/**
 * Validate the envelope, unwrap the content key with the recipient private key
 * and the trusted sender public key, decrypt and structurally validate the body.
 */
export async function decryptSnapshot({ subtle, envelope, recipientKeyId, recipientPrivateKey, senderPublicKeyRaw, now, maxTtlMs }) {
  const valid = validateIncomingEnvelope(envelope, { recipientKeyId, now, maxTtlMs });
  if (!valid.ok) return valid;
  const wrap = envelope.wraps.find(candidate => candidate.keyId === recipientKeyId);
  try {
    const senderPublic = await subtle.importKey('raw', senderPublicKeyRaw instanceof Uint8Array ? senderPublicKeyRaw : b64decode(senderPublicKeyRaw), { name: 'X25519' }, false, []);
    const shared = await subtle.deriveBits(ecdhParams(senderPublic), recipientPrivateKey, 256);
    const wrapKeyRaw = await hkdfBits(subtle, new Uint8Array(shared), b64decode(envelope.salt));
    const contentKeyRaw = new Uint8Array(await subtle.decrypt(
      { name: 'AES-GCM', iv: b64decode(wrap.iv), additionalData: encodeHeader(valid.header), tagLength: 128 },
      await aesKey(subtle, wrapKeyRaw, ['decrypt']), b64decode(wrap.wrapped)));
    const plaintext = await subtle.decrypt(
      { name: 'AES-GCM', iv: b64decode(envelope.body.iv), additionalData: encodeHeader(valid.header), tagLength: 128 },
      await aesKey(subtle, contentKeyRaw, ['decrypt']), b64decode(envelope.body.ciphertext));
    const parsed = JSON.parse(new TextDecoder().decode(plaintext));
    const shape = validateSnapshotShape(parsed);
    if (!shape.ok) return shape;
    return { ok: true, header: valid.header, storageState: shape.storageState };
  } catch (error) {
    return { ok: false, code: 'DECRYPTION_FAILED', errorName: error?.name ?? 'Error', message: 'Envelope failed authentication or decryption.' };
  }
}
