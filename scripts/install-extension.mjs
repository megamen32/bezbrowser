#!/usr/bin/env node
// Native unpacked-extension registration in a selected browser profile.
import fs from 'node:fs/promises';
import { existsSync, realpathSync, openSync, closeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const exec = promisify(execFile);
const scripts = path.dirname(fileURLToPath(import.meta.url));
const fail = (code, message) => Object.assign(new Error(message), { code });
const HELP = [
  'Usage: bezbrowser-install-extension --browser chrome|brave|edge|chromium',
  '  --profile "Default" --extension /absolute/unpacked/extension [--restart]', '',
  '  --browser-executable PATH   Override the installed browser executable',
  '  --user-data-dir PATH        Override the browser user-data directory',
  '  --profile NAME|PATH         Existing profile name or absolute profile directory',
  '  --extension PATH           Unpacked extension directory; any valid extension',
  '  --template PATH            Reuse a native template instead of creating one',
  '  --restart                  Gracefully close the selected browser and restore it',
  '  --launch-arg=ARG            Additional restart argument (repeatable)',
  '  --work-dir PATH            Parent directory for private receipts and templates',
  '  --dry-run                  Prepare a template and inspect; do not change target',
  '  --list-profiles             List the selected browser saved profiles', '',
  'The native template is made in a separate temporary browser profile.',
  'The personal profile receives the selected extension native records and',
  'matching Developer Mode values. Browser policy and integrity checks remain active.',
  '--restart sends one SIGINT to verified main browser processes, waits for exit,',
  'and restores the previous session before opening any additional selected profile.',
  'With --restart the registration is then observed for 20 seconds: Chrome 159+',
  'erases an unpacked extension whose authenticators it does not trust after startup.',
  'Use --launch-arg for custom launch flags. A supervised browser should be',
  'stopped and restarted by its supervisor.',
].join('\n');

export function browserCandidates(family, platform = process.platform, home = os.homedir(), env = process.env) {
  const mac = {
    chrome: ['Google Chrome.app', 'Google/Chrome', 'Google Chrome'],
    brave: ['Brave Browser.app', 'BraveSoftware/Brave-Browser', 'Brave Browser'],
    edge: ['Microsoft Edge.app', 'Microsoft Edge', 'Microsoft Edge'],
    chromium: ['Chromium.app', 'Chromium', 'Chromium'],
  };
  const linux = {
    chrome: [['/opt/google/chrome/chrome', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'], 'google-chrome'],
    brave: [['/opt/brave.com/brave/brave', '/usr/bin/brave-browser'], 'BraveSoftware/Brave-Browser'],
    edge: [['/opt/microsoft/msedge/msedge', '/usr/bin/microsoft-edge-stable'], 'microsoft-edge'],
    chromium: [['/usr/lib/chromium/chromium', '/usr/lib/chromium-browser/chromium-browser', '/usr/bin/chromium'], 'chromium'],
  };
  if (!mac[family]) throw fail('UNKNOWN_BROWSER', 'Choose chrome, brave, edge, or chromium.');
  if (platform === 'darwin') {
    const [app, data, executable] = mac[family];
    return { executables: [path.join('/Applications', app, 'Contents/MacOS', executable),
      path.join(home, 'Applications', app, 'Contents/MacOS', executable)],
      userDataDir: path.join(home, 'Library/Application Support', data) };
  }
  if (platform === 'linux') {
    const [executables, data] = linux[family];
    return { executables, userDataDir: path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), data) };
  }
  throw fail('UNSUPPORTED_PLATFORM', 'This installer currently supports macOS and Linux.');
}

export function resolveProfile(userDataDir, profile) {
  if (!profile) throw fail('PROFILE_REQUIRED', 'Select --profile; use --list-profiles to inspect available profiles.');
  const root = path.resolve(userDataDir);
  const target = path.isAbsolute(profile) ? path.resolve(profile) : path.resolve(root, profile);
  if (path.dirname(target) !== root || target === root) {
    throw fail('PROFILE_OUTSIDE_ROOT', '--profile must be one existing direct child of --user-data-dir.');
  }
  return target;
}

export function restoreProfileOrder(lastActiveProfiles, selected, lastUsed) {
  const names = [...new Set([...(Array.isArray(lastActiveProfiles) ? lastActiveProfiles : []), selected])]
    .filter(name => typeof name === 'string' && name.length > 0 && path.basename(name) === name && name !== '.' && name !== '..');
  if (names.includes(lastUsed)) return [...names.filter(name => name !== lastUsed), lastUsed];
  return names;
}

export function createSessionRestoreMarker(id = randomUUID()) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw fail('INVALID_RESTORE_MARKER', 'Session restore marker requires a UUID.');
  }
  const html = '<!doctype html><meta charset="utf-8"><title>Bezbrowser installation</title>' +
    '<body data-bezbrowser-install="' + id + '">' +
    '<script>setTimeout(()=>window.close(),1000)</script></body>';
  return { id, url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html), selfClosingDelayMs: 1000 };
}

