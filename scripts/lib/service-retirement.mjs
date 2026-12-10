import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { absolutePath, digest, exists, MANAGED_MARKER } from './install-utils.mjs';
import { stopLaunchdService } from './launchd.mjs';

const FORMAT = 'bezbrowser.service-retirement.v1';
const fail = (code, message) => Object.assign(new Error(message), { code });
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const proof = { stopped: true, disabled: true, definitionAbsent: true };
function parseOwnedJson(text) {
  try { return JSON.parse(text); }
  catch { throw fail('INVALID_MANAGED_JSON', 'An owned receipt or protected config is not valid JSON.'); }
}

async function ownedDirectory(directory, uid, create = false) {
  let created = false;
  if (create) {
    try { await fs.mkdir(directory, { mode: 0o700 }); created = true; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o022))
    throw fail('OWNERSHIP_MISMATCH', 'Retirement paths must be real directories owned by this user and not writable by others.');
  if (created) await syncDirectory(path.dirname(directory));
}

async function ownedFile(file, uid) {
  const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077))
      throw fail('OWNERSHIP_MISMATCH', 'Retirement requires private regular files owned by this user.');
    return { file, text: await handle.readFile('utf8'), ino: stat.ino, dev: stat.dev, mode: stat.mode };
  } finally { await handle.close(); }
}

