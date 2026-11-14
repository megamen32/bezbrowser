#!/usr/bin/env node
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const NATIVE_TEMPLATE_FORMAT = 'bezbrowser.native-profile-template.v1';
const STORES = ['Preferences', 'Secure Preferences'];
const FAMILIES = ['chrome', 'brave', 'edge', 'chromium'];
const INSTALLED_VIA_CDP = 1 << 15;
const execute = promisify(execFile);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const ensure = (condition, message) => { if (!condition) throw new Error(message); };

export function machineBinding() {
  const identity = {
    platform: process.platform, architecture: process.arch, hostname: os.hostname(),
    uid: os.userInfo().uid, home: os.homedir(),
  };
  return { identitySha256: sha256(JSON.stringify(identity)), hostnameHash: sha256(identity.hostname) };
}

export function nativeTemplatePaths(id) {
  ensure(/^[a-p]{32}$/.test(id), 'Invalid native extension id.');
  return [
    'extensions.settings.' + id,
    'protection.macs.extensions.settings.' + id,
    'protection.macs.extensions.settings_encrypted_hash.' + id,
    'extensions.ui.developer_mode',
    'protection.macs.extensions.ui.developer_mode',
    'protection.macs.extensions.ui.developer_mode_encrypted_hash',
  ];
}

function at(object, dotted) {
  let value = object;
  for (const key of dotted.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

export function collectNativeStores(documents, extension, platform = process.platform) {
  const allowed = nativeTemplatePaths(extension.id);
  const stores = {};
  let entryCount = 0, developerModeCount = 0;
  for (const name of STORES) {
    const document = documents[name];
    if (!document) continue;
    const values = {};
    for (const dotted of allowed) {
      const value = at(document, dotted);
      if (value === undefined) continue;
      if (dotted.startsWith('protection.')) {
        ensure(typeof value === 'string' && value.length > 0, 'Invalid native authenticator in ' + name + '.');
      }
      values[dotted] = structuredClone(value);
    }
    const entry = values[allowed[0]];
    if (entry !== undefined) {
      ensure(entry && typeof entry === 'object' && !Array.isArray(entry), 'Invalid native extension record.');
      ensure(Number.isInteger(entry.creation_flags) && !(entry.creation_flags & INSTALLED_VIA_CDP),
        'Native reload did not clear the temporary CDP installation flag.');
      ensure(entry.location === 4 && entry.path === extension.path, 'Native extension path or location changed.');
      const disabled = Array.isArray(entry.disable_reasons)
        ? entry.disable_reasons.some(reason => reason !== 0) : Boolean(entry.disable_reasons);
      const enabled = !disabled && (entry.state === undefined || entry.state === 1);
      ensure(enabled === (extension.enabled !== false),
        extension.enabled === false ? 'The native extension did not remain disabled.' : 'The native extension is disabled.');
      if (platform === 'darwin') {
        ensure(values[allowed[1]] && values[allowed[2]], 'Native extension authenticators are missing in ' + name + '.');
      }
      entryCount++;
    }
    if (Object.hasOwn(values, allowed[3])) {
      ensure(values[allowed[3]] === true, 'Native ordinary developer mode is not true.');
      if (platform === 'darwin') {
        ensure(values[allowed[4]] && values[allowed[5]], 'Native developer mode authenticators are missing in ' + name + '.');
      }
      developerModeCount++;
    }
    if (Object.keys(values).length) stores[name] = { values };
  }
  ensure(entryCount === 1, 'Expected exactly one native extension preference record.');
  ensure(developerModeCount > 0, 'The native ordinary developer mode preference is missing.');
  return stores;
}

async function fileDigest(filename) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

export function parseBrowserVersion(output) {
  const version = output.match(/\b\d+(?:\.\d+){2,3}\b/)?.[0];
  ensure(version, 'Could not read the browser version.');
  return version;
}

function browserFamily(output, executable) {
  const hint = output + ' ' + executable;
  if (/brave/i.test(hint)) return 'brave';
  if (/microsoft edge|msedge/i.test(hint)) return 'edge';
  if (/chromium/i.test(output) && !/google chrome/i.test(output)) return 'chromium';
  if (/chrome/i.test(hint)) return 'chrome';
  throw new Error('Browser family is unknown; supply --browser-family.');
}

async function browserIdentity(executable, family) {
  ensure(path.isAbsolute(executable || ''), '--browser-executable must be an absolute path.');
  const resolved = await fs.realpath(executable);
  ensure((await fs.stat(resolved)).isFile(), 'Browser executable is not a regular file.');
  const result = await execute(resolved, ['--version'], { timeout: 15_000, maxBuffer: 128 * 1024 });
  const versionOutput = (result.stdout.trim() || result.stderr.trim());
  const selectedFamily = family || browserFamily(versionOutput, resolved);
  ensure(FAMILIES.includes(selectedFamily), '--browser-family must be chrome, brave, edge or chromium.');
  return {
    family: selectedFamily, version: parseBrowserVersion(versionOutput), versionOutput,
    platform: process.platform, architecture: process.arch, executable: resolved,
    executableSha256: await fileDigest(resolved),
  };
}

function keyedExtensionId(manifest) {
  if (manifest.key === undefined) return undefined;
  ensure(typeof manifest.key === 'string' && manifest.key.length > 0, 'Manifest key is invalid.');
  const bytes = Buffer.from(manifest.key, 'base64');
  crypto.createPublicKey({ key: bytes, format: 'der', type: 'spki' });
  return sha256(bytes).slice(0, 32).replace(/[0-9a-f]/g, c => String.fromCharCode(97 + parseInt(c, 16)));
}

class NativeCdp {
  constructor(socket) {
    this.socket = socket;
    this.sequence = 0;
    this.pending = new Map();
    socket.addEventListener('message', event => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error('Native CDP ' + pending.method + ': ' + message.error.message));
      else pending.resolve(message.result);
    });
    socket.addEventListener('close', () => this.rejectPending(new Error('Owned browser CDP closed.')));
    socket.addEventListener('error', () => this.rejectPending(new Error('Owned browser CDP connection failed.')));
  }
  rejectPending(error) {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }
  static async connect(url) {
    const socket = new WebSocket(url);
    const cdp = new NativeCdp(socket);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(new Error('Owned browser CDP connection timed out.')); }, 10_000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Owned browser CDP connection failed.')); }, { once: true });
    });
    return cdp;
  }
  call(method, params = {}, sessionId) {
    ensure(this.socket.readyState === WebSocket.OPEN, 'Owned browser CDP is not open.');
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Native CDP timed out: ' + method));
      }, 15_000);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  close() {
    this.rejectPending(new Error('Native factory finished.'));
    if (this.socket.readyState < WebSocket.CLOSING) this.socket.close();
  }
}

