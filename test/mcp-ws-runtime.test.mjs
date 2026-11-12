import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

for (const entry of ['cli', 'server', 'bridge']) {
  test(`${entry} works when an ancestor exposes an incompatible optional ws addon`, async () => {
    const source = `
      import assert from 'node:assert/strict';
      import Module from 'node:module';
      import { once } from 'node:events';
      delete process.env.WS_NO_BUFFER_UTIL;
      delete process.env.WS_NO_UTF_8_VALIDATE;
      const original = Module._load;
      const optionalLoads = [];
      Module._load = function(name, ...args) {
        if (name === 'bufferutil' || name === 'utf-8-validate') {
          optionalLoads.push(name);
          return { BufferUtil: {}, Validation: {} };
        }
        return original.call(this, name, ...args);
      };
      await import(${JSON.stringify(new URL(`../src/${entry}.mjs`, import.meta.url).href)});
      const { WebSocket, WebSocketServer } = await import('ws');
      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await once(server, 'listening');
      server.on('connection', socket => socket.on('message', data => socket.send(data)));
      const client = new WebSocket('ws://127.0.0.1:' + server.address().port);
      await once(client, 'open');
      const echoed = once(client, 'message');
      const payload = Buffer.alloc(1024, 42);
      client.send(payload);
      const [result] = await echoed;
      assert.deepEqual(result, payload);
      client.close();
      await once(client, 'close');
      await new Promise(resolve => server.close(resolve));
      assert.deepEqual(optionalLoads, []);
      console.log('masked websocket round-trip passed');
    `;
    const { stdout } = await execute(process.execPath, ['--input-type=module', '--eval', source], {
      cwd: new URL('..', import.meta.url), timeout: 10000,
    });
    assert.match(stdout, /masked websocket round-trip passed/);
  });
}
