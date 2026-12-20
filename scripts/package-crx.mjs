#!/usr/bin/env node
// Build the signed CRX3 and Chrome update manifest (updates.xml) for a release.
//   node scripts/package-crx.mjs --key-file key.pem --repository owner/repo --output-dir dist
// Refuses to sign with a key that does not match the public `key` in extension/manifest.json,
// because that would silently change the extension ID.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { absolutePath, extensionId, parseArgs, publicFiles, requireSupportedNode } from './lib/install-utils.mjs';
import { packCrx3, publicKeyDer, updatesXml, crxUrl } from './lib/crx3.mjs';
import { zipFiles } from './package-zip.mjs';
import { verifyCrx } from '../src/extension-sources.mjs';

async function main() {
  requireSupportedNode();
  const args = parseArgs(process.argv.slice(2), ['--key-file', '--repository', '--output-dir'], ['--help']);
  if (args.help || !args['key-file'] || !args.repository) { console.log('Usage: node scripts/package-crx.mjs --key-file PEM --repository owner/repo [--output-dir dist]'); return; }
  const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const manifest = JSON.parse(await fs.readFile(path.join(source, 'extension/manifest.json'), 'utf8'));
  const appId = extensionId(manifest);
  const pem = await fs.readFile(absolutePath(args['key-file']), 'utf8');
  if (publicKeyDer(pem).toString('base64') !== manifest.key) throw new Error('The signing key does not match extension/manifest.json "key"; refusing to change the extension ID.');
  const files = (await publicFiles(source)).filter((file) => file.relative.split(path.sep)[0] === 'extension');
  const entries = [];
  for (const file of files) entries.push({ name: file.relative.split(path.sep).slice(1).join('/'), executable: false, bytes: await fs.readFile(path.join(source, file.relative)) });
  const crx = packCrx3(zipFiles(entries), pem);
  verifyCrx(crx, { expectedExtensionId: appId });
  const out = absolutePath(args['output-dir'] ?? path.join(source, 'dist'));
  await fs.mkdir(out, { recursive: true });
  await fs.writeFile(path.join(out, `bezbrowser-${manifest.version}.crx`), crx, { flag: 'wx', mode: 0o600 });
  await fs.writeFile(path.join(out, 'updates.xml'), updatesXml({ appId, version: manifest.version, codebase: crxUrl(args.repository, manifest.version) }), { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ extensionId: appId, version: manifest.version, files: entries.length, bytes: crx.length }));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((error) => { console.error(`bezbrowser crx: ${error.message}`); process.exitCode = 1; });