async function waitFor(check, timeout, message, signal) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const value = await check();
    if (value) return value;
    await delay(100, undefined, { signal });
  }
  throw new Error(message);
}

async function evaluated(cdp, sessionId, expression) {
  const result = await cdp.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  ensure(!result.exceptionDetails, 'Native extension configuration failed: ' +
    (result.exceptionDetails?.exception?.description || result.exceptionDetails?.text || 'unknown error'));
  return result.result?.value;
}

async function closeOwnedBrowser(owned, { cleanup = false } = {}) {
  if (!owned) return undefined;
  if (!owned.exited) {
    try { await owned.cdp?.call('Browser.close'); } catch { /* Browser.close can close its own WebSocket first. */ }
    try {
      await waitFor(() => owned.exited, 15_000, 'Owned browser did not exit after Browser.close.');
    } catch (error) {
      if (!cleanup) throw error;
      owned.child.kill('SIGTERM');
      try { await waitFor(() => owned.exited, 3_000, 'Owned browser did not exit after SIGTERM.'); }
      catch { owned.child.kill('SIGKILL'); await waitFor(() => owned.exited, 3_000, 'Owned browser cleanup failed.'); }
    }
  }
  await owned.closed;
  owned.cdp?.close();
  if (!cleanup) ensure(owned.exitCode === 0 && !owned.signal, 'Owned browser did not exit cleanly; no template was published.');
  return { pid: owned.child.pid, exitCode: owned.exitCode, signal: owned.signal || null };
}

async function readNativePreferences(userDataDir) {
  const documents = {};
  for (const name of STORES) {
    const filename = path.join(userDataDir, 'Default', name);
    let bytes;
    try { bytes = await fs.readFile(filename); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    await delay(100);
    ensure(bytes.equals(await fs.readFile(filename)), 'Native preference files are still changing after browser exit.');
    documents[name] = JSON.parse(bytes);
  }
  return documents;
}

async function writePrivateTemplate(output, template) {
  ensure(path.isAbsolute(output || ''), '--output must be an absolute path.');
  await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
  const temporary = output + '.stage-' + crypto.randomUUID();
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(template, null, 2) + '\n');
      await handle.sync();
    } finally { await handle.close(); }
    await fs.link(temporary, output);
  } finally { await fs.rm(temporary, { force: true }); }
}

