import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { absolutePath, digest, exists, MANAGED_MARKER } from './install-utils.mjs';
import { stopLaunchdService } from './launchd.mjs';
import { createRetirementPolicy } from './service-retirement-policy.mjs';

const policy = createRetirementPolicy({ managedMarker: MANAGED_MARKER });
const statFacts = stat => ({ isDirectory: stat.isDirectory(), isFile: stat.isFile(), isSymbolicLink: stat.isSymbolicLink(),
  uid: stat.uid, mode: stat.mode });

async function ownedDirectory(directory, uid, create = false) {
  let created = false;
  if (create) {
    try { await fs.mkdir(directory, { mode: 0o700 }); created = true; }
    catch (error) { policy.directoryCreateError(error); }
  }
  policy.directory(statFacts(await fs.lstat(directory)), uid);
  if (created) await syncDirectory(path.dirname(directory));
}

async function ownedFile(file, uid) {
  const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    policy.file(statFacts(stat), uid);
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
  return policy.commandResult(result, program, args);
}

async function linuxProcess(pid) {
  const directory = `/proc/${pid}`;
  const [stat, commandLine] = await Promise.all([fs.stat(directory), fs.readFile(path.join(directory, 'cmdline'), 'utf8')]);
  return policy.processObservation(stat.uid, commandLine);
}

async function inspectService(service, runtime) {
  const inspection = policy.inspection(service);
  const result = runtime.invoke(inspection.program, inspection.args, { encoding: 'utf8', timeout: 10_000, maxBuffer: 256 * 1024 });
  if (inspection.kind === 'systemd') {
    const observed = policy.systemdState(service, result);
    for (const pid of observed.processIds) policy.process(await runtime.readProcess(pid), runtime.uid, service.argv);
    return observed.state;
  }
  const state = policy.launchdState(service, result);
  const disabled = command(runtime, 'launchctl', ['print-disabled', `gui/${runtime.uid}`]);
  return policy.launchdDisabled(service, state, disabled);
}

