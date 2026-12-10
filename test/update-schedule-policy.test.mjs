import test from 'node:test';
import assert from 'node:assert/strict';
import { renderUpdaterSchedule, validateScheduleFileStat, scheduleFileContents, scheduleProbe,
  planScheduleStart, validateScheduleStartResult } from '../scripts/lib/update-schedule-policy.mjs';

const options = Object.freeze({ prefix: '/owned/prefix with & -- quotes', nodePath: '/literal node',
  intervalSeconds: 900, platform: 'darwin', uid: 1000, home: '/owned/home', configHome: '/owned/config' });

test('schedule rendering depends only on explicit paths, platform and identity', () => {
  const launchd = renderUpdaterSchedule(options);
  assert.equal(launchd.type, 'launchd');
  assert.equal(launchd.target, 'gui/1000/' + launchd.label);
  assert.ok(launchd.files[0].file.startsWith('/owned/home/Library/LaunchAgents/'));
  assert.ok(launchd.files[0].text.includes('&amp;'));
  assert.ok(launchd.ownerText.includes('&#45;'));
  const systemd = renderUpdaterSchedule({ ...options, prefix: '/owned/$path%literal', platform: 'linux' });
  assert.equal(systemd.type, 'systemd');
  assert.equal(systemd.files.length, 2);
  assert.ok(systemd.files.every(item => item.file.startsWith('/owned/config/systemd/user/')));
  assert.ok(systemd.files[0].text.includes('$$path%%literal'));
  const fallback = renderUpdaterSchedule({ ...options, platform: 'linux', configHome: undefined });
  assert.ok(fallback.files[0].file.startsWith('/owned/home/.config/systemd/user/'));
  for (const [patch, code] of [
    [{ intervalSeconds: 59 }, 'INVALID_UPDATE_INTERVAL'], [{ intervalSeconds: 86401 }, 'INVALID_UPDATE_INTERVAL'],
    [{ intervalSeconds: 1.5 }, 'INVALID_UPDATE_INTERVAL'], [{ uid: 0 }, 'UPDATE_SCHEDULER_USER_REQUIRED'],
    [{ platform: 'unsupported' }, 'UPDATE_SCHEDULER_UNAVAILABLE'],
  ]) assert.throws(() => renderUpdaterSchedule({ ...options, ...patch }), { code });
});

test('schedule ownership decisions reject foreign observations without filesystem access', () => {
  const trusted = { isFile: true, isSymbolicLink: false, uid: 1000 };
  assert.doesNotThrow(() => validateScheduleFileStat(trusted, 1000));
  for (const patch of [{ isFile: false }, { isSymbolicLink: true }, { uid: 1001 }]) {
    assert.throws(() => validateScheduleFileStat({ ...trusted, ...patch }, 1000), { code: 'UPDATE_SCHEDULER_FOREIGN_FILE' });
  }
  assert.equal(scheduleFileContents({ error: { code: 'ENOENT' } }, 'owner'), null);
  assert.equal(scheduleFileContents({ text: '# owner\ncontent' }, 'owner'), '# owner\ncontent');
  assert.throws(() => scheduleFileContents({ text: 'foreign content' }, 'owner'), { code: 'UPDATE_SCHEDULER_FOREIGN_FILE' });
  assert.throws(() => scheduleFileContents({ error: Object.assign(new Error('read failed'), { code: 'EACCES' }) }, 'owner'), { code: 'EACCES' });
});

test('loaded schedule plans are idempotent and only install an explicitly absent owned label', () => {
  const schedule = renderUpdaterSchedule(options), previous = schedule.files.map(entry => entry.text);
  assert.deepEqual(scheduleProbe(schedule), ['launchctl', ['print', schedule.target]]);
  const current = planScheduleStart(schedule, previous, { status: 0 }, 1000);
  assert.equal(current.action, 'return'); assert.equal(current.result.existing, true);
  for (const [before, live, code] of [
    [[null], { status: 0 }, 'UPDATE_SCHEDULER_CHANGE_REQUIRES_IDLE'],
    [previous, { error: { code: 'ENOENT' } }, 'UPDATE_SCHEDULER_UNAVAILABLE'],
    [previous, { status: 1, stderr: 'permission denied' }, 'UPDATE_SCHEDULER_STATE_UNKNOWN'],
  ]) assert.throws(() => planScheduleStart(schedule, before, live, 1000), { code });
  const install = planScheduleStart(schedule, [null], { status: 113, stderr: 'Could not find service' }, 1000);
  assert.deepEqual(install.commands, [['launchctl', ['bootstrap', 'gui/1000', schedule.files[0].file]]]);
  assert.equal(install.record.status, 'installing'); assert.equal(install.completedRecord.status, 'enabled');
  assert.equal(install.receipt, '/owned/prefix with & -- quotes/updates/schedule.json');
  const systemd = renderUpdaterSchedule({ ...options, platform: 'linux' });
  assert.equal(scheduleProbe(systemd), null);
  assert.deepEqual(planScheduleStart(systemd, [null, null], null, 1000).commands,
    [['systemctl', ['--user', 'daemon-reload']], ['systemctl', ['--user', 'enable', '--now', systemd.label + '.timer']]]);
  assert.doesNotThrow(() => validateScheduleStartResult({ status: 0 }));
  for (const result of [{ status: 1 }, { status: 0, error: {} }]) {
    assert.throws(() => validateScheduleStartResult(result), { code: 'UPDATE_SCHEDULER_START_UNCONFIRMED' });
  }
});