export async function createNativeProfileTemplate(options) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  ensure(major > 22 || (major === 22 && minor >= 13), 'Native template creation requires Node.js 22.13 or later.');
  ensure(['linux', 'darwin'].includes(process.platform), 'Native template creation supports Linux and macOS.');
  ensure(path.isAbsolute(options.extension || ''), '--extension must be an absolute path.');
  ensure(path.isAbsolute(options.output || ''), '--output must be an absolute path.');
  if (options.workDir) ensure(path.isAbsolute(options.workDir), '--work-dir must be an absolute path.');
  try { await fs.lstat(options.output); throw new Error('Output already exists; choose a new template path.'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const browser = await browserIdentity(options.browserExecutable, options.browserFamily);
  const extensionPath = await fs.realpath(options.extension);
  ensure((await fs.stat(extensionPath)).isDirectory(), 'Extension path is not a directory.');
  const manifestPath = path.join(extensionPath, 'manifest.json');
  const manifestBytes = await fs.readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes);
  ensure(typeof manifest.version === 'string', 'Extension manifest version is missing.');
  const expectedId = keyedExtensionId(manifest);
  const workDirectory = options.workDir || os.tmpdir();
  await fs.mkdir(workDirectory, { recursive: true, mode: 0o700 });
  const temporary = await fs.mkdtemp(path.join(workDirectory, '.bezbrowser-native-template-'));
  await fs.chmod(temporary, 0o700);
  const userDataDir = path.join(temporary, 'user-data');
  let owned, template;
  try {
    options.signal?.throwIfAborted();
    const log = await fs.open(path.join(temporary, 'browser.log'), 'wx', 0o600);
    const argv = ['--user-data-dir=' + userDataDir, '--headless=new', '--no-first-run',
      '--no-default-browser-check', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      'about:blank'];
    const child = spawn(browser.executable, argv, { stdio: ['ignore', log.fd, log.fd] });
    owned = { child, exited: false };
    owned.closed = new Promise(resolve => {
      child.once('error', error => { owned.spawnError = error; owned.exited = true; });
      child.once('exit', (code, signal) => { owned.exitCode = code; owned.signal = signal; owned.exited = true; });
      child.once('close', resolve);
    });
    await log.close();
    const abort = () => { if (!owned.exited) child.kill('SIGTERM'); };
    options.signal?.addEventListener('abort', abort, { once: true });
    owned.removeAbortListener = () => options.signal?.removeEventListener('abort', abort);
    const endpoint = await waitFor(async () => {
      if (owned.exited) throw new Error('Owned browser exited before CDP became ready.');
      let portFile;
      try { portFile = await fs.readFile(path.join(userDataDir, 'DevToolsActivePort'), 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      const [port, address] = portFile.trim().split(/\r?\n/);
      if (!/^\d{1,5}$/.test(port) || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(address || '')) return false;
      ensure(Number(port) > 0 && Number(port) < 65536, 'Invalid owned browser CDP port.');
      return 'ws://127.0.0.1:' + port + address;
    }, 20_000, 'Owned browser CDP did not become ready.', options.signal);
    const cdp = owned.cdp = await NativeCdp.connect(endpoint);
    const version = await cdp.call('Browser.getVersion');
    browser.product = version.product;
    const { targetId } = await cdp.call('Target.createTarget', { url: 'chrome://extensions/' });
    const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
    await cdp.call('Runtime.enable', {}, sessionId);
    await waitFor(async () => (await evaluated(cdp, sessionId,
      "typeof globalThis.chrome?.developerPrivate?.getProfileConfiguration === 'function'")) === true,
    15_000, 'Native extension configuration API did not become ready.', options.signal);
    const before = await evaluated(cdp, sessionId, 'chrome.developerPrivate.getProfileConfiguration()');
    ensure(before?.canLoadUnpacked === true, 'Native browser policy does not allow unpacked extensions.');
    ensure(!(before.isDeveloperModeControlledByPolicy && !before.inDeveloperMode),
      'Native browser policy does not allow developer mode.');
    const loaded = await cdp.call('Extensions.loadUnpacked', { path: extensionPath });
    ensure(/^[a-p]{32}$/.test(loaded.id || ''), 'Native browser did not return an extension id.');
    if (expectedId) ensure(loaded.id === expectedId, 'Native extension id does not match the manifest public key.');
    await evaluated(cdp, sessionId,
      'chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true})');
    const reloadError = await evaluated(cdp, sessionId,
      'chrome.developerPrivate.reload(' + JSON.stringify(loaded.id) +
      ',{failQuietly:true,populateErrorForUnpacked:true})');
    ensure(reloadError == null, 'Native browser could not reload the unpacked extension.');
    const after = await evaluated(cdp, sessionId, 'chrome.developerPrivate.getProfileConfiguration()');
    ensure(after?.canLoadUnpacked === true && after.inDeveloperMode === true,
      'Native developer mode did not become active.');
    const enabled = options.enabled !== false;
    if (!enabled) await evaluated(cdp, sessionId,
      'chrome.management.setEnabled(' + JSON.stringify(loaded.id) + ',false)');
    const extensions = (await cdp.call('Extensions.getExtensions')).extensions;
    const live = extensions?.find(extension => extension.id === loaded.id);
    ensure(live?.enabled === enabled && live.path === extensionPath, 'Native extension did not retain its requested enabled state at its final path.');
    options.signal?.throwIfAborted();
    const browserExit = await closeOwnedBrowser(owned);
    const documents = await readNativePreferences(userDataDir);
    const extension = { id: loaded.id, path: extensionPath, manifestSha256: sha256(manifestBytes), version: manifest.version, enabled };
    ensure(await fileDigest(browser.executable) === browser.executableSha256, 'Browser executable changed during native template creation.');
    ensure((await fs.readFile(manifestPath)).equals(manifestBytes), 'Extension manifest changed during native template creation.');
    template = {
      format: NATIVE_TEMPLATE_FORMAT, createdAt: new Date().toISOString(), browser,
      machine: machineBinding(), extension, sourceUserDataDir: userDataDir, sourceProfileDirectory: 'Default',
      stores: collectNativeStores(documents, extension),
      provenance: {
        method: 'native-developer-private-reload',
        policyCheck: { canLoadUnpacked: before.canLoadUnpacked,
          inDeveloperMode: before.inDeveloperMode,
          isDeveloperModeControlledByPolicy: before.isDeveloperModeControlledByPolicy },
        browserExit, temporaryProfileRemoved: true,
      },
    };
  } finally {
    if (owned) { owned.removeAbortListener?.(); await closeOwnedBrowser(owned, { cleanup: true }); }
    await fs.rm(temporary, { recursive: true, force: true });
  }
  options.signal?.throwIfAborted();
  await writePrivateTemplate(options.output, template);
  return { output: options.output, format: template.format, extensionId: template.extension.id,
    browser: { family: browser.family, version: browser.version }, browserExit: template.provenance.browserExit,
    temporaryProfileRemoved: true };
}

const USAGE = 'Usage: node scripts/create-native-profile-template.mjs\\n' +
  '  --browser-executable ABS --extension ABS --output ABS\\n' +
  '  [--browser-family chrome|brave|edge|chromium] [--work-dir ABS] [--disabled]\\n\\n' +
  'Creates a private native template using a new temporary profile of the same browser.\\n' +
  'The extension path must be its final installation path. The temporary browser closes\\n' +
  'before export. No existing browser profile is opened or changed. Node.js 22.13+ required.\\n';

if (process.argv[1] && await fs.realpath(process.argv[1]).catch(() => '') === fileURLToPath(import.meta.url)) {
  const abort = new AbortController();
  const interrupt = () => abort.abort(new Error('Native template creation interrupted.'));
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  try {
    const { values } = parseArgs({ options: {
      'browser-executable': { type: 'string' }, extension: { type: 'string' }, output: { type: 'string' },
      'browser-family': { type: 'string' }, 'work-dir': { type: 'string' }, disabled: { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) console.log(USAGE.replaceAll('\\n', '\n'));
    else console.log(JSON.stringify(await createNativeProfileTemplate({
      browserExecutable: values['browser-executable'], extension: values.extension, output: values.output,
      browserFamily: values['browser-family'], workDir: values['work-dir'], enabled: !values.disabled, signal: abort.signal,
    }), null, 2));
  } catch (error) { console.error('bezbrowser native template: ' + error.message); process.exitCode = 1; }
  finally { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt); }
}
