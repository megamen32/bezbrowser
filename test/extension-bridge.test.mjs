import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { webcrypto } from 'node:crypto';
import WebSocket from 'ws';
import { BrowserBridge } from '../src/bridge.mjs';
import { createTransport } from '../extension/transport.js';
import { mockChrome, until } from './extension-fixtures.mjs';

test('extension and standalone server interoperate over actual loopback WS with mock Chrome', async t => {
  const deviceKey = 'extension-integration-test-key-with-32-characters';
  const server = createServer((_request, response) => response.end('test'));
  const bridge = new BrowserBridge({ deviceKey, requestTimeoutMs: 2000 });
  bridge.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const mock = mockChrome({ stored: { serverUrl: `ws://127.0.0.1:${server.address().port}/bridge`,
    deviceKey, browserLabel: 'Mock profile', bootstrapInitialized: true } });
  const transport = createTransport({ chrome: mock.chrome, WebSocket, crypto: webcrypto });
  t.after(async () => {
    transport.dispose();
    await bridge.close();
    await new Promise(resolve => server.close(resolve));
  });
  await transport.start();
  await until(() => transport.getStatus().state === 'connected');
  const browserId = bridge.list()[0].browserId;
  assert.equal(bridge.list()[0].browserLabel, 'Mock profile');
  const tabs = await bridge.command({ browserId, operation: 'tabs.list' });
  assert.equal(tabs[0].tabId, 1);
  const lease = { tabId: 1, leaseId: 'owned-tab-one', fence: 1, expiresAt: Date.now() + 30000 };
  await bridge.command({ browserId, operation: 'cdp', lease,
    args: { tabId: 1, method: 'DOM.getDocument', params: { depth: 2 }, sessionId: 'child-session' } });
  assert.deepEqual(mock.calls.find(call => call.args[1] === 'DOM.getDocument').args[0],
    { tabId: 1, sessionId: 'child-session' });
  assert.equal(mock.calls.filter(call => call.api === 'debugger.attach').length, 1);
  await bridge.command({ browserId, operation: 'extensions.enable', args: { extensionId: 'example-extension', enabled: false } });
  assert.equal((await bridge.command({ browserId, operation: 'extensions.get', args: { extensionId: 'example-extension' } })).enabled, false);
  const events = [];
  bridge.on('browserEvent', event => events.push(event));
  await bridge.command({ browserId, operation: 'tabs.close', args: { tabId: 1 }, lease });
  assert.ok(events.some(event => event.event === 'tab.closed' && event.data.tabId === 1));
  assert.equal(transport.getStatus().state, 'connected');
});
