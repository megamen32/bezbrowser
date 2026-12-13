#!/usr/bin/env node
// Opt-in one-shot updater. A user timer invokes this file through PREFIX/current.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { unpackZip } from '../src/extension-sources.mjs';
import { absolutePath, digest, extensionId, parseArgs, privateDirectory, publicFiles, sourceDigest } from './lib/install-utils.mjs';
import { scheduleUpdater } from './lib/update-schedule.mjs';
import { withConfirmationLock } from './lib/confirmation-lock.mjs';
import { serviceDefinition } from './service.mjs';
import ownManifest from '../extension/manifest.json' with { type: 'json' };
import { validateRelease, fetchPublicAsset, centralClient, updateErrorCode } from './lib/update-policy.mjs';
import * as decisions from './lib/update-decisions.mjs';
export { validatePolicy } from './lib/update-decisions.mjs';

const execute = promisify(execFile);
const ownExtensionId = extensionId(ownManifest);

async function privateJson(filename) {
  const stat = await fs.lstat(filename);
  decisions.validatePrivateJsonFile({ isFile: stat.isFile(), isSymbolicLink: stat.isSymbolicLink(),
    uid: stat.uid, mode: stat.mode, size: stat.size }, process.getuid());
  return JSON.parse(await fs.readFile(filename, 'utf8'));
}
async function saveJson(filename, value) {
  const temporary = filename + '.' + randomUUID();
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  await fs.rename(temporary, filename);
  const directory = await fs.open(path.dirname(filename), 'r');
  try { await directory.sync(); } catch (error) { if (!decisions.ignoreDirectorySyncError(error)) throw error; }
  finally { await directory.close(); }
}
export async function extractRelease(bytes, manifest, directory) {
  const sha256 = digest(bytes);
  decisions.validateArchiveBytes(bytes.length, sha256, manifest);
  const entries = unpackZip(bytes, { includeMode: true });
  decisions.validateArchiveBytes(bytes.length, sha256, manifest, entries.length);
  await privateDirectory(directory);
  for (const entry of entries) {
    const plan = decisions.archiveEntryPlan(entry, manifest.version, directory);
    if (plan.action === 'skip') continue;
    if (plan.action === 'mkdir') await fs.mkdir(plan.destination, { recursive: true, mode: 0o700 });
    else {
      await fs.mkdir(path.dirname(plan.destination), { recursive: true, mode: 0o700 });
      await fs.writeFile(plan.destination, entry.data, { flag: 'wx', mode: plan.mode });
    }
  }
  const files = await publicFiles(directory);
  decisions.validateSourceDigest(await sourceDigest(directory, files), manifest.sourceDigest);
  const pkg = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
  const extension = JSON.parse(await fs.readFile(path.join(directory, 'extension/manifest.json'), 'utf8'));
  decisions.validateExtractedMetadata(pkg, extension, manifest, ownExtensionId);
  return directory;
}

