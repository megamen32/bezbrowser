import path from 'node:path';
import { digest } from './install-utils.mjs';

const MARKER = 'Managed by bezbrowser auto-update v1';
const fail = code => { throw Object.assign(new Error(code), { code }); };
const xml = value => String(value).replace(/[<>&"']/g, character =>
  ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[character]);
const unit = value => '"' + String(value).replace(/%/g, '%%').replace(/\$/g, () => '$$').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

export function renderUpdaterSchedule({ prefix, nodePath, intervalSeconds = 900, platform, home, uid, configHome }) {
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 60 || intervalSeconds > 86400) fail('INVALID_UPDATE_INTERVAL');
  const label = 'com.bezrabotnyi.bezbrowser.update.' + digest(prefix).slice(0, 12);
  const argv = [nodePath, path.join(prefix, 'current/scripts/auto-update.mjs'), 'check', '--prefix', prefix];
  const owner = `${MARKER}; prefix=${JSON.stringify(prefix)}`;
  if (platform === 'darwin') {
    if (uid === 0) fail('UPDATE_SCHEDULER_USER_REQUIRED');
    const file = path.join(home, 'Library/LaunchAgents', label + '.plist');
    const ownerText = xml(owner).replace(/-/g, '&#45;');
    return { type: 'launchd', label, target: `gui/${uid}/${label}`, prefix, nodePath, intervalSeconds, owner,
      files: [{ file, text: `<?xml version="1.0" encoding="UTF-8"?>\n<!-- ${ownerText} -->\n<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${argv.map(value => '<string>' + xml(value) + '</string>').join('')}</array>
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>${intervalSeconds}</integer>
<key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${xml(path.join(prefix, 'logs/update.out.log'))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(prefix, 'logs/update.err.log'))}</string>
</dict></plist>\n` }], ownerText };
  }
  if (platform !== 'linux') fail('UPDATE_SCHEDULER_UNAVAILABLE');
  const directory = path.join(configHome || path.join(home, '.config'), 'systemd/user');
  return { type: 'systemd', label, prefix, nodePath, intervalSeconds, owner, ownerText: owner, files: [
    { file: path.join(directory, label + '.service'), text: `# ${owner}\n[Unit]\nDescription=bezbrowser automatic release update\nAfter=network.target\n\n[Service]\nType=oneshot\nExecStart=${argv.map(unit).join(' ')}\nUMask=0077\n` },
    { file: path.join(directory, label + '.timer'), text: `# ${owner}\n[Unit]\nDescription=Check bezbrowser public release channel\n\n[Timer]\nOnBootSec=${intervalSeconds}s\nOnUnitActiveSec=${intervalSeconds}s\nPersistent=true\nUnit=${label}.service\n\n[Install]\nWantedBy=timers.target\n` },
  ] };
}
export function validateScheduleFileStat(stat, uid) {
  if (!stat.isFile || stat.uid !== uid || stat.isSymbolicLink) fail('UPDATE_SCHEDULER_FOREIGN_FILE');
}
export function scheduleFileContents({ text, error }, ownerText) {
  if (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!text.includes(ownerText)) fail('UPDATE_SCHEDULER_FOREIGN_FILE');
  return text;
}
export function scheduleProbe(schedule) {
  return schedule.type === 'launchd' ? ['launchctl', ['print', schedule.target]] : null;
}
export function planScheduleStart(schedule, previous, live, activationUid) {
  if (schedule.type === 'launchd') {
    if (live.error) fail('UPDATE_SCHEDULER_UNAVAILABLE');
    if (live.status === 0) {
      if (!schedule.files.every((entry, index) => entry.text === previous[index])) fail('UPDATE_SCHEDULER_CHANGE_REQUIRES_IDLE');
      return { action: 'return', result: { scheduled: true, type: schedule.type, label: schedule.label, existing: true } };
    }
    if (!/Could not find service|not found|No such process/i.test(live.stderr || '')) fail('UPDATE_SCHEDULER_STATE_UNKNOWN');
  }
  const record = { schemaVersion: 1, managedBy: MARKER, prefix: schedule.prefix, type: schedule.type,
    label: schedule.label, intervalSeconds: schedule.intervalSeconds, files: schedule.files.map(entry => entry.file), status: 'installing' };
  const commands = schedule.type === 'launchd'
    ? [['launchctl', ['bootstrap', 'gui/' + activationUid, schedule.files[0].file]]]
    : [['systemctl', ['--user', 'daemon-reload']], ['systemctl', ['--user', 'enable', '--now', schedule.label + '.timer']]];
  return { action: 'install', receipt: path.join(schedule.prefix, 'updates/schedule.json'), record,
    completedRecord: { ...record, status: 'enabled' }, commands,
    result: { scheduled: true, type: schedule.type, label: schedule.label, intervalSeconds: schedule.intervalSeconds } };
}
export function validateScheduleStartResult(result) {
  if (result.error || result.status !== 0) fail('UPDATE_SCHEDULER_START_UNCONFIRMED');
}
