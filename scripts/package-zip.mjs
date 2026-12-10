#!/usr/bin/env node
// Deterministic ZIP with the same public source allowlist as the installer.
// Small release archives use ordinary ZIP32; no runtime archive dependency.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {deflateRawSync} from 'node:zlib';
import {absolutePath,digest,parseArgs,publicFiles,sourceDigest,requireSupportedNode,extensionId} from './lib/install-utils.mjs';

const table=Uint32Array.from({length:256},(_,value)=>{
  for(let i=0;i<8;i++)value=value&1?0xedb88320^(value>>>1):value>>>1;
  return value>>>0;
});
function crc32(bytes){let crc=0xffffffff;for(const value of bytes)crc=table[(crc^value)&255]^(crc>>>8);return (crc^0xffffffff)>>>0;}

export function zipFiles(entries){
  if(entries.length>65535)throw new Error('ZIP32 entry limit exceeded.');
  const local=[],central=[];let offset=0;
  for(const entry of entries){
    const name=Buffer.from(entry.name,'utf8'),raw=entry.bytes,compressed=deflateRawSync(raw,{level:9});
    if(raw.length>0xffffffff||offset>0xffffffff||name.length>65535)throw new Error('ZIP32 size limit exceeded.');
    const crc=crc32(raw),header=Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50,0);header.writeUInt16LE(20,4);header.writeUInt16LE(0x800,6);
    header.writeUInt16LE(8,8);header.writeUInt16LE(33,12); // 1980-01-01, fixed for reproducibility.
    header.writeUInt32LE(crc,14);header.writeUInt32LE(compressed.length,18);header.writeUInt32LE(raw.length,22);header.writeUInt16LE(name.length,26);
    local.push(header,name,compressed);
    const record=Buffer.alloc(46);record.writeUInt32LE(0x02014b50,0);record.writeUInt16LE((3<<8)|20,4);
    header.copy(record,6,4,30);record.writeUInt32LE(((0o100000|(entry.executable?0o755:0o644))*65536)>>>0,38);record.writeUInt32LE(offset,42);
    central.push(record,name);offset+=header.length+name.length+compressed.length;
  }
  const directory=Buffer.concat(central),end=Buffer.alloc(22);
  if(offset+directory.length>0xffffffff)throw new Error('ZIP32 total size limit exceeded.');
  end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,directory,end]);
}

async function main(){
  requireSupportedNode();const args=parseArgs(process.argv.slice(2),['--output'],['--help']);
  if(args.help){console.log('Usage: node scripts/package-zip.mjs [--output /absolute/bezbrowser-0.4.1.zip]\nIncludes source, tests, documentation and ready-to-load extension. Excludes bootstrap credentials, node_modules and local state.');return;}
  const source=path.dirname(path.dirname(fileURLToPath(import.meta.url))),files=await publicFiles(source);
  const hash=await sourceDigest(source,files),pkg=JSON.parse(await fs.readFile(path.join(source,'package.json'),'utf8'));
  const output=absolutePath(args.output??path.join(source,'dist',`bezbrowser-${pkg.version}.zip`));
  const entries=[];
  for(const file of files)entries.push({name:`bezbrowser-${pkg.version}/${file.relative.split(path.sep).join('/')}`,executable:file.executable,bytes:await fs.readFile(path.join(source,file.relative))});
  if(await sourceDigest(source,files)!==hash)throw new Error('Source changed during packaging; retry after edits finish.');
  const bytes=zipFiles(entries);await fs.mkdir(path.dirname(output),{recursive:true});await fs.writeFile(output,bytes,{flag:'wx',mode:0o600});
  console.log(JSON.stringify({artifact:output,version:pkg.version,sha256:digest(bytes),sourceSha256:hash,files:entries.length,bytes:bytes.length,
    extensionId:extensionId(JSON.parse(await fs.readFile(path.join(source,'extension/manifest.json'),'utf8'))),dependencies:'npm ci --ignore-scripts',credentials:'excluded'},null,2));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(`bezbrowser zip: ${error.message}`);process.exitCode=1;});
