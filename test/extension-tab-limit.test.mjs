import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutor } from '../extension/executor.js';
import { tabCreationDecision } from '../extension/executor-pure.js';
import { mockChrome } from './extension-fixtures.mjs';

test('tab creation decision keeps creation below the profile limit and rejects at it', () => {
  const cases = [
    [{ openTabs: 0, tabLimit: undefined }, { allowed: true }],
    [{ openTabs: 0, tabLimit: 1 }, { allowed: true }],
    [{ openTabs: 1, tabLimit: 1, reusableTabIds: [7] }, {
      allowed: false,
      code: 'TAB_LIMIT_REACHED',
      message: 'Tab limit 1 reached for BezBrowser tabs in this Chrome profile; reuse or close one of your tabs: 7.',
      details: { openTabs: 1, tabLimit: 1, reusableTabIds: [7] },
    }],
  ];
  for (const [input, expected] of cases) assert.deepEqual(tabCreationDecision(input), expected);
});

test('tabs.create is rejected at the profile limit while an existing tab remains reusable', async t => {
  const mock = mockChrome();
  mock.sessionStorage['bezbrowser.createdTab.1'] = true;
  const executor = createExecutor({ chrome: mock.chrome, now: () => 1000, tabLimit: 1 });
  t.after(() => executor.dispose());
  const connection = executor.createConnection('epoch-1', () => true);

  await assert.rejects(
    executor.execute({
      id: 'create-over-limit',
      epoch: 'epoch-1',
      operation: 'tabs.create',
      args: { url: 'https://new.example/' },
    }, connection),
    error => error.code === 'TAB_LIMIT_REACHED' &&
      error.message.includes('reuse or close one of your tabs: 1'),
  );
  assert.equal(mock.calls.filter(call => call.api === 'tabs.create').length, 0);

  const lease = { tabId: 1, leaseId: 'lease-1', fence: 1, expiresAt: 10000 };
  executor.updateLease(connection, lease);
  const existing = await executor.execute({
    id: 'reuse-existing',
    epoch: 'epoch-1',
    operation: 'tabs.update',
    args: { tabId: 1, update: { url: 'https://reused.example/' } },
    lease,
  }, connection);
  assert.equal(existing.url, 'https://reused.example/');
});


test('default limit tracks only BezBrowser-created open tabs across executor restarts', async t => {
  const mock = mockChrome();
  for (let id = 1; id <= 30; id++) mock.tabRows.set(id, { id, windowId: 1 });
  for (let id = 31; id <= 50; id++) {
    mock.tabRows.set(id, { id, windowId: 1 });
    mock.sessionStorage[`bezbrowser.createdTab.${id}`] = true;
  }
  const executor = createExecutor({ chrome: mock.chrome, now: () => 1000 });
  t.after(() => executor.dispose());
  const connection = executor.createConnection('epoch-1', () => true);
  await assert.rejects(executor.execute({ id: 'default-limit', epoch: 'epoch-1', operation: 'tabs.create', args: {} }, connection),
    error => error.code === 'TAB_LIMIT_REACHED' && error.message.includes('31, 32') && error.message.includes('50'));
  assert.equal(mock.calls.filter(call => call.api === 'tabs.create').length, 0);
});

test('owner tabs do not count toward the default limit', async t => {
  const mock = mockChrome();
  for (let id = 1; id <= 30; id++) mock.tabRows.set(id, { id, windowId: 1 });
  const executor = createExecutor({ chrome: mock.chrome, now: () => 1000 });
  t.after(() => executor.dispose());
  const connection = executor.createConnection('epoch-1', () => true);
  const result = await executor.execute({ id: 'owner-tabs-allowed', epoch: 'epoch-1', operation: 'tabs.create', args: {} }, connection);
  assert.equal(result.tabId, 31);
});
