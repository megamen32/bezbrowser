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
import { absolutePath, digest, extensionId, isInside, MANAGED_MARKER, parseArgs, privateDirectory, publicFiles, sourceDigest, PUBLIC_PATHS } from './lib/install-utils.mjs';
import { scheduleUpdater } from './lib/update-schedule.mjs';
import { withConfirmationLock } from './lib/confirmation-lock.mjs';
import { serviceDefinition } from './service.mjs';
import ownManifest from '../extension/manifest.json' with { type: 'json' };

const execute = promisify(execFile);
const ownExtensionId = extensionId(ownManifest);
import { DEFAULT_CHANNEL, compareVersions, githubAsset, validateRelease, fetchPublicAsset, centralClient } from './lib/update-policy.mjs';
const fail = code => { throw Object.assign(new Error(code), { code }); };
const assert = (condition, code) => { if (!condition) fail(code); };
const errorCode = error => /^[A-Z0-9_]{1,100}$/.test(error?.code ?? '') ? error.code : 'UPDATE_FAILED';

async function privateJson(filename) {
  const stat = await fs.lstat(filename);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid() && !(stat.mode & 0o077) && stat.size <= 1024 * 1024,
    'UPDATE_CONFIG_NOT_PRIVATE');
  return JSON.parse(await fs.readFile(filename, 'utf8'));
}
async function saveJson(filename, value) {
  const temporary = filename + '.' + randomUUID();
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  await fs.rename(temporary, filename);
  const directory = await fs.open(path.dirname(filename), 'r');
  try { await directory.sync(); } catch (error) { if (!['EINVAL', 'ENOTSUP'].includes(error.code)) throw error; }
  finally { await directory.close(); }
}
export async function extractRelease(bytes, manifest, directory) {
  assert(bytes.length === manifest.artifact.bytes && digest(bytes) === manifest.artifact.sha256, 'UPDATE_CHECKSUM_MISMATCH');
  const root = `bezbrowser-${manifest.version}/`;
  const entries = unpackZip(bytes, { includeMode: true });
  assert(entries.length > 0, 'EMPTY_UPDATE_ARCHIVE');
  await privateDirectory(directory);
  for (const entry of entries) {
    assert(entry.name.startsWith(root), 'UPDATE_ARCHIVE_ROOT_MISMATCH');
    const relative = entry.name.slice(root.length);
    if (!relative && entry.directory) continue;
    assert(relative && !relative.split('/').some(part => ['.git', 'node_modules', 'bootstrap.json'].includes(part)), 'UPDATE_ARCHIVE_PRIVATE_FILE');
    assert(PUBLIC_PATHS.includes(relative.split('/')[0]), 'UPDATE_ARCHIVE_UNEXPECTED_FILE');
    const destination = path.join(directory, relative);
    assert(isInside(directory, destination), 'UPDATE_ARCHIVE_PATH');
    if (entry.directory) await fs.mkdir(destination, { recursive: true, mode: 0o700 });
    else {
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await fs.writeFile(destination, entry.data, { flag: 'wx', mode: entry.executable ? 0o700 : 0o600 });
    }
  }
  const files = await publicFiles(directory);
  assert(await sourceDigest(directory, files) === manifest.sourceDigest, 'UPDATE_SOURCE_DIGEST_MISMATCH');
  const pkg = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
  const extension = JSON.parse(await fs.readFile(path.join(directory, 'extension/manifest.json'), 'utf8'));
  assert(pkg.version === manifest.version && extension.version === manifest.version, 'UPDATE_VERSION_BINDING_MISMATCH');
  assert(extensionId(extension) === ownExtensionId, 'UPDATE_EXTENSION_ID_CHANGED');
  return directory;
}


