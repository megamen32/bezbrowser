import fs from 'node:fs/promises';
import path from 'node:path';
import { extensionIdFromKey } from '../../src/extension-sources.mjs';
import bridgeManifest from '../../extension/manifest.json' with { type: 'json' };
import { fingerprintBridgeFiles } from './extension-file-update.mjs';
import { requireOutsideGit } from './install-utils.mjs';
import { createAdoptionPolicy } from './extension-adoption-policy.mjs';

export { adoptionProfile } from './extension-adoption-policy.mjs';

const policy = createAdoptionPolicy({ bridgeId: extensionIdFromKey(bridgeManifest.key), identifyExtension: extensionIdFromKey });
const statFacts = stat => ({ isDirectory: stat.isDirectory(), isFile: stat.isFile(),
  uid: stat.uid, mode: stat.mode, nlink: stat.nlink, size: stat.size });

// Inspect even excluded metadata and bootstrap entries, without reading their
// contents. An adoption receipt must not grant ownership over linked files.
export async function assertOwnedAdoptionTree(target, uid, signal) {
  policy.canonical(target, await fs.realpath(target));
  let counts = { count: 0, bytes: 0 };
  async function visit(filename, depth = 0) {
    signal?.throwIfAborted();
    const next = policy.treeEntry(statFacts(await fs.lstat(filename)), { uid, depth, counts });
    counts = next.counts;
    if (next.kind === 'directory') {
      for (const name of await fs.readdir(filename)) {
        policy.child(name);
        await visit(path.join(filename, name), depth + 1);
      }
    }
  }
  await visit(target);
  policy.root(statFacts(await fs.lstat(target)));
}

export async function inspectExistingAdoption(request, binding, readNative, signal) {
  policy.request(request);
  const entry = policy.registered(await readNative(binding));
  policy.path(entry.path, request.expectedPath);
  policy.path(await fs.realpath(entry.path), request.expectedPath);
  const target = request.expectedPath;
  await requireOutsideGit(target);
  await assertOwnedAdoptionTree(target, binding.identity.uid, signal);
  const handle = await fs.open(path.join(target, 'manifest.json'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let manifest;
  try {
    policy.manifestStat(statFacts(await handle.stat()), binding.identity.uid);
    manifest = policy.parseManifest(await handle.readFile('utf8'));
  } finally { await handle.close(); }
  policy.manifest(manifest, entry);
  const fingerprint = await fingerprintBridgeFiles(target, { signal });
  policy.fingerprint(request, manifest, fingerprint);
  const current = policy.registered(await readNative(binding), true);
  policy.path(current.path, target, true);
  policy.path(await fs.realpath(current.path), target, true);
  policy.currentVersion(current, manifest);
  return policy.result(target, manifest, fingerprint, entry);
}
