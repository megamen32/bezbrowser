import { extensionIdFromKey } from './extension-sources.mjs';
import manifest from '../extension/manifest.json' with { type: 'json' };

// BezBrowser's extension was given another manifest key in 0.6.0. A copy that Chrome registered under the
// first key keeps it in every update and is as much BezBrowser's own extension as one under the current key.
export const FIRST_EXTENSION_ID = 'gobhoocjlpfamhhjpnckaclmedbidoha';
export const bridgeExtensionId = extensionIdFromKey(manifest.key);
/** The ID that counts as BezBrowser's own for an operation on this extension. */
export const ownExtensionId = extensionId => extensionId === FIRST_EXTENSION_ID ? FIRST_EXTENSION_ID : bridgeExtensionId;
