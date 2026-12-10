import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeExecutable,domFixture } from './dom-fixture.mjs';

test('real Chrome: semantic locators, document refs, frames and guarded input', { skip:!chromeExecutable,timeout:90000 },async t=>{
  const browser=await domFixture();t.after(()=>browser.close());
  const locate=(locator,action,extra={})=>browser.run('dom.action',{ locator,action,...extra });
  await t.test('semantic scopes, labels, open shadow DOM and strict ambiguity',async()=>{
    await browser.html('<section aria-label="First" role="region"><button onclick="window.clicked=(window.clicked||0)+1">Save</button></section><section aria-label="Second" role="region"><button>Save</button></section><label for="email">Your email</label><input id="email" placeholder="mail@example.test"><div id="shadow"></div>');
    await browser.evaluate(`document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML='<button data-testid="shadow-save" onclick="window.shadowClicked=true">Shadow save</button>'`);
    assert.equal((await locate({ role:'button',name:'Save',exact:true },'count')).count,2);
    await assert.rejects(locate({ role:'button',name:'Save',exact:true },'click'),{ code:'STRICT_MODE_VIOLATION' });
    await locate({ chain:[{role:'region',name:'First',exact:true},{role:'button',name:'Save',exact:true}] },'click');
    assert.equal(await browser.evaluate('window.clicked'),1);
    await locate({ testId:'shadow-save' },'click');assert.equal(await browser.evaluate('window.shadowClicked'),true);
    await locate({ label:'Your email',exact:true },'fill',{ text:'name@example.test' });
    assert.equal(await browser.evaluate('document.querySelector("#email").value'),'name@example.test');
    assert.equal((await locate({ css:'section',filter:{has:{ role:'button',name:'Save' }} },'count')).count,2);
  });
  await t.test('snapshots paginate a frozen scope; refs reject removed nodes and navigation',async()=>{
    const first=await browser.run('dom.snapshot',{ limit:2,includeFrames:false });
    assert.equal(first.nodes.length,2);assert.ok(first.nextCursor);
    const next=await browser.run('dom.snapshot',{ cursor:first.nextCursor,limit:2 });
    assert.equal(next.snapshotId,first.snapshotId);assert.equal(next.offset,2);
    const button=(await browser.run('dom.snapshot',{ locator:{css:'section'},limit:2 }).catch(error=>({error}))).error;
    assert.equal(button.code,'STRICT_MODE_VIOLATION');
    const snapshot=await browser.run('dom.snapshot',{ locator:{css:'#email'} });const ref=snapshot.nodes[0].ref;
    await browser.evaluate(`document.querySelector('#email').outerHTML='<input id="email">'`);
    await assert.rejects(locate({ref},'fill',{ text:'must not appear' }),{ code:'STALE_REF' });
    await browser.goto();
    await assert.rejects(browser.run('dom.snapshot',{ cursor:first.nextCursor }),{ code:'STALE_CURSOR' });
    await assert.rejects(locate({ref},'click'),{ code:'STALE_REF' });
  });
  await t.test('read exposes per-field truncation and caps total UTF-8 output without silently shortening complete nodes',async()=>{
    await browser.html('<button id="long"></button><input id="value">');
    await browser.evaluate(`document.querySelector('#long').textContent='x'.repeat(700);document.querySelector('#value').value='v'.repeat(700);document.querySelector('#long').setAttribute('data-long','a'.repeat(700))`);
    const short=(await locate('#long','read')).nodes[0];
    assert.equal(short.text.length,240);assert.equal(short.textTruncated,true);assert.equal(short.nameTruncated,true);
    const full=(await locate('#long','read',{maxText:65536})).nodes[0];
    assert.equal(full.text.length,700);assert.equal(full.textTruncated,false);assert.equal(full.nameTruncated,false);
    assert.equal((await locate('#value','read')).nodes[0].valueTruncated,true);
    assert.equal((await locate('#long','read',{attribute:'data-long',maxText:500})).nodes[0].valueTruncated,true);
    await assert.rejects(locate('#long','read',{maxText:65537}),{code:'INVALID_ARGUMENT'});
    await assert.rejects(locate('#long','read',{attribute:123}),{code:'INVALID_ARGUMENT'});
    await browser.evaluate(`document.body.innerHTML='';for(let i=0;i<80;i++){const e=document.createElement('button');e.textContent='Ж'.repeat(50000);document.body.append(e)}`);
    const bounded=await locate('button','read',{all:true,limit:100,maxText:65536});
    assert.equal(bounded.count,80);assert.equal(bounded.truncated,true);assert.equal(bounded.truncationReason,'response_budget');
    assert.ok(bounded.nodes.length>0&&bounded.nodes.length<80);
    assert.ok(Buffer.byteLength(JSON.stringify(bounded))<4*1024*1024);
    assert.ok(bounded.nodes.every(node=>node.text.length===50000&&!node.textTruncated&&!node.nameTruncated));
  });
  await t.test('waits happen before input and covered controls receive no clicks',async()=>{
    await browser.html('<button id="later" disabled onclick="window.count=(window.count||0)+1">Later</button><div id="cover" style="position:fixed;inset:0;background:#fff"></div>');
    await browser.evaluate('setTimeout(()=>{document.querySelector("#later").disabled=false;document.querySelector("#cover").remove()},180)');
    await locate({css:'#later'},'click',{ timeoutMs:3000 });assert.equal(await browser.evaluate('window.count'),1);
    await browser.evaluate('document.body.insertAdjacentHTML("beforeend",\'<div id="cover" style="position:fixed;inset:0;background:white"></div>\')');
    const before=browser.calls.filter(item=>item.params.type==='mousePressed').length;
    await assert.rejects(locate({css:'#later'},'click',{ timeoutMs:180 }),{ code:'LOCATOR_TIMEOUT' });
    assert.equal(browser.calls.filter(item=>item.params.type==='mousePressed').length,before);
    await browser.evaluate('document.querySelector("#cover").remove();setTimeout(()=>document.querySelector("#later").remove(),80)');
    assert.equal((await browser.run('dom.wait',{locator:{css:'#later'},state:'detached',timeoutMs:2000})).reached,true);
  });
  await t.test('form actions, sequential keys, checkbox idempotence and double click',async()=>{
    await browser.html('<textarea aria-label="Text"></textarea><select aria-label="Choice"><option value="a">Alpha</option><option value="b">Beta</option></select><input id="check" type="checkbox"><button id="double" ondblclick="window.doubles=(window.doubles||0)+1">Double</button>');
    await locate({role:'textbox',name:'Text'},'fill',{text:'replace'});
    await locate({role:'textbox',name:'Text'},'press',{key:'Control+A'});
    await locate({role:'textbox',name:'Text'},'pressSequentially',{text:'Ab🙂'});
    assert.equal(await browser.evaluate('document.querySelector("textarea").value'),'Ab🙂');
    const select=await locate({role:'combobox',name:'Choice'},'select',{values:[{label:'Beta'}]});
    assert.equal(select.selected[0].value,'b');
    assert.equal((await locate({css:'#check'},'check')).checked,true);
    const before=browser.calls.filter(item=>item.params.type==='mousePressed').length;
    assert.equal((await locate({css:'#check'},'check')).changed,false);
    assert.equal(browser.calls.filter(item=>item.params.type==='mousePressed').length,before);
    assert.equal((await locate({css:'#check'},'uncheck')).checked,false);
    await locate({css:'#double'},'dblclick');assert.equal(await browser.evaluate('window.doubles'),1);
  });
  await t.test('an input accepted by Chrome is never replayed after its response fails',async()=>{
    await browser.html('<button onclick="window.once=(window.once||0)+1">Once</button>');
    const before=browser.calls.filter(item=>item.params.type==='mousePressed').length;
    browser.failAfterInput((method,params)=>method==='Input.dispatchMouseEvent'&&params.type==='mousePressed');
    await assert.rejects(locate({role:'button',name:'Once'},'click'),error=>error.details?.dispatched===true && error.details.retrySafe===false);
    assert.equal(browser.calls.filter(item=>item.params.type==='mousePressed').length,before+1);
    assert.equal(await browser.evaluate('window.once'),1);
    assert.equal(browser.held.length,0);
  });
  await t.test('hover, drag paths and wheel scroll use trusted pointer input',async()=>{
    await browser.html('<div id="source" style="width:90px;height:60px;background:#aaf" onmouseenter="window.hovered=true">Source</div><div id="destination" style="margin-left:240px;width:90px;height:60px;background:#afa">Target</div><div id="scroll" style="width:250px;height:100px;overflow:auto"><div style="height:1200px;width:900px">Scroll content</div></div>');
    await browser.evaluate(`window.dragEvents=[];document.addEventListener('pointerdown',e=>{window.dragging=true;window.dragEvents.push({kind:'down',trusted:e.isTrusted})});document.addEventListener('pointermove',e=>{if(window.dragging)window.dragEvents.push({kind:'move',trusted:e.isTrusted})});document.addEventListener('pointerup',e=>{window.dragging=false;window.dragEvents.push({kind:'up',trusted:e.isTrusted})})`);
    await locate({css:'#source'},'hover');assert.equal(await browser.evaluate('window.hovered'),true);
    await locate({css:'#source'},'drag',{to:{css:'#destination'}});
    const events=await browser.evaluate('window.dragEvents');
    assert.equal(events.filter(event=>event.kind==='down').length,1);
    assert.equal(events.filter(event=>event.kind==='up').length,1);
    assert.ok(events.filter(event=>event.kind==='move').length>=8);
    assert.ok(events.every(event=>event.trusted));assert.equal(browser.held.length,0);
    await locate({css:'#scroll'},'scroll',{dx:40,dy:200});
    const scrolled=await browser.evaluate(`new Promise(resolve=>{const end=Date.now()+1500;const check=()=>{const el=document.querySelector('#scroll');if(el.scrollTop>0&&el.scrollLeft>0||Date.now()>end)resolve({x:el.scrollLeft,y:el.scrollTop});else requestAnimationFrame(check)};check()})`);
    assert.ok(scrolled.x>0&&scrolled.y>0,JSON.stringify(scrolled));
  });
  await t.test('same-origin and out-of-process nested frames, refs and keyboard input',async()=>{
    await browser.html(`<style>iframe{width:420px;height:320px;border:3px solid black;display:block;margin:15px}</style><iframe id="same" src="${browser.origin}/child"></iframe><iframe id="cross" src="${browser.crossOrigin}/child"></iframe>`);
    await browser.evaluate('window.messages=[];addEventListener("message",event=>window.messages.push(event.data))');
    await browser.run('dom.wait',{state:'load',timeoutMs:10000});
    const listing=await browser.run('dom.frames');
    assert.ok(listing.frames.length>=5,JSON.stringify(listing));
    assert.ok(listing.frames.some(frame=>frame.sessionId&&frame.url.startsWith(browser.crossOrigin)),JSON.stringify(listing));
    assert.ok(listing.frames.every(frame=>frame.available),JSON.stringify(listing));
    await locate({role:'button',name:'Frame save',exact:true},'click',{frame:{selector:'#same'}});
    await locate({role:'button',name:'Nested save',exact:true},'click',{frame:{path:[{css:'#same'},{css:'#nested'}]}});
    await locate({role:'button',name:'Frame save',exact:true},'click',{frame:{selector:'#cross'}});
    await locate({role:'textbox',name:'Frame field',exact:true},'fill',{frame:{selector:'#cross'},text:'cross-origin text'});
    const value=await locate({role:'textbox',name:'Frame field',exact:true},'read',{frame:{selector:'#cross'}});
    assert.equal(value.nodes[0].value,'cross-origin text');
    const snapshot=await browser.run('dom.snapshot',{includeFrames:true,limit:1000});
    const crossNode=snapshot.nodes.find(node=>node.role==='button'&&node.name==='Frame save'&&snapshot.documents.find(doc=>doc.frameId===node.frameId)?.url.startsWith(browser.crossOrigin));
    assert.ok(crossNode,JSON.stringify(snapshot));
    await locate({ref:crossNode.ref},'click',{frame:{selector:'#cross'}});
    const messages=await browser.evaluate('window.messages');
    assert.ok(messages.some(value=>value.clicked==='nested'));
    assert.ok(messages.filter(value=>value.clicked==='localhost').length>=2);
  });
  await t.test('frame transforms are either mapped or explicitly rejected before input',async()=>{
    await browser.evaluate('document.querySelector("#cross").style.transform="scale(.8)"');
    await locate({role:'button',name:'Frame save',exact:true},'click',{frame:{selector:'#cross'}});
    await browser.evaluate('document.querySelector("#cross").style.transform="rotate(7deg)"');
    const before=browser.calls.filter(item=>item.params.type==='mousePressed').length;
    await assert.rejects(locate({role:'button',name:'Frame save',exact:true},'click',{frame:{selector:'#cross'}}),{code:'UNSUPPORTED_FRAME_TRANSFORM'});
    assert.equal(browser.calls.filter(item=>item.params.type==='mousePressed').length,before);
  });
  await t.test('frame policy hooks reject cached same-process and OOPIF documents before any input',async()=>{
    const checked=[];
    browser.setFrameCheck((_command,_connection,frame)=>{
      checked.push(frame);
      if(frame.url.endsWith('/child'))throw Object.assign(new Error('Fixture frame policy denied'),{code:'POLICY_DENIED'});
    });
    try {
      const before=browser.calls.filter(item=>item.params.type==='mousePressed').length;
      for(const selector of ['#same','#cross'])
        await assert.rejects(locate({role:'button',name:'Frame save',exact:true},'click',{frame:{selector}}),{code:'POLICY_DENIED'});
      assert.equal(browser.calls.filter(item=>item.params.type==='mousePressed').length,before);
      assert.ok(checked.some(frame=>frame.url===browser.origin+'/child'));
      assert.ok(checked.some(frame=>frame.url===browser.crossOrigin+'/child'));
      const listing=await browser.run('dom.frames');
      assert.ok(listing.frames.filter(frame=>frame.url.endsWith('/child')).every(frame=>!frame.available&&frame.reason==='POLICY_DENIED'));
    } finally {browser.setFrameCheck(undefined);}
  });
  await t.test('load/URL and network-idle observations stay bounded',async()=>{
    await browser.goto();
    assert.equal((await browser.run('dom.wait',{state:'url',url:'http://127.0.0.1:*/',match:'glob'})).reached,true);
    await browser.run('dom.wait',{state:'networkidle',idleMs:100,timeoutMs:3000});
    await browser.evaluate('fetch("/slow");true');
    const started=Date.now();const idle=await browser.run('dom.wait',{state:'networkidle',idleMs:150,timeoutMs:3000});
    assert.equal(idle.inFlight,0);assert.ok(Date.now()-started>=200);
  });
});
