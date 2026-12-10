#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { absolutePath, atomicWrite, digest, exists, isInside, MANAGED_MARKER, parseArgs, requireSupportedNode, run } from './lib/install-utils.mjs';
import { stopLaunchdService } from './lib/launchd.mjs';
import { retireOwnedService } from './lib/service-retirement.mjs';

const xml = (text) => String(text).replace(/[<>&"']/gu, (character) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[character]);
const systemd = (text) => `"${String(text).replace(/%/gu, '%%').replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"`;

async function currentRelease(prefix) {
  const current = path.join(prefix, 'current');
  if (!(await exists(current))) return null;
  if (!(await fs.lstat(current)).isSymbolicLink()) throw new Error('current must be a managed release symlink.');
  const target = path.resolve(prefix, await fs.readlink(current));
  if (!isInside(path.join(prefix, 'releases'), target)) throw new Error('current points outside managed releases.');
  return target;
}

async function switchCurrent(prefix, release) {
  const current = path.join(prefix, 'current');
  if (release === null) { await fs.rm(current, { force: true }); return; }
  const temporary = path.join(prefix, `.current-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  await fs.symlink(path.relative(prefix, release), temporary, 'dir');
  try { await fs.rename(temporary, current); } finally { await fs.rm(temporary, { force: true }); }
}

export function serviceDefinition(receipt, requested, {
  platform = process.platform, uid = process.getuid?.(), home = os.homedir(), configHome = process.env.XDG_CONFIG_HOME,
} = {}) {
  const type = requested === 'auto' ? (platform === 'darwin' ? 'launchd' : platform === 'linux' ? 'systemd' : 'none') : requested;
  const label = `com.bezrabotnyi.bezbrowser.${digest(receipt.prefix).slice(0, 12)}`;
  const argv = [receipt.nodePath, path.join(receipt.prefix, 'current/src/cli.mjs'), 'serve', '--config', receipt.configPath];
  if (type === 'none') return { type, label, argv };
  if (type === 'launchd') {
    if (platform !== 'darwin') throw new Error('launchd services require macOS.');
    if (uid === 0) throw new Error('Run the LaunchAgent installer as the signed-in Chrome user.');
    return {
      type, label, argv, target: `gui/${uid}/${label}`,
      file: path.join(home, 'Library/LaunchAgents', `${label}.plist`),
      text: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<!-- ${MANAGED_MARKER} -->\n<plist version="1.0"><dict>\n<key>Label</key><string>${label}</string>\n<key>ProgramArguments</key><array>${argv.map((argument) => `<string>${xml(argument)}</string>`).join('')}</array>\n<key>WorkingDirectory</key><string>${xml(path.join(receipt.prefix, 'current'))}</string>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n<key>Umask</key><integer>63</integer>\n<key>StandardOutPath</key><string>${xml(path.join(receipt.prefix, 'logs/server.out.log'))}</string>\n<key>StandardErrorPath</key><string>${xml(path.join(receipt.prefix, 'logs/server.err.log'))}</string>\n</dict></plist>\n`,
    };
  }
  if (type === 'systemd') {
    if (platform !== 'linux') throw new Error('systemd user services require Linux.');
    return {
      type, label: `${label}.service`, argv,
      file: path.join(configHome || path.join(home, '.config'), 'systemd/user', `${label}.service`),
      text: `# ${MANAGED_MARKER}\n[Unit]\nDescription=bezbrowser standalone MCP and extension bridge\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=${argv.map(systemd).join(' ')}\nWorkingDirectory=${path.join(receipt.prefix, 'current').replace(/%/gu, '%%')}\nRestart=on-failure\nRestartSec=2\nTimeoutStopSec=10\nUMask=0077\n\n[Install]\nWantedBy=default.target\n`,
    };
  }
  throw new Error(`Unsupported service type: ${type}`);
}

function isRunning(service) {
  if (service.type === 'none') return false;
  const result = service.type === 'launchd'
    ? spawnSync('launchctl', ['print', service.target], { encoding: 'utf8' })
    : spawnSync('systemctl', ['--user', 'is-active', service.label], { encoding: 'utf8' });
  return result.status === 0 && (service.type === 'launchd' ? /state = running/u.test(result.stdout) : result.stdout.trim() === 'active');
}

async function stop(service) {
  if (service.type === 'launchd') {
    await stopLaunchdService(service.target);
  } else if (service.type === 'systemd') {
    const result = spawnSync('systemctl', ['--user', 'stop', service.label], { encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status !== 0 && !/not loaded|not found|does not exist/iu.test(result.stderr)) throw new Error(`systemctl could not stop the managed service (exit ${result.status}).`);
  }
}

function start(service) {
  if (service.type === 'launchd') {
    run('launchctl', ['bootstrap', `gui/${process.getuid()}`, service.file]);
    run('launchctl', ['kickstart', service.target]);
  } else if (service.type === 'systemd') {
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', '--now', service.label]);
  }
}

async function health(config) {
  const host = ['0.0.0.0', '::'].includes(config.host) ? '127.0.0.1' : config.host === '::1' ? '[::1]' : config.host;
  const url = `http://${host}:${config.port}/health`;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(800), redirect: 'error' });
      const body = await response.json();
      if (response.ok && body.ok === true && body.service === 'bezbrowser-server-mcp') return { ok: true, url, version: body.version };
    } catch { /* The daemon may still be opening its store. */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('The managed server did not pass its /health check within 10 seconds.');
}