/** Retire only the daemon owned by the still-current old release; never changes current or browser state. */
export async function retireOwnedService({ prefix: inputPrefix, expectedCurrent, requestId, service: requested }, dependencies) {
  const runtime = { platform: process.platform, uid: process.getuid?.(), home: os.homedir(),
    configHome: process.env.XDG_CONFIG_HOME, invoke: spawnSync, readProcess: linuxProcess, ...dependencies };
  const prefix = absolutePath(inputPrefix);
  policy.expectedCurrent(expectedCurrent);
  const release = absolutePath(expectedCurrent);
  policy.arguments({ prefix, release, requestId });
  await ownedDirectory(prefix, runtime.uid);
  const lock = path.join(prefix, '.activation-lock');
  await fs.mkdir(lock, { mode: 0o700 }).catch(policy.lockCreationError);
  const lockToken = crypto.randomUUID();
  let journal, receiptPath, effectStarted = false;
  const save = () => durableWrite(receiptPath, JSON.stringify(journal, null, 2) + '\n');
  try {
    await durableWrite(path.join(lock, 'owner.json'), JSON.stringify(policy.ownerRecord({ requestId, lockToken,
      pid: process.pid, hostname: os.hostname(), now: new Date().toISOString() })), true);
    const checkCurrent = async () => {
      const owner = policy.parseOwnedJson((await ownedFile(path.join(lock, 'owner.json'), runtime.uid)).text);
      policy.lockOwner(owner, lockToken);
      const actualRelease = await runtime.currentRelease(prefix);
      policy.currentRelease(actualRelease, release);
      policy.current(actualRelease, (await fs.lstat(path.join(prefix, 'current'))).uid, release, runtime.uid);
    };
    await checkCurrent();
    await ownedDirectory(path.join(prefix, 'releases'), runtime.uid);
    await ownedDirectory(release, runtime.uid);
    const installed = await ownedFile(path.join(release, 'install.json'), runtime.uid);
    const receipt = policy.parseOwnedJson(installed.text);
    policy.installation(receipt, prefix, release);
    const configFile = await ownedFile(receipt.configPath, runtime.uid);
    const config = policy.parseOwnedJson(configFile.text);
    policy.config(config, receipt);
    const requests = policy.serviceRequests(receipt, requested);
    const service = runtime.serviceDefinition(receipt, requests.requested, runtime);
    const recorded = runtime.serviceDefinition(receipt, requests.recorded, runtime);
    policy.service(service, recorded);
    await ownedDirectory(path.dirname(service.file), runtime.uid);
    const retirementRoot = path.join(prefix, 'retirements');
    await ownedDirectory(retirementRoot, runtime.uid, true);
    const directory = path.join(retirementRoot, digest(requestId));
    receiptPath = path.join(directory, 'receipt.json');
    const attempt = policy.attemptPlan(await exists(directory));
    if (attempt.kind === 'replay') {
      await ownedDirectory(directory, runtime.uid);
      let priorObservation;
      try { priorObservation = { text: (await ownedFile(receiptPath, runtime.uid)).text }; }
      catch (error) { priorObservation = { error }; }
      const prior = policy.priorReceipt(priorObservation);
      policy.replayIdentity(prior, { directory, prefix, release, requestId, service });
      policy.definitionAbsent(await exists(service.file), true);
      policy.beforeImage((await ownedFile(path.join(directory, 'install.before.json'), runtime.uid)).text, installed.text);
      policy.beforeImage((await ownedFile(path.join(directory, 'config.before.json'), runtime.uid)).text, configFile.text);
      const state = await inspectService(service, runtime);
      policy.replayState(state);
      return policy.compact(prior, receiptPath, true);
    }
    const definition = await ownedFile(service.file, runtime.uid);
    policy.definition(definition.text, service.text);
    const before = await inspectService(service, runtime);
    await ownedDirectory(directory, runtime.uid, true);
    for (const [name, text] of [['service.before', definition.text], ['install.before.json', installed.text], ['config.before.json', configFile.text]])
      await durableWrite(path.join(directory, name), text, true);
    const now = new Date().toISOString(), currentLink = await fs.readlink(path.join(prefix, 'current'));
    journal = policy.prepared({ requestId, prefix, release, directory, service, before, uid: runtime.uid, currentLink, now,
      modes: { service: definition.mode, install: installed.mode, config: configFile.mode } });
    await save();
    const stable = async (withDefinition = true) => {
      await checkCurrent();
      for (const snapshot of policy.snapshots(installed, configFile, definition, withDefinition))
        policy.unchanged(await ownedFile(snapshot.file, runtime.uid), snapshot);
    };
    await stable();
    journal = policy.phase(journal, 'stopping'); await save();
    const stop = policy.stopPlan(service, before);
    if (stop.kind !== 'none') {
      effectStarted = true;
      if (stop.kind === 'launchd') {
        try { await stopLaunchdService(stop.target, { invoke: runtime.invoke }); }
        catch (error) { throw policy.stopFailure(error); }
      }
      else command(runtime, stop.program, stop.args);
    }
    let state = await inspectService(service, runtime);
    policy.stopped(service, state);
    await stable();
    journal = policy.phase(journal, 'disabling'); await save(); effectStarted = true;
    const disable = policy.disableCommand(service);
    command(runtime, disable.program, disable.args);
    state = await inspectService(service, runtime);
    policy.disabled(state);
    await stable();
    journal = policy.phase(journal, 'removing-definition'); await save();
    await fs.unlink(service.file); await syncDirectory(path.dirname(service.file));
    for (const reload of policy.reloadCommands(service)) command(runtime, reload.program, reload.args);
    state = await inspectService(service, runtime);
    await stable(false);
    policy.finalState(state);
    policy.definitionAbsent(await exists(service.file), false);
    journal = policy.completed(journal, new Date().toISOString());
    await save();
    return policy.compact(journal, receiptPath);
  } catch (error) {
    const failure = policy.failure(journal, { effectStarted, errorCode: error.code, receiptPath });
    journal = failure.journal;
    if (journal) {
      try { await save(); } catch (writeError) { Object.assign(error, policy.receiptWriteError(writeError)); }
    }
    Object.assign(error, failure.errorMetadata);
    throw error;
  } finally {
    const owner = await ownedFile(path.join(lock, 'owner.json'), runtime.uid).then(value => policy.parseOwnedJson(value.text)).catch(() => null);
    if (policy.ownsLock(owner, lockToken)) await fs.rm(lock, { recursive: true, force: true });
  }
}
