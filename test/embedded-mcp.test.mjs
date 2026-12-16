import test from 'node:test';
import assert from 'node:assert/strict';
import { embeddedClient } from '../src/embedded-mcp.ts';

test('modern discovery, catalog invalidation, deferred result, notification and cancellation', async (t) => {
  const signal = new AbortController();
  const events = [];
  const tools = [];
  const changed = Promise.withResolvers();
  const client = await embeddedClient(
    () => tools,
    signal.signal,
    (method) => {
      events.push(method);
      if (method === 'notifications/tools/list_changed') changed.resolve();
    },
  );
  t.after(() => client.close());
  assert.equal(client.version, '2026-07-28');
  assert.deepEqual(await client.list(), []);
  const ready = Promise.withResolvers();
  tools.push({
    name: 'new_operation',
    description: 'new',
    inputSchema: { type: 'object', properties: {} },
    run: () => ready.promise,
  });
  client.invalidate();
  await changed.promise;
  assert.equal((await client.list())[0].name, 'new_operation');
  const task = await client.start('new_operation', {});
  assert.equal((await client.get(task.taskId)).status, 'working');
  ready.resolve('done');
  assert.equal(await client.result(task.taskId), 'done');
  assert.ok(events.includes('notifications/resources/updated'));
  const wait = Promise.withResolvers();
  tools[0].run = () => wait.promise;
  const second = await client.start('new_operation', {});
  await client.cancel(second.taskId);
  wait.resolve('late');
  assert.equal((await client.get(second.taskId)).status, 'cancelled');
});
