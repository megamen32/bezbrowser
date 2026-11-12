#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { absolutePath, copyPublicFiles, digest, exists, extensionId, parseArgs, publicFiles, requireSupportedNode, run, sourceDigest } from './lib/install-utils.mjs';

const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
try {
  requireSupportedNode();
  const args = parseArgs(process.argv.slice(2), ['--output'], ['--help']);
  if (args.help) {
    console.log('Usage: node scripts/package.mjs [--output /absolute/bezbrowser.tar.gz]\nPackages public source and lockfile. Excludes bootstrap credentials and node_modules.');
  } else {
    const files = await publicFiles(source);
    const hash = await sourceDigest(source, files);
    const pkg = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'));
    const id = extensionId(JSON.parse(await fs.readFile(path.join(source, 'extension/manifest.json'), 'utf8')));
    const output = absolutePath(args.output || path.join(source, 'dist', `bezbrowser-${pkg.version}-${hash.slice(0, 12)}.tar.gz`));
    if (await exists(output)) throw new Error(`Output already exists: ${output}`);
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bezbrowser-package-'));
    try {
      await copyPublicFiles(source, path.join(temporary, 'bezbrowser'), files);
      if (await sourceDigest(path.join(temporary, 'bezbrowser'), files) !== hash) throw new Error('Source changed while packaging; no artifact was published.');
      await fs.mkdir(path.dirname(output), { recursive: true });
      run('tar', ['-czf', output, '-C', temporary, 'bezbrowser']);
      await fs.chmod(output, 0o600);
      console.log(JSON.stringify({ artifact: output, sha256: digest(await fs.readFile(output)), sourceSha256: hash, version: pkg.version, extensionId: id, dependencies: 'npm ci --omit=dev --ignore-scripts on target host', credentials: 'excluded' }, null, 2));
    } finally { await fs.rm(temporary, { recursive: true, force: true }); }
  }
} catch (error) { console.error(`bezbrowser package: ${error.message}`); process.exitCode = 1; }
