import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extensionIdFromKey, extensionIdFromPath } from '../../src/extension-sources.mjs';

const execute = promisify(execFile);
const fail = (code, message, details) => Object.assign(new Error(message), { code, details });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const EXCHANGE = `import ctypes, os, sys
lib = ctypes.CDLL(None, use_errno=True)
a, b = map(os.fsencode, sys.argv[1:])
if sys.platform == 'darwin':
    result = lib.renamex_np(a, b, 2)
elif sys.platform.startswith('linux'):
    result = lib.renameat2(-100, a, -100, b, 2)
else:
    raise RuntimeError('Atomic directory exchange is unavailable')
if result:
    err = ctypes.get_errno()
    raise OSError(err, os.strerror(err))
`;

async function exchange(a, b) {
  // POSIX rename cannot replace a nonempty directory. These kernel operations
  // exchange two complete trees in a single step on their shared filesystem.
  try { await execute('/usr/bin/python3', ['-c', EXCHANGE, a, b], { timeout: 10000 }); }
  catch (error) { throw fail('ATOMIC_EXCHANGE_UNAVAILABLE', 'The filesystem did not confirm an atomic package exchange.', { cause: error.code }); }
}

const OMIT = new Set(['_metadata', '.DS_Store']);
const bridgeManifest = JSON.parse(await fs.readFile(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));
const bridgeExtensionId = extensionIdFromKey(bridgeManifest.key);

async function rejectNestedCheckout(root) {
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (entry.name === '.git') throw fail('UNMANAGED_EXTENSION_DIRECTORY', 'Replacing this directory would remove Git metadata.');
    if (entry.isDirectory()) await rejectNestedCheckout(path.join(root, entry.name));
  }
}

async function packageSnapshot(root, { copyTo, signal, protectBootstrap }) {
  let bytes = 0, count = 0;
  const files = [];
  const hash = createHash('sha256');
  async function visit(subdir) {
    const names = (await fs.readdir(path.join(root, subdir))).sort();
    for (const name of names) {
      signal?.throwIfAborted();
      const relative = subdir ? subdir + '/' + name : name;
      if (name === '.git' || OMIT.has(relative) || (protectBootstrap && relative === 'bootstrap.json')) continue;
      const filename = path.join(root, relative), stat = await fs.lstat(filename);
      if (++count > 50000) throw fail('SOURCE_TOO_LARGE', 'The extension exceeds the package entry limit.');
      if (stat.isDirectory()) {
        if (copyTo) await fs.mkdir(path.join(copyTo, relative), { mode: 0o700 });
        await visit(relative);
      } else {
        if (!stat.isFile()) throw fail('UNSUPPORTED_PACKAGE_FILE', 'Package contains a symlink or another nonregular entry: ' + relative);
        const handle = await fs.open(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const current = await handle.stat();
          if (!current.isFile() || current.size > 128 * 1024 * 1024 || (bytes += current.size) > 512 * 1024 * 1024)
            throw fail('SOURCE_TOO_LARGE', 'The extension exceeds the package size limit.');
          const data = await handle.readFile();
          if (data.length !== current.size) throw fail('PACKAGE_CHANGED', 'A package file changed during inspection.');
          files.push([relative, sha(data)]);
          if (copyTo) await fs.writeFile(path.join(copyTo, relative), data, { flag: 'wx', mode: stat.mode & 0o100 ? 0o700 : 0o600 });
        } finally { await handle.close(); }
      }
    }
  }
  await visit('');
  for (const entry of files.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) {
    hash.update(JSON.stringify(entry) + '\n');
  }
  return hash.digest('hex');
}

// The initial adoption pin uses the same public package digest as a subsequent
// bridge file update. It never reads or hashes the profile's bootstrap secrets.
export function fingerprintBridgeFiles(root, { signal } = {}) {
  return packageSnapshot(root, { signal, protectBootstrap: true });
}

async function copyBootstrap(target, stage) {
  const file = path.join(target, 'bootstrap.json');
  let handle;
  try { handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024 || stat.uid !== process.getuid())
      throw fail('INVALID_BOOTSTRAP', 'The installed bootstrap must be a regular file belonging to this user.');
    await fs.writeFile(path.join(stage, 'bootstrap.json'), await handle.readFile(), { flag: 'wx', mode: 0o600 });
  } finally { await handle.close(); }
}

function expectedId(manifest, target) {
  return manifest.key ? extensionIdFromKey(manifest.key) : extensionIdFromPath(target);
}

