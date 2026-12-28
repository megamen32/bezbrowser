// Pure CRX3 packing and update-manifest rendering. No I/O: callers pass bytes and key text.
import crypto from 'node:crypto';

const varint = (value) => {
  const bytes = [];
  let rest = value;
  while (rest > 0x7f) { bytes.push((rest & 0x7f) | 0x80); rest = Math.floor(rest / 128); }
  bytes.push(rest);
  return Buffer.from(bytes);
};
// Protobuf length-delimited field (wire type 2).
const field = (number, bytes) => Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
const u32 = (value) => { const out = Buffer.alloc(4); out.writeUInt32LE(value); return out; };

export const publicKeyDer = (privateKeyPem) =>
  crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'der' });

/** CRX3 = "Cr24" | 3 | header length | header | zip, signed over the CRX3 SignedData framing. */
export function packCrx3(zipBytes, privateKeyPem) {
  const key = crypto.createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'rsa') throw new Error('The CRX signing key must be RSA.');
  const publicKey = publicKeyDer(privateKeyPem);
  const crxId = crypto.createHash('sha256').update(publicKey).digest().subarray(0, 16);
  const signedHeaderData = field(1, crxId);
  const framed = Buffer.concat([Buffer.from('CRX3 SignedData\0', 'utf8'), u32(signedHeaderData.length), signedHeaderData, zipBytes]);
  const signature = crypto.sign('sha256', framed, key);
  const proof = Buffer.concat([field(1, publicKey), field(2, signature)]);
  const header = Buffer.concat([field(2, proof), field(10000, signedHeaderData)]);
  return Buffer.concat([Buffer.from('Cr24'), u32(3), u32(header.length), header, zipBytes]);
}

const xml = (value) => String(value).replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&apos;', '"': '&quot;' })[c]);

/** Chrome's gupdate manifest for one self-hosted extension. */
export const updatesXml = ({ appId, version, codebase }) => `<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='${xml(appId)}'>
    <updatecheck codebase='${xml(codebase)}' version='${xml(version)}' />
  </app>
</gupdate>
`;

export const updateUrl = (repository) => `https://github.com/${repository}/releases/latest/download/updates.xml`;
export const crxUrl = (repository, version) => `https://github.com/${repository}/releases/download/v${version}/bezbrowser-${version}.crx`;
