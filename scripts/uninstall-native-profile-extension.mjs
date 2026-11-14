#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { profileProcessState } from './install-native-profile-template.mjs';

const STORES = ['Preferences', 'Secure Preferences'];
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const dict = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const get = (value, parts) => parts.reduce((current, key) => current?.[key], value);
const error = (code, message) => Object.assign(new Error(message), { code });
const absolute = (value, name) => {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) throw error('INVALID_PATH', name + ' must be an absolute path');
  return path.resolve(value);
};

export function uninstallPaths(extensionId) {
  if (!/^[a-p]{32}$/.test(extensionId ?? '')) throw error('INVALID_EXTENSION_ID', 'extensionId must contain 32 characters a-p');
  return ['', 'account_values.'].flatMap(scope => [
    scope + 'extensions.settings.' + extensionId,
    'protection.macs.' + scope + 'extensions.settings.' + extensionId,
    'protection.macs.' + scope + 'extensions.settings_encrypted_hash.' + extensionId,
  ]);
}
function remove(value, parts) {
  const parent = get(value, parts.slice(0, -1));
  if (!dict(parent) || !own(parent, parts.at(-1))) return false;
  delete parent[parts.at(-1)];
  return true;
}
export function removeExtensionRegistration(original, extensionId) {
  if (!dict(original)) throw error('INVALID_PREFERENCES', 'Preference store must be a JSON dictionary');
  const result = structuredClone(original), paths = [];
  for (const key of uninstallPaths(extensionId)) if (remove(result, key.split('.'))) paths.push(key);
  return { value: result, paths };
}
async function snapshot(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.uid !== os.userInfo().uid) throw error('UNOWNED_PREFERENCE_STORE', 'Preference store must be an owned regular file: ' + file);
    const bytes = await fs.readFile(file);
    const value = JSON.parse(bytes);
    if (!dict(value)) throw error('INVALID_PREFERENCES', 'Preference store must be a JSON dictionary: ' + file);
    return { file, bytes, value, sha256: sha256(bytes), mode: stat.mode & 0o777 };
  } catch (cause) {
    if (cause.code !== 'ENOENT') throw cause;
    return { file, bytes: null, value: {}, sha256: null, mode: 0o600 };
  }
}
async function verify(before) {
  const current = await snapshot(before.file);
  if (current.sha256 !== before.sha256) throw error('CAS_MISMATCH', 'Preference store changed after inspection: ' + before.file);
}
async function privateWrite(file, bytes) {
  const handle = await fs.open(file, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
}
async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
function identity(stat) { return { dev: stat.dev, ino: stat.ino, uid: stat.uid }; }
async function ownedDirectory(file) {
  const stat = await fs.lstat(file);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== os.userInfo().uid)
    throw error('UNOWNED_EXTENSION_DIRECTORY', 'Extension directory must be an owned real directory: ' + file);
  if (await fs.realpath(file) !== file) throw error('EXTENSION_DIRECTORY_ESCAPE', 'Extension directory resolves outside its exact profile path: ' + file);
  return identity(stat);
}
async function inspect(options) {
  const { extensionId, browser } = options;
  uninstallPaths(extensionId);
  if (!browser || !['chrome', 'chromium', 'brave', 'edge'].includes(browser.family))
    throw error('INVALID_BROWSER', 'browser.family must identify the exact Chromium browser');
  absolute(browser.executable, 'browser.executable');
  const profile = await fs.realpath(absolute(options.profilePath, 'profilePath'));
  const stat = await fs.stat(profile);
  if (!stat.isDirectory() || stat.uid !== os.userInfo().uid) throw error('UNOWNED_PROFILE', 'Profile must be an owned directory');
  const snapshots = Object.fromEntries(await Promise.all(STORES.map(async name => [name, await snapshot(path.join(profile, name))])));
  if (!snapshots.Preferences.bytes) throw error('PROFILE_NOT_INITIALIZED', 'The existing profile must contain Preferences');
  const state = await profileProcessState(profile, browser);
  const writes = [], entries = [];
  for (const [store, before] of Object.entries(snapshots)) {
    for (const scope of [[], ['account_values']]) {
      const entry = get(before.value, [...scope, 'extensions', 'settings', extensionId]);
      if (entry !== undefined) {
        if (!dict(entry)) throw error('INVALID_EXTENSION_REGISTRATION', 'Target extension registration is not a dictionary');
        entries.push({ store, scope: scope.join('.'), version: entry.manifest?.version, location: entry.location });
      }
    }
    const after = removeExtensionRegistration(before.value, extensionId);
    if (after.paths.length) writes.push({ store, before, bytes: Buffer.from(JSON.stringify(after.value)), paths: after.paths });
  }
  const directories = [];
  for (const parent of ['Extensions', 'Local Extension Settings', 'Sync Extension Settings', 'Managed Extension Settings', 'Extension Rules']) {
    const target = path.join(profile, parent, extensionId);
    try { directories.push({ path: target, identity: await ownedDirectory(target), name: parent.replaceAll(' ', '_') }); }
    catch (cause) { if (cause.code !== 'ENOENT') throw cause; }
  }
  const publicPlan = { extensionId, profilePath: profile, userDataDir: state.userDataDir, closed: state.closed,
    blockers: state.blockers, processes: state.processes, entries, changes: writes.map(write => ({ store: write.store, paths: write.paths })),
    quarantineCandidates: directories.map(item => item.path),
    preservesSharedDatabasesAndUnpackedSources: true,
    recomputesNativeAuthenticators: false };
  return { profile, state, snapshots, writes, directories, publicPlan };
}

