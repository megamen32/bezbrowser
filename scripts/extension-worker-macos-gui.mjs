// A transient launchd job gives an SSH-triggered worker the logged-in user's
// actual GUI security session. It does not install a persistent LaunchAgent.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const execute = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const failure = (code, message, details) => ({ ok: false, error: { code, message, ...(details ? { details } : {}) } });
const unknown = (message, details = {}) => failure('OUTCOME_UNKNOWN', message,
  { outcomeUnknown: true, actionMayHaveOccurred: true, ...details });
const terminal = response => response && typeof response.ok === 'boolean' && response.error?.details?.outcomeUnknown !== true;
function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
  return value;
}

async function privateDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.uid !== os.userInfo().uid) throw new Error('GUI executor state directory must belong to the browser user.');
  await fs.chmod(directory, 0o700);
}

async function readJson(filename) {
  try {
    const info = await fs.lstat(filename);
    if (!info.isFile() || info.uid !== os.userInfo().uid || info.size > 8 * 1024 * 1024) throw new Error('Invalid GUI executor state file.');
    return JSON.parse(await fs.readFile(filename, 'utf8'));
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function writePrivate(filename, text, exclusive = false) {
  const handle = await fs.open(filename, exclusive ? 'wx' : 'w', 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
}

async function writeReceipt(filename, value) {
  const temporary = filename + '.stage-' + randomUUID();
  try {
    await writePrivate(temporary, JSON.stringify(value, null, 2) + '\n', true);
    await fs.rename(temporary, filename);
    const directory = await fs.open(path.dirname(filename), 'r');
    try { await directory.sync(); } catch (error) { if (!['EINVAL', 'ENOTSUP'].includes(error.code)) throw error; }
    finally { await directory.close(); }
  } finally { await fs.rm(temporary, { force: true }); }
}

const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
export function guiWorkerPlist({ label, nodePath, workerPath, inputPath, outputPath, errorPath }) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0"><dict>' +
    '<key>Label</key><string>' + xml(label) + '</string>' +
    '<key>ProgramArguments</key><array><string>' + xml(nodePath) + '</string><string>' + xml(workerPath) + '</string></array>' +
    '<key>EnvironmentVariables</key><dict><key>BEZBROWSER_WORKER_GUI_CHILD</key><string>1</string></dict>' +
    '<key>RunAtLoad</key><true/><key>AbandonProcessGroup</key><true/>' +
    // Profile selection uses the logged-in user's System Events session.
    '<key>ProcessType</key><string>Interactive</string>' +
    '<key>StandardInPath</key><string>' + xml(inputPath) + '</string>' +
    '<key>StandardOutPath</key><string>' + xml(outputPath) + '</string>' +
    '<key>StandardErrorPath</key><string>' + xml(errorPath) + '</string>' +
    '</dict></plist>\n';
}

function pathsFor(request, bindingKey) {
  const root = request.stateDir || path.join(os.homedir(), '.local/share/bezbrowser/extension-manager');
  if (!path.isAbsolute(root)) throw new Error('GUI stateDir must be absolute.');
  const id = hash(bindingKey + '\0' + request.requestId);
  const directory = path.join(root, 'gui-executions', id);
  return { directory, receipt: path.join(directory, 'receipt.json'), input: path.join(directory, 'request.json'),
    output: path.join(directory, 'response.json'), error: path.join(directory, 'stderr.log'), plist: path.join(directory, 'job.plist') };
}

export async function inspectGuiReservation(request, bindingKey) {
  try { return await fs.lstat(pathsFor(request, bindingKey).directory); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function jobLoaded(jobTarget) {
  try { await execute('/bin/launchctl', ['print', jobTarget], { timeout: 5000, maxBuffer: 128 * 1024 }); return true; }
  catch (error) { if (Number.isInteger(error.code) && !error.killed) return false; throw error; }
}

async function cleanup(files, receipt) {
  if (!terminal(receipt.response)) return;
  if (await jobLoaded(receipt.jobTarget)) {
    try { await execute('/bin/launchctl', ['bootout', receipt.jobTarget], { timeout: 15000, maxBuffer: 128 * 1024 }); }
    catch (error) { if (await jobLoaded(receipt.jobTarget)) throw error; }
  }
  // The durable response stays available, while request environment values and
  // the launch configuration are removed only after a terminal native outcome.
  for (const filename of [files.input, files.output, files.plist]) await fs.rm(filename, { force: true });
  receipt.cleanedAt = now(); await writeReceipt(files.receipt, receipt);
}

export async function cleanupMacGuiRequest(request, { bindingKey, response } = {}) {
  if (!terminal(response)) return;
  const files = pathsFor(request, bindingKey);
  const receipt = await readJson(files.receipt);
  if (!receipt || receipt.bindingKey !== bindingKey || receipt.requestId !== request.requestId) return;
  if (request.action !== 'status' && receipt.requestHash !== hash(JSON.stringify(ordered(request)))) return;
  receipt.status = response.ok ? 'completed' : 'failed'; receipt.response = response; receipt.finishedAt ??= now();
  await writeReceipt(files.receipt, receipt); await cleanup(files, receipt);
}

export async function runWorkerInMacGui(request, { bindingKey, workerPath, nodePath = process.execPath, signal, timeoutMs = 15 * 60 * 1000 } = {}) {
  if (process.platform !== 'darwin') return failure('GUI_EXECUTOR_PLATFORM', 'The GUI executor is only used on macOS.');
  const files = pathsFor(request, bindingKey);
  const requestHash = hash(JSON.stringify(ordered(request)));
  await privateDirectory(path.dirname(files.directory));
  let fresh = false;
  try { await fs.mkdir(files.directory, { mode: 0o700 }); fresh = true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  let receipt;
  if (fresh) {
    const uid = os.userInfo().uid;
    const label = 'com.bezbrowser.native.' + hash(await fs.realpath(files.directory)).slice(0, 32);
    receipt = { format: 'bezbrowser.macos-gui-executor.v1', requestId: request.requestId, requestHash, bindingKey,
      uid, hostname: os.hostname(), guiDomain: 'gui/' + uid, jobTarget: 'gui/' + uid + '/' + label,
      status: 'prepared', createdAt: now(), parentPid: process.pid };
    await writeReceipt(files.receipt, receipt);
    let dispatched = false;
    try {
      const input = JSON.stringify(request) + '\n';
      if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('GUI request exceeds one MiB.');
      await writePrivate(files.input, input, true);
      await writePrivate(files.output, '', true); await writePrivate(files.error, '', true);
      await writePrivate(files.plist, guiWorkerPlist({ label, nodePath, workerPath,
        inputPath: files.input, outputPath: files.output, errorPath: files.error }), true);
      signal?.throwIfAborted();
      receipt.status = 'submitting'; receipt.submittedAt = now(); await writeReceipt(files.receipt, receipt);
      dispatched = true;
      await execute('/bin/launchctl', ['bootstrap', receipt.guiDomain, files.plist], { timeout: 15000, maxBuffer: 128 * 1024 });
      receipt.status = 'running'; await writeReceipt(files.receipt, receipt);
    } catch (error) {
      let uncertain = dispatched && (error.killed || !Number.isInteger(error.code));
      if (dispatched && !uncertain) uncertain = await jobLoaded(receipt.jobTarget).catch(() => true);
      receipt.response = uncertain
        ? unknown('The one-shot GUI worker submission was not confirmed. It was not repeated.', { guiReceiptPath: files.receipt })
        : failure(signal?.aborted ? 'CANCELLED' : 'GUI_EXECUTOR_START_FAILED',
          signal?.aborted ? 'Cancelled before the GUI worker started.' : 'The native worker could not enter the browser user GUI session.',
          { actionMayHaveOccurred: false, guiReceiptPath: files.receipt, guiDomain: receipt.guiDomain,
            reason: String(error.stderr || error.message).slice(0, 1200) });
      receipt.status = uncertain ? 'unknown' : 'failed'; receipt.finishedAt = now(); await writeReceipt(files.receipt, receipt);
      if (!uncertain) await cleanup(files, receipt).catch(() => {});
      return receipt.response;
    }
  } else {
    receipt = await readJson(files.receipt);
    if (!receipt) return unknown('An earlier GUI dispatch has no durable submission receipt. It was not repeated.', { guiReceiptPath: files.receipt });
    if (receipt.requestHash !== requestHash || receipt.bindingKey !== bindingKey) return failure('IDEMPOTENCY_CONFLICT', 'This requestId is already bound to a different GUI worker request.');
    if (terminal(receipt.response)) {
      await cleanup(files, receipt).catch(() => {});
      return receipt.response.ok ? { ...receipt.response, result: { ...receipt.response.result, idempotentReplay: true } } : receipt.response;
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let output;
    try {
      const info = await fs.lstat(files.output);
      if (!info.isFile() || info.uid !== os.userInfo().uid || info.size > 8 * 1024 * 1024) throw new Error('GUI worker output is invalid or too large.');
      const text = await fs.readFile(files.output, 'utf8');
      if (text.endsWith('\n')) output = JSON.parse(text);
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) return unknown('Could not read the accepted GUI worker result.', { guiReceiptPath: files.receipt });
    }
    if (output && typeof output.ok === 'boolean') {
      receipt.response = output; receipt.status = terminal(output) ? (output.ok ? 'completed' : 'failed') : 'unknown';
      receipt.finishedAt = now(); await writeReceipt(files.receipt, receipt);
      if (terminal(output)) await cleanup(files, receipt).catch(() => {});
      return output;
    }
    // A lost SSH parent cannot cancel a job already dispatched into gui/UID.
    await delay(250);
  }
  receipt.status = 'unknown'; receipt.response = unknown('The GUI worker has not produced a terminal response. Its native operation can continue; use status with the same requestId.',
    { guiReceiptPath: files.receipt }); await writeReceipt(files.receipt, receipt);
  return receipt.response;
}
