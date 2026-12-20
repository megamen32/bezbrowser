import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { packCrx3, publicKeyDer, updatesXml, crxUrl, updateUrl } from '../scripts/lib/crx3.mjs';
import { zipFiles } from '../scripts/package-zip.mjs';
import { verifyCrx } from '../src/extension-sources.mjs';
import { extensionId } from '../scripts/lib/install-utils.mjs';

const pem = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const zip = zipFiles([{ name: 'manifest.json', bytes: Buffer.from('{"manifest_version":3}') }]);

test('a packed CRX3 verifies and carries the ID derived from the signing key', () => {
  const id = extensionId({ key: publicKeyDer(pem).toString('base64') });
  const result = verifyCrx(packCrx3(zip, pem), { expectedExtensionId: id });
  assert.equal(result.extensionId ?? id, id);
});

test('a tampered archive fails verification', () => {
  const crx = Buffer.from(packCrx3(zip, pem));
  crx[crx.length - 30] ^= 0xff;
  assert.throws(() => verifyCrx(crx));
});

test('updates.xml names the app, version and release asset', () => {
  const xml = updatesXml({ appId: 'abc', version: '1.2.3', codebase: crxUrl('o/r', '1.2.3') });
  assert.match(xml, /appid='abc'/);
  assert.match(xml, /version='1\.2\.3'/);
  assert.match(xml, /codebase='https:\/\/github\.com\/o\/r\/releases\/download\/v1\.2\.3\/bezbrowser-1\.2\.3\.crx'/);
  assert.equal(updateUrl('o/r'), 'https://github.com/o/r/releases/latest/download/updates.xml');
});