export async function assertCentralBinding(installed, config, policy) {
  const bootstrap = await privateJson(decisions.centralBootstrapPath(installed, config, policy));
  decisions.validateCentralBootstrap(bootstrap, installed, config);
}
export async function assertClientRetired(receipt, policy, probe = (program, argv) => spawnSync(program, argv, { encoding: 'utf8' })) {
  const plan = decisions.clientRetirementPlan(receipt, policy);
  if (plan.action === 'skip') return;
  const service = serviceDefinition(receipt, 'auto');
  if (plan.retirementReceipt) {
    const file = absolutePath(plan.retirementReceipt);
    decisions.validateRetirementPath(receipt.prefix, file);
    decisions.validateRetirementReceipt(await privateJson(file), receipt, service);
  }
  let definitionError;
  try { await fs.lstat(service.file); } catch (error) { definitionError = error; }
  decisions.validateAbsentServiceDefinition(definitionError);
  const results = decisions.retirementProbeCommands(service).map(([program, argv]) => probe(program, argv));
  decisions.validateRetirementProbes(service, results);
}
function nativeBindings(list, policy) {
  return decisions.nativeBindings(list, policy, { hostname: os.hostname(), uid: process.getuid() });
}
async function installation(prefix) {
  const link = path.join(prefix, 'current'), stat = await fs.lstat(link);
  decisions.validateInstallationLink({ isSymbolicLink: stat.isSymbolicLink(), uid: stat.uid }, process.getuid());
  const current = await fs.realpath(link);
  decisions.validateInstallationTarget(prefix, current);
  const receipt = await privateJson(path.join(current, 'install.json'));
  decisions.validateInstallationReceipt(prefix, current, receipt);
  return { current, receipt };
}
async function runJson(program, args) {
  const { stdout } = await execute(program, args, { timeout: 240000, maxBuffer: 8 * 1024 * 1024 });
  return JSON.parse(stdout);
}
async function processIdentity(pid = process.pid) {
  try {
    const { stdout } = await execute('ps', ['-ww', '-p', String(pid), '-o', 'uid=', '-o', 'lstart=', '-o', 'command='],
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 5000, maxBuffer: 128 * 1024 });
    return decisions.processIdentityResult(pid, stdout);
  } catch (error) { return decisions.processIdentityResult(pid, undefined, error); }
}
async function ownerAlive(owner) {
  const plan = decisions.ownerIdentityPlan(owner);
  return plan.action === 'observe' ? decisions.ownerIdentityMatches(owner, await processIdentity(plan.pid)) : false;
}

