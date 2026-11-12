#!/usr/bin/env node
// Optional private runtime bootstrap. This file also runs with the existing Node 22.8 on Mac Intel.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { absolutePath, exists, parseArgs, privateDirectory, requireOutsideGit, run } from './lib/install-utils.mjs';

// Pinned from https://nodejs.org/dist/v24.22.3/SHASUMS256.txt on 2026-11-12.
const VERSION = '24.22.3';
const SHA256 = {
  'darwin-arm64': 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd',
  'darwin-x64': '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7',
  'linux-arm64': '261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8',
  'linux-x64': '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2',
};

try {
  const args = parseArgs(process.argv.slice(2), ['--prefix'], ['--help']);
  if (args.help) {
    console.log('Usage: node scripts/bootstrap-node.mjs --prefix PATH\nInstalls a checksum-pinned private Node.js runtime. Does not change system Node, services or Chrome.');
  } else {
    if (!args.prefix) throw new Error('--prefix is required.');
    const platform = `${process.platform}-${process.arch}`;
    if (!SHA256[platform]) throw new Error(`No pinned runtime is available for ${platform}.`);
    const prefix = absolutePath(args.prefix);
    await requireOutsideGit(prefix);
    await privateDirectory(prefix);
    const runtimes = path.join(prefix, 'runtimes');
    await privateDirectory(runtimes);
    const name = `node-v${VERSION}-${platform}`;
    const destination = path.join(runtimes, name);
    const nodePath = path.join(destination, 'bin/node');
    const checksum = SHA256[platform];
    let reused = false;
    if (await exists(destination)) {
      const receipt = JSON.parse(await fs.readFile(path.join(destination, 'bezbrowser-runtime.json'), 'utf8'));
      if (receipt.version !== VERSION || receipt.sha256 !== checksum || receipt.platform !== platform) throw new Error('Existing runtime has no matching ownership receipt; it was preserved.');
      reused = true;
    } else {
      const stage = await fs.mkdtemp(path.join(runtimes, '.node-stage-'));
      try {
        const archive = `${name}.tar.gz`;
        const url = `https://nodejs.org/dist/v${VERSION}/${archive}`;
        console.error(`bezbrowser: downloading private Node.js ${VERSION} for ${platform}`);
        const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
        if (!response.ok) throw new Error(`Node.js archive download failed with HTTP ${response.status}.`);
        const expectedSize = Number(response.headers.get('content-length'));
        if (expectedSize > 120 * 1024 * 1024) throw new Error('Node.js archive exceeds the download bound.');
        const chunks = [];
        let bytes = 0;
        for await (const chunk of response.body) {
          bytes += chunk.length;
          if (bytes > 120 * 1024 * 1024) throw new Error('Node.js archive exceeds the download bound.');
          chunks.push(chunk);
        }
        const data = Buffer.concat(chunks);
        const actual = crypto.createHash('sha256').update(data).digest('hex');
        if (actual !== checksum) throw new Error('Downloaded Node.js archive does not match the pinned SHA256.');
        const archivePath = path.join(stage, archive);
        await fs.writeFile(archivePath, data, { mode: 0o600, flag: 'wx' });
        run('tar', ['-xzf', archivePath, '-C', stage]);
        const unpacked = path.join(stage, name);
        await fs.chmod(unpacked, 0o700);
        const version = run(path.join(unpacked, 'bin/node'), ['--version'], { timeout: 5000 });
        if (version !== `v${VERSION}`) throw new Error('Unpacked Node.js runtime reported a different version.');
        await fs.writeFile(path.join(unpacked, 'bezbrowser-runtime.json'), `${JSON.stringify({ version: VERSION, sha256: checksum, platform, source: url }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        await fs.rename(unpacked, destination);
      } finally { await fs.rm(stage, { recursive: true, force: true }); }
    }
    const version = run(nodePath, ['--version'], { timeout: 5000 });
    if (version !== `v${VERSION}`) throw new Error('Installed private Node.js reports a different version.');
    console.log(JSON.stringify({ installed: true, reused, nodePath, version, platform, sha256: checksum, systemNodeChanged: false }, null, 2));
  }
} catch (error) { console.error(`bezbrowser Node bootstrap: ${error.message}`); process.exitCode = 1; }
