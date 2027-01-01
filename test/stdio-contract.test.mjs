import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const node = [process.execPath, fileURLToPath(new URL('../src/cli.mjs', import.meta.url))];
const legacy = '2025-11-25';
const modern = '2026-07-28';

function launch(t, [program, ...prefix], args, stdio) {
  const child = spawn(program, [...prefix, ...args], { stdio, signal: t.signal });
  let error;
  child.on('error', cause => { error = cause; });
  const done = new Promise(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal, error }));
  });
  return { child, done };
}

async function exercise(t, command) {
  const dir = await mkdtemp(join(tmpdir(), 'bez-stdio-'));
  const config = join(dir, 'config.json');
  let server, client;
  try {
    await writeFile(config, JSON.stringify({
      host: '127.0.0.1', port: 0, stateDir: join(dir, 'state'),
      deviceKey: randomBytes(32).toString('hex'),
      bearerToken: randomBytes(32).toString('hex'),
    }), { mode: 0o600 });
    server = launch(t, command, ['serve', '--config', config], ['ignore', 'ignore', 'pipe']);
    // Keep draining daemon diagnostics until it exits; the listen line is the
    // synchronization point, not a guessed startup delay.
    const daemonLines = createInterface({ input: server.child.stderr });
    const port = await new Promise(resolve => {
      daemonLines.on('line', line => {
        const match = line.match(/Listening on 127\.0\.0\.1:(\d+)/);
        if (match) resolve(match[1]);
      });
      daemonLines.once('close', () => resolve(undefined));
    });
    assert.ok(port, 'daemon did not announce a listening port');
    client = launch(t, command, [
      'stdio', '--config', config, '--url', `http://127.0.0.1:${port}/mcp`, '--client-id', 'contract',
    ], ['pipe', 'pipe', 'pipe']);
    client.child.stdin.on('error', () => {}); // stdout EOF reports a dead child
    let diagnostics = '';
    client.child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
    const output = createInterface({ input: client.child.stdout })[Symbol.asyncIterator]();
    const send = (...messages) => client.child.stdin.write(messages.map(message => (
      typeof message === 'string' ? message : JSON.stringify(message)
    )).join('\n') + '\n');
    const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
    const next = async id => {
      const line = await output.next();
      assert.equal(line.done, false, `stdio closed before reply ${id}: ${diagnostics}`);
      const message = JSON.parse(line.value);
      assert.equal(message.id, id, diagnostics);
      return message;
    };

    send('{');
    assert.equal((await next(null)).error.code, -32700);
    send(rpc(1, 'initialize', {
      protocolVersion: legacy, capabilities: {}, clientInfo: { name: 'contract', version: '1' },
    }));
    assert.equal((await next(1)).result.protocolVersion, legacy);
    send({ jsonrpc: '2.0', method: 'notifications/initialized' },
      rpc(2, 'tools/list', {
        _meta: { 'io.modelcontextprotocol/protocolVersion': modern, 'io.modelcontextprotocol/clientCapabilities': {} },
      }));
    const names = (await next(2)).result.tools.map(tool => tool.name);
    assert.ok(names.includes('browser_status'));
    send(rpc(3, 'tools/call', { name: 'browser_status', arguments: {} }),
      rpc(4, 'tools/call', { name: 'unknown_tool', arguments: {} }));
    assert.deepEqual((await next(3)).result.structuredContent.browsers, []);
    const rejected = await next(4);
    assert.ok(rejected.error || rejected.result?.isError);
    client.child.stdin.end();
    assert.deepEqual(await client.done, { code: 0, signal: null, error: undefined }, diagnostics);
  } finally {
    client?.child.kill();
    server?.child.kill();
    await Promise.all([client?.done, server?.done]);
    await rm(dir, { recursive: true, force: true });
  }
}

test('stdio contract: forward authenticated MCP to a separate daemon and keep stdout framed', { timeout: 20_000 }, async t => {
  await exercise(t, node);
  if (process.env.BEZ_RUST_BIN) await exercise(t, [process.env.BEZ_RUST_BIN]);
});
