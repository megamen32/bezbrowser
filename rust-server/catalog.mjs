import {definitions, extensionUpdateHint} from '../src/browser-tools.mjs';
import {RUNTIME_CODE_VERSION} from '../extension/executor.js';
import {tabTools} from '../extension/tab-tools.js';

process.stdout.write(JSON.stringify({
  version: RUNTIME_CODE_VERSION, instructions: extensionUpdateHint,
  tabNames:[...tabTools.keys()],
  tools: definitions.map(({taskSupport, ...tool}) => tool),
}));
