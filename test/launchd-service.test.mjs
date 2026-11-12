import test from 'node:test';
import assert from 'node:assert/strict';
import { stopLaunchdService } from '../scripts/lib/launchd.mjs';

const target = 'gui/501/com.bezrabotnyi.bezbrowser.test';
const present = { status: 0, stdout: `${target} = { state = running }`, stderr: '' };
const absent = { status: 113, stdout: '', stderr: 'Bad request.\nCould not find service "com.bezrabotnyi.bezbrowser.test" in domain for user gui: 501\n' };

function fixture({ prints = [], bootout = { status: 0 }, timeoutMs = 1000 } = {}) {
  const calls = [];
  let clock = 0;
  let index = 0;
  return {
    calls,
    options: {
      timeoutMs, pollIntervalMs: 100, now: () => clock,
      sleep: async (ms) => { calls.push(['sleep', ms]); clock += ms; },
      invoke: (program, args, options) => {
        assert.equal(program, 'launchctl');
        assert.equal(args[1], target);
        assert.ok(options.timeout > 0 && options.timeout <= timeoutMs);
        calls.push(args);
        return args[0] === 'bootout' ? bootout : prints[Math.min(index++, prints.length - 1)];
      },
    },
  };
}

test('activation cannot continue until delayed launchd removal is explicitly confirmed', async () => {
  const s = fixture({ prints: [present, { ...present, stdout: 'state = inactive' }, absent] });
  await stopLaunchdService(target, s.options);
  s.calls.push(['bootstrap', 'gui/501']);
  assert.deepEqual(s.calls, [
    ['bootout', target], ['print', target], ['sleep', 100],
    ['print', target], ['sleep', 100], ['print', target], ['bootstrap', 'gui/501'],
  ]);
});

test('a missing bootout target still requires an explicit service absence response', async () => {
  const s = fixture({ bootout: { status: 3, stderr: 'Boot-out failed: 3: No such process' }, prints: [absent] });
  await stopLaunchdService(target, s.options);
  assert.deepEqual(s.calls, [['bootout', target], ['print', target]]);
});

test('a label that remains registered reaches a bounded failure without allowing bootstrap', async () => {
  const s = fixture({ prints: [present], timeoutMs: 250 });
  await assert.rejects(stopLaunchdService(target, s.options).then(() => s.calls.push(['bootstrap'])),
    { code: 'LAUNCHD_TEARDOWN_TIMEOUT' });
  assert.equal(s.calls.some(([action]) => action === 'bootstrap'), false);
  assert.deepEqual(s.calls.filter(([action]) => action === 'sleep'), [['sleep', 100], ['sleep', 100], ['sleep', 50]]);
});

test('print failures and a missing GUI domain are not mistaken for a removed service', async () => {
  for (const result of [
    { status: 1, stderr: 'Operation not permitted' },
    { status: 113, stderr: 'Could not find domain for user gui: 501' },
    { status: 113, stderr: 'Could not find service "some.other.service" in domain for user gui: 501' },
    { status: null, error: Object.assign(new Error('spawnSync launchctl ETIMEDOUT'), { code: 'ETIMEDOUT' }) },
  ]) {
    const s = fixture({ prints: [result] });
    await assert.rejects(stopLaunchdService(target, s.options), (error) => {
      assert.equal(error.code, 'LAUNCHD_TEARDOWN_UNCONFIRMED');
      assert.match(error.message, /launchctl print/u);
      assert.match(error.message, /service may already be stopped/u);
      return true;
    });
    assert.deepEqual(s.calls, [['bootout', target], ['print', target]]);
  }
});

test('a denied bootout fails immediately without polling or retrying the mutation', async () => {
  const s = fixture({ bootout: { status: 1, stderr: 'Operation not permitted' }, prints: [absent] });
  await assert.rejects(stopLaunchdService(target, s.options), /launchctl bootout exited 1/u);
  assert.deepEqual(s.calls, [['bootout', target]]);
});