async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function durableWrite(file, text, exclusive = false) {
  const target = exclusive ? file : `${file}.new-${crypto.randomUUID()}`;
  const handle = await fs.open(target, 'wx', 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
  if (!exclusive) await fs.rename(target, file);
  await syncDirectory(path.dirname(file));
}

function command(runtime, program, args) {
  const result = runtime.invoke(program, args, { encoding: 'utf8', timeout: 10_000, maxBuffer: 256 * 1024 });
  if (result.error || result.status !== 0)
    throw fail('SERVICE_COMMAND_FAILED', `${program} ${args[0] === '--user' ? args[1] : args[0]} did not complete successfully.`);
  return result.stdout || '';
}

async function linuxProcess(pid) {
  const directory = `/proc/${pid}`;
  const [stat, commandLine] = await Promise.all([fs.stat(directory), fs.readFile(path.join(directory, 'cmdline'), 'utf8')]);
  return { uid: stat.uid, argv: commandLine.split('\0').filter(Boolean) };
}

async function inspectService(service, runtime) {
  if (service.type === 'systemd') {
    const result = runtime.invoke('systemctl', ['--user', 'show', service.label,
      '--property=LoadState,ActiveState,MainPID,FragmentPath,DropInPaths,UnitFileState'],
    { encoding: 'utf8', timeout: 10_000, maxBuffer: 256 * 1024 });
    const fields = Object.fromEntries(String(result.stdout || '').trim().split('\n').map(line => {
      const equals = line.indexOf('='); return [line.slice(0, equals), line.slice(equals + 1)];
    }));
    if (result.error || (result.status !== 0 && fields.LoadState !== 'not-found')
      || !['loaded', 'not-found'].includes(fields.LoadState)
      || !['active', 'inactive', 'failed'].includes(fields.ActiveState) || !/^\d+$/u.test(fields.MainPID || '')
      || fields.DropInPaths !== '' || typeof fields.UnitFileState !== 'string')
      throw fail('SERVICE_STATE_UNCONFIRMED', 'The exact systemd unit state could not be established.');
    const loaded = fields.LoadState === 'loaded';
    if ((loaded && fields.FragmentPath !== service.file) || (!loaded && fields.FragmentPath))
      throw fail('SERVICE_IDENTITY_MISMATCH', 'The loaded systemd fragment differs from the owned service definition.');
    const pid = Number(fields.MainPID);
    if ((fields.ActiveState === 'active') !== (pid > 0) || (!loaded && pid !== 0))
      throw fail('SERVICE_STATE_UNCONFIRMED', 'The daemon process and service state disagree.');
    if (pid) {
      const process = await runtime.readProcess(pid);
      if (process.uid !== runtime.uid || !same(process.argv, service.argv))
        throw fail('SERVICE_IDENTITY_MISMATCH', 'The running unit is not the exact owned daemon command.');
    }
    return { loaded, active: pid > 0, disabled: !loaded || fields.UnitFileState === 'disabled',
      unitFileState: fields.UnitFileState };
  }
  const result = runtime.invoke('launchctl', ['print', service.target], { encoding: 'utf8', timeout: 10_000, maxBuffer: 256 * 1024 });
  const label = service.label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const absent = !result.error && result.status !== 0
    && new RegExp(`could not find service ["']?${label}["']?(?:\\s|$)`, 'iu').test(String(result.stderr || ''));
  if (result.error || (result.status !== 0 && !absent))
    throw fail('SERVICE_STATE_UNCONFIRMED', 'The exact launchd label state could not be established.');
  if (!absent) {
    const text = String(result.stdout || '');
    const file = /^\s*path = (.+)$/mu.exec(text)?.[1];
    const program = /^\s*program = (.+)$/mu.exec(text)?.[1];
    const block = /^\s*arguments = \{\n([\s\S]*?)^\s*\}/mu.exec(text)?.[1];
    const argv = block?.split('\n').map(line => line.trim()).filter(Boolean);
    if (file !== service.file || program !== service.argv[0] || !same(argv, service.argv))
      throw fail('SERVICE_IDENTITY_MISMATCH', 'The loaded launchd label is not the exact owned daemon command.');
  }
  const disabled = command(runtime, 'launchctl', ['print-disabled', `gui/${runtime.uid}`]);
  if (!/disabled services\s*=\s*\{/u.test(disabled))
    throw fail('SERVICE_STATE_UNCONFIRMED', 'launchd did not return its persistent disabled-service state.');
  return { loaded: !absent, active: !absent && /^\s*state = running\s*$/mu.test(String(result.stdout || '')),
    disabled: new RegExp(`["']?${label}["']?\\s*=>\\s*true(?:\\s|$)`, 'u').test(disabled) };
}

function compact(journal, receiptPath, replay = false) {
  return { retired: true, format: FORMAT, status: journal.status, phase: journal.phase,
    requestId: journal.requestId, prefix: journal.prefix, expectedCurrent: journal.expectedCurrent,
    service: journal.service, beforeImage: journal.beforeImage, receiptPath, proof: journal.proof,
    ...(replay ? { idempotentReplay: true } : {}) };
}

/** Retire only the daemon owned by the still-current old release; never changes current or browser state. */
export async function retireOwnedService({ prefix: inputPrefix, expectedCurrent, requestId, service: requested }, dependencies) {
  const runtime = { platform: process.platform, uid: process.getuid?.(), home: os.homedir(),
    configHome: process.env.XDG_CONFIG_HOME, invoke: spawnSync, readProcess: linuxProcess, ...dependencies };
  const prefix = absolutePath(inputPrefix);
  if (typeof expectedCurrent !== 'string' || expectedCurrent === 'none' || !path.isAbsolute(expectedCurrent))
    throw fail('EXPECTED_CURRENT_REQUIRED', 'Retire requires the exact absolute old release path in --expected-current.');
  const release = absolutePath(expectedCurrent);
  if (path.dirname(release) !== path.join(prefix, 'releases')
    || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(requestId || ''))
    throw fail('INVALID_RETIREMENT', 'Use a direct managed release path and a stable --request-id.');
  await ownedDirectory(prefix, runtime.uid);
  const lock = path.join(prefix, '.activation-lock');
  await fs.mkdir(lock, { mode: 0o700 }).catch(error => {
    if (error.code === 'EEXIST') throw fail('INSTALLATION_BUSY', 'An activation or retirement owns the installation lock.');
    throw error;
  });
  const lockToken = crypto.randomUUID();
  let journal, receiptPath, effectStarted = false;
  const save = () => durableWrite(receiptPath, JSON.stringify(journal, null, 2) + '\n');
  try {
    await durableWrite(path.join(lock, 'owner.json'), JSON.stringify({ action: 'retire', requestId, lockToken,
      pid: process.pid, hostname: os.hostname(), createdAt: new Date().toISOString() }), true);
    const checkCurrent = async () => {
      const owner = parseOwnedJson((await ownedFile(path.join(lock, 'owner.json'), runtime.uid)).text);
      if (owner.lockToken !== lockToken) throw fail('INSTALLATION_LOCK_CHANGED', 'The installation lock owner changed.');
      if (await runtime.currentRelease(prefix) !== release || (await fs.lstat(path.join(prefix, 'current'))).uid !== runtime.uid)
        throw fail('CURRENT_RELEASE_CHANGED', 'Current release differs from --expected-current; no newer release may be retired.');
    };
    await checkCurrent();
    await ownedDirectory(path.join(prefix, 'releases'), runtime.uid);
    await ownedDirectory(release, runtime.uid);
    const installed = await ownedFile(path.join(release, 'install.json'), runtime.uid);
    const receipt = parseOwnedJson(installed.text);
    if (receipt.managedBy !== MANAGED_MARKER || receipt.format !== 1 || receipt.prefix !== prefix || receipt.release !== release
      || path.join(prefix, 'releases', receipt.releaseId || '') !== release
      || !path.isAbsolute(receipt.configPath || '') || !path.isAbsolute(receipt.nodePath || ''))
      throw fail('RECEIPT_IDENTITY_MISMATCH', 'The owned install receipt does not match this exact managed release.');
    const configFile = await ownedFile(receipt.configPath, runtime.uid);
    const config = parseOwnedJson(configFile.text);
    if (config.version !== 1 || config.stateDir !== receipt.stateDir || !path.isAbsolute(config.stateDir || '')
      || !/^[0-9a-f]{64}$/iu.test(config.deviceKey || '') || !/^[0-9a-f]{64}$/iu.test(config.bearerToken || ''))
      throw fail('CONFIG_IDENTITY_MISMATCH', 'The protected config does not match the owned installation.');
    const service = runtime.serviceDefinition(receipt, requested || receipt.service || 'auto', runtime);
    const recorded = runtime.serviceDefinition(receipt, receipt.service || 'auto', runtime);
    if (!['systemd', 'launchd'].includes(service.type) || service.type !== recorded.type || !path.isAbsolute(service.file || ''))
      throw fail('SERVICE_IDENTITY_MISMATCH', 'Retire requires the service type recorded by the old managed installation.');
    await ownedDirectory(path.dirname(service.file), runtime.uid);
    const retirementRoot = path.join(prefix, 'retirements');
    await ownedDirectory(retirementRoot, runtime.uid, true);
    const directory = path.join(retirementRoot, digest(requestId));
    receiptPath = path.join(directory, 'receipt.json');
    if (await exists(directory)) {
      await ownedDirectory(directory, runtime.uid);
      let prior;
      try { prior = JSON.parse((await ownedFile(receiptPath, runtime.uid)).text); } catch { /* An incomplete attempt must not be replayed. */ }
      if (prior?.format !== FORMAT || prior.managedBy !== MANAGED_MARKER || prior.status !== 'completed' || prior.phase !== 'retired'
        || !same(prior.proof, proof) || prior.beforeImage !== directory || prior.prefix !== prefix
        || prior.expectedCurrent !== release || prior.requestId !== requestId || prior.service?.label !== service.label
        || prior.service?.type !== service.type || prior.service?.file !== service.file || await exists(service.file))
        throw fail('RETIREMENT_RECONCILIATION_REQUIRED', 'An earlier retirement needs receipt/state reconciliation; it was not repeated.');
      if ((await ownedFile(path.join(directory, 'install.before.json'), runtime.uid)).text !== installed.text
        || (await ownedFile(path.join(directory, 'config.before.json'), runtime.uid)).text !== configFile.text)
        throw fail('RETIREMENT_RECONCILIATION_REQUIRED', 'The retired installation inputs changed; no action was repeated.');
      const state = await inspectService(service, runtime);
      if (state.loaded || state.active || !state.disabled)
        throw fail('RETIREMENT_RECONCILIATION_REQUIRED', 'The retired service state has changed; no action was repeated.');
      return compact(prior, receiptPath, true);
    }
    const definition = await ownedFile(service.file, runtime.uid);
    if (definition.text !== service.text)
      throw fail('SERVICE_IDENTITY_MISMATCH', 'A foreign or changed service definition uses this label; it was preserved.');
    const before = await inspectService(service, runtime);
    await ownedDirectory(directory, runtime.uid, true);
    for (const [name, text] of [['service.before', definition.text], ['install.before.json', installed.text], ['config.before.json', configFile.text]])
      await durableWrite(path.join(directory, name), text, true);
    journal = { format: FORMAT, managedBy: MANAGED_MARKER, requestId, prefix, expectedCurrent: release,
      status: 'running', phase: 'prepared', createdAt: new Date().toISOString(), beforeImage: directory,
      currentLink: await fs.readlink(path.join(prefix, 'current')),
      service: { type: service.type, label: service.label, file: service.file, ...(service.target ? { target: service.target } : {}) },
      before: { ...before, uid: runtime.uid, fileModes: { service: definition.mode & 0o777,
        install: installed.mode & 0o777, config: configFile.mode & 0o777 } } };
    await save();
    const stable = async (withDefinition = true) => {
      await checkCurrent();
      for (const snapshot of [installed, configFile, ...(withDefinition ? [definition] : [])])
        if (!same(await ownedFile(snapshot.file, runtime.uid), snapshot))
          throw fail('RETIREMENT_INPUT_CHANGED', 'An owned retirement input changed; further actions were stopped.');
    };
    await stable();
    journal.phase = 'stopping'; await save();
    if (before.loaded) {
      effectStarted = true;
      if (service.type === 'launchd') {
        try { await stopLaunchdService(service.target, { invoke: runtime.invoke }); }
        catch (error) { throw fail(error.code || 'SERVICE_COMMAND_FAILED', 'The owned launchd teardown did not complete successfully.'); }
      }
      else command(runtime, 'systemctl', ['--user', 'stop', service.label]);
    }
    let state = await inspectService(service, runtime);
    if (state.active || (service.type === 'launchd' && state.loaded))
      throw fail('SERVICE_STOP_UNCONFIRMED', 'The old daemon is not confirmed stopped; its definition was preserved.');
    await stable();
    journal.phase = 'disabling'; await save(); effectStarted = true;
    if (service.type === 'launchd') command(runtime, 'launchctl', ['disable', service.target]);
    else command(runtime, 'systemctl', ['--user', 'disable', service.label]);
    state = await inspectService(service, runtime);
    if (state.active || !state.disabled)
      throw fail('SERVICE_DISABLE_UNCONFIRMED', 'Persistent disablement was not confirmed; the definition was preserved.');
    await stable();
    journal.phase = 'removing-definition'; await save();
    await fs.unlink(service.file); await syncDirectory(path.dirname(service.file));
    if (service.type === 'systemd') command(runtime, 'systemctl', ['--user', 'daemon-reload']);
    state = await inspectService(service, runtime);
    await stable(false);
    if (state.loaded || state.active || !state.disabled || await exists(service.file))
      throw fail('RETIREMENT_UNCONFIRMED', 'The final retired state is unconfirmed; inspect the durable receipt.');
    journal.status = 'completed'; journal.phase = 'retired'; journal.finishedAt = new Date().toISOString();
    journal.proof = proof;
    await save();
    return compact(journal, receiptPath);
  } catch (error) {
    if (journal) {
      journal.status = effectStarted ? 'unknown' : 'failed';
      journal.error = { code: error.code || 'RETIREMENT_FAILED', actionMayHaveOccurred: effectStarted };
      try { await save(); } catch (writeError) { error.receiptWriteErrorCode = writeError.code || 'RECEIPT_WRITE_FAILED'; }
    }
    if (receiptPath) error.receiptPath = receiptPath;
    if (effectStarted) error.outcomeUnknown = true;
    throw error;
  } finally {
    const owner = await ownedFile(path.join(lock, 'owner.json'), runtime.uid).then(value => parseOwnedJson(value.text)).catch(() => null);
    if (owner?.lockToken === lockToken) await fs.rm(lock, { recursive: true, force: true });
  }
}