export function validatePolicy(value) {
  assert(value?.enabled === true && ['central', 'client'].includes(value.role), 'AUTO_UPDATE_NOT_ENABLED');
  githubAsset(value.channel || DEFAULT_CHANNEL, true);
  assert(Array.isArray(value.profileIds) && value.profileIds.length <= 1000 && value.profileIds.every(id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)) && new Set(value.profileIds).size === value.profileIds.length, 'UPDATE_PROFILE_IDS_REQUIRED');
  assert(value.role === 'central' || value.profileIds.length > 0, 'UPDATE_PROFILE_IDS_REQUIRED');
  const intervalSeconds = value.intervalSeconds ?? 900;
  assert(Number.isSafeInteger(intervalSeconds) && intervalSeconds >= 60 && intervalSeconds <= 86400, 'INVALID_UPDATE_INTERVAL');
  return { ...value, channel: value.channel || DEFAULT_CHANNEL, intervalSeconds };
}
export async function assertCentralBinding(installed, config, policy) {
  const origin = 'https://bezbrowser.bezrabotnyi.com';
  assert(config.publicUrl === origin && installed.receipt.serverUrl === 'wss://bezbrowser.bezrabotnyi.com/bridge', 'CENTRAL_BOOTSTRAP_MIGRATION_REQUIRED');
  assert(/^[a-f0-9]{64}$/i.test(config.deviceKey ?? ''), 'CENTRAL_BOOTSTRAP_MIGRATION_REQUIRED');
  if (policy.role === 'client') assert(config.serverUrl === origin + '/mcp' && installed.receipt.service === 'none', 'LOCAL_DAEMON_RETIREMENT_REQUIRED');
  const bootstrap = await privateJson(path.join(installed.current, 'extension/bootstrap.json'));
  assert(bootstrap.serverUrl === installed.receipt.serverUrl && bootstrap.deviceKey === config.deviceKey, 'CENTRAL_BOOTSTRAP_MIGRATION_REQUIRED');
}
export async function assertClientRetired(receipt, policy, probe = (program, argv) => spawnSync(program, argv, { encoding: 'utf8' })) {
  if (policy.role !== 'client') return;
  assert(receipt.service === 'none', 'LOCAL_DAEMON_RETIREMENT_REQUIRED');
  const service = serviceDefinition(receipt, 'auto');
  if (policy.retirementReceipt) {
    const file = absolutePath(policy.retirementReceipt);
    assert(isInside(path.join(receipt.prefix, 'retirements'), file), 'INVALID_RETIREMENT_RECEIPT');
    const retired = await privateJson(file);
    assert(retired.format === 'bezbrowser.service-retirement.v1' && retired.prefix === receipt.prefix &&
      retired.status === 'completed' && retired.service?.label === service.label && retired.proof?.stopped === true &&
      retired.proof.disabled === true && retired.proof.definitionAbsent === true, 'LOCAL_DAEMON_RETIREMENT_REQUIRED');
  }
  try { await fs.lstat(service.file); fail('LOCAL_DAEMON_RETIREMENT_REQUIRED'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (service.type === 'launchd') {
    const result = probe('launchctl', ['print', service.target]);
    assert(!result.error && result.status !== 0 && /Could not find service|not found|No such process/i.test(result.stderr || ''), 'LOCAL_DAEMON_RETIREMENT_UNCONFIRMED');
  } else {
    const active = probe('systemctl', ['--user', 'is-active', service.label]);
    const enabled = probe('systemctl', ['--user', 'is-enabled', service.label]);
    assert(!active.error && [3, 4].includes(active.status) && /^(inactive|unknown)\s*$/.test(active.stdout || '') &&
      !enabled.error && enabled.status !== 0 && /^(disabled|not-found|masked)\s*$/.test(enabled.stdout || ''), 'LOCAL_DAEMON_RETIREMENT_UNCONFIRMED');
  }
}
function nativeBindings(list, policy) {
  const selected = policy.profileIds.map(id => list.profiles?.find(profile => profile.profileId === id));
  assert(selected.every(profile => profile && profile.host === os.hostname() && profile.uid === process.getuid() &&
    profile.browserId && profile.nativeExecutorConfigured === true), 'UPDATE_PROFILE_HOST_MISMATCH');
  return selected.map(profile => ({ profileId: profile.profileId, nativeId: profile.nativeId ?? profile.profileId,
    browserId: profile.browserId, host: profile.host, uid: profile.uid, userDataDir: profile.userDataDir, directory: profile.directory }))
    .sort((a, b) => a.profileId.localeCompare(b.profileId));
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function runtimeServerReady(state, policy, version) {
  try { return state?.runtimeVerification === 1 && (policy.role === 'central'
    ? compareVersions(state.runtimeCodeVersion, version) === 0 : compareVersions(state.runtimeCodeVersion, version) >= 0); }
  catch { return false; }
}
function busy(state, policy, bindings) {
  const ids = new Set(bindings.map(profile => profile.browserId));
  return policy.role === 'central' ? state.pendingCommands > 0 || state.profileGates?.length > 0 || state.leases?.length > 0
    : state.profileGates?.some(gate => gate.browserIds?.some(id => ids.has(id))) || state.leases?.some(lease => ids.has(lease.browserId));
}
async function installation(prefix) {
  const link = path.join(prefix, 'current'), stat = await fs.lstat(link);
  assert(stat.isSymbolicLink() && stat.uid === process.getuid(), 'UPDATE_INSTALLATION_NOT_MANAGED');
  const current = await fs.realpath(link);
  assert(isInside(path.join(prefix, 'releases'), current), 'UPDATE_INSTALLATION_NOT_MANAGED');
  const receipt = await privateJson(path.join(current, 'install.json'));
  assert(receipt.managedBy === MANAGED_MARKER && receipt.prefix === prefix && receipt.release === current, 'UPDATE_INSTALLATION_NOT_MANAGED');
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
    return stdout.trim() ? { pid, fingerprint: digest(stdout) } : null;
  } catch (error) { if (error.code === 1) return null; throw error; }
}
async function ownerAlive(owner) {
  return Number.isSafeInteger(owner?.pid) && (await processIdentity(owner.pid))?.fingerprint === owner.fingerprint;
}
function runtimeComplete(result, version, binding, extensionId) {
  const proof = result?.verification;
  return proof?.live === 'verified' && proof.runtimeCodeVersion === version && proof.browserId === binding.browserId &&
    proof.extension?.id === extensionId && proof.chatInbox?.schemaVersion === 1 && /^[\w.-]{1,128}$/.test(proof.chatInbox.queueId ?? '') &&
    Number.isSafeInteger(proof.chatInbox.revision) && proof.chatInbox.revision >= 0 &&
    Number.isSafeInteger(proof.chatInbox.pending) && proof.chatInbox.pending >= 0 && typeof proof.bootId === 'string' &&
    proof.bootId.length > 0 && typeof proof.epoch === 'string' && proof.epoch.length > 0;
}
function compactProof(proof) {
  return { live: proof.live, runtimeCodeVersion: proof.runtimeCodeVersion, browserId: proof.browserId,
    bootId: proof.bootId, epoch: proof.epoch, chatInbox: { schemaVersion: proof.chatInbox.schemaVersion,
      queueId: proof.chatInbox.queueId, revision: proof.chatInbox.revision, pending: proof.chatInbox.pending } };
}

export async function checkForUpdate(prefixInput, { fetchImpl = fetch, run = runJson, verifyRetirement = assertClientRetired } = {}) {
  const prefix = absolutePath(prefixInput), installed = await installation(prefix);
  const config = await privateJson(installed.receipt.configPath), policy = validatePolicy(config.autoUpdate);
  const auth = policy.authConfigPath ? await privateJson(absolutePath(policy.authConfigPath)) : config;
  assert(new URL(auth.publicUrl).origin === 'https://bezbrowser.bezrabotnyi.com', 'CENTRAL_ORIGIN_MISMATCH');
  await assertCentralBinding(installed, config, policy);
  await verifyRetirement(installed.receipt, policy);
  const tool = centralClient(auth, 'auto-update-' + digest(prefix).slice(0, 12), fetchImpl);
  const directory = path.join(prefix, 'updates'); await privateDirectory(directory);
  try { return await withConfirmationLock(path.join(directory, 'updater.sqlite'), await processIdentity(), ownerAlive, async () => {
    let journal;
    const journalPath = path.join(directory, 'active.json');
    const save = () => saveJson(journalPath, journal);
    try {
      try { journal = await privateJson(journalPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!journal || journal.status === 'completed') {
        const raw = await fetchPublicAsset(policy.channel, 65536, fetchImpl, true);
        const manifest = validateRelease(JSON.parse(raw.toString('utf8')), policy.channel);
        const order = compareVersions(installed.receipt.version, manifest.version);
        if (order > 0) return { status: 'newer-installed', version: installed.receipt.version };
        if (order === 0) {
          assert(installed.receipt.sourceSha256 === manifest.sourceDigest, 'UPDATE_VERSION_REUSED');
          if (journal?.status === 'completed' && journal.manifest.sourceDigest === manifest.sourceDigest)
            return { status: 'current', version: manifest.version };
        }
        if (policy.role === 'client' && !runtimeServerReady(await tool('browser_status'), policy, manifest.version))
          return { status: 'deferred', reason: 'central-runtime-upgrade-required', version: manifest.version };
        const bindings = nativeBindings(await tool('browser_profiles'), policy);
        const requestId = 'auto-' + digest(prefix + '\0' + manifest.sourceDigest + '\0' + JSON.stringify(bindings)).slice(0, 40);
        journal = { schemaVersion: 1, manifest, expectedCurrent: installed.current, role: policy.role, bindings,
          status: 'preparing', requestId, profiles: bindings.map(binding => ({ profileId: binding.profileId,
            requestId: requestId + ':' + binding.profileId, status: 'pending' })) };
        await save();
      }
      assert(journal.schemaVersion === 1 && journal.role === policy.role, 'UPDATE_JOURNAL_POLICY_CHANGED');
      const manifest = validateRelease(journal.manifest, policy.channel);
      const bindings = nativeBindings(await tool('browser_profiles'), policy);
      assert(same(journal.bindings, bindings), 'UPDATE_PROFILE_BINDING_CHANGED');
      if (!journal.release) {
        if (busy(await tool('browser_status'), policy, bindings)) return { status: 'deferred', reason: 'browser-busy' };
        const bytes = await fetchPublicAsset(manifest.artifact.url, manifest.artifact.bytes, fetchImpl);
        const source = path.join(directory, 'source-' + randomUUID());
        await extractRelease(bytes, manifest, source);
        journal.source = source; journal.status = 'staging'; await save();
        const staged = await run(installed.receipt.nodePath, [path.join(source, 'scripts/install.mjs'),
          '--prefix', prefix, '--config-dir', path.dirname(installed.receipt.configPath),
          '--server-url', installed.receipt.serverUrl, '--browser-label', installed.receipt.browserLabel,
          '--service', policy.role === 'client' ? 'none' : installed.receipt.service || 'auto']);
        assert(staged.sourceSha256 === manifest.sourceDigest && staged.staged === true &&
          isInside(path.join(prefix, 'releases'), staged.release), 'UPDATE_STAGE_MISMATCH');
        journal.release = staged.release; journal.status = 'staged'; await save();
      }
      assert(isInside(path.join(prefix, 'releases'), journal.release), 'UPDATE_STAGE_MISMATCH');
      const stagedReceipt = await privateJson(path.join(journal.release, 'install.json'));
      assert(stagedReceipt.managedBy === MANAGED_MARKER && stagedReceipt.prefix === prefix && stagedReceipt.release === journal.release &&
        stagedReceipt.version === manifest.version && stagedReceipt.sourceSha256 === manifest.sourceDigest &&
        stagedReceipt.extensionId === ownExtensionId && installed.receipt.extensionId === ownExtensionId &&
        await sourceDigest(journal.release, await publicFiles(journal.release)) === manifest.sourceDigest, 'UPDATE_STAGE_MISMATCH');
      let observed = await installation(prefix);
      if (observed.current !== journal.release) {
        assert(observed.current === journal.expectedCurrent, 'UPDATE_CURRENT_CHANGED');
        // A killed service activation may have stopped a daemon before switching
        // current. Only its concrete readback can settle that attempt.
        if (journal.status === 'activating') return { status: 'pending', reason: 'activation-outcome-unknown', version: manifest.version };
        if (busy(await tool('browser_status'), policy, bindings)) return { status: 'deferred', reason: 'browser-busy' };
        journal.status = 'activating'; await save();
        const activated = await run(installed.receipt.nodePath, [path.join(journal.release, 'scripts/service.mjs'), 'activate',
          '--prefix', prefix, '--release', journal.release, '--expected-current', journal.expectedCurrent,
          '--service', policy.role === 'client' ? 'none' : installed.receipt.service || 'auto']);
        assert(activated.activated === true, 'UPDATE_ACTIVATION_UNCONFIRMED');
        observed = await installation(prefix);
        assert(observed.current === journal.release && observed.receipt.sourceSha256 === manifest.sourceDigest, 'UPDATE_ACTIVATION_UNCONFIRMED');
      }
      if (!runtimeServerReady(await tool('browser_status'), policy, manifest.version))
        return { status: 'pending', reason: 'central-runtime-not-verified', version: manifest.version };
      journal.status = 'verifying-extensions'; await save();
      let uncertain = false;
      for (const entry of journal.profiles) {
        if (entry.status === 'completed' || entry.status === 'pending') continue;
        const status = await tool('browser_extensions', { action: 'status', profileId: entry.profileId,
          requestId: entry.requestId, verificationTimeoutMs: 10000 });
        const binding = bindings.find(value => value.profileId === entry.profileId);
        if (status.status === 'completed' && runtimeComplete(status.result, manifest.version, binding, observed.receipt.extensionId)) {
          entry.status = 'completed'; entry.proof = compactProof(status.result.verification);
        } else if (status.error?.code === 'REQUEST_NOT_FOUND' || status.status === 'awaiting_reload') {
          // Re-entering the same durable key may start its known un-dispatched
          // continuation. It cannot repeat a recorded reload dispatch.
          entry.status = 'pending';
        } else if (status.status === 'failed') {
          entry.status = 'blocked'; entry.reason = errorCode(status.error); uncertain = true;
        } else { entry.status = 'unknown'; uncertain = true; }
        await save();
      }
      if (uncertain) return { status: 'pending', version: manifest.version,
        profiles: journal.profiles.filter(entry => entry.status !== 'completed').map(entry => ({ profileId: entry.profileId, status: entry.status })) };
      if (journal.profiles.some(entry => entry.status !== 'completed')) {
        // All of this host's configured profiles travel in one fleet call. The
        // native worker can then prove scope for shared extension directories.
        for (const entry of journal.profiles) if (entry.status !== 'completed') entry.status = 'submitting';
        await save();
        const fleet = await tool('browser_extensions', { action: 'fleet_update', extensionId: observed.receipt.extensionId,
          profileIds: policy.profileIds, source: path.join(journal.release, 'extension'), updateMode: 'files',
          autoConnect: false, requestId: journal.requestId, verificationTimeoutMs: 30000 });
        for (const entry of journal.profiles) {
          const item = fleet.profiles?.find(value => value.profileId === entry.profileId);
          const binding = bindings.find(value => value.profileId === entry.profileId);
          entry.requestId = item?.requestId ?? item?.result?.requestId ?? entry.requestId;
          if (item?.status === 'completed' && runtimeComplete(item.result, manifest.version, binding, observed.receipt.extensionId)) {
            entry.status = 'completed'; entry.proof = compactProof(item.result.verification);
          } else if (item?.status === 'pending' && item.attempts === 0 || item?.error?.details?.dispatched === false &&
              ['PROFILE_IN_USE', 'PROFILE_BUSY', 'NATIVE_BUSY'].includes(item.error.code)) {
            entry.status = 'pending'; entry.reason = item?.error?.code || 'OFFLINE_PROFILE_SKIPPED';
          } else {
            entry.status = item?.status === 'failed' ? 'blocked' : 'unknown';
            entry.reason = item?.error?.code || item?.result?.verification?.reason || 'EXTENSION_NOT_VERIFIED';
          }
        }
        await save();
        if (journal.profiles.some(entry => entry.status !== 'completed')) return { status: 'pending', version: manifest.version,
          profiles: journal.profiles.filter(entry => entry.status !== 'completed').map(entry => ({ profileId: entry.profileId, status: entry.status })) };
      }
      journal.status = 'completed'; journal.completedAt = new Date().toISOString(); await save();
      return { status: 'completed', version: manifest.version, sourceDigest: manifest.sourceDigest,
        profiles: journal.profiles.map(entry => entry.profileId) };
    } catch (error) {
      if (journal) { journal.lastError = errorCode(error); await save().catch(() => {}); }
      throw Object.assign(new Error(errorCode(error)), { code: errorCode(error) });
    }
  }); } catch (error) {
    if (error.code === 'PROFILE_OPERATION_IN_PROGRESS') return { status: 'busy' };
    throw error;
  }
}

async function main() {
  const [action = 'check', ...argv] = process.argv.slice(2);
  const args = parseArgs(argv, ['--prefix'], ['--help']);
  if (args.help) { console.log('Usage: node scripts/auto-update.mjs check|schedule --prefix PATH'); return; }
  assert(args.prefix, 'UPDATE_PREFIX_REQUIRED');
  if (action === 'check') console.log(JSON.stringify(await checkForUpdate(args.prefix)));
  else if (action === 'schedule') {
    const prefix = absolutePath(args.prefix), installed = await installation(prefix), { receipt } = installed;
    const config = await privateJson(receipt.configPath), policy = validatePolicy(config.autoUpdate);
    await assertCentralBinding(installed, config, policy);
    await assertClientRetired(receipt, policy);
    console.log(JSON.stringify(await scheduleUpdater({ prefix, nodePath: receipt.nodePath, intervalSeconds: policy.intervalSeconds })));
  } else fail('INVALID_UPDATE_ACTION');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(errorCode(error)); process.exitCode = 1; });
