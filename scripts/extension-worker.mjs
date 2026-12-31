#!/usr/bin/env node
// Optional one-shot executor. The extension and remote MCP do not depend on it.
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { browserCandidates, resolveProfile, restoreProfileOrder, gracefullyClose,
  launchProfiles, canRecoverAfterLaunchFailure } from './install-extension.mjs';
import { profileProcessState, inspectProfile, installTemplate, templateAppliesTo, usesDefaultDataDir } from './install-native-profile-template.mjs';
import { createNativeProfileTemplate, parseBrowserVersion } from './create-native-profile-template.mjs';
import { bridgeExtensionId, ownExtensionId } from '../src/own-extension.mjs';
import { adoptionProfile, assertOwnedAdoptionTree, inspectExistingAdoption } from './lib/extension-adoption.mjs';
import { registrationVerdict } from './lib/extension-linux-ui-policy.mjs';
import { restartRequested, uninstallPlan, existingInstallPlan, describesExtension, journalInspectionPlan, updatedExtensionRegistry, requireInitialAdoption, adoptedOwnerPlan, fileReloadPlan, developerModePlan, fileConfirmationPlan,
  confirmedFileJournal, mutationRequestIdentity, mutationCompletion, mutationInitiallyUncertain, mutationFinalError,
  adoptionReceiptFailure, nativeRequestPlan, restartGuardPlan, missingReceiptPlan } from './lib/extension-worker-policy.mjs';

const execute = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const idPattern = /^[a-p]{32}$/;
const mutationActions = new Set(['install', 'update', 'update_files', 'reload', 'connect', 'bootstrap', 'uninstall', 'adopt_existing']);
const actions = new Set(['probe', 'resolve', 'install', 'update', 'update_files', 'confirm_update_files', 'reload', 'connect', 'bootstrap', 'uninstall', 'status', 'adoption_probe', 'adopt_existing']);
const fail = (code, message, details) => Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
const assert = (condition, code, message) => { if (!condition) throw fail(code, message); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validString = value => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const stable = value => JSON.stringify(sort(value));
function sort(value) {
  if (Array.isArray(value)) return value.map(sort);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])]));
}
const unknownCodes = new Set(['OPERATION_OUTCOME_UNKNOWN', 'OPERATION_IN_PROGRESS', 'PROFILE_OPERATION_UNKNOWN']);
const staleRecoveryPhases = new Set(['preparing', 'preparing-source', 'creating-native-template']);
const errorResult = error => ({ code: String(error.code || 'NATIVE_WORKER_FAILED'), message: error.message,
  ...((error.details || unknownCodes.has(error.code)) ? { details: {
    ...(unknownCodes.has(error.code) ? { outcomeUnknown: true, actionMayHaveOccurred: error.code !== 'PROFILE_OPERATION_UNKNOWN' } : {}),
    ...error.details,
  } } : {}) });

