import { copyFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { buildPageBundle } from '../src/webmcp-page.mjs';

if (!process.argv[2]) throw Error('Expected new extension directory');
const out = resolve(process.argv[2]);
await mkdir(out, { mode: 0o755 });
const source = new URL('../extension/', import.meta.url);
for (const name of await readdir(source))
  if (/\.m?js$/.test(name)) await copyFile(new URL(name, source), join(out, name));
await writeFile(join(out, 'bezbrowser.js'), buildPageBundle());
const matches = ['http://*/*', 'https://*/*'];
await writeFile(
  join(out, 'manifest.json'),
  JSON.stringify({
    manifest_version: 3,
    name: 'BezBrowser Context',
    version: '1.0.1',
    incognito: 'split',
    permissions: ['debugger', 'scripting', 'tabs', 'storage'],
    host_permissions: matches,
    background: { service_worker: 'context-worker.js', type: 'module' },
    content_scripts: [{ matches, js: ['bezbrowser.js'], run_at: 'document_start' }],
  }),
);