export async function activateRelease({ prefix: inputPrefix, release: inputRelease, expectedCurrent, service: requestedService }) {
  requireSupportedNode();
  const prefix = absolutePath(inputPrefix);
  const release = absolutePath(inputRelease);
  if (typeof expectedCurrent !== 'string') throw new Error('--expected-current <previous-release-path|none> is required.');
  if (!isInside(path.join(prefix, 'releases'), release)) throw new Error('Release must be inside PREFIX/releases.');
  const receipt = JSON.parse(await fs.readFile(path.join(release, 'install.json'), 'utf8'));
  if (receipt.managedBy !== MANAGED_MARKER || receipt.prefix !== prefix || receipt.release !== release) throw new Error('Release ownership receipt does not match this installation.');
  const config = JSON.parse(await fs.readFile(receipt.configPath, 'utf8'));
  const service = serviceDefinition(receipt, requestedService || receipt.service || 'auto');
  const lock = path.join(prefix, '.activation-lock');
  try { await fs.mkdir(lock, { mode: 0o700 }); } catch (error) { if (error.code === 'EEXIST') throw new Error('Another activation owns the installation lock. Inspect its owner before retrying.'); throw error; }
  let previous;
  let previousService = null;
  let changed = false;
  let stopped = false;
  let wasRunning = false;
  try {
    await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, hostname: os.hostname(), createdAt: new Date().toISOString() }), { mode: 0o600 });
    previous = await currentRelease(prefix);
    const expected = expectedCurrent === 'none' ? null : absolutePath(expectedCurrent);
    if (previous !== expected) throw new Error(`Current release changed. Expected ${expected || 'none'}, found ${previous || 'none'}.`);
    if (service.file && await exists(service.file)) {
      const stat = await fs.lstat(service.file);
      if (!stat.isFile() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) throw new Error('Service file must be a regular file owned by this user.');
      previousService = await fs.readFile(service.file, 'utf8');
      if (!previousService.includes(MANAGED_MARKER)) throw new Error('A foreign service file uses this label; it was preserved.');
    }
    wasRunning = isRunning(service);
    if (service.type !== 'none' && (previousService !== null || wasRunning)) { await stop(service); stopped = true; }
    if (await currentRelease(prefix) !== previous) throw new Error('Current release changed before activation.');
    await switchCurrent(prefix, release);
    changed = true;
    if (service.file) {
      await fs.mkdir(path.dirname(service.file), { recursive: true, mode: 0o700 });
      await atomicWrite(service.file, service.text);
      start(service);
    }
    const status = service.type === 'none' ? null : await health(config);
    if (service.type !== 'none' && !isRunning(service)) throw new Error('The managed service is not running after its health probe.');
    return { activated: true, previousRelease: previous, service: { type: service.type, label: service.label, file: service.file || null }, health: status };
  } catch (error) {
    if (changed && await currentRelease(prefix) === release) {
      try {
        if (service.type !== 'none') await stop(service);
        await switchCurrent(prefix, previous);
        if (service.file) {
          if (service.type === 'systemd' && previousService === null) run('systemctl', ['--user', 'disable', service.label]);
          if (previousService === null) await fs.rm(service.file, { force: true });
          else await atomicWrite(service.file, previousService);
          if (service.type === 'systemd') run('systemctl', ['--user', 'daemon-reload']);
          if (wasRunning && previousService !== null) start(service);
        }
      } catch (rollbackError) { throw new Error(`${error.message} Rollback also failed: ${rollbackError.message}`); }
    } else if (!changed && stopped && wasRunning && previousService !== null) {
      try { start(service); } catch (rollbackError) { throw new Error(`${error.message} Restart of the previous service also failed: ${rollbackError.message}`); }
    }
    throw error;
  } finally { await fs.rm(lock, { recursive: true, force: true }); }
}

export async function retireService(options, runtime = {}) {
  requireSupportedNode();
  return retireOwnedService(options, { ...runtime, serviceDefinition, currentRelease });
}

if (process.argv[1] && (await fs.realpath(process.argv[1]).catch(() => null)) === fileURLToPath(import.meta.url)) {
  try {
    const [action, ...argv] = process.argv.slice(2);
    const args = parseArgs(argv, ['--prefix', '--release', '--expected-current', '--service', '--request-id'], ['--help']);
    if (args.help || !action || action === '--help') console.log('Usage: node scripts/service.mjs activate --prefix PATH --release PATH --expected-current PATH|none [--service auto|launchd|systemd|none]\n'
      + '       node scripts/service.mjs retire --prefix PATH --expected-current OLD_RELEASE --request-id STABLE_ID [--service auto|launchd|systemd]');
    else {
      if (action === 'retire') {
        if (!args.prefix || args.release) throw new Error('Use retire with --prefix, --expected-current and --request-id; do not pass --release.');
        console.log(JSON.stringify(await retireService({ prefix: args.prefix, expectedCurrent: args['expected-current'], requestId: args['request-id'], service: args.service }), null, 2));
      } else {
        if (action !== 'activate' || !args.prefix || !args.release || args['request-id']) throw new Error('Use activate with --prefix and --release.');
        console.log(JSON.stringify(await activateRelease({ prefix: args.prefix, release: args.release, expectedCurrent: args['expected-current'], service: args.service }), null, 2));
      }
    }
  } catch (error) {
    if (error.receiptPath) console.error(JSON.stringify({ ok: false, error: { code: error.code || 'RETIREMENT_FAILED',
      message: error.message, receiptPath: error.receiptPath, outcomeUnknown: error.outcomeUnknown === true,
      ...(error.receiptWriteErrorCode ? { receiptWriteErrorCode: error.receiptWriteErrorCode } : {}) } }));
    else console.error(`bezbrowser service: ${error.message}`);
    process.exitCode = 1;
  }
}