async function readJson(filename, fallback) {
  try {
    const stat = await fs.lstat(filename);
    assert(stat.isFile() && stat.uid === os.userInfo().uid, 'FILE_OWNER_MISMATCH', 'Expected an ordinary file owned by the browser OS user: ' + filename);
    assert(stat.size <= 64 * 1024 * 1024, 'FILE_TOO_LARGE', 'Native state file is too large: ' + filename);
    return JSON.parse(await fs.readFile(filename, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT' && fallback !== undefined) return fallback; throw error; }
}

async function privateDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  assert(stat.isDirectory() && stat.uid === os.userInfo().uid, 'STATE_OWNER_MISMATCH', 'State directory must be a real directory owned by the executor user.');
  await fs.chmod(directory, 0o700);
}

async function syncDirectory(filename) {
  const directory = await fs.open(filename, 'r');
  try { await directory.sync(); } catch (error) { if (!['EINVAL', 'ENOTSUP'].includes(error.code)) throw error; }
  finally { await directory.close(); }
}

async function writeJson(filename, value) {
  const temporary = filename + '.stage-' + randomUUID();
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  try {
    await fs.rename(temporary, filename);
    await syncDirectory(path.dirname(filename));
  } finally { await fs.rm(temporary, { force: true }); }
}

async function processIdentity(pid = process.pid) {
  try {
    const { stdout } = await execute('ps', ['-ww', '-p', String(pid), '-o', 'uid=', '-o', 'lstart=', '-o', 'command='],
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 5000, maxBuffer: 128 * 1024 });
    if (!stdout.trim()) return null;
    return { pid, fingerprint: hash(stdout) };
  } catch (error) { if (error.code === 1) return null; throw error; }
}

async function processStillMatches(owner) {
  if (!Number.isSafeInteger(owner?.pid) || typeof owner.fingerprint !== 'string') return false;
  return (await processIdentity(owner.pid))?.fingerprint === owner.fingerprint;
}

function validateCommand(command, label) {
  assert(object(command) && path.isAbsolute(command.command || ''), 'INVALID_LIFECYCLE', label + '.command must be an absolute executable path.');
  assert(command.args === undefined || (Array.isArray(command.args) && command.args.every(value => typeof value === 'string' && !value.includes('\0'))), 'INVALID_LIFECYCLE', label + '.args must be an array of strings.');
}

export async function verifyProfileBinding(input, { requireIdentity = true, verifyExecutable = true } = {}) {
  assert(object(input), 'PROFILE_REQUIRED', 'A configured physical browser profile is required.');
  const hostname = os.hostname(), uid = os.userInfo().uid;
  if (requireIdentity) assert(typeof input.expectedHost === 'string' && Number.isSafeInteger(input.expectedUid),
    'PROFILE_IDENTITY_REQUIRED', 'Set expectedHost and expectedUid from a probe on the physical browser host.');
  if (input.expectedHost !== undefined) assert(input.expectedHost === hostname, 'HOST_MISMATCH', 'Executor hostname differs from the configured browser host.');
  if (input.expectedUid !== undefined) assert(input.expectedUid === uid, 'UID_MISMATCH', 'Executor OS user differs from the configured browser user.');
  assert(typeof input.id === 'string' && input.id.length > 0 && input.id.length <= 200, 'PROFILE_ID_REQUIRED', 'A configured profile id is required.');
  assert(path.isAbsolute(input.userDataDir || ''), 'USER_DATA_DIR_REQUIRED', 'An explicit absolute browser user-data directory is required.');
  assert(typeof input.directory === 'string' && input.directory.length > 0, 'PROFILE_DIRECTORY_REQUIRED', 'An explicit profile directory is required.');
  const userDataDir = await fs.realpath(input.userDataDir);
  const profilePath = await fs.realpath(resolveProfile(userDataDir, input.directory));
  assert(path.dirname(profilePath) === userDataDir, 'PROFILE_SYMLINK_OUTSIDE_ROOT', 'The physical profile must be a direct child of the configured user-data directory.');
  for (const directory of [userDataDir, profilePath]) {
    const stat = await fs.stat(directory);
    assert(stat.isDirectory() && stat.uid === uid, 'PROFILE_OWNER_MISMATCH', 'The physical browser profile must belong to the executor OS user.');
  }
  const family = input.browser ?? 'chrome';
  const choices = browserCandidates(family);
  const executablePath = input.executable || choices.executables.find(existsSync);
  assert(path.isAbsolute(executablePath || ''), 'BROWSER_NOT_FOUND', 'Configure an absolute executable for this installed browser.');
  let executable = await fs.realpath(executablePath);
  const requestedExecutable = executable;
  assert((await fs.stat(executable)).isFile(), 'BROWSER_NOT_FOUND', 'The configured browser executable is not a regular file.');
  await fs.access(executable, fs.constants.X_OK);
  const launchArgs = input.launchArgs ?? [];
  assert(Array.isArray(launchArgs) && launchArgs.every(value => typeof value === 'string' && !value.includes('\0')), 'INVALID_LAUNCH_ARGS', 'launchArgs must be an array of strings.');
  assert(!launchArgs.some(value => /^--(?:user-data-dir|profile-directory)(?:=|$)/.test(value)), 'CONFLICTING_LAUNCH_ARGUMENT', 'Profile selection belongs to the configured profile binding.');
  const env = input.env ?? {};
  assert(object(env) && Object.entries(env).every(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string' && !value.includes('\0')),
    'INVALID_ENV', 'Profile environment must contain string values with valid environment names.');
  const lifecycle = input.lifecycle ?? { mode: 'ordinary' };
  assert(object(lifecycle) && ['ordinary', 'supervised'].includes(lifecycle.mode), 'INVALID_LIFECYCLE', 'Lifecycle mode must be ordinary or supervised.');
  if (lifecycle.mode === 'supervised') { validateCommand(lifecycle.stop, 'stop'); validateCommand(lifecycle.start, 'start'); }
  let browserVersion;
  if (verifyExecutable) {
    const versionOutput = await execute(executable, ['--version'], { env: { ...process.env, ...env }, timeout: 15000, maxBuffer: 128 * 1024 });
    browserVersion = parseBrowserVersion(versionOutput.stdout || versionOutput.stderr);
  }
  if (verifyExecutable && process.platform === 'linux' && family === 'chrome' && /^google-chrome(?:-stable|-beta|-unstable)?$/.test(path.basename(executable))) {
    const sibling = path.join(path.dirname(executable), 'chrome');
    if (existsSync(sibling)) {
      const actual = await fs.realpath(sibling);
      assert((await fs.stat(actual)).isFile(), 'BROWSER_WRAPPER_MISMATCH', 'The Chrome launcher sibling is not a native executable.');
      await fs.access(actual, fs.constants.X_OK);
      const actualVersion = await execute(actual, ['--version'], { env: { ...process.env, ...env }, timeout: 15000, maxBuffer: 128 * 1024 });
      const text = actualVersion.stdout || actualVersion.stderr;
      assert(/Google Chrome/.test(text) && parseBrowserVersion(text) === browserVersion, 'BROWSER_WRAPPER_MISMATCH',
        'The Chrome launcher and its native sibling do not report the same browser version.');
      executable = actual;
    }
  }
  const identity = { id: input.id, ...(input.browserId ? { browserId: input.browserId } : {}),
    hostname, uid, browser: family, executable,
    ...(executable !== requestedExecutable ? { requestedExecutable, executableResolution: 'chrome-launcher-wrapper' } : {}),
    userDataDir, directory: path.basename(profilePath),
    path: profilePath, platform: process.platform, architecture: process.arch, browserVersion };
  return { identity, profilePath, userDataDir, executable, browser: { family, executable }, launchArgs, env, lifecycle,
    key: hash(stable({ hostname, uid, userDataDir, profilePath })), groupKey: hash(stable({ hostname, uid, userDataDir })) };
}

function installedType(location) {
  if (location === 4 || location === 8) return 'development';
  if (location === 5 || location === 10) return 'component';
  if (location === 7 || location === 9) return 'admin';
  if ([2, 3, 6].includes(location)) return 'sideload';
  return location === 1 ? 'normal' : 'unknown';
}

export async function readNativeExtensions(binding) {
  const entries = new Map();
  for (const name of ['Preferences', 'Secure Preferences']) {
    const document = await readJson(path.join(binding.profilePath, name), {});
    for (const [id, entry] of Object.entries(document.extensions?.settings ?? {})) {
      if (!idPattern.test(id) || !object(entry) || !describesExtension(entry)) continue;
      if (entries.has(id) && stable(entries.get(id).record) !== stable(entry)) throw fail('CONFLICTING_NATIVE_RECORDS', 'The extension has conflicting native records in both preference stores.', { extensionId: id });
      entries.set(id, { record: entry, store: name });
    }
  }
  const result = [];
  for (const [extensionId, { record, store }] of entries) {
    const extensionPath = typeof record.path === 'string'
      ? (path.isAbsolute(record.path) ? record.path : path.resolve(binding.profilePath,
        record.path.startsWith('Extensions' + path.sep) ? '' : 'Extensions', record.path)) : undefined;
    let manifest = record.manifest;
    if (extensionPath) {
      try { manifest = JSON.parse(await fs.readFile(path.join(extensionPath, 'manifest.json'), 'utf8')); }
      catch (error) { if (!(error instanceof SyntaxError) && !['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error; }
    }
    const disabled = Array.isArray(record.disable_reasons) ? record.disable_reasons.some(value => value !== 0) : Boolean(record.disable_reasons);
    const enabled = !disabled && (record.state === undefined || record.state === 1);
    result.push({ extensionId, name: manifest?.name, version: manifest?.version, enabled, path: extensionPath,
      // For a folder Chrome keeps no manifest, so version above is the folder's; only a service worker leaves the loaded one.
      loadedVersion: record.service_worker_registration_info?.version,
      installType: installedType(record.location), nativeLocation: record.location, creationFlags: record.creation_flags,
      fromWebStore: record.from_webstore === true || record.from_webstore === 1,
      persistent: Number.isInteger(record.creation_flags) && (record.creation_flags & 32768) === 0, preferenceStore: store });
  }
  return result;
}

function stateLocations(request, binding) {
  const stateDir = request.stateDir || path.join(os.homedir(), '.local/share/bezbrowser/extension-manager');
  assert(path.isAbsolute(stateDir), 'INVALID_STATE_DIRECTORY', 'stateDir must be absolute on the executor host.');
  const profileRoot = path.join(stateDir, 'profiles', binding.key);
  const operations = path.join(profileRoot, 'operations');
  const operation = request.requestId ? path.join(operations, hash(request.requestId)) : null;
  return { stateDir, profileRoot, operations, operation, journalPath: operation ? path.join(operation, 'receipt.json') : null,
    registryPath: path.join(profileRoot, 'extensions.json'), lockPath: path.join(stateDir, 'locks', binding.groupKey + '.json') };
}

async function inspectJournal(journal) {
  const plan = journalInspectionPlan(journal);
  if (plan.action === 'return') return plan.journal;
  const alive = await processStillMatches(journal.owner) || await processStillMatches(journal.commandOwner);
  return journalInspectionPlan(journal, alive).journal;
}

async function inspectOperationSlot(filename) {
  try { return await fs.lstat(filename); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function observeMissingReceipt(request, binding, locations) {
  const guiReserved = process.platform === 'darwin'
    ? await (await import('./extension-worker-macos-gui.mjs')).inspectGuiReservation(request, binding.key)
    : null;
  const entry = await inspectOperationSlot(locations.operation);
  return missingReceiptPlan({ entry, uid: os.userInfo().uid, guiReserved, confirmNotDispatched: request.confirmNotDispatched });
}

async function reserveMissingOperation(locations) {
  await privateDirectory(locations.operations);
  try { await (await fs.open(locations.operation, 'wx', 0o600)).close(); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  await syncDirectory(locations.operations);
}

async function status(request, binding) {
  const locations = stateLocations(request, binding);
  let plan = await observeMissingReceipt(request, binding, locations);
  if (plan === 'reserve-absence') {
    // Race atomically with the mutation's mkdir. An already claimed slot
    // (even without a receipt) may have a live worker and is never recovered.
    await reserveMissingOperation(locations);
    plan = await observeMissingReceipt(request, binding, locations);
  }
  const journal = plan === 'read-journal' ? await readJson(locations.journalPath, null) : null;
  if (!journal) return { status: 'unknown', requestId: request.requestId, profile: binding.identity,
    error: { code: 'REQUEST_NOT_FOUND', message: 'There is no durable receipt for this request on this browser host.',
      ...(plan === 'not-dispatched' ? { details: { dispatched: false } } : {}) } };
  const observed = await inspectJournal(journal);
  const recoverable = observed.status === 'unknown' ||
    (observed.status === 'failed' && observed.error?.code === 'OUTCOME_UNKNOWN');
  if (request.recoverStale === true && recoverable) {
    const recovered = await recoverStaleOperation(locations, journal);
    if (recovered) return { status: 'failed', recoveredStale: true, requestId: recovered.requestId,
      profile: binding.identity, phase: recovered.phase, journalPath: recovered.journalPath,
      startedAt: recovered.startedAt, finishedAt: recovered.finishedAt, error: recovered.error };
  }
  return { status: observed.status, requestId: observed.requestId, profile: binding.identity, phase: observed.phase,
    journalPath: locations.journalPath, startedAt: observed.startedAt, finishedAt: observed.finishedAt,
    ...(observed.result ? { result: observed.result } : {}), ...(observed.error ? { error: observed.error } : {}) };
}

async function recoverStaleOperation(locations, journal) {
  if (!staleRecoveryPhases.has(journal.phase) || journal.shutdownStarted || journal.registrationCommitted || journal.launchAttempted)
    return undefined;
  if (await processStillMatches(journal.owner)) return undefined;
  const current = await readJson(locations.journalPath, null);
  const recoverable = current?.status === 'running' ||
    (current?.status === 'failed' && current.error?.code === 'OUTCOME_UNKNOWN');
  if (!current || current.requestId !== journal.requestId || !recoverable) return undefined;
  if (!staleRecoveryPhases.has(current.phase) || current.shutdownStarted || current.registrationCommitted || current.launchAttempted)
    return undefined;
  const error = { code: 'PROFILE_OPERATION_RECOVERED', message: 'Recovered a stale native operation before target mutation. The operation was not replayed.',
    details: { recoveredStale: true, actionMayHaveOccurred: false, previousPhase: current.phase, journalPath: locations.journalPath } };
  const recovered = { ...current, status: 'failed', phase: 'recovered-stale', finishedAt: now(), error };
  await writeJson(locations.journalPath, recovered);
  const lock = await readJson(locations.lockPath, null);
  if (lock?.requestId === current.requestId && lock.journalPath === locations.journalPath && !await processStillMatches(lock.owner)) {
    const latest = await readJson(locations.lockPath, null);
    if (latest?.requestId === current.requestId && latest.journalPath === locations.journalPath) await fs.unlink(locations.lockPath);
  }
  return recovered;
}

async function takeLock(locations, journal) {
  await privateDirectory(path.dirname(locations.lockPath));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fs.open(locations.lockPath, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify({ owner: journal.owner, requestId: journal.requestId, journalPath: locations.journalPath })); await handle.sync(); }
      finally { await handle.close(); }
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const lock = await readJson(locations.lockPath);
      if (await processStillMatches(lock.owner)) throw fail('PROFILE_OPERATION_IN_PROGRESS', 'Another executor is operating on this user-data directory.', { requestId: lock.requestId, actionMayHaveOccurred: false });
      const previous = await readJson(lock.journalPath, null);
      if (!previous || !['completed', 'failed'].includes(previous.status)) throw fail('PROFILE_OPERATION_UNKNOWN',
        'An earlier operation has no final outcome. Read its status before changing this user-data directory.', { requestId: lock.requestId, journalPath: lock.journalPath });
      await fs.unlink(locations.lockPath);
    }
  }
  throw fail('PROFILE_OPERATION_IN_PROGRESS', 'The profile operation lock changed while it was being acquired.');
}

async function releaseLock(locations, journal) {
  const lock = await readJson(locations.lockPath, null);
  if (lock?.requestId === journal.requestId && lock?.owner?.fingerprint === journal.owner.fingerprint) await fs.unlink(locations.lockPath);
}

async function withEnvironment(env, fn) {
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  try { Object.assign(process.env, env); return await fn(); }
  finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}

async function supervisedCommand(command, label, binding, journal, save) {
  journal.command = { phase: label, status: 'submitting' }; await save();
  const output = await fs.open(path.join(journal.operationDirectory, label + '.log'), 'a', 0o600);
  let child;
  try {
    child = spawn(command.command, command.args ?? [], { env: { ...process.env, ...binding.env },
      stdio: ['ignore', output.fd, output.fd] });
    const result = new Promise((resolve, reject) => {
      let timer;
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
      timer = setTimeout(() => {
        child.unref();
        reject(fail('OPERATION_OUTCOME_UNKNOWN', 'The supervised ' + label + ' command exceeded its time limit; it was not repeated or force-killed.', { logPath: path.join(journal.operationDirectory, label + '.log') }));
      }, 60_000);
    });
    result.catch(() => {});
    journal.commandOwner = child.pid ? await processIdentity(child.pid) : null;
    journal.command.status = 'running'; await save();
    const outcome = await result;
    journal.command.status = outcome.code === 0 ? 'completed' : 'failed'; delete journal.commandOwner; await save();
    assert(outcome.code === 0, 'SUPERVISOR_COMMAND_FAILED', 'The configured supervisor ' + label + ' command failed. See the private operation log.');
  } finally { await output.close(); }
}

const importAppliesTo = binding => templateAppliesTo({ defaultDataDir: usesDefaultDataDir(binding.userDataDir, binding.browser),
  browserMajor: Number.parseInt(binding.identity.browserVersion, 10) });

async function currentProcesses(binding) { return profileProcessState(binding.profilePath, binding.browser); }

const MAC_PROFILE_SELECTION_SCRIPT = `on run argv
  set targetName to item 1 of argv
  set targetURL to item 2 of argv
  tell application "Google Chrome" to activate
  tell application "System Events"
    tell process "Google Chrome"
      try
        click menu bar item "Профили" of menu bar 1
        delay 0.2
        click menu item targetName of menu "Профили" of menu bar item "Профили" of menu bar 1
      on error
        click menu bar item "Profiles" of menu bar 1
        delay 0.2
        click menu item targetName of menu "Profiles" of menu bar item "Profiles" of menu bar 1
      end try
    end tell
  end tell
  delay 0.4
  tell application "Google Chrome"
    set selectedWindow to make new window
    set URL of active tab of selectedWindow to targetURL
  end tell
  return "ok"
end run`;

async function selectMacProfile(profileName, url) {
  try {
    const result = await execute('/usr/bin/osascript', ['-e', MAC_PROFILE_SELECTION_SCRIPT, '--', profileName, url], {
      timeout: 20_000, maxBuffer: 128 * 1024,
    });
    assert(result.stdout.trim() === 'ok', 'MAC_PROFILE_SELECTION_FAILED', 'Chrome did not confirm the selected profile.');
  } catch (error) {
    if (error.code === 'MAC_PROFILE_SELECTION_FAILED') throw error;
    throw fail('MAC_PROFILE_SELECTION_FAILED', error.stderr?.trim() || error.message || 'Chrome profile selection failed.');
  }
}

async function profileDisplayName(binding) {
  const localState = await readJson(path.join(binding.userDataDir, 'Local State'), {});
  const info = localState.profile?.info_cache?.[binding.identity.directory];
  const name = typeof info?.name === 'string' ? info.name.trim() : '';
  return name || binding.identity.directory;
}

async function readDeveloperModeSetting(binding) {
  const { developerModeSetting } = await import('./lib/extension-linux-ui-policy.mjs');
  const documents = await Promise.all(['Preferences', 'Secure Preferences'].map(name => readJson(path.join(binding.profilePath, name), {})));
  return developerModeSetting(documents);
}

const readDeveloperMode = async binding => await readDeveloperModeSetting(binding) === true;

async function requireDeveloperMode(binding, extensionId, directory) {
  const observed = { platform: process.platform, family: binding.browser.family };
  let plan = developerModePlan({ ...observed, setting: await readDeveloperModeSetting(binding) });
  if (plan.action === 'enable') {
    const { withMacDeveloperMode } = await import('./extension-worker-macos-reload.mjs');
    // The page itself confirms the switch; Chrome writes the profile file up to ten seconds later.
    const outcome = await withMacDeveloperMode(binding, extensionId, directory)
      .then(() => ({ setting: true }), error => ({ setting: false, reason: error.message, pressed: error.details?.dispatched === true }));
    plan = developerModePlan({ ...observed, ...outcome, attempted: true });
  }
  if (plan.action === 'stop') throw fail(plan.code, plan.message, plan.details);
}

// Chrome writes a new registration to the profile up to ten seconds after it loaded the extension.
async function observeRegistration(binding, extensionId, directory) {
  let entry;
  for (const deadline = Date.now() + 25_000; Date.now() < deadline; await delay(300)) {
    entry = (await readNativeExtensions(binding)).find(value => value.extensionId === extensionId);
    const verdict = registrationVerdict({ entry: entry?.path ? { ...entry, path: await fs.realpath(entry.path).catch(() => entry.path) } : entry, directory });
    if (verdict.action === 'ready') return { nativeRegistration: 'observed', preferenceStore: entry.preferenceStore, creationFlags: entry.creationFlags };
  }
  throw fail('NATIVE_REGISTRATION_NOT_OBSERVED', 'Chrome accepted the folder, but the profile does not hold this extension from it as enabled.',
    { dispatched: true, outcomeUnknown: false, actionMayHaveOccurred: true, extensionId, directory,
      ...(entry ? { observed: { path: entry.path, version: entry.version, enabled: entry.enabled } } : {}) });
}

async function observeStoreRegistration(binding, extensionId) {
  const { storeRegistration } = await import('./lib/extension-macos-ui-policy.mjs');
  for (const deadline = Date.now() + 25_000; Date.now() < deadline; await delay(300)) {
    const registration = storeRegistration(await readNativeExtensions(binding), extensionId);
    if (registration) return registration;
  }
  throw fail('NATIVE_REGISTRATION_NOT_OBSERVED', 'Chrome closed the Add extension dialog, but the profile does not hold this extension.',
    { dispatched: true, outcomeUnknown: false, actionMayHaveOccurred: true, extensionId });
}

async function observeRemoval(binding, extensionId) {
  for (const deadline = Date.now() + 25_000; Date.now() < deadline; await delay(300))
    if (!(await readNativeExtensions(binding)).some(value => value.extensionId === extensionId)) return { nativeRegistration: 'absent' };
  throw fail('NATIVE_UNINSTALL_NOT_OBSERVED', 'The profile still holds this extension after the removal step.',
    { dispatched: true, outcomeUnknown: false, actionMayHaveOccurred: true, extensionId });
}

async function linuxDesktop(binding) {
  const ui = await import('./extension-worker-linux-ui.mjs');
  const { linuxUiSupport } = await import('./lib/extension-linux-ui-policy.mjs');
  const api = { ...ui.nativeLinuxApi, processes: async () => (await currentProcesses(binding)).processes,
    support: async () => linuxUiSupport({ platform: process.platform, family: binding.browser.family,
      display: process.env.DISPLAY, tools: await ui.nativeLinuxApi.desktop().tools() }) };
  const window = { executable: binding.executable, profileName: await profileDisplayName(binding),
    launch: ['--user-data-dir=' + binding.userDataDir, '--profile-directory=' + binding.identity.directory, '--new-window', ...binding.launchArgs] };
  return { ...ui, api, window };
}

async function installOnLinuxDesktop(binding, prepared, beforeInstall, previousPath) {
  const { withLinuxExtensionInstall, api, window } = await linuxDesktop(binding);
  return withLinuxExtensionInstall({ ...window, launch: [...window.launch, 'about:blank'], extensionId: prepared.extensionId,
    directory: prepared.directory, previousPath, developerMode: await readDeveloperMode(binding), beforeInstall,
    readEntry: async extensionId => (await readNativeExtensions(binding)).find(entry => entry.extensionId === extensionId),
    readDeveloperMode: () => readDeveloperMode(binding) }, api);
}

async function removeOnLinuxDesktop(binding, extensionId, beforeRemove) {
  const { withLinuxExtensionRemoval, api, window } = await linuxDesktop(binding);
  return withLinuxExtensionRemoval({ ...window, extensionId, beforeRemove, verifyRemoval: () => observeRemoval(binding, extensionId) }, api);
}

async function removeOnMacDesktop(binding, extensionId, beforeRemove, journal, save) {
  const { checkMacConsoleSession, checkMacAccessibility, withMacExtensionRemoval } = await import('./extension-worker-macos-reload.mjs');
  await checkMacConsoleSession(binding.identity.uid); await checkMacAccessibility();
  if (!(await currentProcesses(binding)).processes.length) await connectProfile(binding, journal, save);
  return withMacExtensionRemoval(binding, extensionId, beforeRemove);
}

async function verifyRunning(binding, journal, save) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const state = await currentProcesses(binding);
    if (state.processes.length) { journal.runningPids = state.processes.map(value => value.pid); await save(); return; }
    await delay(250);
  }
  throw fail('BROWSER_START_NOT_OBSERVED', 'A verified main browser process did not appear after startup.');
}

async function restoreProfiles(binding) {
  const localState = await readJson(path.join(binding.userDataDir, 'Local State'), {});
  return restoreProfileOrder(localState.profile?.last_active_profiles, binding.identity.directory, localState.profile?.last_used)
    .filter(directory => existsSync(path.join(binding.userDataDir, directory, 'Preferences')));
}

async function peerProfileDirectories(binding) {
  const localState = await readJson(path.join(binding.userDataDir, 'Local State'), {});
  return Object.keys(localState.profile?.info_cache ?? {}).filter(directory => directory !== binding.identity.directory);
}

async function startBrowser(binding, journal, save) {
  journal.startAttempted = true; await save();
  if (binding.lifecycle.mode === 'supervised') {
    await supervisedCommand(binding.lifecycle.start, 'start', binding, journal, save);
    journal.startAcknowledged = true; await save();
    await verifyRunning(binding, journal, save);
  } else {
    journal.launched = await launchProfiles(binding.executable, binding.userDataDir, await restoreProfiles(binding), binding.launchArgs,
      journal.operationDirectory, async (launched, plan) => { journal.launched = [...launched]; journal.launchPlan = plan; await save(); },
      () => verifyRunning(binding, journal, save));
  }
}

async function connectProfile(binding, journal, save) {
  const before = await currentProcesses(binding);
  if (process.platform === 'darwin' && before.processes.length) {
    const profileName = await profileDisplayName(binding);
    journal.launchAttempted = true;
    journal.launchMayHaveStarted = true;
    journal.launchVia = 'macOS-profile-menu';
    journal.profileSelection = { method: 'macOS-profile-menu', directory: binding.identity.directory, profileName };
    await save();
    await selectMacProfile(profileName, 'about:blank');
    await delay(300);
    const state = await currentProcesses(binding);
    assert(state.processes.length, 'BROWSER_START_NOT_OBSERVED', 'The selected Chrome profile window did not leave a browser process running.');
    journal.runningPids = state.processes.map(value => value.pid);
    journal.launchCompleted = true;
    await save();
    return;
  }
  const args = [
    '--user-data-dir=' + binding.userDataDir,
    '--profile-directory=' + binding.identity.directory,
    '--new-window',
    ...binding.launchArgs,
    'about:blank',
  ];
  journal.launchAttempted = true;
  journal.launchMayHaveStarted = true;
  journal.launchArgs = args;
  await save();
  if (process.platform === 'darwin' && binding.executable.includes('.app/Contents/MacOS/')) {
    const app = binding.executable.slice(0, binding.executable.indexOf('.app/Contents/MacOS/') + 4);
    await execute('/usr/bin/open', ['-na', app, '--args', ...args], { timeout: 15_000 });
    journal.launchVia = 'LaunchServices';
  } else {
    const child = spawn(binding.executable, args, { detached: true, stdio: 'ignore', env: process.env });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    journal.launchVia = 'direct';
    journal.launchPid = child.pid;
  }
  await delay(300);
  const state = await currentProcesses(binding);
  assert(state.processes.length, 'BROWSER_START_NOT_OBSERVED', 'The browser process was not present after opening the selected profile.');
  journal.runningPids = state.processes.map(value => value.pid);
  journal.launchCompleted = true;
  await save();
}

async function stopBrowser(binding, journal, save) {
  const state = await currentProcesses(binding);
  const permanent = state.blockers.filter(value => value.code !== 'LIVE_PROFILE');
  if (permanent.length) throw fail(permanent[0].code, permanent.map(value => value.message).join(' '));
  journal.browserWasRunning = state.processes.length > 0 || !state.closed;
  journal.shutdownStarted = true; await save();
  if (binding.lifecycle.mode === 'supervised') {
    await supervisedCommand(binding.lifecycle.stop, 'stop', binding, journal, save);
    journal.supervisorStopped = true; await save();
  } else if (!state.closed) await gracefullyClose(state.processes, journal, save);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const after = await currentProcesses(binding);
    if (after.closed && !after.blockers.length) return;
    await delay(200);
  }
  throw fail('PROFILE_STILL_RUNNING', 'The browser profile did not close after the configured normal shutdown.');
}

async function updateRegistry(locations, extensionId, prepared, request, entry, beforeWrite) {
  const observed = await readJson(locations.registryPath, { version: 1, extensions: {} });
  const registry = updatedExtensionRegistry({ registry: observed, extensionId, prepared, request, entry, updatedAt: now() });
  await beforeWrite?.();
  await writeJson(locations.registryPath, registry);
}

async function adoptExisting(request, binding, locations, journal, save, signal) {
  const inspected = await inspectExistingAdoption(request, binding, readNativeExtensions, signal);
  const registry = await readJson(locations.registryPath, { extensions: {} });
  requireInitialAdoption(registry, request.extensionId);
  const adoption = { kind: 'adopted-existing', requestId: request.requestId, extensionId: inspected.extensionId,
    path: inspected.path, version: inspected.version, fingerprint: inspected.fingerprint,
    profile: adoptionProfile(binding.identity), adoptedAt: now() };
  journal.extensionId = request.extensionId; journal.adoption = adoption; journal.phase = 'adopting-existing';
  await save();
  await updateRegistry(locations, request.extensionId, { directory: inspected.path, managed: true, adoption,
    identity: { extensionId: request.extensionId, kind: 'manifest-key', pathBound: false },
    provenance: { kind: 'adopted-existing', requestId: request.requestId, fingerprint: inspected.fingerprint } },
  request, inspected.entry, async () => {
    // The durable intent may have taken time. Re-read the exact native registration
    // and caller-pinned public bytes immediately before the only metadata write.
    await inspectExistingAdoption(request, binding, readNativeExtensions, signal);
    signal?.throwIfAborted();
    journal.adoptionWriteStarted = true;
  });
  return { action: request.action, requestId: request.requestId, profile: binding.identity,
    extensionId: inspected.extensionId, path: inspected.path, version: inspected.version, enabled: true,
    persistent: true, installType: inspected.entry.installType, adoption, journalPath: locations.journalPath };
}

async function adoptedOwner(target, binding, locations, extensionId, remembered) {
  const input = { target, identity: binding.identity, extensionId, bridgeExtensionId: ownExtensionId(extensionId), remembered };
  const plan = adoptedOwnerPlan(input);
  if (plan.action === 'refuse') return false;
  const receipt = await readJson(path.join(locations.operations, hash(plan.requestId), 'receipt.json'), null);
  if (adoptedOwnerPlan({ ...input, receipt, inspected: true }).action === 'refuse') return false;
  await assertOwnedAdoptionTree(target, binding.identity.uid);
  return true;
}

async function syncBootstrap(request, binding, previous, locations, journal, save) {
  assert(typeof request.source === 'string' && path.isAbsolute(request.source), 'SOURCE_REQUIRED',
    'bootstrap requires an absolute packaged extension directory.');
  const source = await fs.realpath(request.source);
  const sourceStat = await fs.stat(source);
  assert(sourceStat.isDirectory() && sourceStat.uid === os.userInfo().uid, 'SOURCE_OWNER_MISMATCH',
    'The packaged extension directory must belong to the browser OS user.');
  const sourceBootstrap = path.join(source, 'bootstrap.json');
  const bootstrap = await readJson(sourceBootstrap, null);
  assert(object(bootstrap) && validString(bootstrap.serverUrl) && validString(bootstrap.deviceKey)
    && validString(bootstrap.browserLabel) && validString(bootstrap.bootstrapRevision), 'INVALID_BOOTSTRAP',
    'The packaged extension has no complete bootstrap configuration.');
  assert(/^[0-9a-f]{64}$/i.test(bootstrap.deviceKey), 'INVALID_BOOTSTRAP', 'The packaged bootstrap device key is invalid.');
  const target = path.join(previous.path, 'bootstrap.json');
  journal.extensionId = request.extensionId; journal.previous = previous; journal.phase = 'syncing-bootstrap';
  await save();
  await writeJson(target, bootstrap);
  return { action: request.action, requestId: request.requestId, profile: binding.identity,
    extensionId: previous.extensionId, version: previous.version, enabled: previous.enabled, path: previous.path,
    bootstrapRevision: bootstrap.bootstrapRevision, serverUrl: bootstrap.serverUrl,
    persistenceEvidence: { kind: 'packaged-bootstrap-atomic-write', browserPids: (await currentProcesses(binding)).processes.map(value => value.pid),
      browserStarted: true, target }, journalPath: locations.journalPath };
}

function publicPrepared(prepared) {
  return { directory: prepared.directory, extensionId: prepared.extensionId, version: prepared.manifest.version,
    name: prepared.manifest.name, managed: prepared.managed, identity: prepared.identity, provenance: prepared.provenance };
}

async function prepare(request, binding, destinationRoot, signal, carryKey) {
  const { prepareExtensionSource } = await import('../src/extension-sources.mjs');
  return prepareExtensionSource({ source: request.source, expectedExtensionId: request.extensionId,
    destinationRoot, browserVersion: binding.identity.browserVersion, signal, carryKey });
}

async function packagedOwner(target, binding, extensionId) {
  if (path.basename(target) !== 'extension') return false;
  const parent = path.dirname(target), own = extensionId === ownExtensionId(extensionId);
  const canonicalReceipt = async (prefix, release) => {
    const receipt = await readJson(path.join(release, 'install.json'), {});
    const { MANAGED_MARKER } = await import('./lib/install-utils.mjs');
    return receipt.managedBy === MANAGED_MARKER && receipt.format === 1
      && (receipt.extensionId === extensionId || (own && receipt.extensionId === bridgeExtensionId))
      && receipt.prefix === prefix && receipt.release === release && typeof receipt.releaseId === 'string'
      && path.join(prefix, 'releases', receipt.releaseId) === release ? receipt : undefined;
  };
  // A global installation carries its own native installer receipt next to the extension.
  if (path.basename(path.dirname(parent)) === 'releases' &&
      await canonicalReceipt(path.dirname(path.dirname(parent)), parent)) return true;
  // Per-profile staged copies use the same signed-in bootstrap as their trusted package.
  // An authenticated global install, the exact configured profile ID and an identical device
  // binding establish their provenance even when an old extensions.json points elsewhere.
  const nested = path.basename(path.dirname(parent)) === 'releases';
  const home = nested ? path.dirname(path.dirname(parent)) : parent;
  // Two profiles may load BezBrowser's extension from one folder; proveFileScope asks for both of them.
  if ((!own && path.basename(home) !== binding.identity.id) || path.basename(path.dirname(home)) !== 'profiles') return false;
  const prefix = path.dirname(path.dirname(home));
  const current = () => fs.realpath(path.join(prefix, 'current')).catch(() => undefined);
  // The release a copy was made from may be cleaned away while the copy is still in use.
  const origin = nested ? path.join(prefix, 'releases', path.basename(parent)) : undefined;
  const reference = origin && (!own || existsSync(origin)) ? origin : await current();
  if (!reference) return false;
  const receipt = await canonicalReceipt(prefix, reference);
  if (!receipt || !path.isAbsolute(receipt.configPath ?? '')) return false;
  const [bootstrap, config] = await Promise.all([readJson(path.join(target, 'bootstrap.json'), {}), readJson(receipt.configPath, {})]);
  return typeof bootstrap.deviceKey === 'string' && /^[a-f0-9]{64}$/i.test(bootstrap.deviceKey) &&
    bootstrap.deviceKey === config.deviceKey;
}

export async function proveFileScope(request, binding, locations, target, remembered) {
  const { isInside, requireOutsideGit } = await import('./lib/install-utils.mjs');
  const entry = (await readNativeExtensions(binding)).find(row => row.extensionId === request.extensionId);
  assert(entry?.installType === 'development' && entry.persistent && await fs.realpath(entry.path) === target,
    'PROFILE_CHANGED', 'The installed unpacked registration changed during preparation.');
  await requireOutsideGit(target);
  const stat = await fs.lstat(target);
  assert(stat.isDirectory() && stat.uid === os.userInfo().uid, 'UNMANAGED_EXTENSION_DIRECTORY', 'The installed unpacked directory must belong to the browser user.');
  const managedRegistry = remembered?.managed === true && remembered.path === target && target !== locations.profileRoot && isInside(locations.profileRoot, target);
  assert(managedRegistry || await packagedOwner(target, binding, request.extensionId) ||
    await adoptedOwner(target, binding, locations, request.extensionId, remembered), 'UNMANAGED_EXTENSION_DIRECTORY',
    'Fast file replacement requires the active native path to belong to a managed installation. A developer checkout remains under its own updater.');
  const scope = new Set(request.fileScope ?? [binding.identity.directory]);
  assert(scope.has(binding.identity.directory), 'INVALID_FILE_SCOPE', 'The update scope must include the selected profile.');
  // A release may serve multiple Chrome profiles. Compare their actual native registrations, including aliases.
  for (const child of await fs.readdir(binding.userDataDir, { withFileTypes: true })) {
    if (!(child.isDirectory() || child.isSymbolicLink()) || scope.has(child.name)) continue;
    const dir = path.join(binding.userDataDir, child.name);
    if (child.isSymbolicLink() && !(await fs.stat(dir).catch(error => { if (error.code !== 'ENOENT') throw error; }))?.isDirectory()) continue;
    for (const file of ['Preferences', 'Secure Preferences']) {
      const prefs = await readJson(path.join(dir, file), {});
      for (const [id, value] of Object.entries(prefs.extensions?.settings ?? {})) {
        if (id !== request.extensionId || typeof value?.path !== 'string') continue;
        const candidate = path.isAbsolute(value.path) ? value.path : path.resolve(dir,
          value.path.startsWith('Extensions' + path.sep) ? '' : 'Extensions', value.path);
        const physical = await fs.realpath(candidate).catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (physical === target) throw fail('SHARED_EXTENSION_DIRECTORY',
          'The installed package is shared with a profile outside the requested update scope.', { additionalProfile: child.name });
      }
    }
  }
}

async function updateFiles(request, binding, locations, journal, save, previous, signal) {
  const reloadPlan = fileReloadPlan({ request, bridgeExtensionId: ownExtensionId(request.extensionId), platform: process.platform, family: binding.browser.family });
  const bridgeReload = reloadPlan === 'bridge';
  if (reloadPlan === 'native') {
    const { checkMacConsoleSession } = await import('./extension-worker-macos-reload.mjs');
    await checkMacConsoleSession(binding.identity.uid);
  }
  assert(previous.installType === 'development' && previous.persistent && previous.enabled && previous.path,
    'EXTENSION_RELOAD_UNAVAILABLE', 'A fast update requires an enabled, persistently registered unpacked extension.');
  await requireDeveloperMode(binding, request.extensionId, previous.path);
  const target = await fs.realpath(previous.path);
  // A copy that Chrome registered under the first manifest key keeps that key.
  const carryKey = (await import('./lib/extension-file-policy.mjs')).legacyManifestKeyPlan(
    await readJson(path.join(target, 'manifest.json'), {}), request.extensionId)?.carryKey;
  const registry = await readJson(locations.registryPath, { extensions: {} });
  const remembered = registry.extensions[request.extensionId];
  const { parseExtensionSource } = await import('../src/extension-sources.mjs');
  // Older registries may refer to an abandoned install. Only reuse provenance recorded for this physical path.
  const source = request.source ?? (remembered?.path === target ? remembered.source : undefined) ?? target;
  assert(parseExtensionSource(source).kind === 'path', 'LOCAL_SOURCE_REQUIRED',
    'Fast file update accepts a local unpacked directory, ZIP or CRX on the physical browser host.');
  journal.phase = 'preparing-source'; journal.extensionId = request.extensionId; await save();
  // The key is carried only for a named extension; without one, a package with no key keeps its path ID.
  const prepared = await prepare({ source, ...(carryKey ? { extensionId: request.extensionId } : {}) }, binding,
    path.join(locations.operation, 'packages'), signal, carryKey);
  const { promoteExtensionFiles } = await import('./lib/extension-file-update.mjs');
  const promote = reload => promoteExtensionFiles({ prepared, target, extensionId: request.extensionId,
    checkWritableScope: () => proveFileScope(request, binding, locations, target, remembered),
    reload, journal, save, signal, awaitBridgeReload: bridgeReload });
  let receipt;
  if (bridgeReload) receipt = await promote();
  else {
    const { withMacExtensionReload } = await import('./extension-worker-macos-reload.mjs');
    receipt = await withMacExtensionReload(binding, request.extensionId, previous.path, promote, undefined, previous.name);
  }
  await updateRegistry(locations, request.extensionId, { ...prepared, directory: target, extensionId: request.extensionId,
    identity: { ...prepared.identity, extensionId: request.extensionId }, managed: remembered?.path === target && remembered.managed === true },
    { ...request, source }, { version: prepared.manifest.version, enabled: true, installType: previous.installType });
  return { action: request.action, requestId: request.requestId, profile: binding.identity, extensionId: request.extensionId,
    path: target, version: prepared.manifest.version, enabled: true, persistent: true, installType: previous.installType,
    reloadScope: 'extension', ...receipt, journalPath: locations.journalPath };
}

async function installFast(request, binding, locations, journal, save, previous, signal) {
  const mac = process.platform === 'darwin', linux = process.platform === 'linux';
  assert((mac || linux) && binding.browser.family === 'chrome', 'FAST_INSTALL_UNAVAILABLE',
    'Fast install currently requires a running macOS or Linux Google Chrome profile.');
  const { checkMacConsoleSession, checkMacAccessibility, withMacExtensionInstall } = await import('./extension-worker-macos-reload.mjs');
  if (mac) { await checkMacConsoleSession(binding.identity.uid); await checkMacAccessibility(); }
  const beforeInstall = async () => {
    journal.phase = 'installing-extension';
    await save();
  };
  // The temporary tab below opens the profile by itself; only a Chrome that is not running is started first.
  if (mac && !(await currentProcesses(binding)).processes.length) await connectProfile(binding, journal, save);
  const { parseExtensionSource, searchExtensionSources } = await import('../src/extension-sources.mjs');
  let parsed = parseExtensionSource(request.source);
  let extensionName;
  if (parsed.kind === 'query') {
    const found = await searchExtensionSources({ query: parsed.value, signal });
    const exact = found.candidates.filter(candidate => candidate.name.trim().toLocaleLowerCase('en-US') === parsed.value.trim().toLocaleLowerCase('en-US'));
    assert(exact.length === 1, exact.length ? 'SOURCE_AMBIGUOUS' : 'SOURCE_NOT_FOUND',
      exact.length ? 'Choose the intended Chrome Web Store extension ID.' : 'No matching Chrome Web Store extension was found.');
    parsed = { kind: 'store', value: exact[0].url, extensionId: exact[0].extensionId };
    extensionName = exact[0].name;
  }
  if (parsed.kind === 'store' && !extensionName) {
    const found = await searchExtensionSources({ query: parsed.extensionId, signal });
    extensionName = found.candidates.find(candidate => candidate.extensionId === parsed.extensionId)?.name;
  }
  journal.phase = 'opening-extension-ui'; journal.extensionId = parsed.extensionId; await save();
  if (parsed.kind === 'store') {
    assert(mac, 'FAST_INSTALL_UNAVAILABLE', 'Chrome Web Store installs through the UI are available on macOS only.');
    const url = /^https?:/i.test(parsed.value) ? parsed.value : `https://chromewebstore.google.com/detail/${parsed.extensionId}`;
    const ui = await withMacExtensionInstall(binding, { extensionId: parsed.extensionId, extensionName, url, mode: 'store', beforeInstall });
    const { preferenceStore, ...registration } = await observeStoreRegistration(binding, parsed.extensionId);
    return { action: request.action, requestId: request.requestId, profile: binding.identity,
      extensionId: parsed.extensionId, ...registration,
      ui: { ...ui, nativeRegistration: 'observed', preferenceStore }, journalPath: locations.journalPath };
  }
  journal.phase = 'preparing-source'; await save();
  const prepared = await prepare(request, binding, path.join(locations.operation, 'packages'), signal);
  previous = (await readNativeExtensions(binding)).find(entry => entry.extensionId === prepared.extensionId);
  const directory = await fs.realpath(prepared.directory);
  const existing = existingInstallPlan({ previous, version: prepared.manifest.version, managed: prepared.managed,
    samePath: Boolean(previous?.path) && await fs.realpath(previous.path).catch(() => previous.path) === directory,
    own: prepared.extensionId === ownExtensionId(prepared.extensionId) });
  if (existing.action === 'keep')
    return { action: request.action, requestId: request.requestId, profile: binding.identity,
      extensionId: previous.extensionId, version: previous.version, loadedVersion: previous.loadedVersion ?? null, enabled: previous.enabled, path: previous.path,
      ...(existing.message ? { message: existing.message } : {}),
      persistent: previous.persistent, installType: previous.installType, idempotentNoop: true, journalPath: locations.journalPath };
  if (existing.action === 'stop') throw fail(existing.code, existing.message, { extensionId: prepared.extensionId, next_action: existing.next_action, dispatched: false });
  journal.extensionId = prepared.extensionId; journal.prepared = publicPrepared(prepared); await save();
  const ui = mac ? await withMacExtensionInstall(binding, { extensionId: prepared.extensionId, extensionName: prepared.manifest.name,
    directory, mode: 'unpacked', beforeInstall }) : await installOnLinuxDesktop(binding, prepared, beforeInstall, previous?.path);
  if (mac) Object.assign(ui, await observeRegistration(binding, prepared.extensionId, directory));
  const result = { action: request.action, requestId: request.requestId, profile: binding.identity,
    extensionId: prepared.extensionId, version: prepared.manifest.version, enabled: true, persistent: true,
    installType: 'development', path: prepared.directory, package: publicPrepared(prepared), ui, journalPath: locations.journalPath };
  await updateRegistry(locations, prepared.extensionId, prepared, request, { version: prepared.manifest.version, enabled: true, installType: 'development' });
  return result;
}

async function forgetExtension(locations, extensionId) {
  const registry = await readJson(locations.registryPath, { version: 1, extensions: {} });
  if (!Object.hasOwn(registry.extensions, extensionId)) return;
  delete registry.extensions[extensionId];
  await writeJson(locations.registryPath, registry);
}

async function uninstallFast(request, binding, locations, journal, save, previous, route) {
  const result = { action: request.action, requestId: request.requestId, profile: binding.identity,
    extensionId: request.extensionId, enabled: false, installed: false, uninstalled: true, journalPath: locations.journalPath };
  if (!previous) {
    await forgetExtension(locations, request.extensionId);
    return { ...result, idempotentNoop: true };
  }
  journal.extensionId = request.extensionId; journal.previous = previous; journal.phase = 'opening-extension-ui'; await save();
  const beforeRemove = async () => { journal.phase = 'uninstalling-extension'; await save(); };
  const ui = route === 'linux-ui' ? await removeOnLinuxDesktop(binding, request.extensionId, beforeRemove)
    : { ...await removeOnMacDesktop(binding, request.extensionId, beforeRemove, journal, save),
      ...await observeRemoval(binding, request.extensionId) };
  await forgetExtension(locations, request.extensionId);
  return { ...result, version: previous.version, previousInstallType: previous.installType, ui };
}

async function performMutation(request, binding, locations, journal, save, signal) {
  if (request.action === 'adopt_existing') return adoptExisting(request, binding, locations, journal, save, signal);
  let previous, prepared, templatePath, pathPromotion, uninstallNative;
  const installs = request.action === 'install' || request.action === 'update';
  const entries = await readNativeExtensions(binding);
  if (request.extensionId) previous = entries.find(value => value.extensionId === request.extensionId);
  if (['update', 'reload', 'connect'].includes(request.action)) assert(previous, 'EXTENSION_NOT_INSTALLED', 'The extension is not registered in this physical browser profile.');
  if (request.action === 'update_files') {
    assert(previous, 'EXTENSION_NOT_INSTALLED', 'The extension is not registered in this physical browser profile.');
    return updateFiles(request, binding, locations, journal, save, previous, signal);
  }
  if (request.action === 'uninstall') {
    const plan = uninstallPlan({ platform: process.platform, family: binding.browser.family, request, installed: Boolean(previous) });
    if (plan.action === 'stop') throw fail(plan.code, plan.message, { extensionId: request.extensionId, next_action: plan.next_action, dispatched: false });
    if (plan.action !== 'restart') return uninstallFast(request, binding, locations, journal, save, previous, plan.action);
  }
  if (request.action === 'bootstrap') {
    assert(previous, 'EXTENSION_NOT_INSTALLED', 'The extension is not registered in this physical browser profile.');
    return syncBootstrap(request, binding, previous, locations, journal, save);
  }
  if (request.action === 'connect') {
    journal.extensionId = request.extensionId;
    journal.previous = previous;
    journal.phase = 'opening-profile';
    await save();
    await connectProfile(binding, journal, save);
    const entry = (await readNativeExtensions(binding)).find(value => value.extensionId === request.extensionId);
    assert(entry?.persistent && entry.enabled === (previous.enabled !== false), 'NATIVE_REGISTRATION_NOT_OBSERVED', 'The extension registration changed while opening the selected profile.');
    return { action: request.action, requestId: request.requestId, profile: binding.identity,
      extensionId: entry.extensionId, version: entry.version, enabled: entry.enabled, path: entry.path,
      installType: entry.installType, persistent: entry.persistent,
      persistenceEvidence: { kind: 'native-registration-and-profile-window', creationFlags: entry.creationFlags,
        preferenceStore: entry.preferenceStore, browserPids: journal.runningPids, browserStarted: true,
        liveExtensionCheck: 'MCP bridge must verify the extension after the selected profile connects' },
      journalPath: locations.journalPath };
  }
  if (installs) {
    if (request.action === 'install' && !restartRequested(request))
      return installFast(request, binding, locations, journal, save, previous, signal).catch(error => {
        if (error.code === 'FAST_INSTALL_UNAVAILABLE' && importAppliesTo(binding))
          error.details = { ...error.details, next_action: 'lifecycle:"restart"' };
        throw error;
      });
    const effective = { ...request };
    const registry = await readJson(locations.registryPath, { extensions: {} });
    const remembered = previous ? registry.extensions[previous.extensionId] : undefined;
    const canPromotePath = request.action === 'update' && previous && remembered?.managed === true
      && remembered.identity?.pathBound === true && remembered.path === previous.path;
    if (effective.source === undefined && previous) {
      effective.source = registry.extensions[previous.extensionId]?.source
        ?? (previous.installType === 'development' ? previous.path : (previous.fromWebStore ? previous.extensionId : undefined));
    }
    assert(effective.source !== undefined, 'SOURCE_REQUIRED', 'Supply an unpacked directory, CRX/ZIP file, HTTPS package URL, or Chrome Web Store id/URL.');
    journal.phase = 'preparing-source'; await save();
    prepared = await prepare({ ...effective, ...(canPromotePath ? { extensionId: undefined } : {}) },
      binding, path.join(locations.operation, 'packages'), signal);
    if (canPromotePath && prepared.managed && prepared.identity?.pathBound && prepared.directory !== previous.path) {
      const { extensionIdFromPath } = await import('../src/extension-sources.mjs');
      const relative = path.relative(await fs.realpath(locations.stateDir), previous.path);
      assert(relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
        && await fs.realpath(previous.path) === previous.path
        && extensionIdFromPath(previous.path) === request.extensionId,
      'EXTENSION_ID_MISMATCH', 'The installed managed path does not reproduce the expected extension id.');
      pathPromotion = { source: prepared.directory, target: previous.path,
        backup: path.join(locations.operation, 'previous-package'), status: 'prepared' };
      journal.packagePromotion = pathPromotion;
    } else {
      previous = entries.find(value => value.extensionId === prepared.extensionId);
      if (request.extensionId) assert(prepared.extensionId === request.extensionId, 'EXTENSION_ID_MISMATCH', 'The prepared package has a different extension id.');
    }
    journal.extensionId = pathPromotion ? request.extensionId : prepared.extensionId; journal.prepared = publicPrepared(prepared);
    journal.previous = previous ?? null; journal.phase = 'creating-native-template'; await save();
    templatePath = path.join(locations.operation, 'native-template.json');
    const timeoutSignal = AbortSignal.timeout(120_000);
    await createNativeProfileTemplate({ browserExecutable: binding.executable, browserFamily: binding.identity.browser,
      extension: prepared.directory, output: templatePath, workDir: locations.operation,
      enabled: previous?.enabled !== false, signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal });
    const template = await readJson(templatePath);
    assert(template.extension.id === prepared.extensionId, 'EXTENSION_ID_MISMATCH', 'The browser generated a different extension id before target shutdown.');
    const inspection = await inspectProfile({ templatePath, profilePath: binding.profilePath });
    const blockers = inspection.blockers.filter(value => value.code !== 'LIVE_PROFILE');
    if (blockers.length) throw fail(blockers[0].code, blockers.map(value => value.message).join(' '));
    journal.templatePath = templatePath;
  } else {
    journal.extensionId = request.extensionId; journal.previous = previous ?? null;
    if (request.action === 'uninstall') {
      ({ uninstallNativeProfileExtension: uninstallNative } = await import('./uninstall-native-profile-extension.mjs'));
    }
  }
  signal?.throwIfAborted();
  // One choke point before every whole-process restart: a shared running browser
  // needs explicit confirmation before its other profiles lose their windows.
  const guard = restartGuardPlan({
    confirmRestart: request.confirmRestart === true,
    browserRunning: (await currentProcesses(binding)).processes.length > 0,
    peerDirectories: await peerProfileDirectories(binding),
    targetDirectory: binding.identity.directory,
  });
  if (guard.kind === 'refuse') throw fail(guard.code, guard.message, guard.details);
  journal.phase = 'closing-browser'; await save();
  await stopBrowser(binding, journal, save);
  // The browser may flush a recent enable/disable change only at shutdown.
  const closedEntry = (await readNativeExtensions(binding)).find(value => value.extensionId === journal.extensionId);
  if (installs) {
    if (request.action === 'update') assert(closedEntry, 'EXTENSION_NOT_INSTALLED', 'The extension was uninstalled while the browser was closing.');
    const enabledChanged = (closedEntry?.enabled !== false) !== (previous?.enabled !== false);
    previous = closedEntry;
    journal.previous = previous ?? null;
    if (pathPromotion) {
      assert(closedEntry.path === pathPromotion.target, 'PROFILE_CHANGED', 'The installed package path changed during update preparation.');
      journal.phase = 'promoting-package'; pathPromotion.status = 'moving-original'; await save();
      await fs.rename(pathPromotion.target, pathPromotion.backup);
      pathPromotion.status = 'original-backed-up'; await save();
      await fs.rename(pathPromotion.source, pathPromotion.target);
      pathPromotion.status = 'promoted'; await save();
      prepared = { ...prepared, directory: pathPromotion.target, extensionId: request.extensionId,
        identity: { ...prepared.identity, extensionId: request.extensionId } };
    }
    if (pathPromotion || enabledChanged) {
      // A keyless ZIP derives its id from its final path. Generate genuine native
      // authentication only after its closed-profile promotion, never by editing MACs.
      templatePath = path.join(locations.operation, 'native-template-final.json');
      journal.phase = 'creating-final-native-template'; await save();
      await createNativeProfileTemplate({ browserExecutable: binding.executable, browserFamily: binding.identity.browser,
        extension: prepared.directory, output: templatePath, workDir: locations.operation,
        enabled: previous?.enabled !== false, signal: AbortSignal.timeout(120_000) });
      const finalTemplate = await readJson(templatePath);
      assert(finalTemplate.extension.id === journal.extensionId, 'EXTENSION_ID_MISMATCH', 'The final installed path did not retain the expected extension id.');
      journal.templatePath = templatePath; journal.prepared = publicPrepared(prepared); await save();
    }
    journal.phase = 'installing'; journal.importReceiptPath = path.join(locations.operation, 'import-receipt.json'); await save();
    journal.nativeImport = await installTemplate({ templatePath, profilePath: binding.profilePath, receiptPath: journal.importReceiptPath });
    journal.registrationCommitted = true; await save();
    const registered = (await readNativeExtensions(binding)).find(value => value.extensionId === prepared.extensionId);
    assert(registered?.persistent && registered.path === prepared.directory && registered.enabled === (previous?.enabled !== false),
      'NATIVE_REGISTRATION_NOT_OBSERVED', 'The installed native registration did not match the prepared package.');
    await updateRegistry(locations, prepared.extensionId, prepared, { ...request, source: request.source ?? (await readJson(locations.registryPath, { extensions: {} })).extensions[prepared.extensionId]?.source ?? prepared.provenance.input }, registered);
    journal.registrationVerified = true; await save();
  } else if (request.action === 'uninstall') {
    previous = closedEntry ?? previous;
    journal.phase = 'uninstalling'; journal.importReceiptPath = path.join(locations.operation, 'uninstall-receipt.json'); await save();
    journal.nativeUninstall = await uninstallNative({ profilePath: binding.profilePath, extensionId: request.extensionId,
      receiptPath: journal.importReceiptPath, browser: binding.browser });
    journal.registrationCommitted = true; await save();
    assert(!(await readNativeExtensions(binding)).some(value => value.extensionId === request.extensionId),
      'NATIVE_UNINSTALL_NOT_OBSERVED', 'The extension remains in native preferences after unregistration.');
    await forgetExtension(locations, request.extensionId);
  } else assert(closedEntry, 'EXTENSION_NOT_INSTALLED', 'The extension disappeared while the browser was closing.');
  journal.phase = 'starting-browser'; await save();
  await startBrowser(binding, journal, save);
  const entry = (await readNativeExtensions(binding)).find(value => value.extensionId === journal.extensionId);
  if (request.action === 'uninstall') {
    assert(!entry, 'NATIVE_UNINSTALL_NOT_OBSERVED', 'The extension returned to native preferences after browser startup.');
    return { action: request.action, requestId: request.requestId, profile: binding.identity,
      extensionId: request.extensionId, version: previous?.version, enabled: false, installed: false, persistent: true,
      previousInstallType: previous?.installType, uninstallScope: 'profile', status: journal.nativeUninstall.status,
      quarantined: journal.nativeUninstall.quarantined, backupDir: journal.nativeUninstall.backupDir,
      persistenceEvidence: { kind: 'native-absence-and-browser-start', browserPids: journal.runningPids, browserStarted: true,
        liveExtensionCheck: 'MCP bridge must verify absence after reconnect when the bridge remains installed' },
      journalPath: locations.journalPath, uninstallReceiptPath: journal.importReceiptPath,
      ...(signal?.aborted ? { cancellationRequested: true } : {}) };
  }
  assert(entry, 'NATIVE_REGISTRATION_NOT_OBSERVED', 'The native extension registration disappeared after startup.');
  if (installs) assert(entry.persistent && entry.enabled === (previous?.enabled !== false),
    'NATIVE_REGISTRATION_NOT_OBSERVED', 'The native registration changed during startup.');
  return { action: request.action, requestId: request.requestId, profile: binding.identity,
    extensionId: entry.extensionId, version: entry.version, enabled: entry.enabled, path: entry.path,
    installType: entry.installType, persistent: entry.persistent,
    ...(previous ? { previousInstallType: previous.installType, installationModeChanged: previous.installType !== entry.installType } : {}),
    ...(request.action === 'reload' ? { reloadScope: 'browser' } : { package: publicPrepared(prepared) }),
    persistenceEvidence: { kind: 'native-registration-and-browser-start', creationFlags: entry.creationFlags,
      preferenceStore: entry.preferenceStore, browserPids: journal.runningPids, browserStarted: true,
      liveExtensionCheck: 'MCP bridge must verify the extension after reconnect' },
    journalPath: locations.journalPath, ...(journal.importReceiptPath ? { importReceiptPath: journal.importReceiptPath } : {}),
    ...(signal?.aborted ? { cancellationRequested: true } : {}) };
}

async function confirmUpdateFiles(request, binding) {
  const locations = stateLocations(request, binding);
  const completed = await readJson(locations.journalPath);
  const base = { request, profileId: binding.identity.id, bridgeExtensionId: ownExtensionId(request.extensionId) };
  const prior = fileConfirmationPlan({ ...base, stage: 'identity', journal: completed });
  if (prior.action === 'return') {
    await releaseLock(locations, completed);
    return prior.result;
  }
  const { withConfirmationLock } = await import('./lib/confirmation-lock.mjs');
  return withConfirmationLock(path.join(locations.operation, 'confirmation.sqlite'),
    await processIdentity(), processStillMatches, async () => {
    const journal = await readJson(locations.journalPath);
    const plan = fileConfirmationPlan({ ...base, stage: 'identity', journal });
    if (plan.action === 'return') return plan.result;
    fileConfirmationPlan({ ...base, stage: 'proof', journal });
    const lock = await readJson(locations.lockPath);
    fileConfirmationPlan({ ...base, stage: 'lock', journal, lock, journalPath: locations.journalPath });
    const { verifyPromotedExtensionFiles } = await import('./lib/extension-file-update.mjs');
    await verifyPromotedExtensionFiles(journal, request.extensionId);
    const entry = (await readNativeExtensions(binding)).find(value => value.extensionId === request.extensionId);
    const registration = fileConfirmationPlan({ ...base, stage: 'registration_read', journal, entry });
    const canonicalPath = await fs.realpath(registration.path);
    fileConfirmationPlan({ ...base, stage: 'registration', journal, entry, canonicalPath });
    const confirmed = confirmedFileJournal(journal, request.runtimeProof, now());
    await writeJson(locations.journalPath, confirmed);
    await releaseLock(locations, confirmed);
    return confirmed.result;
  });
}

async function readOperationJournal(locations) {
  const entry = await inspectOperationSlot(locations.operation);
  if (missingReceiptPlan({ entry, uid: os.userInfo().uid }) === 'not-dispatched')
    throw fail('REQUEST_NOT_FOUND', 'This operation was closed before native dispatch.', { dispatched: false });
  return readJson(locations.journalPath, null);
}

async function mutate(request, binding, signal) {
  const locations = stateLocations(request, binding);
  await privateDirectory(locations.operations);
  const requestHash = hash(stable(mutationRequestIdentity(request, binding)));
  let fresh = false;
  try { await fs.mkdir(locations.operation, { mode: 0o700 }); fresh = true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!fresh) {
    const old = await readOperationJournal(locations);
    if (!old) throw fail('OPERATION_OUTCOME_UNKNOWN', 'An existing operation directory has no final receipt; it was not repeated.', { journalPath: locations.journalPath });
    assert(old.requestHash === requestHash, 'IDEMPOTENCY_CONFLICT', 'This requestId is already bound to different arguments or a different profile configuration.');
    const observed = await inspectJournal(old);
    if (observed.status === 'completed') return { ...observed.result, idempotentReplay: true };
    if (observed.status === 'awaiting_reload') return { ...observed.result, idempotentReplay: true };
    if (observed.status === 'failed') throw fail(observed.error.code, observed.error.message, { ...observed.error.details, requestId: request.requestId, idempotentReplay: true });
    throw fail(observed.status === 'running' ? 'OPERATION_IN_PROGRESS' : 'OPERATION_OUTCOME_UNKNOWN',
      observed.status === 'running' ? 'The original executor is still working on this request.' : 'The earlier executor has no final outcome; the operation was not repeated.',
      { requestId: request.requestId, journalPath: locations.journalPath, phase: observed.phase });
  }
  const journal = { format: 'bezbrowser.extension-worker.v1', requestId: request.requestId, requestHash,
    action: request.action, status: 'running', phase: 'preparing', startedAt: now(), owner: await processIdentity(),
    ...(request.bridgeReload === true ? { bridgeBrowserId: request.profile.browserId } : {}),
    profile: binding.identity, operationDirectory: locations.operation, journalPath: locations.journalPath, signalledPids: [] };
  const save = () => writeJson(locations.journalPath, journal);
  await save();
  let locked = false;
  try {
    await takeLock(locations, journal); locked = true;
    const result = await withEnvironment(binding.env, () => performMutation(request, binding, locations, journal, save, signal));
    Object.assign(journal, mutationCompletion(journal, result, now())); await save();
    return result;
  } catch (error) {
    let uncertain = mutationInitiallyUncertain(error, journal);
    if (journal.packagePromotion && journal.packagePromotion.status !== 'prepared' && !journal.registrationCommitted) {
      try {
        const promotion = journal.packagePromotion;
        const importReceipt = journal.importReceiptPath ? await readJson(journal.importReceiptPath, {}).catch(() => ({})) : {};
        if (importReceipt.rollbackFailed) throw fail('PACKAGE_ROLLBACK_UNCERTAIN', 'Native registration rollback was incomplete; package directories were retained for recovery.');
        const state = await currentProcesses(binding);
        assert(state.closed && !state.blockers.length, 'PACKAGE_ROLLBACK_UNCERTAIN', 'The browser reopened before package recovery; package directories were retained.');
        if (existsSync(promotion.backup)) {
          if (existsSync(promotion.target)) {
            const failedPackage = path.join(locations.operation, 'failed-package');
            await fs.rename(promotion.target, failedPackage); promotion.failedPackage = failedPackage;
          }
          await fs.rename(promotion.backup, promotion.target);
          promotion.status = 'restored'; await save();
        }
      } catch (recoveryError) {
        uncertain = true; journal.packageRecovery = { error: errorResult(recoveryError) };
      }
    }
    if (!uncertain && journal.shutdownStarted && !journal.startAttempted && (journal.browserWasRunning || journal.supervisorStopped)) {
      const importReceipt = journal.importReceiptPath ? await readJson(journal.importReceiptPath, {}).catch(() => ({})) : {};
      if (!importReceipt.rollbackFailed && canRecoverAfterLaunchFailure(error, journal.launched)) {
        try {
          const state = await currentProcesses(binding);
          if (state.closed && !state.blockers.length) {
            journal.phase = 'recovering-browser'; await save();
            await withEnvironment(binding.env, () => startBrowser(binding, journal, save));
            journal.recovery = { browserStarted: true };
          } else journal.recovery = { skipped: 'Browser already running; no duplicate launch.' };
        } catch (recoveryError) {
          journal.recovery = { error: errorResult(recoveryError) };
          if (recoveryError.code === 'OPERATION_OUTCOME_UNKNOWN' || recoveryError.launchMayHaveStarted === true) uncertain = true;
        }
      }
    }
    error = mutationFinalError(error, journal);
    journal.status = uncertain ? 'unknown' : 'failed'; journal.finishedAt = now();
    journal.error = errorResult(error); journal.error.details = { ...journal.error.details, journalPath: locations.journalPath,
      requestId: request.requestId, phase: journal.phase, ...(uncertain ? { outcomeUnknown: true, actionMayHaveOccurred: journal.adoptionWriteStarted === true || journal.shutdownStarted === true || Boolean(journal.fileUpdate?.backupPath) || ['reloading-extension', 'installing-extension', 'uninstalling-extension'].includes(journal.phase) } : {}), ...(journal.recovery ? { recovery: journal.recovery } : {}) };
    try { await save(); }
    catch (receiptError) {
      // A persisted adoption intent remains uncertain after a failed final save.
      journal.error.details = adoptionReceiptFailure(journal, uncertain, receiptError);
    }
    throw fail(journal.error.code, journal.error.message, journal.error.details);
  } finally { if (locked && ['completed', 'failed'].includes(journal.status)) await releaseLock(locations, journal); }
}

export async function runExtensionWorker(request, { signal } = {}) {
  try {
    const plan = nativeRequestPlan(request, { platform: process.platform, guiChild: process.env.BEZBROWSER_WORKER_GUI_CHILD,
      actions: [...actions], mutationActions: [...mutationActions] });
    const binding = await verifyProfileBinding(request.profile, plan.binding);
    if (plan.gui) {
      const { runWorkerInMacGui, cleanupMacGuiRequest } = await import('./extension-worker-macos-gui.mjs');
      const existing = await readOperationJournal(stateLocations(request, binding));
      if (!existing) return await runWorkerInMacGui(request, { bindingKey: binding.key,
        workerPath: fileURLToPath(import.meta.url), signal });
      // Durable native receipts are authoritative across SSH/GUI process loss.
      // A duplicate never needs another browser launch or another GUI job.
      let response;
      try { response = { ok: true, result: await mutate(request, binding, signal) }; }
      catch (error) { response = { ok: false, error: errorResult(error) }; }
      if (!response.error?.details?.outcomeUnknown) {
        await cleanupMacGuiRequest(request, { bindingKey: binding.key, response }).catch(() => {});
      }
      return response;
    }
    let result;
    if (request.action === 'probe') {
      const state = await currentProcesses(binding);
      result = { profile: binding.identity, expectedHost: binding.identity.hostname, expectedUid: binding.identity.uid,
        closed: state.closed, processes: state.processes, blockers: state.blockers,
        extensions: await readNativeExtensions(binding), actions: [...actions], lifecycle: binding.lifecycle.mode };
    } else if (request.action === 'adoption_probe') {
      const { entry, ...inspected } = await inspectExistingAdoption(request, binding, readNativeExtensions, signal);
      result = { ...inspected, profile: binding.identity, enabled: entry.enabled, persistent: entry.persistent, installType: entry.installType };
    } else if (request.action === 'status') {
      result = await status(request, binding);
      if (process.platform === 'darwin' && ['completed', 'failed'].includes(result.status)) {
        const { cleanupMacGuiRequest } = await import('./extension-worker-macos-gui.mjs');
        const response = result.status === 'completed' ? { ok: true, result: result.result } : { ok: false, error: result.error };
        await cleanupMacGuiRequest(request, { bindingKey: binding.key, response }).catch(() => {});
      }
    }
    else if (request.action === 'confirm_update_files') result = await confirmUpdateFiles(request, binding);
    else if (request.action === 'resolve') {
      const { parseExtensionSource, searchExtensionSources } = await import('../src/extension-sources.mjs');
      const parsed = parseExtensionSource(request.source);
      if (parsed.kind === 'query') result = await searchExtensionSources({ query: parsed.value, signal });
      else {
        const locations = stateLocations(request, binding);
        const destination = path.join(locations.profileRoot, 'resolved', randomUUID());
        await privateDirectory(destination);
        result = publicPrepared(await prepare(request, binding, destination, signal));
      }
      result.profile = binding.identity;
    } else result = await mutate(request, binding, signal);
    return { ok: true, result };
  } catch (error) { return { ok: false, error: errorResult(error) }; }
}

if (process.argv[1] && await fs.realpath(process.argv[1]).catch(() => '') === fileURLToPath(import.meta.url)) {
  const abort = new AbortController();
  const interrupt = () => abort.abort(fail('CANCELLED', 'Native operation cancellation was requested.'));
  // A lost SSH/MCP caller must not turn a coherent native write into a half-write.
  process.on('SIGHUP', () => {});
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  let response;
  try {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      assert(Buffer.byteLength(input) <= 1024 * 1024, 'REQUEST_TOO_LARGE', 'The worker request exceeds one MiB.');
    }
    response = await runExtensionWorker(JSON.parse(input), { signal: abort.signal });
  } catch (error) { response = { ok: false, error: errorResult(error) }; }
  process.stdout.write(JSON.stringify(response) + '\n');
}