/** Remove one extension's native registration only while the exact browser profile is closed. */
export async function uninstallNativeProfileExtension(options) {
  const plan = await inspect(options);
  if (options.dryRun) return { ...plan.publicPlan, status: 'inspection' };
  if (!plan.state.closed) throw error(plan.state.blockers[0].code, plan.state.blockers.map(item => item.message).join('; '));
  const runId = randomUUID();
  const receiptPath = options.receiptPath ? absolute(options.receiptPath, 'receiptPath')
    : path.join(os.homedir(), '.local/share/bezbrowser/native-profile-uninstalls', runId, 'receipt.json');
  if (STORES.some(name => receiptPath === path.join(plan.profile, name)))
    throw error('INVALID_RECEIPT_PATH', 'Receipt cannot replace a preference store');
  const backupDir = path.join(plan.profile, '.bezbrowser-native-profile-uninstall-backups', runId);
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(path.dirname(receiptPath), { recursive: true, mode: 0o700 });
  const lockFile = path.join(plan.state.userDataDir, '.bezbrowser-native-profile-install.lock');
  let lock;
  try { lock = await fs.open(lockFile, 'wx', 0o600); }
  catch (cause) { if (cause.code === 'EEXIST') throw error('PROFILE_OPERATION_BUSY', 'Another native profile operation owns this user-data directory'); throw cause; }
  const receipt = { format: 'bezbrowser.native-profile-uninstall.v1', runId, startedAt: new Date().toISOString(),
    profilePath: plan.profile, userDataDir: plan.state.userDataDir, extensionId: options.extensionId,
    hostname: os.hostname(), uid: os.userInfo().uid, backupDir, status: 'prepared', changes: [], quarantined: [],
    recomputesNativeAuthenticators: false, preservesSharedDatabasesAndUnpackedSources: true };
  const committed = [], moved = [];
  let receiptCreated = false;
  async function saveReceipt() {
    const bytes = JSON.stringify(receipt, null, 2) + '\n';
    if (!receiptCreated) { await privateWrite(receiptPath, bytes); await syncDirectory(path.dirname(receiptPath)); receiptCreated = true; }
    else {
      const temporary = receiptPath + '.' + runId + '.tmp';
      await privateWrite(temporary, bytes); await fs.rename(temporary, receiptPath); await syncDirectory(path.dirname(receiptPath));
    }
  }
  async function checkClosed() {
    const state = await profileProcessState(plan.profile, options.browser);
    if (!state.closed) throw error(state.blockers[0].code, state.blockers.map(item => item.message).join('; '));
  }
  try {
    await lock.writeFile(JSON.stringify({ runId, pid: process.pid, operation: 'uninstall', profilePath: plan.profile }) + '\n'); await lock.sync();
    await checkClosed();
    for (const before of Object.values(plan.snapshots)) await verify(before);
    for (const write of plan.writes) {
      const backupPath = path.join(backupDir, write.store + '.before.json');
      await privateWrite(backupPath, write.before.bytes);
      write.temporary = write.before.file + '.bezbrowser-uninstall-' + runId + '.tmp';
      await privateWrite(write.temporary, write.bytes); await fs.chmod(write.temporary, write.before.mode);
      receipt.changes.push({ store: write.store, paths: write.paths, beforeSha256: write.before.sha256,
        afterSha256: sha256(write.bytes), backupPath });
    }
    await syncDirectory(backupDir);
    await saveReceipt();
    if (options.beforeCommit) await options.beforeCommit();
    await checkClosed();
    for (const before of Object.values(plan.snapshots)) await verify(before);
    for (const item of plan.directories) {
      await checkClosed();
      const current = await ownedDirectory(item.path);
      if (JSON.stringify(current) !== JSON.stringify(item.identity)) throw error('CAS_MISMATCH', 'Extension directory identity changed after inspection');
      const destination = path.join(backupDir, item.name + '-' + options.extensionId);
      await fs.rename(item.path, destination); moved.push({ ...item, destination });
      receipt.quarantined.push({ path: item.path, backupPath: destination });
      await syncDirectory(path.dirname(item.path)); await syncDirectory(backupDir); await saveReceipt();
    }
    for (const write of plan.writes) {
      await checkClosed(); await verify(write.before);
      await fs.rename(write.temporary, write.before.file); committed.push(write); await syncDirectory(plan.profile);
      if (sha256(await fs.readFile(write.before.file)) !== sha256(write.bytes)) throw error('CAS_MISMATCH', 'Written preference store changed during verification');
      if (options.afterStoreCommit) await options.afterStoreCommit({ store: write.store, file: write.before.file });
    }
    receipt.status = plan.publicPlan.entries.length ? 'uninstalled' : 'already-absent';
    receipt.finishedAt = new Date().toISOString(); await saveReceipt();
    return { ...plan.publicPlan, installed: false, enabled: false, status: receipt.status, runId, receiptPath, backupDir,
      quarantined: receipt.quarantined };
  } catch (cause) {
    receipt.status = 'failed'; receipt.error = { code: cause.code, message: cause.message }; receipt.rollback = [];
    for (const write of committed.reverse()) {
      try {
        await checkClosed();
        if (sha256(await fs.readFile(write.before.file)) !== sha256(write.bytes))
          throw error('CAS_MISMATCH', 'Store changed after uninstall; retaining backup instead of overwriting newer data');
        const temporary = write.before.file + '.bezbrowser-uninstall-rollback-' + runId;
        await privateWrite(temporary, write.before.bytes); await fs.chmod(temporary, write.before.mode);
        await fs.rename(temporary, write.before.file); await syncDirectory(plan.profile);
        receipt.rollback.push({ store: write.store, status: 'restored' });
      } catch (rollbackError) { receipt.rollback.push({ store: write.store, status: 'not-restored', error: rollbackError.message }); }
    }
    for (const item of moved.reverse()) {
      try {
        await checkClosed();
        try { await fs.lstat(item.path); throw error('CAS_MISMATCH', 'A newer directory exists at the original extension path'); }
        catch (existsError) { if (existsError.code !== 'ENOENT') throw existsError; }
        const current = await ownedDirectory(item.destination);
        if (JSON.stringify(current) !== JSON.stringify(item.identity)) throw error('CAS_MISMATCH', 'Quarantined directory identity changed');
        await fs.rename(item.destination, item.path); await syncDirectory(path.dirname(item.path));
        receipt.rollback.push({ path: item.path, status: 'restored' });
      } catch (rollbackError) { receipt.rollback.push({ path: item.path, status: 'not-restored', error: rollbackError.message }); }
    }
    receipt.rollbackFailed = receipt.rollback.some(item => item.status !== 'restored');
    receipt.finishedAt = new Date().toISOString();
    cause.receiptPath = receiptCreated ? receiptPath : undefined; cause.rollbackFailed = receipt.rollbackFailed;
    if (receiptCreated) { try { await saveReceipt(); } catch (receiptError) { cause.receiptError = receiptError.message; } }
    throw cause;
  } finally {
    const warnings = [];
    for (const write of plan.writes) if (write.temporary) {
      try { await fs.rm(write.temporary, { force: true }); } catch (cleanupError) { warnings.push(cleanupError.message); }
    }
    try { await lock.close(); } catch (cleanupError) { warnings.push(cleanupError.message); }
    try {
      if (JSON.parse(await fs.readFile(lockFile, 'utf8')).runId === runId) await fs.unlink(lockFile);
      else warnings.push('Native profile operation lock owner changed');
    } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') warnings.push(cleanupError.message); }
    if (warnings.length && receiptCreated) { receipt.cleanupWarnings = warnings; try { await saveReceipt(); } catch {} }
  }
}
async function main(args) {
  if (args.includes('--help')) {
    console.log('Usage: node scripts/uninstall-native-profile-extension.mjs --profile ABS --extension-id ID --browser-executable ABS [--browser-family chrome] [--receipt ABS] [--dry-run]');
    return;
  }
  const values = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry-run') values.dryRun = true;
    else if (['--profile', '--extension-id', '--browser-executable', '--browser-family', '--receipt'].includes(args[i]) && args[i + 1])
      values[args[i].slice(2)] = args[++i];
    else throw error('INVALID_ARGUMENT', 'Unknown or incomplete argument: ' + args[i]);
  }
  const result = await uninstallNativeProfileExtension({ profilePath: values.profile, extensionId: values['extension-id'],
    browser: { family: values['browser-family'] || 'chrome', executable: values['browser-executable'] },
    receiptPath: values.receipt, dryRun: values.dryRun });
  console.log(JSON.stringify(result, null, 2));
  if (result.blockers?.length) process.exitCode = 2;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main(process.argv.slice(2)).catch(cause => {
    console.error(JSON.stringify({ error: cause.message, code: cause.code, rollbackFailed: Boolean(cause.rollbackFailed),
      ...(cause.receiptPath ? { receiptPath: cause.receiptPath } : {}) })); process.exitCode = 1;
  });
