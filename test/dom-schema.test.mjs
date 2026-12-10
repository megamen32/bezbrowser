import test from 'node:test';
import assert from 'node:assert/strict';
import { domToolDefinitions,DOM_TOOL_OPERATIONS } from '../src/dom-tools.mjs';
import { createDomAutomation,DOM_OPERATIONS } from '../extension/dom-automation.js';

test('DOM tool definitions publish recursive locators, bounded pagination and explicit operations',()=>{
  const definitions=domToolDefinitions({tool:(name,description,inputSchema,readOnly=false)=>({name,description,inputSchema,readOnly}),
    tabSchema:(properties,required=[])=>({type:'object',properties:{tabId:{type:'integer'},...properties},required:['tabId',...required],additionalProperties:false})});
  assert.deepEqual(definitions.map(item=>item.name),Object.keys(DOM_TOOL_OPERATIONS));
  for (const operation of Object.values(DOM_TOOL_OPERATIONS)) assert.ok(DOM_OPERATIONS.has(operation));
  const locator=definitions.find(item=>item.name==='browser_locator');
  assert.equal(locator.inputSchema.$defs.locator.oneOf[1].properties.chain.items.$ref,'#/$defs/locator');
  assert.ok(locator.inputSchema.required.includes('locator'));
  assert.equal(definitions.find(item=>item.name==='browser_dom_snapshot').inputSchema.properties.limit.maximum,1000);
  assert.equal(definitions.find(item=>item.name==='browser_wait').readOnly,true);
});

test('lease/cancellation guard runs before any DOM/CDP work and after disposal',async()=>{
  let calls=0;
  const dom=createDomAutomation({cdp(){calls++;},guard(){throw Object.assign(new Error('Lease was transferred'),{code:'LEASE_LOST'});}});
  await assert.rejects(dom.run({operation:'dom.snapshot',args:{tabId:1}},{}),{code:'LEASE_LOST'});
  assert.equal(calls,0);dom.dispose();
  await assert.rejects(dom.run({operation:'dom.frames',args:{tabId:1}},{}),{code:'DISPOSED'});
});
