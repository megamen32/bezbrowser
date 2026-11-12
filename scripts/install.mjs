#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { absolutePath, copyPublicFiles, digest, exists, extensionId, isInside, MANAGED_MARKER, parseArgs, privateDirectory, publicFiles, requireOutsideGit, requireSupportedNode, resolveNpmCli, run, sourceDigest } from './lib/install-utils.mjs';
import { activateRelease } from './service.mjs';

const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const USAGE = `Usage: node scripts/install.mjs [options]

  --prefix PATH          Installation directory outside the source checkout
  --config-dir PATH      Protected configuration directory (default: PREFIX/config)
  --state-dir PATH       Persistent state directory (default: PREFIX/state)
  --host HOST            New server bind host (default: 127.0.0.1)
  --port NUMBER          New server port (default: 17865)
  --server-url URL       Extension ws://loopback/bridge or wss://host/bridge URL
  --browser-label LABEL  Human-readable browser label (default: this hostname)
  --activate             Switch current and start the user service
  --expected-current P   Required with --activate: previous release path or none
  --service TYPE         auto, launchd, systemd or none (default: auto)
  --help

The default stages a complete candidate, protected config and extension bootstrap.
It does not change current, start services or operate Chrome. Existing keys persist.
`;

function loopback(host) { return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host); }
function defaultPrefix() {
  return process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library/Application Support/bezbrowser')
    : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'bezbrowser');
}

function bridgeUrl(value) {
  const url = new URL(value);
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/bridge')) {
    throw new Error('server-url must be ws://loopback/.../bridge or wss://host/.../bridge without credentials, query or fragment.');
  }
  if (url.protocol === 'ws:' && !loopback(url.hostname)) throw new Error('Remote bridge connections require wss://.');
  return url.toString();
}

function validateConfig(config) {
  if (config.version !== 1 || typeof config.host !== 'string' || !/^[A-Za-z0-9:.-]{1,253}$/u.test(config.host) || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 || !path.isAbsolute(config.stateDir || '')) {
    throw new Error('Existing config does not match the version 1 server configuration.');
  }
  for (const field of ['deviceKey', 'bearerToken']) {
    if (typeof config[field] !== 'string' || !/^[0-9a-f]{64}$/iu.test(config[field])) throw new Error(`Config ${field} must be 32 random bytes encoded as 64 hex characters.`);
  }
}

