import test from 'node:test';
import assert from 'node:assert/strict';
import { RECONNECT_ALARM } from '../extension/common.js';
import { LEASE_TAB_PREFIX, listenForLeaseExpiry, scheduleLeaseExpiry } from '../extension/session-expiry.js';
import { event, fakeTimers } from './extension-fixtures.mjs';

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(reconcile) {
  const clock = fakeTimers();
  const records = {};
  const alarms = event();
  const chrome = { alarms: { onAlarm: alarms }, storage: { session: {
    get: async () => ({ ...records }),
  } } };
  listenForLeaseExpiry(chrome, reconcile, clock);
  return { clock, records, alarms, chrome };
}

test('expiry follows the renewed deadline; releasing cancels the pending timer', async () => {
  const checks = [];
  const { chrome, clock } = setup(id => checks.push(id));
  scheduleLeaseExpiry(chrome, 12, 2000);
  scheduleLeaseExpiry(chrome, 13, 1600);
  clock.advance(500);
  scheduleLeaseExpiry(chrome, 12, 2800);
  scheduleLeaseExpiry(chrome, 13, 0);
  clock.advance(501);
  await settle();
  assert.deepEqual(checks, []);
  clock.advance(799);
  await settle();
  assert.deepEqual(checks, [12]);
  assert.equal(clock.timers.size, 0);
});

test('the existing wakeup alarm retries missed expirations without touching live records or unrelated tabs', async () => {
  const checks = [];
  const { records, alarms } = setup(id => checks.push(id));
  records[LEASE_TAB_PREFIX + '10'] = { expiresAt: 950 };
  records[LEASE_TAB_PREFIX + '11'] = { expiresAt: 4000 };
  records['bezbrowser.tabGroup.21'] = { expiresAt: 0 };
  records[LEASE_TAB_PREFIX + 'invalid'] = { expiresAt: 0 };
  alarms.emit({ name: 'unrelated' });
  await settle();
  assert.deepEqual(checks, []);
  alarms.emit({ name: RECONNECT_ALARM });
  await settle();
  assert.deepEqual(checks, [10]);
});
