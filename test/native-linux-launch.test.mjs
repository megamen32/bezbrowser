import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  linuxLaunchEnvironment, selectLinuxLaunchBackend, buildSystemdLaunchArgs,
  submitSystemdLaunch, canRecoverAfterLaunchFailure
} from '../scripts/install-extension.mjs';

const unit = 'bezbrowser-install-abcdefab-1234-1234-1234-abcdefabcdef-0.service';
const ownedStat = async pathname => ({
  uid: 1000, isDirectory: () => pathname === '/run/user/1000',
  isSocket: () => pathname === '/run/user/1000/bus'
});
const backend = (version = 249) => ({ kind: 'systemd-user-service', systemdVersion: version,
  graphicalEnvironment: { DISPLAY: ':99', WAYLAND_DISPLAY: '' }, executorEnv: { PATH: '/bin' } });

test('only Linux probes for a current-user manager; unavailable probes keep direct startup', async () => {
  for (const platform of ['darwin', 'win32']) {
    assert.deepEqual(await selectLinuxLaunchBackend({ platform, execute: () => { throw Error('must not run'); } }),
      { kind: 'direct', reason: 'non-linux' });
  }
  for (const failure of ['version', 'old-version', 'manager']) {
    const calls = [];
    const result = await selectLinuxLaunchBackend({ platform: 'linux', env: {}, uid: 1000, stat: ownedStat,
      execute: async (command, args) => {
        calls.push([command, args]);
        if (command === 'systemd-run') {
          if (failure === 'version') throw Object.assign(Error('missing'), { code: 'ENOENT' });
          return { stdout: 'systemd ' + (failure === 'old-version' ? '239' : '249') + '\n' };
        }
        throw Error('user manager unavailable');
      } });
    assert.equal(result.kind, 'direct');
    assert.equal(calls.length, failure === 'manager' ? 2 : 1);
    assert.ok(calls.every(([command, args]) => command !== 'systemd-run' || args[0] === '--version'));
  }
});

