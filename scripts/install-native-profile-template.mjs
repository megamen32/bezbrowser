#!/usr/bin/env node
import fs from 'node:fs/promises';
import {createReadStream, readlinkSync} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

export const FORMAT = 'bezbrowser.native-profile-template.v1';
const STORES = ['Preferences', 'Secure Preferences'];
const MODE = ['extensions', 'ui', 'developer_mode'];
const ACCOUNT_MODE = ['account_values', ...MODE];
const sha256 = value => createHash('sha256').update(value).digest('hex');
const clone = value => structuredClone(value);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const get = (object, parts) => parts.reduce((value, key) => value?.[key], object);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function set(objectValue, parts, value) {
  let current = objectValue;
  for (const key of parts.slice(0, -1)) {
    if (!own(current, key)) current[key] = {};
    if (!object(current[key])) throw new Error('Expected a dictionary at ' + parts.join('.'));
    current = current[key];
  }
  current[parts.at(-1)] = clone(value);
}
function absolute(value, name) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error(name + ' must be an absolute path');
  return path.resolve(value);
}
export function machineBinding() {
  const identity = {platform: process.platform, architecture: process.arch, hostname: os.hostname(), uid: os.userInfo().uid, home: os.homedir()};
  return {platform: identity.platform, hostnameHash: sha256(identity.hostname), identitySha256: sha256(JSON.stringify(identity))};
}
export function allowedPaths(extensionId) {
  return [
    'extensions.settings.' + extensionId,
    'protection.macs.extensions.settings.' + extensionId,
    'protection.macs.extensions.settings_encrypted_hash.' + extensionId,
    'extensions.ui.developer_mode',
    'protection.macs.extensions.ui.developer_mode',
    'protection.macs.extensions.ui.developer_mode_encrypted_hash',
    'account_values.extensions.ui.developer_mode',
    'protection.macs.account_values.extensions.ui.developer_mode',
    'protection.macs.account_values.extensions.ui.developer_mode_encrypted_hash',
  ];
}
function authPaths(valuePath) {
  const parts = valuePath.split('.');
  const key = parts.at(-1);
  if (parts[0] === 'extensions' && parts[1] === 'settings') return [
    'protection.macs.extensions.settings.' + key,
    'protection.macs.extensions.settings_encrypted_hash.' + key,
  ];
  return ['protection.macs.' + valuePath, 'protection.macs.' + valuePath + '_encrypted_hash'];
}
export function validateTemplate(template) {
  if (!object(template) || template.format !== FORMAT) throw new Error('Unsupported native profile template format');
  const id = template.extension?.id;
  if (!/^[a-p]{32}$/.test(id ?? '')) throw new Error('Template extension ID must contain 32 characters a-p');
  if (!['chrome', 'chromium', 'brave', 'edge'].includes(template.browser?.family)) throw new Error('Unsupported browser family');
  if (!/^\d+(?:\.\d+){2,3}$/.test(template.browser.version ?? '') || typeof template.extension.version !== 'string') throw new Error('Template browser and extension versions are missing');
  absolute(template.browser.executable, 'browser.executable');
  absolute(template.extension.path, 'extension.path');
  for (const value of [template.browser.executableSha256, template.extension.manifestSha256, template.machine?.identitySha256, template.machine?.hostnameHash]) {
    if (!/^[a-f0-9]{64}$/.test(value ?? '')) throw new Error('Template binding must contain SHA-256 hex digests');
  }
  if (!object(template.stores)) throw new Error('Template stores are missing');
  const allowed = new Set(allowedPaths(id));
  const seen = new Map();
  for (const [store, item] of Object.entries(template.stores)) {
    if (!STORES.includes(store) || !object(item?.values)) throw new Error('Unknown template preference store');
    for (const [key, value] of Object.entries(item.values)) {
      if (!allowed.has(key)) throw new Error('Template contains an unsupported path: ' + key);
      if (seen.has(key)) throw new Error('A template value occurs in multiple stores: ' + key);
      seen.set(key, {store, value});
      if (key.startsWith('protection.') && (typeof value !== 'string' || value.length === 0)) throw new Error('Native authenticator must be a nonempty string');
    }
  }
  const entryPath = 'extensions.settings.' + id;
  const entry = seen.get(entryPath)?.value;
  if (!object(entry) || !Number.isInteger(entry.creation_flags) || entry.creation_flags < 0 || (entry.creation_flags & 32768) !== 0) throw new Error('Template must contain a native permanent extension, without INSTALLED_VIA_CDP');
  if (entry.location !== 4 || entry.path !== template.extension.path) throw new Error('Template must retain its exact native unpacked extension path and location');
  const disabled = Array.isArray(entry.disable_reasons) ? entry.disable_reasons.some(reason => reason !== 0) : Boolean(entry.disable_reasons);
  const enabled = !disabled && (entry.state === undefined || entry.state === 1);
  if (template.extension.enabled !== undefined && typeof template.extension.enabled !== 'boolean') throw new Error('Template enabled state must be boolean');
  if (enabled !== (template.extension.enabled !== false)) throw new Error('Template extension enabled/disabled state does not match the native record');
  if (seen.get(MODE.join('.'))?.value !== true) throw new Error('Template requires native ordinary-scope Developer Mode TRUE');
  if (seen.has(ACCOUNT_MODE.join('.')) && seen.get(ACCOUNT_MODE.join('.')).value !== true) throw new Error('Optional account-scope Developer Mode must be TRUE');
  const protectedPlatform = template.browser.platform === 'darwin' || template.browser.platform === 'win32';
  for (const valuePath of [entryPath, MODE.join('.'), ACCOUNT_MODE.join('.')]) {
    const value = seen.get(valuePath);
    const authenticators = authPaths(valuePath);
    if (!value) {
      if (authenticators.some(key => seen.has(key))) throw new Error('Orphan or cross-scope authenticator: ' + valuePath);
      continue;
    }
    for (const key of authenticators) {
      const auth = seen.get(key);
      if (protectedPlatform && !auth) throw new Error('Protected platform requires both native authenticators: ' + key);
      if (auth && auth.store !== value.store) throw new Error('Value and authenticator must remain in the same native store: ' + key);
    }
  }
  return template;
}
// A plain MAC is bound to the machine and survives the move out of the temporary
// template profile. An `*_encrypted_hash` authenticator is bound to the profile
// directory that produced it, and Chrome 159+ demands trustworthy ones for an
// unpacked extension in the default user-data directory: it turns Developer Mode
// off and erases the extension about ten seconds after startup, without any
// visible error. A template is always made in a temporary directory, so there it
// can only ever feed another temporary directory.
export const FOREIGN_AUTHENTICATORS_SINCE = 159;
export function templateAppliesTo({defaultDataDir, browserMajor}) {
  return !defaultDataDir || browserMajor < FOREIGN_AUTHENTICATORS_SINCE;
}
export function mergeStore(original, values) {
  if (!object(original)) throw new Error('Preference store must be a JSON dictionary');
  const result = clone(original);
  for (const [key, value] of Object.entries(values)) set(result, key.split('.'), value);
  return result;
}
async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
function versionOf(executable) {
  const output = execFileSync(executable, ['--version'], {encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024}).trim();
  return output.match(/\b\d+(?:\.\d+){2,3}\b/)?.[0];
}
async function loadTemplate(templatePath) {
  const file = absolute(templatePath, 'template');
  const bytes = await fs.readFile(file);
  const template = validateTemplate(JSON.parse(bytes));
  const binding = machineBinding();
  if (template.browser.platform !== process.platform || template.browser.architecture !== process.arch || template.machine.identitySha256 !== binding.identitySha256 || template.machine.hostnameHash !== binding.hostnameHash) throw new Error('Template belongs to a different host, OS user, platform, or architecture; create a native template here');
  if (await fs.realpath(template.browser.executable) !== template.browser.executable || await hashFile(template.browser.executable) !== template.browser.executableSha256) throw new Error('Browser executable changed; regenerate the native template with this browser');
  if (versionOf(template.browser.executable) !== template.browser.version) throw new Error('Browser version does not match the native template');
  const manifestFile = path.join(template.extension.path, 'manifest.json');
  if (await hashFile(manifestFile) !== template.extension.manifestSha256) throw new Error('Extension path or manifest changed; regenerate the native template');
  if (JSON.parse(await fs.readFile(manifestFile, 'utf8')).version !== template.extension.version) throw new Error('Extension version does not match the native template');
  return {template, templateSha256: sha256(bytes), templatePath: file};
}
function processRows() {
  return execFileSync('ps', ['-axo', 'pid=,uid=,command='], {encoding: 'utf8', maxBuffer: 8 * 1024 * 1024}).split('\n').map(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    return match ? {pid: Number(match[1]), uid: Number(match[2]), command: match[3]} : null;
  }).filter(Boolean).map(row => process.platform === 'linux' && row.uid === os.userInfo().uid ? {...row, program: linuxProgram(row.pid)} : row);
}
// An updated package leaves the running program behind as a deleted file.
function linuxProgram(pid) {
  try { return readlinkSync('/proc/' + pid + '/exe').replace(/ \(deleted\)$/, ''); } catch { return undefined; }
}
// The Linux launcher of Chrome starts it under the launcher's own name, so the command line alone does not name the program.
const runsBrowser = (row, executable) => row.program === executable || row.command === executable || row.command.startsWith(executable + ' ');
function defaultDataDirs(browser) {
  const home = os.homedir();
  if (process.platform === 'darwin') return {
    chrome: ['Google/Chrome', 'Google/Chrome for Testing'], chromium: ['Chromium'], brave: ['BraveSoftware/Brave-Browser'], edge: ['Microsoft Edge'],
  }[browser.family].map(name => path.join(home, 'Library/Application Support', name));
  const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return {chrome: ['google-chrome', 'google-chrome-for-testing'], chromium: ['chromium'], brave: ['BraveSoftware/Brave-Browser'], edge: ['microsoft-edge']}[browser.family].map(name => path.join(config, name));
}
export const usesDefaultDataDir = (userDataDir, browser) => defaultDataDirs(browser).includes(userDataDir);
export async function profileProcessState(profilePath, browser, rows = processRows()) {
  const userDataDir = path.dirname(absolute(profilePath, 'profile'));
  const blockers = [];
  const processes = rows.filter(row => {
    if (row.uid !== os.userInfo().uid || !runsBrowser(row, browser.executable)) return false;
    if (/\s--type(?:=|\s)/.test(row.command)) return false;
    const candidates = ['--user-data-dir=' + userDataDir, '--user-data-dir ' + userDataDir, '--user-data-dir="' + userDataDir + '"', "--user-data-dir='" + userDataDir + "'"];
    if (candidates.some(candidate => {
      const offset = row.command.indexOf(candidate);
      return offset >= 0 && (offset === 0 || /\s/.test(row.command[offset - 1])) && (offset + candidate.length === row.command.length || /\s/.test(row.command[offset + candidate.length]));
    })) return true;
    return !row.command.includes('--user-data-dir') && defaultDataDirs(browser).includes(userDataDir);
  }).map(({pid}) => ({pid}));
  if (processes.length) blockers.push({code: 'LIVE_PROFILE', message: 'Browser processes still use this user-data directory: ' + processes.map(item => item.pid).join(', ')});
  const lock = path.join(userDataDir, 'SingletonLock');
  try {
    const target = await fs.readlink(lock);
    const match = target.match(/^(.*)-(\d+)$/);
    if (!match) blockers.push({code: 'PROFILE_LOCK_UNVERIFIED', message: 'Unrecognized Chrome SingletonLock owner'});
    else if (match[1] !== os.hostname()) blockers.push({code: 'PROFILE_LOCK_UNVERIFIED', message: 'Chrome SingletonLock belongs to another hostname: ' + match[1]});
    else {
      const pid = Number(match[2]);
      try { process.kill(pid, 0); blockers.push({code: 'LIVE_PROFILE', message: 'Chrome SingletonLock owner is alive: ' + pid}); }
      catch (error) { if (error.code !== 'ESRCH') blockers.push({code: 'PROFILE_LOCK_UNVERIFIED', message: 'Cannot verify Chrome SingletonLock owner: ' + pid}); }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') blockers.push({code: 'PROFILE_LOCK_UNVERIFIED', message: 'Cannot read Chrome SingletonLock: ' + error.code});
  }
  return {userDataDir, closed: blockers.length === 0, blockers, processes};
}
async function snapshot(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.uid !== os.userInfo().uid) throw new Error('Preference store is not an owned regular file: ' + file);
    const bytes = await fs.readFile(file);
    return {file, bytes, sha256: sha256(bytes), value: JSON.parse(bytes), mode: stat.mode & 0o777};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {file, bytes: null, sha256: null, value: {}, mode: 0o600};
  }
}
async function planInstall({templatePath, profilePath}) {
  const loaded = await loadTemplate(templatePath);
  const profile = await fs.realpath(absolute(profilePath, 'profile'));
  const profileStat = await fs.stat(profile);
  if (!profileStat.isDirectory() || profileStat.uid !== os.userInfo().uid) throw new Error('Profile must be an owned directory');
  const snapshots = Object.fromEntries(await Promise.all(STORES.map(async store => [store, await snapshot(path.join(profile, store))])));
  const template = loaded.template;
  const state = await profileProcessState(profile, template.browser);
  const defaultDataDir = usesDefaultDataDir(state.userDataDir, template.browser);
  const browserMajor = Number(String(template.browser.version).split('.')[0]);
  const accountDeveloperModeFalse = STORES.some(store => get(snapshots[store].value, ACCOUNT_MODE) === false);
  const hasAccountTemplate = Object.values(template.stores).some(item => item.values[ACCOUNT_MODE.join('.')] === true);
  const missingAccountScope = accountDeveloperModeFalse && !hasAccountTemplate;
  const blockers = [...state.blockers];
  if (missingAccountScope) blockers.push({code: 'ACCOUNT_DEVELOPER_MODE_FALSE', message: 'The profile has account-scope Developer Mode FALSE. Supply native account_values.extensions.ui.developer_mode TRUE with its exact same-scope authenticators from this browser; ordinary-scope signatures cannot replace it'});
  if (!templateAppliesTo({defaultDataDir, browserMajor})) blockers.push({code: 'NATIVE_TEMPLATE_FOREIGN_AUTHENTICATORS', message: 'Chrome ' + browserMajor + ' binds the encrypted authenticators of an unpacked extension to the profile that created them, and a template is created in a temporary profile. Chrome would erase the extension about ten seconds after startup. Install it through the open Chrome instead: browser_extensions action:"install" without lifecycle. Files at a path that is already registered are updated with action:"update"'});
  const writes = [];
  for (const [store, item] of Object.entries(template.stores)) {
    const before = snapshots[store];
    // Native migrations can leave authenticators after moving their values.
    // validateTemplate pairs every imported authenticator with its protected
    // value in this store, so only those values can conflict across stores.
    for (const key of Object.keys(item.values).filter(key => !key.startsWith('protection.macs.'))) {
      if (STORES.some(other => other !== store && get(snapshots[other].value, key.split('.')) !== undefined)) blockers.push({code: 'PREF_STORE_CONFLICT', message: 'Preference exists in a different native store; initialize this profile with the matching browser before importing: ' + key});
    }
    const id = template.extension.id;
    for (const authName of ['settings', 'settings_encrypted_hash']) {
      if (!own(item.values, 'protection.macs.extensions.' + authName + '.' + id)) continue;
      const existing = get(before.value, ['extensions', 'settings']) ?? {};
      const auth = get(before.value, ['protection', 'macs', 'extensions', authName]) ?? {};
      for (const otherId of Object.keys(existing)) {
        if (otherId !== id && typeof auth[otherId] !== 'string') blockers.push({code: 'AUTH_MIGRATION_REQUIRED', message: 'Native authenticator migration is incomplete for another extension; start and close this browser once before importing'});
      }
    }
    const after = mergeStore(before.value, item.values);
    const changedPaths = Object.keys(item.values).filter(key => !equal(get(before.value, key.split('.')), item.values[key]));
    if (changedPaths.length) writes.push({store, before, after, bytes: Buffer.from(JSON.stringify(after)), paths: changedPaths});
  }
  const publicPlan = {profilePath: profile, userDataDir: state.userDataDir, defaultDataDir, closed: state.closed, blockers: [...new Map(blockers.map(item => [item.code + ':' + item.message, item])).values()], processes: state.processes, accountDeveloperModeFalse, missingAccountScope, noop: writes.length === 0, changes: writes.map(item => ({store: item.store, paths: item.paths}))};
  return {...loaded, profile, snapshots, writes, publicPlan};
}
export async function inspectProfile(options) { return (await planInstall(options)).publicPlan; }
async function writePrivate(file, value) {
  const handle = await fs.open(file, 'wx', 0o600);
  try { await handle.writeFile(value); await handle.sync(); } finally { await handle.close(); }
}
async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
export async function verifySnapshot(before) {
  const current = await snapshot(before.file);
  if (current.sha256 !== before.sha256) throw new Error('CAS mismatch: preference store changed after inspection: ' + before.file);
}
export async function installTemplate({templatePath, profilePath, receiptPath, beforeCommit, afterStoreCommit}) {
  const plan = await planInstall({templatePath, profilePath});
  if (plan.publicPlan.blockers.length) {
    const error = new Error(plan.publicPlan.blockers.map(item => item.message).join('; '));
    error.code = plan.publicPlan.blockers[0].code; error.rollbackFailed = false; throw error;
  }
  const runId = randomUUID();
  const requestedReceipt = receiptPath ? absolute(receiptPath, 'receipt') : null;
  const backupDir = requestedReceipt ? path.join(path.dirname(requestedReceipt), '.native-profile-install-backups', runId) : path.join(os.homedir(), '.local/share/bezbrowser/native-profile-installs', runId);
  await fs.mkdir(backupDir, {recursive: true, mode: 0o700});
  const receiptFile = requestedReceipt ?? path.join(backupDir, 'receipt.json');
  if (STORES.some(store => receiptFile === path.join(plan.profile, store))) throw new Error('Receipt cannot replace a browser preference store');
  await fs.mkdir(path.dirname(receiptFile), {recursive: true, mode: 0o700});
  const lockFile = path.join(plan.publicPlan.userDataDir, '.bezbrowser-native-profile-install.lock');
  let lock;
  try { lock = await fs.open(lockFile, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('Another native profile import owns the user-data directory: ' + lockFile); throw error; }
  const receipt = {format: 'bezbrowser.native-profile-install.v1', runId, startedAt: new Date().toISOString(), templatePath: plan.templatePath, templateSha256: plan.templateSha256, profilePath: plan.profile, userDataDir: plan.publicPlan.userDataDir, extensionId: plan.template.extension.id, backupDir, status: 'prepared', changes: []};
  const committed = [];
  let receiptCreated = false;
  async function saveReceipt() {
    const bytes = JSON.stringify(receipt, null, 2) + '\n';
    if (!receiptCreated) { await writePrivate(receiptFile, bytes); receiptCreated = true; }
    else {
      const temp = receiptFile + '.' + runId + '.tmp'; await writePrivate(temp, bytes); await fs.rename(temp, receiptFile); await syncDirectory(path.dirname(receiptFile));
    }
  }
  async function checkClosed() {
    const state = await profileProcessState(plan.profile, plan.template.browser);
    if (!state.closed) { const error = new Error(state.blockers.map(item => item.message).join('; ')); error.code = state.blockers[0].code; throw error; }
  }
  try {
    await lock.writeFile(JSON.stringify({runId, pid: process.pid, profilePath: plan.profile}) + '\n'); await lock.sync();
    await checkClosed();
    for (const before of Object.values(plan.snapshots)) await verifySnapshot(before);
    for (const write of plan.writes) {
      const backupPath = write.before.bytes ? path.join(backupDir, write.store + '.before.json') : null;
      if (backupPath) await writePrivate(backupPath, write.before.bytes);
      write.temp = write.before.file + '.bezbrowser-' + runId + '.tmp';
      await writePrivate(write.temp, write.bytes); await fs.chmod(write.temp, write.before.mode);
      receipt.changes.push({store: write.store, paths: write.paths, beforeSha256: write.before.sha256, afterSha256: sha256(write.bytes), backupPath});
    }
    await saveReceipt();
    if (beforeCommit) await beforeCommit();
    await checkClosed();
    for (const before of Object.values(plan.snapshots)) await verifySnapshot(before);
    for (const write of plan.writes) {
      await checkClosed(); await verifySnapshot(write.before);
      await fs.rename(write.temp, write.before.file); committed.push(write);
      await syncDirectory(plan.profile);
      if (sha256(await fs.readFile(write.before.file)) !== sha256(write.bytes)) throw new Error('Written preference store changed during verification');
      if (afterStoreCommit) await afterStoreCommit({store: write.store, file: write.before.file});
    }
    receipt.status = plan.writes.length ? 'installed' : 'already-present';
    receipt.finishedAt = new Date().toISOString(); await saveReceipt();
    return {...plan.publicPlan, status: receipt.status, receiptPath: receiptFile, backupDir, runId};
  } catch (error) {
    receipt.status = 'failed'; receipt.error = error.message; receipt.rollback = [];
    for (const write of committed.reverse()) {
      try {
        await checkClosed();
        if (sha256(await fs.readFile(write.before.file)) !== sha256(write.bytes)) throw new Error('Store changed after import; retaining the backup instead of overwriting it');
        if (write.before.bytes) {
          const temp = write.before.file + '.bezbrowser-rollback-' + runId; await writePrivate(temp, write.before.bytes); await fs.chmod(temp, write.before.mode); await fs.rename(temp, write.before.file);
        } else await fs.unlink(write.before.file);
        receipt.rollback.push({store: write.store, status: 'restored'});
      } catch (rollbackError) { receipt.rollback.push({store: write.store, status: 'not-restored', error: rollbackError.message}); }
    }
    receipt.rollbackFailed = receipt.rollback.some(item => item.status !== 'restored');
    receipt.finishedAt = new Date().toISOString();
    error.receiptPath = receiptCreated ? receiptFile : undefined;
    error.rollbackFailed = receipt.rollbackFailed;
    if (receiptCreated) { try { await saveReceipt(); } catch (receiptError) { error.receiptError = receiptError.message; } }
    throw error;
  } finally {
    const cleanupWarnings = [];
    for (const write of plan.writes) if (write.temp) {
      try { await fs.rm(write.temp, {force: true}); } catch (error) { cleanupWarnings.push(error.message); }
    }
    try { await lock.close(); } catch (error) { cleanupWarnings.push(error.message); }
    try {
      if (JSON.parse(await fs.readFile(lockFile, 'utf8')).runId === runId) await fs.unlink(lockFile);
      else cleanupWarnings.push('Import lock owner changed; leaving its lock intact');
    } catch (error) { if (error.code !== 'ENOENT') cleanupWarnings.push(error.message); }
    if (cleanupWarnings.length && receiptCreated) {
      receipt.cleanupWarnings = cleanupWarnings;
      try { await saveReceipt(); } catch { /* Preserve the primary outcome and its existing receipt. */ }
    }
  }
}
async function main(args) {
  if (args.includes('--help')) { console.log('Usage: node scripts/install-native-profile-template.mjs --template ABS --profile ABS [--receipt ABS] [--dry-run]'); return; }
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--dry-run') options.dryRun = true;
    else if (['--template', '--profile', '--receipt'].includes(argument) && args[index + 1]) options[argument.slice(2)] = args[++index];
    else throw new Error('Unknown or incomplete argument: ' + argument);
  }
  const input = {templatePath: options.template, profilePath: options.profile, receiptPath: options.receipt};
  const result = options.dryRun ? await inspectProfile(input) : await installTemplate(input);
  console.log(JSON.stringify(result, null, 2));
  if (result.blockers?.length) process.exitCode = 2;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main(process.argv.slice(2)).catch(error => {
  console.error(JSON.stringify({error: error.message, code: error.code, rollbackFailed: Boolean(error.rollbackFailed), ...(error.receiptPath ? {receiptPath: error.receiptPath} : {})})); process.exitCode = 1;
});