export function buildSessionLaunchPlan({ userDataDir, profileNames, extraArgs = [], localState = {}, restoreMarker }) {
  const root = path.resolve(userDataDir);
  const requestedProfiles = restoreProfileOrder(profileNames, undefined, undefined);
  const lastActiveProfiles = restoreProfileOrder(localState.profile?.last_active_profiles, undefined, undefined);
  const fallback = restoreProfileOrder([], localState.profile?.last_used, undefined);
  const expectedNativeProfiles = lastActiveProfiles.length ? lastActiveProfiles : (fallback.length ? fallback : [requestedProfiles[0] || 'Default']);
  const nativeMultiProfileRestore = expectedNativeProfiles.length >= 2;
  if (nativeMultiProfileRestore && (!restoreMarker || createSessionRestoreMarker(restoreMarker.id).url !== restoreMarker.url)) {
    throw fail('INVALID_RESTORE_MARKER', 'A matching owned session restore marker is required for multiple profiles.');
  }
  const nativeProfileSet = new Set(expectedNativeProfiles);
  const additionalProfiles = requestedProfiles.filter(name => !nativeProfileSet.has(name));
  for (const arg of extraArgs) {
    if (/^--(?:user-data-dir|profile-directory)(?:=|$)/.test(arg)) {
      throw fail('CONFLICTING_LAUNCH_ARGUMENT', 'Select the target using --user-data-dir and --profile.');
    }
  }
  return {
    restoreMarker: nativeMultiProfileRestore ? { ...restoreMarker } : null,
    requestedProfiles,
    expectedNativeProfiles,
    additionalProfiles,
    nativeSelectionSource: lastActiveProfiles.length ? 'last_active_profiles' : (fallback.length ? 'last_used' : (requestedProfiles.length ? 'requested_profile' : 'Default')),
    launches: [
      { kind: 'native-session-restore', expectedProfiles: [...expectedNativeProfiles],
        args: nativeMultiProfileRestore
          ? ['--user-data-dir=' + root, '--restore-last-session', ...extraArgs, restoreMarker.url]
          : ['--user-data-dir=' + root, '--profile-directory=' + expectedNativeProfiles[0], '--restore-last-session', ...extraArgs] },
      ...additionalProfiles.map(name => ({ kind: 'additional-profile', profile: name,
        // Chrome may reuse the first process for a shared user-data directory.
        // Explicitly request a new window so the selected profile becomes
        // active and its extension service worker can connect independently.
        args: ['--user-data-dir=' + root, '--profile-directory=' + name, '--new-window', '--restore-last-session', ...extraArgs] })),
    ],
  };
}

