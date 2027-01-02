import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const modernVersion = '2026-07-28';
const tasksExtension = 'io.modelcontextprotocol/tasks';
const tasksCapability = { extensions: { [tasksExtension]: {} } };

async function exercise(binary, faultPhase = null, permanent = false, subscriptions = false) {
  const dir = await mkdtemp(join(tmpdir(), 'bez-task-contract-'));
  const config = join(dir, 'config.json');
  const bearerToken = randomBytes(32).toString('hex');
  const deviceKey = randomBytes(32).toString('hex');
  const browserId = 'tasks-fixture', bootId = 'first';
  let child, exited, browser, base, leaseId;
  async function start() {
    const command = binary ? [binary] : [process.execPath, fileURLToPath(new URL('../src/cli.mjs', import.meta.url))];
    child = spawn(command[0], [...command.slice(1), 'serve', '--config', config],
      { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000, killSignal: 'SIGKILL' });
    exited = once(child, 'close');
    exited.catch(() => {});
    const lines = createInterface({ input: child.stderr });
    for await (const line of lines) {
      const match = line.match(/Listening on 127\.0\.0\.1:(\d+)/);
      if (match) {
        base = `http://127.0.0.1:${match[1]}`;
        return;
      }
    }
    assert.fail('daemon did not start');
  }
  async function rpc(method, params, client = 'alice', capabilities) {
    const headers = { authorization: `Bearer ${bearerToken}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'x-bezbrowser-client-id': client };
    if (capabilities !== undefined) {
      headers['mcp-protocol-version'] = modernVersion;
      headers['mcp-method'] = method;
      if (params.name ?? params.taskId) headers['mcp-name'] = params.name ?? params.taskId;
      params = { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': modernVersion,
        'io.modelcontextprotocol/clientCapabilities': capabilities } };
    }
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(5000),
    });
    const text = await res.text();
    return JSON.parse(text.startsWith('{') ? text : text.split('\n').find(line => line.startsWith('data: ')).slice(6));
  }
  const modern = (method, params, { client = 'alice', capabilities = tasksCapability } = {}) =>
    rpc(method, params, client, capabilities);
  function evaluate(expression) {
    return rpc('tools/call', { name: 'browser_evaluate',
      arguments: { browserId, tabId: 7, expression, leaseId }, task: { ttl: 60_000 } });
  }
  try {
    await writeFile(config, JSON.stringify({
      host: '127.0.0.1', port: 0, stateDir: join(dir, 'state'), bearerToken, deviceKey,
    }), { mode: 0o600 });
    await start();
    browser = new WebSocket(base.replace('http:', 'ws:') + '/bridge');
    const receive = async () => JSON.parse((await once(browser, 'message', { signal: AbortSignal.timeout(5000) }))[0]);
    const { nonce } = await receive();
    const proof = createHmac('sha256', deviceKey).update(`bezbrowser:v1:${nonce}:${browserId}:${bootId}`).digest('hex');
    const tabTools = [{ name: 'browser_evaluate', description: 'Fixture evaluation', inputSchema: {
      type: 'object', required: ['tabId', 'expression'], properties: {
        browserId: { type: 'string' }, leaseId: { type: 'string' }, tabId: { type: 'integer' }, expression: { type: 'string' },
      },
    } }];
    browser.send(JSON.stringify({ type: 'hello', protocol: 1, browserId, bootId, proof, tabTools }));
    assert.equal((await receive()).type, 'welcome');
    const events = new EventEmitter();
    const dispatched = once(events, 'dispatched', { signal: AbortSignal.timeout(5000) });
    dispatched.catch(() => {});
    const effects = new Map();
    let subscriptionFrame;
    const subscriptionDispatch = subscriptions ? once(events, 'subscription', {signal: AbortSignal.timeout(5000)}) : null;
    subscriptionDispatch?.catch(() => {});
    browser.on('message', raw => {
      const frame = JSON.parse(raw);
      if (frame.type !== 'command') return;
      const expression = (frame.args?.arguments ?? frame.args)?.expression;
      if (expression) effects.set(expression, (effects.get(expression) ?? 0) + 1);
      if (expression === 'subscription-held') {
        subscriptionFrame = frame;
        events.emit('subscription');
        return;
      }
      if (expression === 'held') {
        events.emit('dispatched');
        return;
      }
      const result = frame.operation === 'tabs.list' ? [{ tabId: 7, url: 'https://example.test/' }] : { value: 42 };
      browser.send(JSON.stringify({ type: 'result', id: frame.id, epoch: frame.epoch, result }));
    });

    const claim = await rpc('tools/call', { name: 'browser_tab_claim', arguments: { browserId, tabId: 7 } });
    leaseId = claim.result?.structuredContent?.leaseId;
    assert.ok(leaseId, JSON.stringify(claim));
    const tools = await rpc('tools/list', {});
    assert.equal(tools.result?.tools.find(tool => tool.name === 'browser_evaluate')?.execution?.taskSupport, 'optional');
    const rejected = await rpc('tools/call', { name: 'browser_status', arguments: {}, task: {} });
    assert.equal(rejected.error?.code, -32601, JSON.stringify(rejected));
    const completed = await evaluate('6*7');
    assert.equal(completed.result?.task?.status, 'working', JSON.stringify(completed));
    const taskId = completed.result.task.taskId;
    assert.equal(completed.result.task.ttl, 60_000);
    const foreign = await rpc('tasks/get', { taskId }, 'bob');
    assert.equal(foreign.error?.code, -32602, JSON.stringify(foreign));
    const result = await rpc('tasks/result', { taskId });
    assert.deepEqual(result.result?.structuredContent, { value: 42 }, JSON.stringify(result));
    assert.deepEqual(result.result._meta['io.modelcontextprotocol/related-task'], { taskId });
    assert.deepEqual((await rpc('tasks/list', {}, 'bob')).result?.tasks, []);

    const recoveredIds = [], failedIds = [];
    if (faultPhase) {
      assert.ok(binary);
      // Fault only the synthetic Rust task-state transaction. Neither a real
      // Chrome nor a shared database is involved. The storage log is the
      // observation that the write failed, not a timing-based guess.
      const db = new DatabaseSync(join(dir, 'state', 'rust-tasks.sqlite'));
      try {
        for (const phase of [faultPhase]) {
          const expression = 'retry-state-' + phase;
          const marker = 'fixture-task-storage-' + phase;
          db.exec(`CREATE TRIGGER fixture_storage_write BEFORE UPDATE OF status ON task
            WHEN NEW.status = '${phase}' BEGIN SELECT RAISE(ABORT, '${marker}'); END`);
          const failure = new EventEmitter();
          const observed = once(failure, 'fault', { signal: AbortSignal.timeout(5000) });
          observed.catch(() => {});
          let diagnostic = '';
          const onStderr = chunk => {
            diagnostic += chunk.toString();
            if (diagnostic.includes(marker)) failure.emit('fault');
          };
          child.stderr.on('data', onStderr);
          try {
            const created = await rpc('tools/call', { name: 'browser_evaluate',
              arguments: { browserId, tabId: 7, expression, leaseId }, task: { ttl: null } });
            const id = created.result?.task?.taskId;
            assert.ok(id, JSON.stringify(created));
            await observed;
            if (phase === 'dispatched') assert.equal(effects.get(expression) ?? 0, 0);
            else assert.equal(effects.get(expression), 1);
            if (!permanent) db.exec('DROP TRIGGER fixture_storage_write');
            const recovered = await rpc('tasks/result', { taskId: id });
            if (permanent) {
              assert.equal(recovered.error?.data?.code, 'OUTCOME_UNKNOWN', JSON.stringify(recovered));
              assert.equal(recovered.error?.data?.actionMayHaveOccurred, true);
              assert.equal((await rpc('tasks/get', { taskId: id })).result?.status, 'failed');
              assert.equal((await rpc('tasks/get', { taskId: id }, 'bob')).error?.code, -32602);
              failedIds.push(id);
            } else {
              assert.deepEqual(recovered.result?.structuredContent, { value: 42 }, JSON.stringify(recovered));
              assert.deepEqual(recovered.result._meta['io.modelcontextprotocol/related-task'], { taskId: id });
              recoveredIds.push(id);
            }
            assert.equal(effects.get(expression), 1, 'retry only persistence, never the browser effect');
          } finally {
            child.stderr.off('data', onStderr);
            db.exec('DROP TRIGGER IF EXISTS fixture_storage_write');
          }
        }
      } finally {
        db.close();
      }
    }

    const discovery = await modern('server/discover', {});
    assert.deepEqual(discovery.result?.capabilities?.extensions?.[tasksExtension], {}, JSON.stringify(discovery));
    const args = { name: 'browser_evaluate', arguments: { browserId, tabId: 7, leaseId, expression: 'modern' } };
    const sync = await modern('tools/call', args, { capabilities: {} });
    assert.equal(sync.result?.resultType, 'complete', JSON.stringify(sync));

    const created = await modern('tools/call', args);
    assert.equal(created.result?.resultType, 'task', JSON.stringify(created));
    const modernId = created.result.taskId;
    assert.ok(modernId);
    assert.equal(created.result.status, 'working');
    assert.equal(created.result.ttlMs, 86_400_000);
    assert.equal(created.result.ttl, undefined);
    // Observe terminal completion through the existing blocking API, without a polling delay.
    assert.deepEqual((await rpc('tasks/result', { taskId: modernId })).result?.structuredContent, { value: 42 });
    const modernParams = { taskId: modernId };
    assert.equal((await modern('tasks/get', modernParams, { capabilities: {} })).error?.code, -32021);
    for (const [method, params] of [
      ['tasks/get', modernParams],
      ['tasks/cancel', modernParams],
      ['tasks/update', { ...modernParams, inputResponses: {} }],
    ]) {
      assert.equal((await modern(method, params, { client: 'bob' })).error?.code, -32602);
    }
    assert.equal((await modern('tasks/update', { ...modernParams, inputResponses: {} })).result?.resultType, 'complete');
    for (let attempt = 0; attempt < 2; attempt++)
      assert.equal((await modern('tasks/cancel', modernParams)).result?.resultType, 'complete');
    const finished = await modern('tasks/get', modernParams);
    assert.equal(finished.result?.status, 'completed', JSON.stringify(finished));
    assert.deepEqual(finished.result?.result?.structuredContent, { value: 42 });

    let subscriptionTaskId;
    if (subscriptions) {
      const queued = await evaluate('subscription-held');
      const selectedId = queued.result?.task?.taskId;
      subscriptionTaskId = selectedId;
      assert.ok(selectedId, JSON.stringify(queued));
      await subscriptionDispatch;
      const params = {notifications:{taskIds:[selectedId, selectedId], toolsListChanged:true}};
      assert.equal((await modern('subscriptions/listen',params,{client:'bob'})).error?.code,-32602);
      assert.equal((await modern('subscriptions/listen',params,{capabilities:{}})).error?.code,-32021);
      const controller = new AbortController();
      const id = 316;
      const headers = {authorization: `Bearer ${bearerToken}`, 'content-type':'application/json',
        accept:'application/json, text/event-stream','x-bezbrowser-client-id':'alice',
        'mcp-protocol-version':modernVersion,'mcp-method':'subscriptions/listen'};
      const response = await fetch(`${base}/mcp`, {method:'POST',headers,
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]),
        body:JSON.stringify({jsonrpc:'2.0',id,method:'subscriptions/listen',params:{...params,
          _meta:{'io.modelcontextprotocol/protocolVersion':modernVersion,
            'io.modelcontextprotocol/clientCapabilities':tasksCapability}}})});
      assert.equal(response.status,200);
      assert.match(response.headers.get('content-type'), /text\/event-stream/);
      const reader=response.body.getReader(), messages=[];
      let buffer='';
      const decoder=new TextDecoder();
      async function collect(predicate) {
        while (!predicate(messages)) {
          const next=await reader.read();
          assert.equal(next.done,false,'subscription closed before required notification');
          buffer += decoder.decode(next.value,{stream:true});
          let end;
          while ((end=buffer.indexOf('\n\n'))!==-1) {
            const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);
            for (const line of frame.split('\n')) if (line.startsWith('data: ')) messages.push(JSON.parse(line.slice(6)));
          }
        }
      }
      let extra;
      try {
        await collect(list=>list.length>0);
        assert.equal(messages[0].method,'notifications/subscriptions/acknowledged');
        assert.deepEqual(messages[0].params.notifications,{taskIds:[selectedId], toolsListChanged:true});
        await collect(list=>list.some(m=>m.method==='notifications/tasks'&&m.params.status==='working'));
        browser.send(JSON.stringify({type:'result',id:subscriptionFrame.id,epoch:subscriptionFrame.epoch,result:{value:42}}));
        await collect(list=>list.some(m=>m.method==='notifications/tasks'&&m.params.status==='completed'));
        const completedNotice=messages.find(m=>m.method==='notifications/tasks'&&m.params.status==='completed');
        assert.deepEqual(completedNotice.params.result.structuredContent,{value:42});
        assert.ok(messages.filter(m=>m.method==='notifications/tasks').every(m=>m.params.taskId===selectedId));
        if (binary) {
          const extraId='catalog-peer', extraBoot='second';
          extra=new WebSocket(base.replace('http:', 'ws:')+'/bridge');
          const receiveExtra=async()=>JSON.parse((await once(extra,'message',{signal:AbortSignal.timeout(5000)}))[0]);
          const challenge=await receiveExtra();
          const proof=createHmac('sha256',deviceKey)
            .update(`bezbrowser:v1:${challenge.nonce}:${extraId}:${extraBoot}`).digest('hex');
          extra.send(JSON.stringify({type:'hello',protocol:1,browserId:extraId,bootId:extraBoot,proof,
            tabTools:[{...tabTools[0],name:'browser_subscription_fixture'}]}));
          assert.equal((await receiveExtra()).type,'welcome');
          await collect(list=>list.some(m=>m.method==='notifications/tools/list_changed'));
          const listing=await modern('tools/list',{});
          assert.ok(listing.result.tools.some(tool=>tool.name==='browser_subscription_fixture'));
        }
        assert.ok(messages.every(m=>m.params?._meta?.['io.modelcontextprotocol/subscriptionId']===id));
      } finally {
        extra?.terminate();
        controller.abort();
        await reader.cancel().catch(()=>{});
      }
      assert.equal(effects.get('subscription-held'),1);
    }
    const interrupted = await evaluate('held');
    const interruptedId = interrupted.result?.task?.taskId;
    assert.ok(interruptedId, JSON.stringify(interrupted));
    await dispatched;
    const pending = await modern('tasks/get', { taskId: interruptedId });
    assert.equal(pending.result?.status, 'working', JSON.stringify(pending));
    assert.equal(pending.result?.result, undefined);
    child.kill('SIGKILL');
    await exited;
    browser.terminate();

    await start();
    const list = await rpc('tasks/list', {});
    assert.deepEqual(new Map(list.result?.tasks.map(task => [task.taskId, task.status])),
      new Map([[taskId, 'completed'], [modernId, 'completed'],
        ...(subscriptionTaskId ? [[subscriptionTaskId, 'completed']] : []),
        ...recoveredIds.map(id => [id, 'completed']), ...failedIds.map(id => [id, 'failed']),
        [interruptedId, 'failed']]), JSON.stringify(list));
    const recovered = await rpc('tasks/result', { taskId });
    assert.deepEqual(recovered.result?.structuredContent, { value: 42 });
    const restored = await modern('tasks/get', modernParams);
    assert.equal(restored.result?.resultType, 'complete');
    assert.equal(restored.result?.result?.resultType, 'complete');
    assert.deepEqual(restored.result?.result?.structuredContent, { value: 42 });
    const interruptedModern = await modern('tasks/get', { taskId: interruptedId });
    assert.equal(interruptedModern.result?.error?.data?.code, 'OUTCOME_UNKNOWN', JSON.stringify(interruptedModern));
    const failed = await rpc('tasks/result', { taskId: interruptedId });
    assert.equal(failed.error?.data?.code, 'OUTCOME_UNKNOWN', JSON.stringify(failed));
    assert.equal(failed.error?.data?.actionMayHaveOccurred, true);
  } finally {
    browser?.terminate();
    child?.kill();
    try { await exited; } finally { await rm(dir, { recursive: true, force: true }); }
  }
}

test('legacy and modern MCP tasks share durable results with scoped access and crash recovery',
  { timeout: 20_000 }, async () => {
    await exercise();
    if (process.env.BEZ_RUST_BIN) await exercise(process.env.BEZ_RUST_BIN);
  });

for (const phase of ['dispatched', 'completed']) {
  test(`Rust task recovers a failed ${phase} write without repeating the browser effect`,
    { timeout: 20_000, skip: !process.env.BEZ_RUST_BIN },
    async () => exercise(process.env.BEZ_RUST_BIN, phase));
}

test('Rust task exposes an unknown outcome after bounded permanent receipt-write failure',
  { timeout: 20_000, skip: !process.env.BEZ_RUST_BIN },
  async () => exercise(process.env.BEZ_RUST_BIN, 'completed', true));

test('modern task listen acknowledges first and delivers scoped terminal state',
  { timeout: 20_000 }, async () => {
    await exercise(undefined,null,false,true);
    if (process.env.BEZ_RUST_BIN) await exercise(process.env.BEZ_RUST_BIN,null,false,true);
  });
