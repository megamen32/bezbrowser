#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sha256 = /^[a-f0-9]{64}$/;
const maxArchiveBytes = 128 * 1024 * 1024;

function versionParts(version) {
  if (typeof version !== 'string' || !stableVersion.test(version)) return null;
  const parts = version.split('.').map(Number);
  return parts.every(Number.isSafeInteger) ? parts : null;
}

export function assertStableAdvance(version, releases) {
  const candidate = versionParts(version);
  if (!candidate) throw new Error('A stable version is required.');
  if (!Array.isArray(releases)) throw new Error('A successful release list is required.');
  for (const release of releases) {
    if (!release || typeof release.tag_name !== 'string' || typeof release.draft !== 'boolean' || typeof release.prerelease !== 'boolean') {
      throw new Error('Invalid release record; publication stopped.');
    }
    if (release.tag_name === `v${version}`) throw new Error('This tag already exists; reconcile its release before retrying.');
    if (release.draft || release.prerelease || !release.tag_name.startsWith('v')) continue;
    const current = versionParts(release.tag_name.slice(1));
    if (!current) continue;
    let comparison = 0;
    for (let i = 0; i < candidate.length; i++) {
      if (candidate[i] === current[i]) continue;
      comparison = candidate[i] > current[i] ? 1 : -1;
      break;
    }
    if (comparison <= 0) throw new Error(`Stable release must be newer than ${release.tag_name}.`);
  }
}

export function createReleaseManifest(receipt, release, bytes) {
  if (!versionParts(receipt.version)) throw new Error('A stable version is required.');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(release.repository ?? '')) {
    throw new Error('Invalid GitHub repository.');
  }
  if (release.tag !== `v${receipt.version}`) throw new Error('Release tag does not match package version.');
  if (!/^[a-f0-9]{40}$/.test(release.sourceCommit ?? '')) throw new Error('An exact source commit is required.');
  if (!sha256.test(receipt.sourceSha256 ?? '')) throw new Error('Invalid source digest.');
  if (receipt.credentials !== 'excluded') throw new Error('Package receipt must confirm credentials are excluded.');
  const asset = `bezbrowser-${receipt.version}-${receipt.sourceSha256.slice(0, 12)}.zip`;
  if (typeof receipt.artifact !== 'string' || path.basename(receipt.artifact) !== asset) {
    throw new Error('Archive name must include the exact version and source digest.');
  }
  if (!Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0 || receipt.bytes > maxArchiveBytes || bytes.length !== receipt.bytes) {
    throw new Error('Archive size does not match package receipt.');
  }
  if (!sha256.test(receipt.sha256 ?? '') || createHash('sha256').update(bytes).digest('hex') !== receipt.sha256) {
    throw new Error('Archive digest does not match package receipt.');
  }
  return {
    schemaVersion: 1,
    version: receipt.version,
    sourceDigest: receipt.sourceSha256,
    sourceCommit: release.sourceCommit,
    artifact: {
      url: `https://github.com/${release.repository}/releases/download/${release.tag}/${asset}`,
      sha256: receipt.sha256,
      bytes: receipt.bytes,
    },
  };
}

export function parseReleaseManifestArguments(argv) {
  const args = {};
  const allowed = new Set(['--receipt', '--repository', '--tag', '--commit', '--output']);
  for (let i = 0; i < argv.length; i += 2) {
    if (!allowed.has(argv[i]) || args[argv[i]] !== undefined || !argv[i + 1] || argv[i + 1].startsWith('--')) {
      throw new Error('Usage: release-manifest.mjs --receipt FILE --repository OWNER/REPO --tag VERSION_TAG --commit SHA --output FILE');
    }
    args[argv[i]] = argv[i + 1];
  }
  if (Object.keys(args).length !== allowed.size) throw new Error('All release arguments are required.');
  return args;
}

async function main(argv) {
  const args = parseReleaseManifestArguments(argv);
  const receipt = JSON.parse(await fs.readFile(args['--receipt'], 'utf8'));
  const bytes = await fs.readFile(receipt.artifact);
  const manifest = createReleaseManifest(receipt, {
    repository: args['--repository'], tag: args['--tag'], sourceCommit: args['--commit'],
  }, bytes);
  const output = path.resolve(args['--output']);
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o644 });
  process.stdout.write(`${JSON.stringify({ manifest: output, version: manifest.version, artifact: manifest.artifact.url })}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(`bezbrowser release: ${error.message}`); process.exitCode = 1; });
}
