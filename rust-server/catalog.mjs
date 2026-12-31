import {definitions, extensionUpdateHint} from '../src/browser-tools.mjs';
import {RUNTIME_CODE_VERSION} from '../extension/executor.js';
import {tabTools} from '../extension/tab-tools.js';
import {serverTools} from '../scripts/lib/rust-catalog-policy.mjs';

process.stdout.write(JSON.stringify({
  version: RUNTIME_CODE_VERSION, instructions: extensionUpdateHint,
  tools: serverTools(definitions, tabTools),
}));
