import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutor } from '../extension/executor.js';
import { tabCreationDecision } from '../extension/executor-pure.js';
import { mockChrome } from './extension-fixtures.mjs';

test('tab creation decision keeps creation below the profile limit and rejects at it', () => {
  const cases = [
    [{ openTabs: 0, tabLimit: undefined }, { allowed: true }],
    [{ openTabs: 0, tabLimit: 1 }, { allowed: true }],
    [{ openTabs: 1, tabLimit: 1 }, {
      allowed: false,
      code: 'TAB_LIMIT_REACHED',
      message: 'Tab limit 1 reached for this Chrome profile; reuse an existing tab or close one before creating another.',
      details: { openTabs: 1, tabLimit: 1 },
    }],
  ];
  for (const [input, expected] of cases) assert.deepEqual(tabCreationDecision(input), expected);
});

test('tabs.create is rejected at the profile limit while an existing tab remains reusable', async t => {
  const mock = mockChrome();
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
      error.message.includes('reuse an existing tab or close one'),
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
