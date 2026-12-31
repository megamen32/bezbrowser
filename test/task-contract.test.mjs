import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

async function exercise(binary) {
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
  async function rpc(method, params, client = 'alice') {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearerToken}`, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', 'x-bezbrowser-client-id': client },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(5000),
    });
    const text = await res.text();
    return JSON.parse(text.startsWith('{') ? text : text.split('\n').find(line => line.startsWith('data: ')).slice(6));
  }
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
    browser.on('message', raw => {
      const frame = JSON.parse(raw);
      if (frame.type !== 'command') return;
      if ((frame.args?.arguments ?? frame.args)?.expression === 'held') {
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

    const interrupted = await evaluate('held');
    const interruptedId = interrupted.result?.task?.taskId;
    assert.ok(interruptedId, JSON.stringify(interrupted));
    await dispatched;
    child.kill('SIGKILL');
    await exited;
    browser.terminate();

    await start();
    const list = await rpc('tasks/list', {});
    assert.deepEqual(new Map(list.result?.tasks.map(task => [task.taskId, task.status])),
      new Map([[taskId, 'completed'], [interruptedId, 'failed']]), JSON.stringify(list));
    const recovered = await rpc('tasks/result', { taskId });
    assert.deepEqual(recovered.result?.structuredContent, { value: 42 });
    const failed = await rpc('tasks/result', { taskId: interruptedId });
    assert.equal(failed.error?.data?.code, 'OUTCOME_UNKNOWN', JSON.stringify(failed));
    assert.equal(failed.error?.data?.actionMayHaveOccurred, true);
  } finally {
    browser?.terminate();
    child?.kill();
    try { await exited; } finally { await rm(dir, { recursive: true, force: true }); }
  }
}

test('legacy MCP task contract retains completed results and marks crash-interrupted browser work as uncertain',
  { timeout: 20_000 }, async () => {
    await exercise();
    if (process.env.BEZ_RUST_BIN) await exercise(process.env.BEZ_RUST_BIN);
  });
