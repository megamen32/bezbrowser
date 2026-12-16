import {mkdir,writeFile} from 'node:fs/promises';
import {buildPageBundle} from '../src/webmcp-page.mjs';
const dir=new URL('../packages/browser-core/v1/',import.meta.url);
await mkdir(dir,{recursive:true});
await writeFile(new URL('bezbrowser.js',dir),buildPageBundle());
