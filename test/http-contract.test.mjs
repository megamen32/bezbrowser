import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const version='2026-07-28';
async function exercise(binary) {
  const dir=await mkdtemp(join(tmpdir(),'bez-http-'));
  const config=join(dir,'config.json'), token=randomBytes(32).toString('hex');
  await writeFile(config,JSON.stringify({host:'127.0.0.1',port:0,stateDir:join(dir,'state'),deviceKey:randomBytes(32).toString('hex'),bearerToken:token}),{mode:0o600});
  const cmd=binary?[binary]:[process.execPath,fileURLToPath(new URL('../src/cli.mjs',import.meta.url))];
  const child=spawn(cmd[0],[...cmd.slice(1),'serve','--config',config],{stdio:['ignore','ignore','pipe'],timeout:20000});
  const closed=once(child,'close');closed.catch(()=>{});
  try {
    let base;
    for await(const line of createInterface({input:child.stderr})) {
      const m=line.match(/Listening on 127\.0\.0\.1:(\d+)/);if(m){base='http://127.0.0.1:'+m[1];break;}
    }
    assert.ok(base,'server did not start');
    const health=await (await fetch(base+'/health')).json();assert.equal(health.ok,true);
    assert.equal((await fetch(base+'/health',{headers:{origin:'https://foreign.invalid'}})).status,403);
    for(const auth of ['', 'Bearer wrong']) {
      const r=await fetch(base+'/mcp',{method:'POST',headers:{authorization:auth}});
      assert.equal(r.status,401);assert.equal(r.headers.get('www-authenticate'),'Bearer realm="bezbrowser"');
    }
    async function rpc(method,params={},modern=true){
      const headers={authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream','x-bezbrowser-client-id':'contract'};
      if(modern){headers['mcp-protocol-version']=version;headers['mcp-method']=method;if(params.name)headers['mcp-name']=params.name;
        params={...params,_meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}}};}
      const r=await fetch(base+'/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:17,method,params})});
      assert.equal(r.headers.get('cache-control'),'no-store');
      const text=await r.text(),msg=JSON.parse(text.startsWith('{')?text:text.split('\n').find(l=>l.startsWith('data:')).slice(5));
      assert.equal(msg.id,17);return msg;
    }
    const init=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'contract',version:'1'}},false);
    assert.equal(init.result.protocolVersion,'2025-11-25');
    const catalog=await rpc('tools/list');assert.ok(catalog.result.tools.some(t=>t.name==='browser_webmcp'));
    const status=await rpc('tools/call',{name:'browser_status',arguments:{}});assert.deepEqual(status.result.structuredContent.browsers,[]);
    const unknown=await rpc('tools/call',{name:'unknown_tool',arguments:{}});assert.ok(unknown.error||unknown.result.isError);
    return {health,init,catalog,status,unknown};
  } finally {
    child.kill();try{await closed;}finally{await rm(dir,{recursive:true,force:true});}
  }
}

test('public HTTP contract: standalone CLI, auth, MCP schemas and empty state',async()=>{
  const baseline=await exercise();
  if(process.env.BEZ_CONTRACT_DUMP)await writeFile(process.env.BEZ_CONTRACT_DUMP,JSON.stringify(baseline));
  if(process.env.BEZ_RUST_BIN)assert.deepEqual(await exercise(process.env.BEZ_RUST_BIN),baseline);
});