async function readLocalState(root) {
  try { return JSON.parse(await fs.readFile(path.join(root, 'Local State'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

async function processFingerprint(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) throw fail('INVALID_BROWSER_PID', 'Invalid browser process identity.');
  const { stdout } = await exec('ps', ['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'command='], { timeout: 5000 });
  if (!stdout.trim()) throw fail('BROWSER_PROCESS_GONE', 'Browser process already exited.');
  return createHash('sha256').update(stdout).digest('hex');
}

export async function gracefullyClose(processes, receipt, save) {
  const pids = [...new Set(processes.map(value => value.pid))];
  if (!pids.length) throw fail('LIVE_PROFILE_WITHOUT_OWNER', 'Profile is busy but no verified main browser process was found.');
  const owners = await Promise.all(pids.map(async pid => ({ pid, fingerprint: await processFingerprint(pid) })));
  receipt.closing = owners; await save();
  for (const owner of owners) {
    if (await processFingerprint(owner.pid) !== owner.fingerprint) throw fail('BROWSER_PID_CHANGED', 'Browser process identity changed before shutdown.');
    process.kill(owner.pid, 'SIGINT');
    receipt.signalledPids.push(owner.pid); await save();
  }
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const alive = pids.filter(pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } });
    if (!alive.length) return;
    await delay(200);
  }
  throw fail('BROWSER_EXIT_INCOMPLETE', 'Browser did not finish its normal shutdown. No profile records were written.');
}

const LINUX_GRAPHICAL_ENV = ['DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP', 'DESKTOP_SESSION'];

export async function linuxLaunchEnvironment({ env = process.env, uid = process.getuid?.(), stat = fs.lstat } = {}) {
  const result = { ...env };
  if ((!result.XDG_RUNTIME_DIR || !result.DBUS_SESSION_BUS_ADDRESS) && Number.isSafeInteger(uid) && uid >= 0) {
    const runtime = '/run/user/' + uid;
    try {
      const [directory, bus] = await Promise.all([stat(runtime), stat(path.join(runtime, 'bus'))]);
      if (directory.isDirectory() && directory.uid === uid && bus.isSocket() && bus.uid === uid) {
        if (!result.XDG_RUNTIME_DIR) result.XDG_RUNTIME_DIR = runtime;
        if (!result.DBUS_SESSION_BUS_ADDRESS && result.XDG_RUNTIME_DIR === runtime) {
          result.DBUS_SESSION_BUS_ADDRESS = 'unix:path=' + path.join(runtime, 'bus');
        }
      }
    } catch { /* An absent user bus leaves the normal direct-launch fallback available. */ }
  }
  return result;
}

export async function selectLinuxLaunchBackend({ platform = process.platform, env = process.env,
  uid = process.getuid?.(), stat = fs.lstat, execute = exec } = {}) {
  if (platform !== 'linux') return { kind: 'direct', reason: 'non-linux' };
  const executorEnv = await linuxLaunchEnvironment({ env, uid, stat });
  let version;
  try {
    const result = await execute('systemd-run', ['--version'], { env: executorEnv, timeout: 5000, maxBuffer: 64 * 1024 });
    version = Number(result.stdout.match(/^systemd\s+(\d+)/m)?.[1]);
    if (!Number.isSafeInteger(version) || version < 240) return { kind: 'direct', reason: 'systemd-service-type-unavailable' };
  } catch { return { kind: 'direct', reason: 'systemd-run-unavailable' }; }
  try {
    await execute('systemctl', ['--user', 'show-environment'], { env: executorEnv, timeout: 5000, maxBuffer: 128 * 1024 });
  } catch { return { kind: 'direct', reason: 'user-manager-unavailable' }; }
  const graphicalEnvironment = Object.fromEntries(LINUX_GRAPHICAL_ENV
    .filter(name => typeof executorEnv[name] === 'string')
    .map(name => [name, executorEnv[name]]));
  return { kind: 'systemd-user-service', systemdVersion: version, graphicalEnvironment, executorEnv };
}

export function buildSystemdLaunchArgs({ backend, browser, args, unit }) {
  if (!/^bezbrowser-install-[a-f0-9-]+-[0-9]+\.service$/.test(unit)) {
    throw fail('INVALID_BROWSER_UNIT', 'Invalid owned browser unit name.');
  }
  const literalArguments = backend.systemdVersion >= 254;
  // Older systemd versions expand dollars in ExecStart arguments. Double each
  // literal dollar so profile paths and explicit launch arguments stay unchanged.
  const commandArgs = literalArguments ? args : args.map(arg => arg.replace(/\$/g, () => '$$'));
  return ['--user', '--quiet', '--collect', '--service-type=exec', '--property=Restart=no',
    '--no-ask-password', '--unit=' + unit, '--description=Bezbrowser browser session',
    ...(literalArguments ? ['--expand-environment=no'] : []),
    ...Object.entries(backend.graphicalEnvironment).map(([name, value]) => '--setenv=' + name + '=' + value),
    '--', browser, ...commandArgs];
}

export async function submitSystemdLaunch({ backend, browser, args, unit, record, persist, execute = exec }) {
  const commandArgs = buildSystemdLaunchArgs({ backend, browser, args, unit });
  Object.assign(record, { via: 'systemd-user-service', unit, launchStatus: 'submitting' });
  // This is the submission boundary. Keep the owned unit in the durable receipt
  // before asking the user manager to start anything.
  await persist(record);
  try {
    await execute('systemd-run', commandArgs, { env: backend.executorEnv, timeout: 15_000, maxBuffer: 128 * 1024 });
    record.launchStatus = 'acknowledged';
    await persist(record);
    return record;
  } catch (cause) {
    record.launchStatus = 'uncertain';
    record.submissionErrorCode = cause.code ?? null;
    const error = Object.assign(fail('BROWSER_LAUNCH_UNCERTAIN',
      'Browser launch was not confirmed. Inspect the saved receipt and owned unit ' + unit + ' before retrying.'),
      { launchMayHaveStarted: true, unit, cause });
    try { await persist(record); } catch (saveError) { error.receiptUpdateError = saveError.message; }
    throw error;
  }
}

export function canRecoverAfterLaunchFailure(error, launched = []) {
  return error?.launchMayHaveStarted !== true && !launched.some(item =>
    item.via === 'systemd-user-service' &&
    ['submitting', 'acknowledged', 'uncertain'].includes(item.launchStatus));
}

// Chrome 159+ erases an unpacked extension whose authenticators it does not trust
// about ten seconds after startup, without any visible error. A registration
// therefore counts only when it is still present after the browser has settled.
export const REGISTRATION_SETTLE_MS = 20000;
export function registrationOutcome(store, extensionId, expectedPath) {
  const entry = store?.extensions?.settings?.[extensionId];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'missing';
  if (expectedPath !== undefined && entry.path !== expectedPath) return 'replaced';
  const disabled = Array.isArray(entry.disable_reasons) ? entry.disable_reasons.some(reason => reason !== 0) : Boolean(entry.disable_reasons);
  return disabled ? 'disabled' : 'enabled';
}
// The worst observation during the whole window decides; an unreadable store verifies nothing.
export function persistenceVerdict(samples) {
  if (!samples.length || samples.includes('unreadable')) return 'unverified';
  return ['missing', 'replaced', 'disabled', 'enabled'].find(outcome => samples.includes(outcome)) ?? 'unverified';
}
export async function settleRegistration({read, settleMs = REGISTRATION_SETTLE_MS, stepMs = 1000, pause = delay}) {
  const samples = [await read()];
  if (samples[0] === 'unreadable') return samples;
  for (let waited = 0; waited < settleMs; waited += stepMs) { await pause(Math.min(stepMs, settleMs - waited)); samples.push(await read()); }
  return samples;
}

export async function launchProfiles(browser, root, profileNames, extraArgs, runDir, progress, verifyOwner) {
  // Capture the browser's own restore selection immediately before its first
  // process starts. Selecting one profile here prevents native multi-profile
  // session restoration; reopening profiles afterward creates extra tabs.
  const freshLocalState = await readLocalState(root);
  const restoreMarker = createSessionRestoreMarker();
  const plan = buildSessionLaunchPlan({ userDataDir: root, profileNames, extraArgs, localState: freshLocalState, restoreMarker });
  const linuxBackend = process.platform === 'linux' ? await selectLinuxLaunchBackend() : null;
  if (linuxBackend) {
    plan.launchBackend = { kind: linuxBackend.kind, reason: linuxBackend.reason,
      systemdVersion: linuxBackend.systemdVersion, graphicalEnvironment: linuxBackend.graphicalEnvironment };
    if (linuxBackend.kind === 'systemd-user-service') {
      const unitId = randomUUID();
      plan.launches = plan.launches.map((launch, index) => ({ ...launch,
        systemdUnit: 'bezbrowser-install-' + unitId + '-' + index + '.service' }));
    }
  }
  const launched = [];
  await progress(launched, plan);
  for (const launch of plan.launches) {
    const { args, systemdUnit, ...details } = launch;
    if (process.platform === 'darwin' && browser.includes('.app/Contents/MacOS/')) {
      const app = browser.slice(0, browser.indexOf('.app/Contents/MacOS/') + 4);
      await exec('/usr/bin/open', ['-na', app, '--args', ...args], { timeout: 15_000 });
      launched.push({ ...details, via: 'LaunchServices' });
    } else if (linuxBackend?.kind === 'systemd-user-service') {
      const record = { ...details };
      launched.push(record);
      await submitSystemdLaunch({ backend: linuxBackend, browser, args, unit: systemdUnit, record,
        persist: async () => { await progress(launched, plan); } });
    } else {
      const fd = openSync(path.join(runDir, 'browser-restart.log'), 'a', 0o600);
      try {
        const child = spawn(browser, args, { detached: true, stdio: ['ignore', fd, fd], env: process.env });
        await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
        child.unref(); launched.push({ ...details, pid: child.pid });
      } finally { closeSync(fd); }
    }
    await progress(launched, plan);
    await delay(300);
    // A later explicit profile launch is sent only after the first owner exists.
    await verifyOwner();
  }
  return launched;
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({ args: argv, options: {
    browser: { type: 'string', default: 'chrome' }, 'browser-executable': { type: 'string' },
    'user-data-dir': { type: 'string' }, profile: { type: 'string' }, extension: { type: 'string' },
    template: { type: 'string' }, restart: { type: 'boolean' }, 'launch-arg': { type: 'string', multiple: true },
    'work-dir': { type: 'string' }, 'dry-run': { type: 'boolean' }, 'list-profiles': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) { console.log(HELP); return; }
  const choices = browserCandidates(values.browser);
  const binary = values['browser-executable'] || choices.executables.find(existsSync);
  if (!binary) throw fail('BROWSER_NOT_FOUND', 'Browser executable was not found; supply --browser-executable.');
  const browser = await fs.realpath(path.resolve(binary));
  const root = await fs.realpath(path.resolve(values['user-data-dir'] || choices.userDataDir));
  const localState = await readLocalState(root);
  if (values['list-profiles']) {
    const profiles = Object.entries(localState.profile?.info_cache || {}).map(([directory, info]) => ({ directory, name: info.name, path: path.join(root, directory) }));
    console.log(JSON.stringify({ browser, userDataDir: root, profiles }, null, 2)); return;
  }
  const profile = await fs.realpath(resolveProfile(root, values.profile));
  if (path.dirname(profile) !== root) throw fail('PROFILE_SYMLINK_OUTSIDE_ROOT', 'Resolved profile is outside the selected user-data directory.');
  if (!values.template && !values.extension) throw fail('EXTENSION_REQUIRED', 'Supply --extension or an existing --template.');
  const extraArgs = values['launch-arg'] || [];
  for (const arg of extraArgs) if (/^--(?:user-data-dir|profile-directory)(?:=|$)/.test(arg)) {
    throw fail('CONFLICTING_LAUNCH_ARGUMENT', 'Select the target using --user-data-dir and --profile.');
  }
  const parent = path.resolve(values['work-dir'] || path.join(os.homedir(), '.local/share/bezbrowser/profile-installs'));
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const runDir = await fs.mkdtemp(path.join(parent, 'install-')); await fs.chmod(runDir, 0o700);
  const receiptPath = path.join(runDir, 'receipt.json');
  const receipt = { format: 'bezbrowser.extension-install.v1', runId: randomUUID(), startedAt: new Date().toISOString(),
    browser, userDataDir: root, profile, status: 'preparing', signalledPids: [] };
  const save = () => fs.writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  await save();
  let shutdownStarted = false; let importAttempted = false; let importApi; let templatePath; let templateBrowser;
  let interrupted = false;
  const onInterrupt = () => { interrupted = true; };
  const checkInterrupted = () => { if (interrupted) throw fail('INTERRUPTED', 'Installation interrupted; target recovery is recorded in the receipt.'); };
  process.on('SIGINT', onInterrupt); process.on('SIGTERM', onInterrupt);
  const refreshRestoreProfiles = async () => {
    const fresh = await readLocalState(root);
    receipt.restoreProfiles = restoreProfileOrder([...(receipt.restoreProfiles || []),
      ...(fresh.profile?.last_active_profiles || [])], path.basename(profile), fresh.profile?.last_used)
      .filter(name => existsSync(path.join(root, name, 'Preferences')));
    await save();
  };
  const verifyOwner = async () => {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const state = await importApi.profileProcessState(profile, templateBrowser);
      if (!state.closed && state.processes.length) { receipt.runningPids = state.processes.map(item => item.pid); await save(); return; }
      await delay(400);
    }
    throw fail('BROWSER_START_NOT_OBSERVED', 'A running browser owner was not observed after launch.');
  };
  try {
    templatePath = values.template ? path.resolve(values.template) : path.join(runDir, 'native-template.json');
    if (!values.template) {
      const result = await exec(process.execPath, [path.join(scripts, 'create-native-profile-template.mjs'),
        '--browser-executable', browser, '--browser-family', values.browser, '--extension', path.resolve(values.extension),
        '--output', templatePath, '--work-dir', runDir], { timeout: 120_000, maxBuffer: 1024 * 1024 });
      receipt.factorySummary = JSON.parse(result.stdout);
    }
    checkInterrupted();
    const template = JSON.parse(await fs.readFile(templatePath, 'utf8'));
    if (values.extension && await fs.realpath(path.resolve(values.extension)) !== template.extension?.path) {
      throw fail('TEMPLATE_EXTENSION_MISMATCH', '--extension differs from the native template extension path.');
    }
    if (template.browser?.executable !== browser) throw fail('TEMPLATE_BROWSER_MISMATCH', 'Template belongs to a different browser executable.');
    templateBrowser = template.browser;
    receipt.templatePath = templatePath; receipt.extensionId = template.extension?.id;
    importApi = await import('./install-native-profile-template.mjs');
    const { inspectProfile, installTemplate } = importApi;
    let inspection = await inspectProfile({ templatePath, profilePath: profile });
    receipt.inspection = inspection; await save();
    const permanentBlockers = inspection.blockers.filter(item => item.code !== 'LIVE_PROFILE');
    if (permanentBlockers.length) throw fail(permanentBlockers[0].code, permanentBlockers.map(item => item.message).join(' '));
    if (values['dry-run']) {
      receipt.status = 'inspected'; receipt.restartNeeded = !inspection.closed; await save();
      console.log(JSON.stringify({ status: receipt.status, receiptPath, extensionId: receipt.extensionId, profile,
        restartNeeded: receipt.restartNeeded, changes: inspection.changes }, null, 2)); return;
    }
    receipt.restoreProfiles = restoreProfileOrder(localState.profile?.last_active_profiles, path.basename(profile), localState.profile?.last_used)
      .filter(name => existsSync(path.join(root, name, 'Preferences')));
    if (!inspection.closed) {
      if (!values.restart) throw fail('LIVE_PROFILE', 'Browser is running. Add --restart for automatic normal shutdown and restoration.');
      await refreshRestoreProfiles(); checkInterrupted();
      receipt.status = 'closing'; await save(); shutdownStarted = true;
      await gracefullyClose(inspection.processes, receipt, save);
      inspection = await inspectProfile({ templatePath, profilePath: profile });
      if (!inspection.closed || inspection.blockers.length) throw fail('PROFILE_REOPENED', 'Browser profile became busy or changed after shutdown.');
    }
    await refreshRestoreProfiles(); checkInterrupted();
    receipt.status = 'installing'; await save(); importAttempted = true;
    receipt.import = await installTemplate({ templatePath, profilePath: profile, receiptPath: path.join(runDir, 'import-receipt.json') });
    receipt.status = 'installed'; await save(); checkInterrupted();
    if (values.restart) {
      receipt.launched = await launchProfiles(browser, root, receipt.restoreProfiles, extraArgs, runDir,
        async (launched, plan) => { receipt.launchPlan = plan; receipt.launched = [...launched]; await save(); }, verifyOwner);
      receipt.status = 'installed-and-started'; checkInterrupted();
      // Observe the registration for longer than Chrome needs to reject it.
      const samples = await settleRegistration({read: async () => {
        try { return registrationOutcome(JSON.parse(await fs.readFile(path.join(profile, 'Secure Preferences'), 'utf8')), receipt.extensionId, template.extension?.path); }
        catch { return 'unreadable'; }
      }});
      receipt.registrationSamples = samples; receipt.registration = persistenceVerdict(samples); await save();
      if (['missing', 'replaced'].includes(receipt.registration)) throw fail('REGISTRATION_NOT_PERSISTED',
        'Chrome removed the registration after startup (observed: ' + receipt.registration + '). Chrome binds the ' +
        'encrypted authenticators of an unpacked extension to the profile that created them, so a record moved from ' +
        'another profile is erased about ten seconds after startup. Load the unpacked extension from ' +
        'chrome://extensions in this profile, or update the files at the path it is registered at.');
    }
    receipt.finishedAt = new Date().toISOString(); await save();
    console.log(JSON.stringify({ status: receipt.status, receiptPath, extensionId: receipt.extensionId, profile,
      persistence: 'native registration written; verify normal browser startup',
      ...(receipt.registration ? {registration: receipt.registration} : {}), launched: receipt.launched }, null, 2));
  } catch (error) {
    receipt.status = 'failed'; receipt.error = { code: error.code || 'INSTALL_FAILED', message: error.message };
    if (error.receiptPath) receipt.importReceiptPath = error.receiptPath;
    receipt.rollbackFailed = error.rollbackFailed === true;
    const recoveryAllowed = canRecoverAfterLaunchFailure(error, receipt.launched);
    if (!recoveryAllowed) receipt.recoverySkipped = 'browser launch already submitted; inspect the owned user unit before retrying';
    if (shutdownStarted && receipt.signalledPids.length && !receipt.rollbackFailed && importApi && recoveryAllowed) {
      try {
        // A signal may have succeeded before a later shutdown step failed.
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const alive = receipt.signalledPids.some(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
          if (!alive) break;
          await delay(200);
        }
        const state = await importApi.inspectProfile({ templatePath, profilePath: profile });
        if (state.closed) {
          await refreshRestoreProfiles();
          receipt.recoveryLaunch = await launchProfiles(browser, root, receipt.restoreProfiles || [path.basename(profile)], extraArgs, runDir,
            async (launched, plan) => { receipt.recoveryLaunchPlan = plan; receipt.recoveryLaunch = [...launched]; await save(); }, verifyOwner);
        } else {
          receipt.recoverySkipped = 'browser already running; no duplicate profile launch';
        }
      } catch (recoveryError) { receipt.recoveryError = recoveryError.message; }
    }
    receipt.targetMayBePartial = importAttempted && receipt.rollbackFailed;
    receipt.finishedAt = new Date().toISOString(); await save(); error.receiptPath = receiptPath; throw error;
  } finally {
    process.removeListener('SIGINT', onInterrupt); process.removeListener('SIGTERM', onInterrupt);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(error => {
    console.error(JSON.stringify({ status: 'failed', code: error.code || 'INSTALL_FAILED', message: error.message,
      ...(error.receiptPath ? { receiptPath: error.receiptPath } : {}) }));
    process.exitCode = 1;
  });
}
