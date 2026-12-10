import test from 'node:test';
import assert from 'node:assert/strict';
import {inflateRawSync} from 'node:zlib';
import {zipFiles} from '../scripts/package-zip.mjs';

test('release ZIP contains readable, checksummed UTF-8 entries and UNIX permissions',()=>{
  const entries=[{name:'bezbrowser/extension/файл.js',bytes:Buffer.from('console.log("Привет")\n'),executable:false},
    {name:'bezbrowser/src/cli.mjs',bytes:Buffer.from('#!/usr/bin/env node\n'),executable:true}];
  const archive=zipFiles(entries);assert.deepEqual(archive,zipFiles(entries));
  const end=archive.length-22;assert.equal(archive.readUInt32LE(end),0x06054b50);assert.equal(archive.readUInt16LE(end+10),2);
  let directory=archive.readUInt32LE(end+16);
  for(const entry of entries){
    assert.equal(archive.readUInt32LE(directory),0x02014b50);
    const local=archive.readUInt32LE(directory+42),nameLength=archive.readUInt16LE(local+26),compressed=archive.readUInt32LE(local+18);
    const name=archive.subarray(local+30,local+30+nameLength).toString('utf8');assert.equal(name,entry.name);
    const data=inflateRawSync(archive.subarray(local+30+nameLength,local+30+nameLength+compressed));assert.deepEqual(data,entry.bytes);
    assert.equal(archive.readUInt32LE(local+14),archive.readUInt32LE(directory+16));
    assert.equal((archive.readUInt32LE(directory+38)>>>16)&0o777,entry.executable?0o755:0o644);
    directory+=46+archive.readUInt16LE(directory+28);
  }
});
