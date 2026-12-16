import test from 'node:test';
import assert from 'node:assert/strict';
import {authorizeTab,nativePlan} from '../extension/context-route.js';

test('one typed plan per dispatch; no extra click or submit',()=>{
 const point={x:22,y:11,width:420,height:200};
 for(const [name,args,steps,expected] of [
  ['snapshot',{},undefined,[]],['click',{},undefined,['click']],['type',{text:''},undefined,['type']],
  ['type',{text:'Blue'},1,['Home','ArrowDown']],['type',{text:'test',submit:true},undefined,['type','Enter']],
  ['key',{key:'Tab'},undefined,['Tab']],['scroll',{direction:'up'},undefined,[-200]],
 ])assert.deepEqual(nativePlan({name:'browser_'+name,args},{point,steps}).map(s=>s.args.key??s.args.params?.deltaY??s.operation),expected);
});

test('a session may use only the exact target in its private context',()=>{
 const target={type:'page',id:'native',tabId:12};
 const tab={incognito:true,id:12};
 for(const [targets,tabs,prior,expected] of [
  [[target],[tab],undefined,12],[[target],[tab],'mine',12],[[target],[tab],'other',null],
  [[target],[],undefined,null],[[target],[{...tab,incognito:false}],undefined,null],
  [[target,target],[tab],undefined,null],[[{...target,id:'another'}],[tab],undefined,null],
  [[{...target,type:'worker'}],[tab],undefined,null],[[target],[{...tab,id:22}],undefined,null]
 ])assert.equal(authorizeTab('mine','native',targets,tabs,prior),expected);
});
