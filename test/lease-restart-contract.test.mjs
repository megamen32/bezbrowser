import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const browserId = 'restart-fixture';
const tabId = 7;
const protocolVersion = '2026-07-28';

async function withDaemon(binary, config, run) {
  const cmd = binary ? [binary] : [process.execPath, fileURLToPath(new URL('../src/cli.mjs', import.meta.url))];
  const child = spawn(cmd[0], [...cmd.slice(1), 'serve', '--config', config], {
    stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000,
  });
  const closed = once(child, 'close');
  closed.catch(() => {});
  try {
    let output = '';
    for await (const line of createInterface({ input: child.stderr })) {
      output += `${line}\n`;
      const match = line.match(/Listening on 127\.0\.0\.1:(\d+)/);
      if (match) return await run(`127.0.0.1:${match[1]}`);
    }
    assert.fail(`Daemon did not start:\n${output}`);
  } finally {
    child.kill('SIGKILL'); // No graceful flush: successful replies must already be durable.
    await closed;
  }
}

async function withBrowser(address, deviceKey, run) {
  const ws = new WebSocket(`ws://${address}/bridge`);
  const receive = async () => JSON.parse((await once(ws, 'message', { signal: AbortSignal.timeout(3000) }))[0]);
  try {
    const { nonce } = await receive();
    const bootId = 'restart-boot';
    const proof = createHmac('sha256', deviceKey).update(`bezbrowser:v1:${nonce}:${browserId}:${bootId}`).digest('hex');
    // On restart, the daemon can send welcome and lease reconciliation in
    // the same socket read. Listen for commands before sending hello.
    let epoch;
    ws.on('message', raw => {
      const command = JSON.parse(raw);
      if (command.type === 'welcome') epoch = command.epoch;
      if (command.type !== 'command') return;
      assert.equal(command.operation, 'tabs.list');
      assert.equal(command.epoch, epoch);
      const result = [{ tabId, windowId: 1, url: 'https://example.org/', title: 'fixture' }];
      ws.send(JSON.stringify({ type: 'result', epoch, id: command.id, result }));
    });
    const welcomed = receive();
    ws.send(JSON.stringify({ type: 'hello', protocol: 1, browserId, bootId, proof }));
    assert.equal((await welcomed).type, 'welcome');
    return await run(epoch);
  } finally {
    if (ws.readyState !== WebSocket.CLOSED) {
      const closed = new Promise(resolve => ws.once('close', resolve));
      ws.terminate();
      await closed;
    }
  }
}

async function call(address, bearerToken, client, name, args = {}) {
  // Use the same MCP revision as the HTTP contract. A lease reply is a JSON
  // response, not a legacy SSE stream, and each call owns its TCP connection.
  let msg;
  try {
    const response = await fetch(`http://${address}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearerToken}`, 'content-type': 'application/json',
        accept: 'application/json', connection: 'close', 'x-bezbrowser-client-id': client,
        'mcp-protocol-version': protocolVersion, 'mcp-method': 'tools/call', 'mcp-name': name,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: { browserId, tabId, ...args }, _meta: {
          'io.modelcontextprotocol/protocolVersion': protocolVersion,
          'io.modelcontextprotocol/clientCapabilities': {},
        } } }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    msg = await response.json();
  } catch (cause) {
    throw new Error(`MCP ${name} for ${client} did not return a JSON reply`, { cause });
  }
  assert.ok(msg.result?.structuredContent, JSON.stringify(msg));
  return msg.result.structuredContent;
}

async function restart(binary) {
  const dir = await mkdtemp(join(tmpdir(), 'bez-lease-restart-'));
  const config = join(dir, 'config.json');
  const bearerToken = randomBytes(32).toString('hex');
  const deviceKey = randomBytes(32).toString('hex');
  const claim = (address, client, args) => call(address, bearerToken, client, 'browser_tab_claim', args);
  const release = (address, client, leaseId) => call(address, bearerToken, client, 'browser_tab_release', { leaseId });
  try {
    await writeFile(config, JSON.stringify({
      host: '127.0.0.1', port: 0, bearerToken, deviceKey, stateDir: join(dir, 'state'),
    }), { mode: 0o600 });
    const old = await withDaemon(binary, config, address => withBrowser(address, deviceKey, async epoch => {
      const first = await claim(address, 'alice');
      const lease = await claim(address, 'bob', { force: true });
      assert.ok(first.leaseId && lease.leaseId, JSON.stringify({ first, lease }));
      assert.ok(lease.fence > first.fence);
      return { epoch, lease };
    }));
    await withDaemon(binary, config, address => withBrowser(address, deviceKey, async epoch => {
      assert.notEqual(epoch, old.epoch);
      const next = await claim(address, 'bob', { owner: 'new claim', force: true });
      assert.ok(next.leaseId, JSON.stringify(next));
      assert.ok(next.fence > old.lease.fence, `Fence ${next.fence} regressed after restart from ${old.lease.fence}`);
      assert.notEqual(next.leaseId, old.lease.leaseId);
      assert.equal((await release(address, 'bob', old.lease.leaseId)).error?.code, 'LEASE_REQUIRED');
      assert.equal((await release(address, 'bob', next.leaseId)).released, true);
    }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('tab lease fence survives a daemon crash and stale token cannot release the new claim', async () => {
  await restart(undefined);
  if (process.env.BEZ_RUST_BIN) await restart(process.env.BEZ_RUST_BIN);
});
