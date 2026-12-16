import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

export const MANAGED_MARKER = 'Managed by bezbrowser-server-mcp';
export const PUBLIC_PATHS = ['package.json', 'package-lock.json', 'README.md', 'LICENSE', 'src', 'extension', 'scripts', 'docs', 'test', 'packages/browser-core'];

export function requireSupportedNode() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw new Error('Node.js 22.13 or newer is required.');
}

export function parseArgs(argv, valueOptions, flagOptions = []) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const [name, ...inline] = argv[i].split('=');
    if (flagOptions.includes(name)) {
      if (inline.length) throw new Error(`${name} does not take a value.`);
      options[name.slice(2)] = true;
    } else if (valueOptions.includes(name)) {
      const value = inline.length ? inline.join('=') : argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${name} requires a value.`);
      options[name.slice(2)] = value;
    } else throw new Error(`Unknown option: ${name}`);
  }
  return options;
}

export const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');

export function absolutePath(value) {
  if (typeof value !== 'string' || /[\0\r\n]/u.test(value)) throw new Error('Invalid filesystem path.');
  return path.resolve(value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value);
}

export function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export async function exists(file) {
  try { await fs.lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export async function requireOutsideGit(directory) {
  let current = path.resolve(directory);
  for (;;) {
    if (await exists(path.join(current, '.git'))) throw new Error(`Protected installation paths must be outside Git checkouts: ${directory}`);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export async function privateDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Expected a real directory: ${directory}`);
  if (process.getuid && stat.uid !== process.getuid()) throw new Error(`Directory belongs to another user: ${directory}`);
  await fs.chmod(directory, 0o700);
}

export async function atomicWrite(file, text, mode = 0o600) {
  const temporary = `${file}.new-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  await fs.writeFile(temporary, text, { flag: 'wx', mode });
  try { await fs.rename(temporary, file); } finally { await fs.rm(temporary, { force: true }); }
}

export async function publicFiles(source) {
  const files = [];
  async function walk(relative) {
    const absolute = path.join(source, relative);
    if (!(await exists(absolute))) return;
    const stat = await fs.lstat(absolute);
    if (stat.isSymbolicLink()) throw new Error(`Release sources must not contain symlinks: ${relative}`);
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(absolute)).sort()) {
        if (['node_modules', '.git', '.DS_Store', 'bootstrap.json'].includes(name) || name.endsWith('.log')) continue;
        await walk(path.join(relative, name));
      }
    } else if (stat.isFile()) files.push({ relative, executable: Boolean(stat.mode & 0o111) });
  }
  for (const relative of PUBLIC_PATHS) await walk(relative);
  for (const required of ['package.json', 'package-lock.json', 'src/cli.mjs', 'extension/manifest.json']) {
    if (!files.some((file) => file.relative === required)) throw new Error(`Release source is missing ${required}.`);
  }
  return files.sort((a, b) => a.relative.localeCompare(b.relative));
}

export async function sourceDigest(source, files) {
  const hash = crypto.createHash('sha256');
  for (const { relative } of files) {
    hash.update(relative); hash.update('\0'); hash.update(await fs.readFile(path.join(source, relative))); hash.update('\0');
  }
  return hash.digest('hex');
}

export async function copyPublicFiles(source, destination, files) {
  for (const { relative, executable } of files) {
    const target = path.join(destination, relative);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.copyFile(path.join(source, relative), target);
    await fs.chmod(target, executable ? 0o700 : 0o600);
  }
}

export function run(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const details = String(result.stderr || result.stdout || '').replace(/(Bearer\s+|(?:token|password|secret|key)\s*[=:]\s*)[^\s"']+/gi, '$1[redacted]').slice(0, 1500);
    throw new Error(`${path.basename(program)} exited ${result.status}${details ? `: ${details}` : ''}`);
  }
  return result.stdout.trim();
}

export async function resolveNpmCli(nodePath) {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'npm'),
    path.join(path.dirname(nodePath), 'npm'),
    path.resolve(path.dirname(nodePath), '../lib/node_modules/npm/bin/npm-cli.js'),
    '/opt/homebrew/bin/npm', '/usr/local/bin/npm', '/usr/bin/npm',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const resolved = await fs.realpath(candidate);
      if ((await fs.stat(resolved)).isFile() && /(?:npm-cli\.js|npm)$/u.test(resolved)) return resolved;
    } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
  }
  throw new Error('npm was not found next to the installed Node.js runtime or in its standard installation paths.');
}

export function extensionId(manifest) {
  if (!manifest.key) throw new Error('Extension manifest must contain its stable public key before packaging.');
  const bytes = Buffer.from(manifest.key, 'base64');
  if (bytes.length < 32) throw new Error('Extension public key is invalid.');
  return digest(bytes).slice(0, 32).replace(/[0-9a-f]/gu, (hex) => String.fromCharCode(97 + Number.parseInt(hex, 16)));
}
