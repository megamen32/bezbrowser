import { extensionIdFromKey } from '../../src/extension-sources.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code, details: undefined }); };

// BezBrowser's extension was given another manifest key in 0.6.0. A copy that Chrome registered under the first
// one keeps that key in every update, so that Chrome still sees the same extension and not a second one.
const FIRST_EXTENSION_ID = 'gobhoocjlpfamhhjpnckaclmedbidoha';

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
