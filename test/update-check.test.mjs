import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUpdatesXml, isNewer, latestVersion } from '../extension/update-check.js';

const xml = "<gupdate><app appid='x'><updatecheck codebase='https://e/x.crx' version='0.5.2' /></app></gupdate>";

test('reads the version from a gupdate manifest', () => {
  assert.equal(parseUpdatesXml(xml), '0.5.2');
  assert.equal(parseUpdatesXml('<html>404</html>'), null);
});

test('compares dotted versions numerically', () => {
  assert.equal(isNewer('0.5.10', '0.5.9'), true);
  assert.equal(isNewer('0.5.1', '0.5.1'), false);
  assert.equal(isNewer('0.4.9', '0.5.0'), false);
});

test('network failure and HTTP errors fail open to null', async () => {
  assert.equal(await latestVersion(async () => { throw new Error('offline'); }), null);
  assert.equal(await latestVersion(async () => ({ ok: false })), null);
  assert.equal(await latestVersion(async () => ({ ok: true, text: async () => xml })), '0.5.2');
});
