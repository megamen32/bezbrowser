import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const app = 'Google Chrome';
const nativeMissing = Symbol('agent-desktop-missing');
const labels = {
  developer: ['Developer mode', 'Режим разработчика'],
  load: ['Load unpacked', 'Загрузить распакованное расширение'],
  add: ['Add to Chrome', 'Добавить в Chrome'],
  confirmAdd: ['Add extension', 'Добавить расширение'],
  remove: ['Remove', 'Удалить', 'Uninstall', 'Удалить расширение'],
  reload: ['Reload', 'Перезагрузить', 'Reload extension', 'Перезагрузить расширение'],
  reloaded: ['Reloaded', 'Перезагружено', 'Перезапущено.'],
  failed: ['Failed to load extension', 'Ошибка загрузки расширения', 'Не удалось загрузить расширение'],
  open: ['Open', 'Открыть'],
};

function unavailable(message, details = {}) {
  const error = new Error(message);
  error.code = 'EXTENSION_RELOAD_UNAVAILABLE';
  error.details = { dispatched: false, outcomeUnknown: false, actionMayHaveOccurred: false, ...details };
  return error;
}

function unknown(message) {
  const error = new Error(message);
  error.code = 'OUTCOME_UNKNOWN';
  error.details = { dispatched: true, outcomeUnknown: true, actionMayHaveOccurred: true };
  return error;
}

export function agentDesktopArguments(command, windowId, args = []) {
  const target = windowId === 'focused' ? ['--surface', 'focused'] : windowId ? ['--window-id', windowId] : [];
  return [command, ...target, '--headed', ...args];
}

const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

export function agentDesktopPlist({ label, executable, args, outputPath, errorPath }) {
  const argv = [executable, ...args];
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0"><dict>' +
    '<key>Label</key><string>' + xml(label) + '</string>' +
    '<key>ProgramArguments</key><array>' + argv.map(argument => '<string>' + xml(argument) + '</string>').join('') + '</array>' +
    '<key>RunAtLoad</key><true/>' +
    '<key>LimitLoadToSessionType</key><string>Aqua</string>' +
    '<key>ProcessType</key><string>Interactive</string>' +
    '<key>StandardOutPath</key><string>' + xml(outputPath) + '</string>' +
    '<key>StandardErrorPath</key><string>' + xml(errorPath) + '</string>' +
    '</dict></plist>\n';
}

async function findExecutable() {
  const candidates = [
    process.env.AGENT_DESKTOP_PATH,
    path.join(os.homedir(), '.local/bin/agent-desktop'),
    path.join(os.homedir(), '.local/share/agent-desktop/node_modules/agent-desktop/bin/agent-desktop'),
    '/opt/homebrew/bin/agent-desktop',
    '/usr/local/bin/agent-desktop',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { await access(candidate); return candidate; } catch {}
  }
  return 'agent-desktop';
}

