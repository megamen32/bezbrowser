import test from 'node:test';
import assert from 'node:assert/strict';
import {actionCore} from '../extension/action-core.js';

test('action decisions from observed target state and driver capabilities',()=>{
  const {plan,snapshot,checkTarget}=actionCore();
  for (const op of ['click','type']) {
    assert.throws(()=>checkTarget(op,{disabled:true}),/disabled/);
    assert.doesNotThrow(()=>checkTarget(op,{disabled:false}));
  }
  for (const state of [{readOnly:true},{editable:false}]) assert.throws(()=>checkTarget('type',state),/editable/);
  for (const driver of ['page','extension']) {
    assert.throws(()=>plan(driver,'type',{text:42}),/text/);
    assert.deepEqual(plan(driver,'type',{text:'abc',clear:true}),{text:'abc',clear:true});
    assert.deepEqual(plan(driver,'click',{}),{button:'left',buttons:1});
    assert.throws(()=>plan(driver,'click',{button:'constructor'}),/button/);
  }
  for (const total of [1,2]) assert.deepEqual(snapshot(['a'],total),{nodes:['a'],totalNodes:total,truncated:total>1});
  assert.deepEqual(plan('extension','click',{button:'right'}),{button:'right',buttons:2});
  assert.throws(()=>plan('page','click',{button:'right'}),/left/);
  assert.throws(()=>plan('page','type',{text:'a'.repeat(4097)}),/text/);
  assert.equal(snapshot(['a'],3,1).truncated,false);
});
