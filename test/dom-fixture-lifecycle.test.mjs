import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute=promisify(execFile);

test('a failed DOM browser startup releases the HTTP server and exits naturally',async()=>{
  const fixtureUrl=new URL('./dom-fixture.mjs',import.meta.url).href;
  const script=`
    import assert from 'node:assert/strict';
    const { domFixture }=await import(${JSON.stringify(fixtureUrl)});
    await assert.rejects(domFixture(),/Chrome exited/);
    console.log('fixture-startup-failed-cleanly');
  `;
  // Node exists on every supported test platform and rejects Chrome-only flags.
  // The child must exit by itself after catching that expected startup failure.
  const { stdout }=await execute(process.execPath,['--input-type=module','-e',script],{
    env:{ ...process.env,BEZBROWSER_DOM_CHROME:process.execPath },
    timeout:5000,maxBuffer:64*1024,
  });
  assert.equal(stdout.trim(),'fixture-startup-failed-cleanly');
});
