import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { unlinkSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as services from '../scripts/service.mjs';
import { MANAGED_MARKER } from '../scripts/lib/install-utils.mjs';

async function fixture(t, { failStop = false, foreign = false, platform = 'linux' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-retire-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const prefix = path.join(root, 'installation');
  const release = path.join(prefix, 'releases', '0.4.2-old');
  const configPath = path.join(prefix, 'config', 'server.json');
  const stateDir = path.join(prefix, 'state');
  const receipt = { managedBy: MANAGED_MARKER, format: 1, prefix, release,
    releaseId: '0.4.2-old', nodePath: process.execPath, configPath, stateDir, service: platform === 'darwin' ? 'launchd' : 'systemd' };
  const runtime = { platform, uid: process.getuid(), home: path.join(root, 'home'),
    configHome: path.join(root, 'config-home') };
  await fs.mkdir(release, { recursive: true, mode: 0o700 });
  await fs.mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(release, 'install.json'), JSON.stringify(receipt), { mode: 0o600 });
  const config = JSON.stringify({ version: 1, host: '127.0.0.1', port: 17865, stateDir,
    deviceKey: 'a'.repeat(64), bearerToken: 'b'.repeat(64) });
  await fs.writeFile(configPath, config, { mode: 0o600 });
  await fs.symlink(path.relative(prefix, release), path.join(prefix, 'current'));
  const service = services.serviceDefinition(receipt, receipt.service, runtime);
  await fs.mkdir(path.dirname(service.file), { recursive: true, mode: 0o700 });
  const serviceText = foreign ? service.text.replace('serve', 'foreign-server') : service.text;
  await fs.writeFile(service.file, serviceText, { mode: 0o600 });
  const sentinel = path.join(stateDir, 'native-journal.json');
  await fs.writeFile(sentinel, 'existing native journal');
  const updater = path.join(path.dirname(service.file), 'bezbrowser-updater.timer');
  await fs.writeFile(updater, 'foreign updater timer');
  const calls = [];
  const state = { active: true, enabled: true, loaded: true };
  runtime.readProcess = async pid => {
    assert.equal(pid, 4242);
    return { uid: runtime.uid, argv: service.argv };
  };
  runtime.invoke = (program, args) => {
    if (platform === 'darwin') {
      assert.equal(program, 'launchctl');
      calls.push([...args]);
      const action = args[0];
      if (action === 'print') return state.loaded
        ? { status: 0, stdout: `${service.target} = {\n path = ${service.file}\n program = ${service.argv[0]}\n arguments = {\n${service.argv.join('\n')}\n }\n state = running\n}`, stderr: '' }
        : { status: 113, stdout: '', stderr: `Could not find service "${service.label}" in domain for user gui: ${runtime.uid}\n` };
      if (action === 'print-disabled') return { status: 0, stdout: `disabled services = {\n "${service.label}" => ${!state.enabled}\n}`, stderr: '' };
      if (action === 'bootout') {
        if (failStop) return { status: 1, stdout: '', stderr: 'Operation not permitted' };
        state.loaded = false; state.active = false;
      } else if (action === 'disable') state.enabled = false;
      else throw new Error('Unexpected launchd command: ' + action);
      return { status: 0, stdout: '', stderr: '' };
    }
    assert.equal(program, 'systemctl');
    calls.push([...args]);
    assert.equal(args[0], '--user');
    const action = args[1];
    if (action === 'show') return { status: 0, stdout: [
      `LoadState=${state.loaded ? 'loaded' : 'not-found'}`,
      `ActiveState=${state.active ? 'active' : 'inactive'}`,
      `MainPID=${state.active ? 4242 : 0}`,
      `FragmentPath=${state.loaded ? service.file : ''}`,
      'DropInPaths=',
      `UnitFileState=${state.enabled ? 'enabled' : 'disabled'}`,
    ].join('\n'), stderr: '' };
    if (action === 'stop') {
      if (failStop) return { status: 1, stdout: '', stderr: 'Operation not permitted' };
      state.active = false;
    } else if (action === 'disable') state.enabled = false;
    else if (action === 'daemon-reload') state.loaded = false;
    else throw new Error('Unexpected service command: ' + action);
    return { status: 0, stdout: '', stderr: '' };
  };
  const args = { prefix, expectedCurrent: release, requestId: 'central-migration-01', service: receipt.service };
  return { root, prefix, release, receipt, configPath, config, service, serviceText,
    runtime, calls, state, sentinel, updater, args };
}

const mutations = calls => calls.filter(args => ['stop', 'disable', 'daemon-reload'].includes(args[1]));

test('retirement refuses a newer current release before dispatching any service command', async t => {
  const s = await fixture(t);
  const newer = path.join(s.prefix, 'releases', '0.4.3-new');
  await fs.mkdir(newer);
  await fs.unlink(path.join(s.prefix, 'current'));
  await fs.symlink(path.relative(s.prefix, newer), path.join(s.prefix, 'current'));
  assert.equal(typeof services.retireService, 'function');
  await assert.rejects(services.retireService(s.args, s.runtime), { code: 'CURRENT_RELEASE_CHANGED' });
  assert.deepEqual(s.calls, []);
  assert.equal(await fs.readFile(s.service.file, 'utf8'), s.serviceText);
});

test('retirement refuses a foreign service even when it retains the managed marker', async t => {
  const s = await fixture(t, { foreign: true });
  assert.equal(typeof services.retireService, 'function');
  await assert.rejects(services.retireService(s.args, s.runtime), { code: 'SERVICE_IDENTITY_MISMATCH' });
  assert.deepEqual(mutations(s.calls), []);
  assert.equal(await fs.readFile(s.service.file, 'utf8'), s.serviceText);
});

test('refused stop preserves the definition and a durable before-image without retrying', async t => {
  const s = await fixture(t, { failStop: true });
  assert.equal(typeof services.retireService, 'function');
  let receiptPath;
  await assert.rejects(services.retireService(s.args, s.runtime), error => {
    assert.equal(error.code, 'SERVICE_COMMAND_FAILED');
    receiptPath = error.receiptPath;
    return true;
  });
  assert.equal(await fs.readFile(s.service.file, 'utf8'), s.serviceText);
  assert.deepEqual(mutations(s.calls), [['--user', 'stop', s.service.label]]);
  const saved = JSON.parse(await fs.readFile(receiptPath, 'utf8'));
  assert.equal(saved.phase, 'stopping');
  assert.notEqual(saved.status, 'completed');
  assert.equal(await fs.readFile(path.join(saved.beforeImage, 'service.before'), 'utf8'), s.serviceText);
  const before = s.calls.length;
  await assert.rejects(services.retireService(s.args, s.runtime), { code: 'RETIREMENT_RECONCILIATION_REQUIRED' });
  assert.equal(s.calls.length, before);
});

test('successful retirement persists only the owned daemon removal and leaves current/browser state intact', async t => {
  const s = await fixture(t);
  assert.equal(typeof services.retireService, 'function');
  const current = await fs.readlink(path.join(s.prefix, 'current'));
  const result = await services.retireService(s.args, s.runtime);
  assert.equal(result.retired, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.expectedCurrent, s.release);
  assert.deepEqual(result.proof, { stopped: true, disabled: true, definitionAbsent: true });
  await assert.rejects(fs.stat(s.service.file), { code: 'ENOENT' });
  assert.equal(await fs.readlink(path.join(s.prefix, 'current')), current);
  assert.equal(await fs.readFile(s.configPath, 'utf8'), s.config);
  assert.equal(await fs.readFile(s.sentinel, 'utf8'), 'existing native journal');
  assert.equal(await fs.readFile(s.updater, 'utf8'), 'foreign updater timer');
  assert.deepEqual(mutations(s.calls), [
    ['--user', 'stop', s.service.label], ['--user', 'disable', s.service.label], ['--user', 'daemon-reload'],
  ]);
  const saved = JSON.parse(await fs.readFile(result.receiptPath, 'utf8'));
  assert.equal(saved.format, 'bezbrowser.service-retirement.v1');
  assert.equal(saved.status, 'completed');
  assert.equal(saved.service.label, s.service.label);
  assert.equal(await fs.readFile(path.join(saved.beforeImage, 'service.before'), 'utf8'), s.serviceText);
  assert.equal(await fs.readFile(path.join(saved.beforeImage, 'config.before.json'), 'utf8'), s.config);
  assert.equal((await fs.stat(result.receiptPath)).mode & 0o777, 0o600);
  const before = mutations(s.calls).length;
  const replay = await services.retireService(s.args, s.runtime);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(mutations(s.calls).length, before);
});

test('launchd retirement confirms bootout and persistent disable before removing only its plist', async t => {
  const s = await fixture(t, { platform: 'darwin' });
  const current = await fs.readlink(path.join(s.prefix, 'current'));
  const result = await services.retireService(s.args, s.runtime);
  assert.deepEqual(result.proof, { stopped: true, disabled: true, definitionAbsent: true });
  assert.deepEqual(s.calls.filter(([action]) => ['bootout', 'disable'].includes(action)), [
    ['bootout', s.service.target], ['disable', s.service.target],
  ]);
  await assert.rejects(fs.stat(s.service.file), { code: 'ENOENT' });
  assert.equal(await fs.readlink(path.join(s.prefix, 'current')), current);
  assert.equal(await fs.readFile(s.updater, 'utf8'), 'foreign updater timer');
  const replay = await services.retireService(s.args, s.runtime);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(s.calls.filter(([action]) => action === 'bootout').length, 1);
});

test('a denied launchd stop never disables or removes the plist and is not retried', async t => {
  const s = await fixture(t, { platform: 'darwin', failStop: true });
  await assert.rejects(services.retireService(s.args, s.runtime), { code: 'SERVICE_COMMAND_FAILED' });
  assert.deepEqual(s.calls.filter(([action]) => ['bootout', 'disable'].includes(action)), [['bootout', s.service.target]]);
  assert.equal(await fs.readFile(s.service.file, 'utf8'), s.serviceText);
  const count = s.calls.length;
  await assert.rejects(services.retireService(s.args, s.runtime), { code: 'RETIREMENT_RECONCILIATION_REQUIRED' });
  assert.equal(s.calls.length, count);
});

test('matching unit file cannot authorize stopping a foreign running command', async t => {
  const s = await fixture(t);
  s.runtime.readProcess = async () => ({ uid: s.runtime.uid, argv: ['/usr/bin/foreign-daemon'] });
  await assert.rejects(services.retireService(s.args, s.runtime), { code: 'SERVICE_IDENTITY_MISMATCH' });
  assert.deepEqual(mutations(s.calls), []);
  assert.equal(await fs.readFile(s.service.file, 'utf8'), s.serviceText);
});

test('a concurrent current change after stop fences every further mutation', async t => {
  const s = await fixture(t);
  const newer = path.join(s.prefix, 'releases', '0.4.3-new');
  await fs.mkdir(newer);
  const invoke = s.runtime.invoke;
  s.runtime.invoke = (program, args, options) => {
    const result = invoke(program, args, options);
    if (args[1] === 'stop') {
      unlinkSync(path.join(s.prefix, 'current'));
      symlinkSync(path.relative(s.prefix, newer), path.join(s.prefix, 'current'));
    }
    return result;
  };
  await assert.rejects(services.retireService(s.args, s.runtime), { code: 'CURRENT_RELEASE_CHANGED' });
  assert.deepEqual(mutations(s.calls), [['--user', 'stop', s.service.label]]);
  assert.equal(await fs.readFile(s.service.file, 'utf8'), s.serviceText);
});

test('malformed protected config fails without exposing credential bytes or dispatching a service command', async t => {
  const s = await fixture(t);
  const marker = 'private-config-value-must-not-appear';
  await fs.writeFile(s.configPath, `{"bearerToken":"${marker}"`, { mode: 0o600 });
  await assert.rejects(services.retireService(s.args, s.runtime), error => {
    assert.equal(error.code, 'INVALID_MANAGED_JSON');
    assert.equal(error.message.includes(marker), false);
    return true;
  });
  assert.deepEqual(s.calls, []);
});

test('a replaced service file during preflight is preserved even if its managed marker remains', async t => {
  const s = await fixture(t);
  const readProcess = s.runtime.readProcess;
  s.runtime.readProcess = async pid => {
    const result = await readProcess(pid);
    await fs.writeFile(s.service.file, s.serviceText.replace('serve', 'newer-daemon'));
    return result;
  };
  await assert.rejects(services.retireService(s.args, s.runtime), { code: 'RETIREMENT_INPUT_CHANGED' });
  assert.deepEqual(mutations(s.calls), []);
  assert.match(await fs.readFile(s.service.file, 'utf8'), /newer-daemon/u);
});
