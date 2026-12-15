import {definitions, extensionUpdateHint} from '../src/browser-tools.mjs';
import {RUNTIME_CODE_VERSION} from '../extension/executor.js';

process.stdout.write(JSON.stringify({
  version: RUNTIME_CODE_VERSION, instructions: extensionUpdateHint,
  tools: definitions.map(({taskSupport, ...tool}) => tool),
}));
