import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUpdatesXml, isNewer, latestVersion, updateAction, installUpdateCheck } from '../extension/update-check.js';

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

test('a newer published release asks Chrome to fetch it, the same or older does not', () => {
  assert.equal(updateAction({ latest: '0.7.0', current: '0.6.0' }), 'request');
  assert.equal(updateAction({ latest: '0.7.0', current: '0.7.0' }), 'none');
  assert.equal(updateAction({ latest: null, current: '0.7.0' }), 'none');
});

function fakeChrome({ check = { status: 'update_available' } } = {}) {
  const calls = [], listeners = {};
  const on = name => ({ addListener: fn => { listeners[name] = fn; } });
  return { calls, listeners, chrome: {
    runtime: { getManifest: () => ({ version: '0.6.0' }), onUpdateAvailable: on('update'),
      requestUpdateCheck: async () => { calls.push('requestUpdateCheck'); return check; },
      reload: () => calls.push('reload') },
    storage: { local: { set: async () => {} } },
    action: { setBadgeText: async () => {}, setTitle: async () => {} },
    alarms: { create: () => {}, onAlarm: on('alarm') },
  } };
}

test('a published release is fetched and applied without waiting for an idle worker', async () => {
  const fake = fakeChrome();
  const run = installUpdateCheck({ chrome: fake.chrome, fetchImpl: async () => ({ ok: true, text: async () => xml.replace('0.5.2', '0.7.0') }), reloadDelayMs: 0 });
  await run();
  assert.deepEqual(fake.calls, ['requestUpdateCheck']);
  fake.listeners.update({ version: '0.7.0' });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(fake.calls, ['requestUpdateCheck', 'reload']);
});

test('a failing update request fails open to the notice only', async () => {
  const fake = fakeChrome();
  fake.chrome.runtime.requestUpdateCheck = async () => { throw new Error('throttled'); };
  const run = installUpdateCheck({ chrome: fake.chrome, fetchImpl: async () => ({ ok: true, text: async () => xml.replace('0.5.2', '0.7.0') }) });
  await run();
  assert.deepEqual(fake.calls, []);
});