export async function promoteExtensionFiles({
  prepared, target, extensionId, checkWritableScope, reload, signal, journal, save, awaitBridgeReload = false,
}) {
  if (awaitBridgeReload && extensionId !== bridgeExtensionId)
    throw fail('SELF_RELOAD_REQUIRED', 'Only this bridge extension can defer its reload to its own leased runtime.');
  const currentManifest = JSON.parse(await fs.readFile(path.join(target, 'manifest.json'), 'utf8'));
  if (expectedId(currentManifest, target) !== extensionId || expectedId(prepared.manifest, target) !== extensionId)
    throw fail('EXTENSION_ID_MISMATCH', 'The installed and replacement manifests must produce the registered ID at its final path.');
  const protectBootstrap = extensionId === bridgeExtensionId;
  const snapshot = (root, options) => packageSnapshot(root, { ...options, protectBootstrap });
  const beforeFingerprint = await snapshot(target, { signal });
  const expectedFingerprint = await snapshot(prepared.directory, { signal });
  const changed = beforeFingerprint !== expectedFingerprint;
  journal.fileUpdate = { target, beforeFingerprint, afterFingerprint: expectedFingerprint, changed };
  await save();
  let stage, swapped = false, keepStage = false, reloadOriginal = false;
  const operator = journal.fileUpdate;
  try {
    if (changed) {
      await checkWritableScope();
      stage = await fs.mkdtemp(path.join(path.dirname(target), '.bezbrowser-swap-'));
      const stagedFingerprint = await snapshot(prepared.directory, { copyTo: stage, signal });
      if (stagedFingerprint !== expectedFingerprint || await snapshot(stage, { signal }) !== expectedFingerprint)
        throw fail('PACKAGE_CHANGED', 'Package contents changed while staging the replacement.');
      const stagedManifest = JSON.parse(await fs.readFile(path.join(stage, 'manifest.json'), 'utf8'));
      if (JSON.stringify(stagedManifest) !== JSON.stringify(prepared.manifest) || expectedId(stagedManifest, target) !== extensionId)
        throw fail('PACKAGE_CHANGED', 'The staged manifest differs from the validated source identity.');
      if (protectBootstrap) await copyBootstrap(target, stage);
      signal?.throwIfAborted();
      if (await snapshot(target, { signal }) !== beforeFingerprint) throw fail('PACKAGE_CHANGED', 'Installed files changed during preparation.');
      await checkWritableScope();
      await rejectNestedCheckout(target);
      operator.backupPath = stage;
      journal.phase = 'exchanging-extension-files';
      await save();
      const before = await fs.stat(target);
      try { await exchange(target, stage); swapped = true; }
      catch (error) {
        // Process loss after the syscall is distinguishable by the original directory inode.
        const a = await fs.stat(target).catch(() => null), b = await fs.stat(stage).catch(() => null);
        if (a?.ino === before.ino && a.dev === before.dev) throw error;
        if (b?.ino === before.ino && b.dev === before.dev) swapped = true;
        else { keepStage = true; throw fail('OPERATION_OUTCOME_UNKNOWN', 'Package exchange could not be reconciled.', { backupPath: stage }); }
      }
      operator.promoted = true;
      await save();
    }
    const afterFingerprint = await snapshot(target);
    if (afterFingerprint !== expectedFingerprint) throw fail('PACKAGE_CHANGED', 'The installed files differ from the prepared package.');
    const finalManifest = JSON.parse(await fs.readFile(path.join(target, 'manifest.json'), 'utf8'));
    if (JSON.stringify(finalManifest) !== JSON.stringify(prepared.manifest) || expectedId(finalManifest, target) !== extensionId)
      throw fail('PACKAGE_CHANGED', 'The installed manifest differs from the validated source identity.');
    signal?.throwIfAborted();
    if (awaitBridgeReload) {
      // The physical profile gate and backup survive the one-shot executor.
      // A separate confirmation checks executing code before releasing them.
      keepStage = swapped;
      operator.awaitingReload = true;
      journal.phase = 'awaiting-runtime-reload';
      await save();
      return { beforeFingerprint, afterFingerprint, changed, backupPath: stage, requiresBridgeReload: true };
    }
    journal.phase = 'reloading-extension';
    await save();
    let reloadEvidence;
    try { reloadEvidence = await reload(); }
    catch (error) {
      if (error.code === 'EXTENSION_RELOAD_FAILED' && error.details?.outcomeUnknown === false) {
        reloadOriginal = swapped;
        throw error;
      }
      if (error.details?.dispatched || error.details?.outcomeUnknown) {
        keepStage = swapped;
        throw fail('OPERATION_OUTCOME_UNKNOWN', 'The target reload may have run. Its file receipt is retained for reconciliation.',
          { ...error.details, cause: error.code, beforeFingerprint, afterFingerprint, backupPath: stage });
      }
      throw error;
    }
    operator.reloadConfirmed = true;
    keepStage = swapped;
    if (await snapshot(target) !== afterFingerprint)
      throw fail('OPERATION_OUTCOME_UNKNOWN', 'Package contents changed during reload. Inspect the installed bytes before retrying.',
        { backupPath: stage, beforeFingerprint, afterFingerprint });
    return { beforeFingerprint, afterFingerprint, changed, backupPath: stage, reloadEvidence };
  } catch (error) {
    if (swapped && !keepStage) {
      try {
        await exchange(target, stage);
        if (await snapshot(target) !== beforeFingerprint) throw new Error('Original files did not match');
        operator.rolledBack = true;
        delete operator.backupPath;
        await save();
        if (reloadOriginal) {
          // Chrome positively rejected this package. Restore the former running
          // extension as well as its files, using the same verified profile.
          operator.rollbackReload = await reload();
          error.details = { ...error.details, rolledBack: true, previousReloadConfirmed: true };
          await save();
        }
      } catch (recovery) {
        keepStage = true;
        throw fail('OPERATION_OUTCOME_UNKNOWN', 'The original package or its reload could not be confirmed after rollback.',
          { cause: error.code, recovery: recovery.code, originalFilesRestored: operator.rolledBack === true, retainedPath: stage });
      }
    }
    throw error;
  } finally {
    if (stage && !keepStage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

export async function verifyPromotedExtensionFiles(journal, extensionId) {
  const operator = journal.fileUpdate;
  if (extensionId !== bridgeExtensionId || !operator?.awaitingReload ||
      typeof operator.target !== 'string' || !/^[0-9a-f]{64}$/.test(operator.afterFingerprint ?? ''))
    throw fail('RUNTIME_PROOF_REQUIRED', 'There is no own-extension file stage awaiting confirmation.');
  const manifest = JSON.parse(await fs.readFile(path.join(operator.target, 'manifest.json'), 'utf8'));
  if (expectedId(manifest, operator.target) !== extensionId || manifest.version !== journal.result?.version ||
      await packageSnapshot(operator.target, { protectBootstrap: true }) !== operator.afterFingerprint)
    throw fail('PACKAGE_CHANGED', 'The promoted extension files changed before runtime confirmation.');
}
