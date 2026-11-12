import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TaskStore } from '../src/tasks.mjs';

function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'bezbrowser-tasks-'));
  let store = new TaskStore({ stateDir });
  t.after(async () => { await store.close(); rmSync(stateDir, { recursive: true, force: true }); });
  return { get store() { return store; }, stateDir,
    async reopen() { await store.close(); store = new TaskStore({ stateDir }); return store; } };
}

test('task is durable before dispatch, scoped to its owner, and retains completion after restart', async t => {
  const f = fixture(t);
  const task = f.store.create({ owner: 'alice', request: { name: 'test' } });
  assert.equal(f.store.get(task.taskId, 'alice').status, 'working');
  assert.throws(() => f.store.get(task.taskId, 'bob'), { code: -32602 });
  await f.store.run(task.taskId, 'alice', async () => ({ content: [{ type: 'text', text: 'done' }] }));
  const reopened = await f.reopen();
  assert.equal(reopened.get(task.taskId, 'alice').status, 'completed');
  assert.equal(reopened.get(task.taskId, 'alice').result.content[0].text, 'done');
});

test('cancelling a queued task never dispatches it', async t => {
  const { store } = fixture(t);
  const task = store.create({ owner: 'a', request: { name: 'test' } });
  store.cancel(task.taskId, 'a');
  let calls = 0;
  await store.run(task.taskId, 'a', async () => { calls++; return {}; });
  assert.equal(calls, 0);
  assert.equal(store.get(task.taskId, 'a').status, 'cancelled');
});

test('in-flight cancel records intent while a successful action can still complete', async t => {
  const { store } = fixture(t);
  const task = store.create({ owner: 'a', request: { name: 'test' } });
  let finish, started;
  const start = new Promise(resolve => { started = resolve; });
  const work = store.run(task.taskId, 'a', async ({ signal }) => {
    started(signal);
    return new Promise(resolve => { finish = resolve; });
  });
  const signal = await start;
  const state = store.cancel(task.taskId, 'a');
  assert.equal(state.status, 'working');
  assert.equal(signal.aborted, true);
  finish({ content: [{ type: 'text', text: 'action completed' }] });
  await work;
  assert.equal(store.get(task.taskId, 'a').status, 'completed');
});

test('interrupted dispatched tasks recover as unknown outcomes and are never replayed', async t => {
  const f = fixture(t);
  const task = f.store.create({ owner: 'a', request: { name: 'mutation' } });
  f.store.db.prepare("UPDATE mcp_tasks SET phase='dispatched' WHERE task_id=?").run(task.taskId);
  const reopened = await f.reopen();
  const recovered = reopened.get(task.taskId, 'a');
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.error.data.code, 'OUTCOME_UNKNOWN');
  let calls = 0;
  await reopened.run(task.taskId, 'a', async () => { calls++; });
  assert.equal(calls, 0);
});

test('tool isError results are completed tasks, while execution exceptions are failed tasks', async t => {
  const { store } = fixture(t);
  const first = store.create({ owner: 'a', request: {} });
  await store.run(first.taskId, 'a', async () => ({ content: [], isError: true }));
  assert.equal(store.get(first.taskId, 'a').status, 'completed');
  const second = store.create({ owner: 'a', request: {} });
  await store.run(second.taskId, 'a', async () => { throw Object.assign(new Error('lost connection'), { code: 'OUTCOME_UNKNOWN' }); });
  assert.equal(store.get(second.taskId, 'a').status, 'failed');
  assert.equal(store.get(second.taskId, 'a').error.data.code, 'OUTCOME_UNKNOWN');
});
