import { extensionIdFromKey } from '../../src/extension-sources.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code, details: undefined }); };

// Unpacked copies older than 0.6.0 carry the pre-0.6.0 manifest key; their update keeps it
// so Chrome still sees the same extension instead of a new one.
const LEGACY_KEY_CUTOFF = '0.6.0';
const olderThan = (version, cutoff) => {
  const left = version.split('.'), right = cutoff.split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const part = Number(left[i] ?? 0), limit = Number(right[i] ?? 0);
    if (part !== limit) return part < limit;
  }
  return false;
};

export function legacyManifestKeyPlan(installedManifest, registeredId) {
  const version = installedManifest?.version;
  if (typeof registeredId !== 'string' || !/^[a-p]{32}$/.test(registeredId) ||
      typeof version !== 'string' || !/^\d+(?:\.\d+){1,3}$/.test(version) || !olderThan(version, LEGACY_KEY_CUTOFF))
    return undefined;
  const key = installedManifest?.key;
  try {
    if (typeof key !== 'string' || extensionIdFromKey(key) !== registeredId) return undefined;
  } catch { return undefined; }
  return { carryKey: key };
}

export function bridgeFileReloadPlan(extensionId, bridgeExtensionId, awaitBridgeReload) {
  if (awaitBridgeReload && extensionId !== bridgeExtensionId)
    fail('SELF_RELOAD_REQUIRED', 'Only this bridge extension can defer its reload to its own leased runtime.');
  return awaitBridgeReload ? 'bridge' : 'native';
}

export function promotedFileStagePlan(journal, extensionId, bridgeExtensionId) {
  const operator = journal.fileUpdate;
  if (extensionId !== bridgeExtensionId || !operator?.awaitingReload ||
      typeof operator.target !== 'string' || !/^[0-9a-f]{64}$/.test(operator.afterFingerprint ?? ''))
    fail('RUNTIME_PROOF_REQUIRED', 'There is no own-extension file stage awaiting confirmation.');
  return { target: operator.target, fingerprint: operator.afterFingerprint, version: journal.result?.version };
}

export function requirePromotedManifest(actualId, actualVersion, extensionId, version) {
  if (actualId !== extensionId || actualVersion !== version)
    fail('PACKAGE_CHANGED', 'The promoted extension files changed before runtime confirmation.');
}

export function requirePromotedFingerprint(actual, expected) {
  if (actual !== expected) fail('PACKAGE_CHANGED', 'The promoted extension files changed before runtime confirmation.');
}
