import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { WebSocket } from 'ws';

const key = randomBytes(32).toString('hex');
const sign = text => createHmac('sha256', key).update(`bezbrowser:v1:${text}`).digest('hex');

async function fixture(t) {
  if (process.env.RUST_BRIDGE) {
    const child = spawn(process.env.RUST_BRIDGE, [], { env: { DEVICE_KEY: key }, stdio: ['ignore','pipe','inherit'] });
    t.after(() => child.kill());
    const [addr] = await Promise.race([once(createInterface({input: child.stdout}), 'line'), once(child, 'exit').then(() => assert.fail('fixture exited'))]);
    const call = async body => (await fetch(`http://${addr}/`, {method:'POST', body:JSON.stringify(body), headers:{'Content-Type':'application/json'}})).json();
    return {addr, list: () => call(null), command: call};
  }
  const { BrowserBridge } = await import('../src/bridge.mjs');
  const bridge = new BrowserBridge({deviceKey:key});
  const server = createServer();
  bridge.attach(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await bridge.close(); server.close(); });
  return {addr:`127.0.0.1:${server.address().port}`, list:()=>bridge.list(), command:async request => {
    try { return await bridge.command(request); } catch (e) { return {code:e.code}; }
  }};
}

test('bridge wire contract', {timeout:10000}, async t => {
  const {addr,list,command} = await fixture(t);
  async function connect(bad=false) {
    const socket = new WebSocket(`ws://${addr}/bridge`);
    const closed = once(socket,'close');
    const frames = [];
    let wake;
    socket.on('message', raw => { frames.push(JSON.parse(raw)); wake?.(); });
    const read = async () => { if (!frames.length) await new Promise(r => wake=r); return frames.shift(); };
    const send = data => socket.send(JSON.stringify(data));
    const challenge = await read();
    assert.equal(challenge.type,'challenge');
    assert.equal(challenge.protocol,1);
    assert.match(challenge.nonce,/^[\w-]{43}$/);
    const text = `${challenge.nonce}:qa:boot`;
    send({type:'hello',protocol:1,browserId:'qa',bootId:'boot',browserLabel:'QA',userScripts:'available',routeLabelsVersion:1,proof:sign(bad?'wrong':text)});
    if (bad) return assert.equal((await closed)[0],1008);
    const welcome = await read();
    const {epoch} = welcome;
    assert.deepEqual(welcome,{type:'welcome',protocol:1,epoch,proof:sign(`welcome:${text}:${epoch}`)});
    const [info] = JSON.parse(JSON.stringify(await list()));
    assert.deepEqual(info,{browserId:'qa',bootId:'boot',browserLabel:'QA',userScripts:'available',routeLabelsVersion:1,extensionVersion:'',status:'connected',epoch,connectedAt:info.connectedAt,lastSeen:info.lastSeen});
    return {socket,send,read,epoch,closed};
  }
  const req = {browserId:'qa',operation:'tabs',args:{tabId:3},timeoutMs:30000};
  await connect(true);
  assert.equal((await command(req)).code,'BROWSER_OFFLINE');
  const a = await connect();
  a.send({type:'ping',id:'test'});
  assert.deepEqual(await a.read(),{type:'pong',id:'test'});
  const answer = command(req);
  const frame = await a.read();
  assert.deepEqual(frame,{type:'command',id:frame.id,epoch:a.epoch,operation:req.operation,args:req.args,deadline:frame.deadline});
  assert.ok(frame.deadline > Date.now());
  a.send({type:'result',id:frame.id,epoch:'stale',result:false});
  a.send({type:'result',id:frame.id,epoch:a.epoch,result:{ok:true}});
  assert.deepEqual(await answer,{ok:true});
  const timeout = command({...req,timeoutMs:100});
  const {id} = await a.read();
  assert.equal((await timeout).code,'OUTCOME_UNKNOWN');
  assert.deepEqual(await a.read(),{type:'cancel',epoch:a.epoch,id});
  const replaced = command(req);
  await a.read();
  const b = await connect();
  assert.notEqual(a.epoch,b.epoch);
  assert.equal((await a.closed)[0],1012);
  assert.equal((await replaced).code,'OUTCOME_UNKNOWN');
  const lease = {taskId:'test'};
  const failure = command({...req,lease,sessionGroup:'group'});
  assert.deepEqual(await b.read(),{type:'lease',epoch:b.epoch,lease});
  b.send({type:'result',epoch:b.epoch,id:(await b.read()).id,error:{code:'FAILED',message:'test'}});
  assert.equal((await failure).code,'FAILED');
  const disconnected = command(req);
  await b.read();
  b.socket.close();
  assert.equal((await disconnected).code,'OUTCOME_UNKNOWN');
  assert.deepEqual(await list(),[]);
});
