import { extensionIdFromKey } from '../../src/extension-sources.mjs';
import { FIRST_EXTENSION_ID } from '../../src/own-extension.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code, details: undefined }); };

// Chrome must still see the same extension after an update, and not a second one.
export function legacyManifestKeyPlan(installedManifest, registeredId) {
  const key = installedManifest?.key;
  if (registeredId !== FIRST_EXTENSION_ID || typeof key !== 'string') return undefined;
  try { return extensionIdFromKey(key) === registeredId ? { carryKey: key } : undefined; } catch { return undefined; }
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