test('missing bus environment is discovered only from an owned runtime directory and socket', async () => {
  const env = { DISPLAY: ':77' };
  const found = await linuxLaunchEnvironment({ env, uid: 1000, stat: ownedStat });
  assert.deepEqual(found, { DISPLAY: ':77', XDG_RUNTIME_DIR: '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' });
  assert.deepEqual(env, { DISPLAY: ':77' });
  for (const defect of ['foreign-directory', 'foreign-socket', 'not-directory', 'not-socket', 'missing']) {
    const unchanged = await linuxLaunchEnvironment({ env, uid: 1000, stat: async pathname => {
      if (defect === 'missing') throw Object.assign(Error('missing'), { code: 'ENOENT' });
      const s = await ownedStat(pathname);
      if ((defect === 'foreign-directory' && s.isDirectory()) || (defect === 'foreign-socket' && s.isSocket())) s.uid = 2000;
      if (defect === 'not-directory') s.isDirectory = () => false;
      if (defect === 'not-socket') s.isSocket = () => false;
      return s;
    } });
    assert.deepEqual(unchanged, env, defect);
  }
  const supplied = { XDG_RUNTIME_DIR: '/custom/runtime', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/custom/bus' };
  assert.deepEqual(await linuxLaunchEnvironment({ env: supplied, uid: 1000,
    stat: () => { throw Error('must not inspect a supplied bus'); } }), supplied);
  assert.deepEqual(await linuxLaunchEnvironment({ env: { XDG_RUNTIME_DIR: '/custom/runtime' },
    uid: 1000, stat: ownedStat }), { XDG_RUNTIME_DIR: '/custom/runtime' });
});

test('available backend forwards graphical values including explicit empty strings without unrelated secrets', async () => {
  const selected = await selectLinuxLaunchBackend({ platform: 'linux',
    env: { DISPLAY: ':88', WAYLAND_DISPLAY: '', XAUTHORITY: '/tmp/auth with spaces',
      SECRET_FOR_TEST: 'not-forwarded', PATH: '/usr/bin' }, uid: 1000, stat: ownedStat,
    execute: async (command, args, options) => {
      assert.equal(options.env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');
      return { stdout: command === 'systemd-run' ? 'systemd 249 (249.11)\n' : 'DISPLAY=:stale\n' };
    } });
  assert.equal(selected.kind, 'systemd-user-service');
  assert.deepEqual(selected.graphicalEnvironment, {
    DISPLAY: ':88', WAYLAND_DISPLAY: '', XAUTHORITY: '/tmp/auth with spaces',
    XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus'
  });
  const args = buildSystemdLaunchArgs({ backend: selected, browser: '/opt/browser', args: [], unit });
  assert.ok(args.includes('--setenv=WAYLAND_DISPLAY='));
  assert.ok(!args.some(arg => arg.includes('SECRET_FOR_TEST')));
});

test('transient service is owned, never autorestarts, and preserves literal arguments on older and newer systemd', () => {
  const requested = ['--user-data-dir=/tmp/a $HOME ' + '$' + '{HOME} a$b a$$b', 'data:text/html,%24'];
  for (const version of [249, 254]) {
    const args = buildSystemdLaunchArgs({ backend: backend(version), browser: '/opt/browser', args: requested, unit });
    assert.ok(args.includes('--user'));
    assert.ok(args.includes('--service-type=exec'));
    assert.ok(args.includes('--property=Restart=no'));
    assert.ok(args.includes('--collect'));
    assert.ok(!args.includes('--scope'));
    assert.ok(!args.includes('--no-block'));
    assert.equal(args.includes('--expand-environment=no'), version >= 254);
    const command = args.slice(args.indexOf('--') + 1);
    assert.equal(command[0], '/opt/browser');
    assert.deepEqual(command.slice(1), version >= 254 ? requested : requested.map(arg => arg.replace(/\$/g, () => '$$')));
  }
  assert.throws(() => buildSystemdLaunchArgs({ backend: backend(), browser: '/opt/browser', args: [],
    unit: 'foreign.service' }), error => error.code === 'INVALID_BROWSER_UNIT');
});

test('owned unit and submitting state are durable before submission and acknowledged afterward', async () => {
  const events = [], record = {};
  await submitSystemdLaunch({ backend: backend(), browser: '/opt/browser', args: [], unit, record,
    persist: async value => { events.push('save:' + value.launchStatus); assert.equal(value.unit, unit); },
    execute: async command => { events.push(command); } });
  assert.deepEqual(events, ['save:submitting', 'systemd-run', 'save:acknowledged']);
  assert.equal(canRecoverAfterLaunchFailure(Error('later owner verification failed'), [record]), false);
});

test('ambiguous submission or post-submit receipt failure never falls back or permits an outer retry', async () => {
  for (const fault of ['timeout', 'receipt-after-ack']) {
    let executions = 0; const saved = [], record = {};
    await assert.rejects(submitSystemdLaunch({ backend: backend(), browser: '/opt/browser', args: [], unit, record,
      persist: async value => {
        saved.push(value.launchStatus);
        if (fault === 'receipt-after-ack' && value.launchStatus === 'acknowledged') throw Error('receipt disk failure');
      },
      execute: async () => { executions++; if (fault === 'timeout') throw Object.assign(Error('timed out'), { code: 'ETIMEDOUT' }); }
    }), error => {
      assert.equal(error.code, 'BROWSER_LAUNCH_UNCERTAIN');
      assert.equal(error.launchMayHaveStarted, true);
      assert.equal(canRecoverAfterLaunchFailure(error, [record]), false);
      return true;
    });
    assert.equal(executions, 1);
    assert.equal(record.launchStatus, 'uncertain');
    assert.equal(saved[0], 'submitting');
    assert.equal(saved.at(-1), 'uncertain');
  }
  for (const status of ['submitting', 'acknowledged', 'uncertain']) {
    assert.equal(canRecoverAfterLaunchFailure(Error('later failure'),
      [{ via: 'systemd-user-service', launchStatus: status }]), false);
  }
  assert.equal(canRecoverAfterLaunchFailure(Error('prelaunch failure'), []), true);
  assert.equal(canRecoverAfterLaunchFailure(Error('direct launch failure'), [{ pid: 123 }]), true);
});

test('failed first receipt prevents submission', async () => {
  let executions = 0;
  await assert.rejects(submitSystemdLaunch({ backend: backend(), browser: '/opt/browser', args: [], unit, record: {},
    persist: async () => { throw Error('initial receipt unavailable'); },
    execute: async () => { executions++; }
  }), /initial receipt unavailable/);
  assert.equal(executions, 0);
});

test('actual wrapper outer catch does not submit twice after an ambiguous Linux service launch',
  { skip: process.platform !== 'linux', timeout: 15000 }, async t => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-launch-recovery-'));
    let owner;
    t.after(async () => {
      if (owner?.exitCode === null && owner?.signalCode === null) {
        owner.kill('SIGTERM');
        await once(owner, 'exit').catch(() => {});
      }
      await fs.rm(base, { recursive: true, force: true });
    });
    const scriptDir = path.join(base, 'scripts'), mockBin = path.join(base, 'bin');
    const root = path.join(base, 'user-data'), profile = path.join(root, 'Default');
    await Promise.all([fs.mkdir(scriptDir), fs.mkdir(mockBin), fs.mkdir(profile, { recursive: true })]);
    await fs.copyFile(new URL('../scripts/install-extension.mjs', import.meta.url), path.join(scriptDir, 'install-extension.mjs'));
    await fs.writeFile(path.join(profile, 'Preferences'), '{}');
    await fs.writeFile(path.join(root, 'Local State'), JSON.stringify({
      profile: { last_active_profiles: ['Default'], last_used: 'Default', info_cache: { Default: { name: 'Fixture' } } }
    }));
    const fakeBrowser = path.join(base, 'browser-fixture');
    await fs.writeFile(fakeBrowser, '#!' + process.execPath + '\nprocess.on("SIGINT",()=>process.exit(0));\nconsole.log("ready");\nsetInterval(()=>{},1000);\n', { mode: 0o700 });
    owner = spawn(fakeBrowser, [], { stdio: ['ignore', 'pipe', 'pipe'] });
    await once(owner.stdout, 'data');
    await fs.writeFile(path.join(base, 'pid'), String(owner.pid));
    await fs.writeFile(path.join(scriptDir, 'install-native-profile-template.mjs'), [
      "import fs from 'node:fs/promises';",
      "export async function profileProcessState() {",
      " const pid = Number(await fs.readFile(process.env.FIXTURE_PID_FILE, 'utf8'));",
      " let live = true; try { process.kill(pid, 0); } catch { live = false; }",
      " return { closed: !live, processes: live ? [{ pid }] : [] };",
      "}",
      "export async function inspectProfile() { const state = await profileProcessState(); return { ...state, blockers: state.closed ? [] : [{ code: 'LIVE_PROFILE', message: 'Fixture is running' }], changes: [] }; }",
      "export async function installTemplate() { return { status: 'applied' }; }"
    ].join('\n'));
    const submissionLog = path.join(base, 'submissions');
    await fs.writeFile(path.join(mockBin, 'systemd-run'), '#!' + process.execPath + '\n' +
      "if (process.argv.includes('--version')) { console.log('systemd 249'); } else {" +
      "require('node:fs').appendFileSync(process.env.FIXTURE_SUBMISSION_LOG, JSON.stringify(process.argv.slice(2))+'\\n'); process.exitCode=1; }\n", { mode: 0o700 });
    await fs.writeFile(path.join(mockBin, 'systemctl'), '#!' + process.execPath + '\nprocess.exitCode=0;\n', { mode: 0o700 });
    const templatePath = path.join(base, 'template.json');
    await fs.writeFile(templatePath, JSON.stringify({ browser: { executable: fakeBrowser }, extension: { id: 'fixture' } }));
    const child = spawn(process.execPath, [path.join(scriptDir, 'install-extension.mjs'), '--browser', 'chrome',
      '--browser-executable', fakeBrowser, '--user-data-dir', root, '--profile', 'Default',
      '--template', templatePath, '--restart', '--work-dir', path.join(base, 'receipts')], {
      env: { ...process.env, PATH: mockBin + path.delimiter + process.env.PATH,
        FIXTURE_PID_FILE: path.join(base, 'pid'), FIXTURE_SUBMISSION_LOG: submissionLog },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 1, stderr);
    const result = JSON.parse(stderr.trim().split('\n').at(-1));
    assert.equal(result.code, 'BROWSER_LAUNCH_UNCERTAIN');
    const receipt = JSON.parse(await fs.readFile(result.receiptPath, 'utf8'));
    assert.match(receipt.recoverySkipped, /already submitted/);
    assert.equal(receipt.launched.length, 1);
    assert.equal(receipt.launched[0].launchStatus, 'uncertain');
    assert.ok(!receipt.recoveryLaunch);
    const submissions = (await fs.readFile(submissionLog, 'utf8')).trim().split('\n');
    assert.equal(submissions.length, 1, 'outer recovery must not submit another unit');
    assert.deepEqual(receipt.signalledPids, [owner.pid]);
    assert.equal(owner.exitCode, 0);
  });