async function install(args) {
  const prefix = absolutePath(args.prefix || defaultPrefix());
  if (isInside(source, prefix)) throw new Error('Installation prefix must be outside the source checkout.');
  if (args.activate && !args['expected-current']) throw new Error('--activate requires --expected-current <previous-release-path|none>.');
  const files = await publicFiles(source);
  const sourceSha256 = await sourceDigest(source, files);
  const pkg = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
  const manifest = JSON.parse(await fs.readFile(path.join(source, 'extension/manifest.json'), 'utf8'));
  const id = extensionId(manifest);
  const nodePath = await fs.realpath(process.execPath);
  const configDirectory = absolutePath(args['config-dir'] || path.join(prefix, 'config'));
  if (isInside(source, configDirectory)) throw new Error('Configuration must be outside the source checkout.');
  await requireOutsideGit(prefix);
  await requireOutsideGit(configDirectory);
  await privateDirectory(prefix);
  await privateDirectory(path.join(prefix, 'releases'));
  await privateDirectory(path.join(prefix, 'logs'));
  await privateDirectory(configDirectory);
  const configPath = path.join(configDirectory, 'server.json');
  let config;
  if (await exists(configPath)) {
    const stat = await fs.lstat(configPath);
    if (!stat.isFile() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) throw new Error('Existing config must be a regular file owned by this user.');
    config = JSON.parse(await fs.readFile(configPath, 'utf8'));
    validateConfig(config);
    if (args['server-url']) {
      const requested = new URL(bridgeUrl(args['server-url']));
      const expected = config.publicUrl ? bridgeUrl(`${config.publicUrl.replace(/^http/u, 'ws').replace(/\/$/u, '')}/bridge`) : null;
      const localEquivalent = requested.protocol === 'ws:' && loopback(requested.hostname) && Number(requested.port || 80) === config.port && requested.pathname === '/bridge';
      if (!localEquivalent && requested.toString() !== expected) throw new Error('Existing config publicUrl does not match --server-url. Update the protected server config as part of the deployment, then stage again; live config was preserved.');
    }
    for (const [argument, field, convert] of [['host', 'host', String], ['port', 'port', Number], ['state-dir', 'stateDir', absolutePath]]) {
      if (args[argument] && convert(args[argument]) !== config[field]) throw new Error(`Existing config ${field} differs from --${argument}; existing configuration was preserved.`);
    }
    await fs.chmod(configPath, 0o600);
  } else {
    const port = Number(args.port || 17865);
    const host = args.host || '127.0.0.1';
    config = { version: 1, host, port, stateDir: absolutePath(args['state-dir'] || path.join(prefix, 'state')), deviceKey: crypto.randomBytes(32).toString('hex'), bearerToken: crypto.randomBytes(32).toString('hex') };
    validateConfig(config);
    if (!loopback(host) && !args['server-url']) throw new Error('--server-url is required when binding a non-loopback address.');
    if (isInside(source, config.stateDir)) throw new Error('Persistent state must be outside the source checkout.');
    await requireOutsideGit(config.stateDir);
    if (args['server-url']) {
      const publicUrl = new URL(bridgeUrl(args['server-url']));
      publicUrl.protocol = publicUrl.protocol === 'wss:' ? 'https:' : 'http:';
      publicUrl.pathname = publicUrl.pathname.slice(0, -'/bridge'.length) || '/';
      config.publicUrl = publicUrl.toString().replace(/\/$/u, '');
    }
    await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  }
  await requireOutsideGit(config.stateDir);
  await privateDirectory(config.stateDir);
  const urlHost = config.host === '::1' ? '[::1]' : config.host;
  const savedUrl = config.publicUrl ? `${config.publicUrl.replace(/^http/u, 'ws').replace(/\/$/u, '')}/bridge` : null;
  const serverUrl = bridgeUrl(args['server-url'] || savedUrl || `ws://${urlHost}:${config.port}/bridge`);
  const browserLabel = args['browser-label'] || os.hostname();
  if (browserLabel.length > 200 || /[\0\r\n]/u.test(browserLabel)) throw new Error('browser-label must be a single line of at most 200 characters.');
  const bootstrap = { serverUrl, deviceKey: config.deviceKey, browserLabel };
  const variant = digest(JSON.stringify({ bootstrap, nodePath, configPath })).slice(0, 8);
  const releaseId = `${pkg.version}-${sourceSha256.slice(0, 12)}-${variant}`;
  if (!/^[0-9a-z._+-]+$/iu.test(releaseId)) throw new Error('Package version is unsuitable for a release directory.');
  const release = path.join(prefix, 'releases', releaseId);
  const service = args.service || 'auto';
  if (!['auto', 'launchd', 'systemd', 'none'].includes(service)) throw new Error('--service must be auto, launchd, systemd or none.');
  const receipt = { managedBy: MANAGED_MARKER, format: 1, version: pkg.version, releaseId, release, prefix, sourceSha256, nodePath, configPath, stateDir: config.stateDir, serverUrl, browserLabel, extensionId: id, service, createdAt: new Date().toISOString() };
  let reused = false;
  if (await exists(release)) {
    const existing = JSON.parse(await fs.readFile(path.join(release, 'install.json'), 'utf8'));
    if (existing.managedBy !== MANAGED_MARKER || existing.sourceSha256 !== sourceSha256 || existing.configPath !== configPath || existing.nodePath !== nodePath) throw new Error(`Existing release does not match this candidate: ${release}`);
    if (!(await exists(path.join(release, 'node_modules')))) throw new Error('Existing candidate has no dependencies; preserve it and use a fresh release candidate.');
    reused = true;
  } else {
    const stage = await fs.mkdtemp(path.join(prefix, 'releases', '.stage-'));
    try {
      await copyPublicFiles(source, stage, files);
      if (await sourceDigest(stage, files) !== sourceSha256) throw new Error('Source changed while staging; no release was published.');
      const npmCli = await resolveNpmCli(nodePath);
      console.error('bezbrowser: installing pinned production dependencies in the staged release');
      run(nodePath, [npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], {
        cwd: stage,
        env: { ...process.env, PATH: `${path.dirname(nodePath)}${path.delimiter}${process.env.PATH || ''}` },
        timeout: 180_000,
      });
      await fs.writeFile(path.join(stage, 'extension/bootstrap.json'), `${JSON.stringify(bootstrap, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      await fs.writeFile(path.join(stage, 'install.json'), `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      await fs.rename(stage, release);
    } finally { await fs.rm(stage, { recursive: true, force: true }); }
  }
  const activation = args.activate
    ? await activateRelease({ prefix, release, expectedCurrent: args['expected-current'], service })
    : { activated: false };
  const current = path.join(prefix, 'current');
  const result = {
    staged: true, reused, ...activation, release, configPath, stateDir: config.stateDir, nodePath,
    sourceSha256, extensionId: id, extensionPath: path.join(args.activate ? current : release, 'extension'),
    serverUrl, healthUrl: `http://${loopback(config.host) ? urlHost : '127.0.0.1'}:${config.port}/health`,
    child: { transport: 'stdio', command: nodePath, args: [path.join(current, 'src/cli.mjs'), 'stdio', '--config', configPath, '--client-id', `gptadmin-node-${digest(prefix).slice(0, 12)}`] },
    activateCommand: [nodePath, path.join(release, 'scripts/service.mjs'), 'activate', '--prefix', prefix, '--release', release, '--expected-current', '<previous-release-path-or-none>', '--service', service],
  };
  console.log(JSON.stringify(result, null, 2));
}

try {
  requireSupportedNode();
  const args = parseArgs(process.argv.slice(2), ['--prefix', '--config-dir', '--state-dir', '--host', '--port', '--server-url', '--browser-label', '--expected-current', '--service'], ['--activate', '--help']);
  if (args.help) console.log(USAGE); else await install(args);
} catch (error) { console.error(`bezbrowser install: ${error.message}`); process.exitCode = 1; }
