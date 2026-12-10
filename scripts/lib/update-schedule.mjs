import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { absolutePath, atomicWrite, privateDirectory } from './install-utils.mjs';
import { renderUpdaterSchedule, validateScheduleFileStat, scheduleFileContents, scheduleProbe,
  planScheduleStart, validateScheduleStartResult } from './update-schedule-policy.mjs';

export function updaterSchedule({ prefix, nodePath, intervalSeconds = 900,
  platform = process.platform, home = os.homedir(), uid = process.getuid(), configHome = process.env.XDG_CONFIG_HOME }) {
  return renderUpdaterSchedule({ prefix: absolutePath(prefix), nodePath: absolutePath(nodePath),
    intervalSeconds, platform, home, uid, configHome });
}

export async function scheduleUpdater(options, { run = (program, argv) => spawnSync(program, argv, { encoding: 'utf8' }) } = {}) {
  const schedule = updaterSchedule(options), uid = process.getuid();
  const previous = [];
  for (const { file } of schedule.files) {
    let observation;
    try {
      const stat = await fs.lstat(file);
      validateScheduleFileStat({ isFile: stat.isFile(), isSymbolicLink: stat.isSymbolicLink(), uid: stat.uid }, uid);
      observation = { text: await fs.readFile(file, 'utf8') };
    } catch (error) { observation = { error }; }
    previous.push(scheduleFileContents(observation, schedule.ownerText));
  }
  const probe = scheduleProbe(schedule);
  const plan = planScheduleStart(schedule, previous, probe ? run(...probe) : null, options.uid ?? uid);
  if (plan.action === 'return') return plan.result;
  await privateDirectory(path.join(schedule.prefix, 'updates'));
  await privateDirectory(path.join(schedule.prefix, 'logs'));
  await atomicWrite(plan.receipt, JSON.stringify(plan.record) + '\n');
  for (const { file, text } of schedule.files) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await atomicWrite(file, text);
  }
  for (const [program, argv] of plan.commands) validateScheduleStartResult(run(program, argv));
  await atomicWrite(plan.receipt, JSON.stringify(plan.completedRecord) + '\n');
  return plan.result;
}