async function fileText(filename) {
  try { return await readFile(filename, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}

function parseAgentDesktopOutput(text) {
  if (!text.trim()) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

async function callAgentDesktopDirect(executable, args, command) {
  try {
    const { stdout } = await execute(executable, args, {
      timeout: command === 'wait' ? 10000 : 15000,
      maxBuffer: 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (error.code === 'ENOENT') {
      error[ nativeMissing ] = true;
      throw error;
    }
    if (error instanceof SyntaxError) throw unavailable(`agent-desktop ${command} returned invalid JSON.`);
    throw unavailable(`agent-desktop ${command} failed: ${error.message}`);
  }
}

async function callAgentDesktopAqua(executable, args, command, timeoutMs) {
  const uid = process.getuid?.();
  if (!Number.isSafeInteger(uid)) throw unavailable('macOS GUI session user could not be identified.');
  const domain = `gui/${uid}`;
  const label = `com.bezrabotnyi.bezbrowser.agent-desktop.${randomUUID()}`;
  const target = `${domain}/${label}`;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'bezbrowser-agent-desktop-'));
  const outputPath = path.join(directory, 'stdout.json');
  const errorPath = path.join(directory, 'stderr.log');
  const plistPath = path.join(directory, 'job.plist');
  let dispatched = false;
  let retain = false;
  try {
    await writeFile(outputPath, '', { mode: 0o600 });
    await writeFile(errorPath, '', { mode: 0o600 });
    await writeFile(plistPath, agentDesktopPlist({ label, executable, args, outputPath, errorPath }), { mode: 0o600 });
    await execute('/bin/launchctl', ['bootout', target], { timeout: 5000, maxBuffer: 128 * 1024 }).catch(() => {});
    try {
      await execute('/bin/launchctl', ['bootstrap', domain, plistPath], { timeout: 15000, maxBuffer: 128 * 1024 });
      dispatched = true;
    } catch (error) {
      const response = parseAgentDesktopOutput(await fileText(outputPath));
      if (response) return response;
      throw unavailable(`agent-desktop ${command} could not enter the Aqua session: ${error.message}`);
    }

    const deadline = Date.now() + (timeoutMs ?? (command === 'wait' ? 10000 : 15000));
    while (Date.now() < deadline) {
      const response = parseAgentDesktopOutput(await fileText(outputPath));
      if (response) return response;
      await delay(20);
    }
    retain = true;
    throw unknown(`agent-desktop ${command} did not return a terminal response.`, {
      agentDesktopOutputPath: outputPath,
      actionMayHaveOccurred: dispatched,
    });
  } finally {
    await execute('/bin/launchctl', ['bootout', target], { timeout: 5000, maxBuffer: 128 * 1024 }).catch(() => {});
    if (!retain) await rm(directory, { recursive: true, force: true });
  }
}

async function callAgentDesktop(command, args = [], windowId) {
  const executable = await findExecutable();
  // launchd starts absolute paths only: a program that is not there would leave the caller waiting
  // for an answer and hide why the fallback was needed.
  if (process.platform === 'darwin' && !path.isAbsolute(executable))
    throw Object.assign(unavailable('agent-desktop is not installed.'), { [nativeMissing]: true });
  const argv = agentDesktopArguments(command, windowId, args);
  const result = process.platform === 'darwin'
    ? await callAgentDesktopAqua(executable, argv, command)
    : await callAgentDesktopDirect(executable, argv, command);
  if (result.ok !== true) {
    const delivery = result.error?.disposition?.delivery;
    throw delivery === 'dispatched'
      ? unknown(result.error?.message || `agent-desktop ${command} may have acted.`)
      : unavailable(result.error?.message || `agent-desktop ${command} failed.`, { agentDesktop: result.error });
  }
  return result.data;
}

export async function runAquaExecutable(executable, args, command = 'command', timeoutMs = 45000) {
  return callAgentDesktopAqua(executable, args, command, timeoutMs);
}

async function windowForPid(pid) {
  const windows = await callAgentDesktop('list-windows');
  const candidates = windows.filter(window => window.pid === pid && window.accessible === true);
  const focused = candidates.find(window => window.is_focused === true);
  const selected = focused ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (!selected) throw unavailable('agent-desktop could not identify the bound accessible Chrome window.');
  return selected.id;
}

async function findMatches(windowId, options) {
  const args = [];
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined) continue;
    const flag = '--' + key.replaceAll(/[A-Z]/gu, letter => '-' + letter.toLowerCase());
    if (typeof value === 'boolean') { if (value) args.push(flag); }
    else args.push(flag, String(value));
  }
  return (await callAgentDesktop('find', args, windowId)).matches ?? [];
}

async function findExactOneOf(windowId, { role, field = 'name', values, ...rest }) {
  const found = [];
  for (const value of values) {
    const options = { ...rest, role, exact: true };
    options[field] = value;
    found.push(...await findMatches(windowId, options));
  }
  return [...new Map(found.filter(match => typeof match.ref_id === 'string')
    .map(match => [match.ref_id, match])).values()];
}

function refOf(matches, description) {
  if (matches.length !== 1 || typeof matches[0].ref_id !== 'string') {
    throw unavailable(`agent-desktop did not find one ${description}.`);
  }
  return matches[0].ref_id;
}

async function click(windowId, matches, description) {
  await callAgentDesktop('click', [refOf(matches, description)], windowId);
}

async function press(windowId, combo) {
  await callAgentDesktop('press', [combo], windowId);
}

async function requireTarget(windowId, extensionId, extensionName) {
  const values = extensionName ? [extensionName] : [extensionId];
  const matches = await findExactOneOf(windowId, { field: 'text', values, first: true });
  if (matches.length !== 1) throw unavailable('agent-desktop did not find one exact target extension card or dialog.');
  return { match: matches[0].ref_id, text: extensionName ?? extensionId };
}

async function requireTargetPage(windowId, expectedUrl) {
  if (!expectedUrl) return;
  const matches = await findMatches(windowId, { role: 'textfield', value: expectedUrl, exact: true, first: true });
  if (!matches.length) throw unavailable('agent-desktop could not confirm the exact Chrome Web Store URL.');
}

async function navigate(pid, url) {
  const windowId = await windowForPid(pid);
  await press(windowId, 'cmd+l');
  const address = await findMatches(windowId, { role: 'textfield', first: true });
  await callAgentDesktop('type', [refOf(address, 'Chrome address bar'), url], windowId);
  await press(windowId, 'return');
  return { windowId, url };
}

async function ensureDeveloperMode(windowId) {
  const toggle = await findExactOneOf(windowId, { role: 'checkbox', values: labels.developer, first: true });
  if (!toggle.length) throw unavailable('agent-desktop could not find Chrome Developer mode.');
  await callAgentDesktop('check', [refOf(toggle, 'Developer mode toggle')], windowId);
}

async function chooseFolder(windowId, directory) {
  await press(windowId, 'cmd+shift+g');
  const field = await findMatches(windowId, { surface: 'sheet', role: 'textfield', first: true });
  await callAgentDesktop('set-value', [refOf(field, 'Open panel path field'), directory], windowId);
  await press(windowId, 'return');
  const open = await findExactOneOf(windowId, { surface: 'sheet', role: 'button', values: labels.open, first: true });
  if (open.length) await click(windowId, open, 'Open panel confirmation');
  else await press(windowId, 'return');
}

async function install(windowId, directory) {
  await ensureDeveloperMode(windowId);
  const load = await findExactOneOf(windowId, { role: 'button', field: 'name', values: labels.load, first: true });
  await click(windowId, load, 'Load unpacked button');
  await callAgentDesktop('wait', ['--surface', 'sheet', '--timeout', '5000'], windowId);
  await chooseFolder(windowId, directory);
  return { status: 'installed', dispatched: true };
}

async function store(windowId, extensionId, extensionName, expectedUrl) {
  await requireTargetPage(windowId, expectedUrl);
  const target = await requireTarget(windowId, extensionId, extensionName);
  const add = await findExactOneOf(windowId, { role: 'button', field: 'name', values: labels.add, first: true });
  await click(windowId, add, 'Add to Chrome button');
  await callAgentDesktop('wait', ['--surface', 'alert', '--timeout', '5000'], windowId);
  await requireTarget(windowId, extensionId, extensionName ?? target.text);
  const confirm = await findExactOneOf(windowId, { role: 'button', field: 'name', values: labels.confirmAdd, first: true });
  await click(windowId, confirm, 'Add extension confirmation');
  return { status: 'installed', dispatched: true };
}

async function uninstallConfirm(windowId, extensionId, extensionName) {
  await requireTarget(windowId, extensionId, extensionName);
  const confirm = await findExactOneOf(windowId, { role: 'button', field: 'name', values: labels.remove, first: true });
  await click(windowId, confirm, 'uninstall confirmation');
  return { status: 'confirmed', dispatched: true };
}

async function reload(windowId, extensionId, extensionName) {
  await requireTarget(windowId, extensionId, extensionName);
  const button = await findExactOneOf(windowId, { role: 'button', values: labels.reload, first: true });
  await click(windowId, button, 'Reload button');
  try {
    await callAgentDesktop('wait', ['--text', labels.reloaded[0], '--timeout', '5000'], windowId);
    return { status: 'reloaded', dispatched: true };
  } catch (error) {
    if (error.details?.agentDesktop?.code === 'WAIT_TIMEOUT') {
      const failed = await findExactOneOf(windowId, { field: 'text', values: labels.failed, first: true });
      if (failed.length) return { status: 'failed', dispatched: true, reason: 'Chrome reports that loading the extension failed.' };
      throw unknown('Chrome accepted Reload but agent-desktop could not observe completion.');
    }
    throw error;
  }
}

export async function runAgentDesktopStep(mode, { pid, directory, profilePath, extensionId, extensionName, expectedUrl } = {}) {
  const windowId = await windowForPid(pid);
  if (mode === 'profile') {
    return { status: 'ready' };
  }
  if (mode === 'probe') {
    await ensureDeveloperMode(windowId);
    await requireTarget(windowId, extensionId, extensionName);
    const reloadButton = await findExactOneOf(windowId, { role: 'button', values: labels.reload, first: true });
    if (!reloadButton.length) throw unavailable('agent-desktop could not find the exact enabled Reload control for the target extension.');
    return { status: 'ready' };
  }
  if (mode === 'install') return install(windowId, directory);
  if (mode === 'store') return store(windowId, extensionId, extensionName, expectedUrl);
  if (mode === 'uninstall-confirm') return uninstallConfirm(windowId, extensionId, extensionName);
  if (mode === 'press') return reload(windowId, extensionId, extensionName);
  throw unavailable(`Unsupported agent-desktop Chrome action: ${mode}.`);
}

export async function agentDesktopNavigate(pid, url) {
  return navigate(pid, url);
}

export function isAgentDesktopMissing(error) {
  return error?.[nativeMissing] === true || error?.code === 'ENOENT';
}
