import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {definitions} from '../src/browser-tools.mjs';
import {pageDefinitions,pageRuntime,buildPageBundle} from '../src/webmcp-page.mjs';
test('WebMCP shares BezBrowser schemas without privileged profile or lease commands',async()=>{
 const registry=new Map(),context={async registerTool(tool,{signal}){registry.set(tool.name,tool);signal.addEventListener('abort',()=>registry.delete(tool.name),{once:true})}};
 const tab={tabId:1,url:'https://example.com/',active:true};
 const calls=[];
 const driver={tabs:()=>[tab],tabAction:args=>args,navigate:(id,url)=>{calls.push({id,url});return {ok:true}}};
 const api=pageRuntime(pageDefinitions);
 const reg=await api.register(context,driver);
 assert.equal(reg.registered.length,7);
 assert.ok(!registry.has('browser_evaluate'));
 for(const spec of pageDefinitions){
  const native=definitions.find(t=>t.name===spec.name);
  for(const [k,v] of Object.entries(spec.inputSchema.properties))assert.deepEqual(v,native.inputSchema.properties[k]);
 }
 assert.deepEqual(await registry.get('browser_navigate').execute({url:'https://example.org/'}),{ok:true});
 assert.deepEqual(calls,[{id:1,url:'https://example.org/'}]);
 assert.equal((await registry.get('browser_navigate').execute({url:'file:///tmp/test'})).ok,false);
 // The page runtime does not check the site, so it neither offers the guard nor ignores it.
 assert.ok(pageDefinitions.every(spec=>!('expectedHosts' in spec.inputSchema.properties)));
 for(const guarded of [driver,{...driver,remote:()=>assert.fail('sent on')}]){
  await assert.rejects(api.dispatch(guarded,'browser_type',{selector:'#p',text:'synthetic-guarded',expectedHosts:['router.example']}),/nothing was typed/);
 }
 reg.dispose();assert.equal(registry.size,0);
 assert.equal((await api.register(null,driver)).supported,false);
 const sandbox={};vm.runInNewContext(buildPageBundle(),sandbox);assert.equal(typeof sandbox.BezBrowserWebMCP.register,'function');
});
