import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createReleaseManifest } from '../scripts/release-manifest.mjs';
import * as publisher from '../scripts/release-manifest.mjs';

const bytes = Buffer.from('public deterministic release archive');
const sourceDigest = 'a'.repeat(64);
const receipt = {
  artifact: `/tmp/bezbrowser-0.4.3-${sourceDigest.slice(0, 12)}.zip`,
  version: '0.4.3', sourceSha256: sourceDigest,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  bytes: bytes.length, credentials: 'excluded',
};
const release = { repository: 'megamen32/bezbrowser', tag: 'v0.4.3', sourceCommit: 'b'.repeat(40) };

test('public update manifest binds exact version, source, archive and repository', () => {
  assert.deepEqual(createReleaseManifest(receipt, release, bytes), {
    schemaVersion: 1, version: '0.4.3', sourceDigest, sourceCommit: release.sourceCommit,
    artifact: {
      url: `https://github.com/megamen32/bezbrowser/releases/download/v0.4.3/bezbrowser-0.4.3-${sourceDigest.slice(0, 12)}.zip`,
      sha256: receipt.sha256, bytes: bytes.length,
    },
  });
});

test('release rejects changed archive bytes or a false receipt size', () => {
  assert.throws(() => createReleaseManifest(receipt, release, Buffer.from('tampered')), /size|digest/);
  assert.throws(() => createReleaseManifest({ ...receipt, bytes: bytes.length + 1 }, release, bytes), /size/);
  assert.throws(() => createReleaseManifest({ ...receipt, sha256: 'c'.repeat(64) }, release, bytes), /digest/);
});

test('release refuses mismatched tag, unsafe repository and mutable asset names', () => {
  assert.throws(() => createReleaseManifest(receipt, { ...release, tag: 'v0.4.2' }, bytes), /tag/);
  assert.throws(() => createReleaseManifest(receipt, { ...release, repository: 'megamen32/bezbrowser/../private' }, bytes), /repository/);
  assert.throws(() => createReleaseManifest({ ...receipt, artifact: '/tmp/latest.zip' }, release, bytes), /name/);
  assert.throws(() => createReleaseManifest(receipt, { ...release, sourceCommit: 'main' }, bytes), /commit/);
});

test('stable channel does not publish prereleases or packages without credential exclusion', () => {
  assert.throws(() => createReleaseManifest({ ...receipt, version: '0.4.3-rc.1' }, release, bytes), /stable version/);
  assert.throws(() => createReleaseManifest({ ...receipt, credentials: undefined }, release, bytes), /credentials/);
  assert.throws(() => createReleaseManifest({ ...receipt, sourceSha256: 'unknown' }, release, bytes), /source digest/);
});

test('publisher CLI verifies actual archive bytes and never overwrites an existing manifest', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bezbrowser-release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const artifact = path.join(dir, path.basename(receipt.artifact));
  const receiptPath = path.join(dir, 'receipt.json');
  const output = path.join(dir, 'stable.json');
  await writeFile(artifact, bytes);
  await writeFile(receiptPath, JSON.stringify({ ...receipt, artifact }));
  const cli = fileURLToPath(new URL('../scripts/release-manifest.mjs', import.meta.url));
  const args = [cli, '--receipt', receiptPath, '--repository', release.repository, '--tag', release.tag,
    '--commit', release.sourceCommit, '--output', output];
  execFileSync(process.execPath, args);
  const first = await readFile(output, 'utf8');
  assert.deepEqual(JSON.parse(first), createReleaseManifest(receipt, release, bytes));
  const repeated = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(repeated.status, 1);
  assert.match(repeated.stderr, /EEXIST/);
  assert.equal(await readFile(output, 'utf8'), first);
  await writeFile(artifact, Buffer.from('tampered archive'));
  const corrupted = spawnSync(process.execPath, [...args.slice(0, -1), path.join(dir, 'changed.json')], { encoding: 'utf8' });
  assert.equal(corrupted.status, 1);
  assert.match(corrupted.stderr, /size|digest/);
});

test('stable promotion is monotonic across different tags and manual historical runs', () => {
  const published = version => ({ tag_name: `v${version}`, draft: false, prerelease: false });
  publisher.assertStableAdvance('0.4.3', []);
  publisher.assertStableAdvance('0.4.5', [published('0.4.4'), published('0.4.3')]);
  assert.throws(() => publisher.assertStableAdvance('0.4.4', [published('0.4.5')]), /newer/);
  assert.throws(() => publisher.assertStableAdvance('0.4.5', [published('0.4.5')]), /exists/);
  assert.throws(() => publisher.assertStableAdvance('0.4.4', [{ ...published('0.4.4'), draft: true }]), /exists/);
  assert.throws(() => publisher.assertStableAdvance('0.4.4', { message: 'API failure' }), /release list/);
  assert.throws(() => publisher.assertStableAdvance('0.4.4', [{ tag_name: 'v0.4.3' }]), /release record/);
});

test('publisher enforces the updater version and archive-size limits', () => {
  const version = '9007199254740992.0.0';
  assert.throws(() => createReleaseManifest({ ...receipt, version, artifact: `/tmp/bezbrowser-${version}-${sourceDigest.slice(0, 12)}.zip` },
    { ...release, tag: `v${version}` }, bytes), /stable version/);
  const length = 128 * 1024 * 1024 + 1;
  assert.throws(() => createReleaseManifest({ ...receipt, bytes: length }, release, { length }), /size/);
});