export async function checkForUpdate(prefixInput, { fetchImpl = fetch, run = runJson, verifyRetirement = assertClientRetired } = {}) {
  const prefix = absolutePath(prefixInput), installed = await installation(prefix);
  const config = await privateJson(installed.receipt.configPath), policy = decisions.validatePolicy(config.autoUpdate);
  const authPlan = decisions.authConfigurationPlan(policy, config);
  const auth = authPlan.action === 'read' ? await privateJson(absolutePath(authPlan.path)) : authPlan.config;
  if (policy.role !== 'local') decisions.validateCentralOrigin(auth);
  await assertCentralBinding(installed, config, policy);
  await verifyRetirement(installed.receipt, policy);
  const tool = centralClient(auth, 'auto-update-' + digest(prefix).slice(0, 12), fetchImpl);
  const directory = path.join(prefix, 'updates'); await privateDirectory(directory);
  try { return await withConfirmationLock(path.join(directory, 'updater.sqlite'), await processIdentity(), ownerAlive, async () => {
    let journal;
    const journalPath = path.join(directory, 'active.json');
    const save = () => saveJson(journalPath, journal);
    try {
      try { journal = await privateJson(journalPath); } catch (error) { if (!decisions.ignoreMissingFile(error)) throw error; }
      if (decisions.journalAction(journal) === 'select-release') {
        const raw = await fetchPublicAsset(policy.channel, 65536, fetchImpl, true);
        const manifest = validateRelease(JSON.parse(raw.toString('utf8')), policy.channel);
        const selected = decisions.selectRelease(installed, journal, manifest, policy);
        if (selected.action === 'return') return selected.result;
        if (selected.probeCentralRuntime) {
          const runtime = decisions.centralRuntimePlan(await tool('browser_status'), policy, manifest.version, 'prepare');
          if (runtime.action === 'return') return runtime.result;
        }
        const bindings = nativeBindings(await tool('browser_profiles'), policy);
        journal = decisions.createUpdateJournal(prefix, installed, manifest, policy, bindings);
        await save();
      }
      decisions.validateJournalPolicy(journal, policy);
      const manifest = validateRelease(journal.manifest, policy.channel);
      const bindings = nativeBindings(await tool('browser_profiles'), policy);
      decisions.validateJournalBindings(journal, bindings);
      if (decisions.stagingAction(journal) === 'stage') {
        const availability = decisions.browserAvailabilityPlan(await tool('browser_status'), policy, bindings);
        if (availability.action === 'return') return availability.result;
        const bytes = await fetchPublicAsset(manifest.artifact.url, manifest.artifact.bytes, fetchImpl);
        const source = path.join(directory, 'source-' + randomUUID());
        await extractRelease(bytes, manifest, source);
        journal = decisions.advanceUpdateJournal(journal, { type: 'source', source }); await save();
        const staged = await run(...decisions.installationCommand(installed, policy, prefix, source));
        decisions.validateStageResult(staged, manifest, prefix);
        journal = decisions.advanceUpdateJournal(journal, { type: 'staged', release: staged.release }); await save();
      }
      decisions.validateStagePath(prefix, journal.release);
      const stagedReceipt = await privateJson(path.join(journal.release, 'install.json'));
      decisions.validateStageReceipt(stagedReceipt, installed, journal, prefix, manifest, ownExtensionId);
      decisions.validateStageDigest(await sourceDigest(journal.release, await publicFiles(journal.release)), manifest);
      let observed = await installation(prefix);
      const activation = decisions.activationPlan(observed, journal, manifest);
      if (activation.action === 'return') return activation.result;
      if (activation.action === 'activate') {
        const availability = decisions.browserAvailabilityPlan(await tool('browser_status'), policy, bindings);
        if (availability.action === 'return') return availability.result;
        // Persist the attempt before dispatch; only concrete current readback
        // can settle a lost activation response on a later check.
        journal = decisions.advanceUpdateJournal(journal, { type: 'activating' }); await save();
        const activated = await run(...decisions.activationCommand(installed, policy, prefix, journal));
        decisions.validateActivationResponse(activated);
        observed = await installation(prefix);
        decisions.validateActivationReadback(observed, journal, manifest);
      }
      const runtime = decisions.centralRuntimePlan(await tool('browser_status'), policy, manifest.version, 'active');
      if (runtime.action === 'return') return runtime.result;
      journal = decisions.advanceUpdateJournal(journal, { type: 'verifying' }); await save();
      let recovery = { journal, uncertain: false };
      for (const request of decisions.profileRecoveryRequests(journal)) {
        const status = await tool('browser_extensions', request.args);
        recovery = decisions.recoverJournalProfile(recovery, request.index, status, manifest.version, bindings, observed.receipt.extensionId);
        journal = recovery.journal;
        await save();
      }
      const recovered = decisions.recoveryCompletionPlan(recovery, manifest.version);
      if (recovered.action === 'return') return recovered.result;
      const submission = decisions.fleetSubmissionPlan(journal, policy, observed.receipt.extensionId);
      if (submission.action === 'submit') {
        // Preserve the full host scope and the original durable fleet key.
        journal = decisions.advanceUpdateJournal(journal, { type: 'submitting' }); await save();
        const fleet = await tool('browser_extensions', submission.args);
        journal = decisions.applyFleetResult(journal, fleet, manifest.version, bindings, observed.receipt.extensionId);
        await save();
        const completion = decisions.profileCompletionPlan(journal, manifest.version);
        if (completion.action === 'return') return completion.result;
      }
      journal = decisions.advanceUpdateJournal(journal, { type: 'completed', completedAt: new Date().toISOString() }); await save();
      return decisions.completedUpdateResult(journal, manifest);
    } catch (error) {
      const failure = decisions.updateErrorPlan(journal, error);
      journal = failure.journal;
      if (journal) await save().catch(() => {});
      throw failure.error;
    }
  }); } catch (error) {
    const failure = decisions.updateFailurePlan(error);
    if (failure.action === 'return') return failure.result;
    throw failure.error;
  }
}

async function main() {
  const [action = 'check', ...argv] = process.argv.slice(2);
  const args = parseArgs(argv, ['--prefix'], ['--help']);
  const plan = decisions.updaterCliPlan(action, args);
  if (plan.action === 'help') { console.log(plan.text); return; }
  if (plan.action === 'check') console.log(JSON.stringify(await checkForUpdate(plan.prefix)));
  else {
    const prefix = absolutePath(plan.prefix), installed = await installation(prefix), { receipt } = installed;
    const config = await privateJson(receipt.configPath), policy = decisions.validatePolicy(config.autoUpdate);
    await assertCentralBinding(installed, config, policy);
    await assertClientRetired(receipt, policy);
    console.log(JSON.stringify(await scheduleUpdater({ prefix, nodePath: receipt.nodePath, intervalSeconds: policy.intervalSeconds })));
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(updateErrorCode(error)); process.exitCode = 1; });
