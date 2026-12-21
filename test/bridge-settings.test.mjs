import test from 'node:test';
import assert from 'node:assert/strict';
import { bridgeUrlsText, buildBridgeSave, activeUrlFor, activeBridgeLine, withActiveBridge } from '../extension/bridge-settings.js';

const A = 'wss://a.test/bridge';
const B = 'wss://b.test/bridge';

test('bridgeUrlsText shows the saved list, or the legacy single address when no list exists', () => {
  const cases = [
    [{}, ''],
    [{ serverUrl: A }, A],
    [{ serverUrl: 'wss://old.test/bridge', serverUrls: [A, B] }, A + '\n' + B],
    [{ serverUrls: [], serverUrl: A }, A],
    [{ serverUrls: [A] }, A],
  ];
  for (const [input, expected] of cases) assert.equal(bridgeUrlsText(input), expected, JSON.stringify(input));
});

test('buildBridgeSave keeps valid addresses, sets the first as primary and reports invalid ones', () => {
  const cases = [
    [{ text: '' }, { serverUrl: '', serverUrls: [], warnings: 0 }],
    [{ text: A + '\n' + B }, { serverUrl: A, serverUrls: [A, B], warnings: 0 }],
    [{ text: 'wss://a.test\n\n  ws://remote.test/bridge, wss://a.test/bridge' }, { serverUrl: A, serverUrls: [A], warnings: 1 }],
    [{ text: 'ws://127.0.0.1:17865/bridge' }, { serverUrl: 'ws://127.0.0.1:17865/bridge', serverUrls: ['ws://127.0.0.1:17865/bridge'], warnings: 0 }],
    [{ text: 'https://a.test/bridge' }, { serverUrl: '', serverUrls: [], warnings: 1 }],
    [{ text: B + '\n' + A, deviceKey: 'key' }, { serverUrl: B, serverUrls: [B, A], warnings: 0 }],
  ];
  for (const [input, expected] of cases) {
    const saved = buildBridgeSave(input);
    assert.deepEqual({ serverUrl: saved.serverUrl, serverUrls: saved.serverUrls, warnings: saved.warnings.length },
      expected, JSON.stringify(input));
  }
});

test('buildBridgeSave passes the device key through and trims the browser label', () => {
  const saved = buildBridgeSave({ text: A, deviceKey: 'key', browserLabel: '  Mac  ' });
  assert.equal(saved.deviceKey, 'key');
  assert.equal(saved.browserLabel, 'Mac');
  assert.equal(buildBridgeSave({ text: A, deviceKey: undefined }).deviceKey, '');
});

test('activeUrlFor reports the active address only when more than one address is configured', () => {
  const cases = [
    [undefined, ''],
    [{ serverUrls: [A], activeUrl: A }, ''],
    [{ serverUrls: [A, B], activeUrl: B }, B],
    [{ serverUrls: [A, B] }, ''],
    [{ serverUrls: [A, B], activeUrl: undefined }, ''],
  ];
  for (const [status, expected] of cases) assert.equal(activeUrlFor(status), expected, JSON.stringify(status));
});

test('activeBridgeLine and withActiveBridge add the active address only in failover lists', () => {
  assert.equal(activeBridgeLine({ serverUrls: [A, B], activeUrl: B }), 'Активный адрес: ' + B);
  assert.equal(activeBridgeLine({ serverUrls: [A], activeUrl: A }), '');
  assert.equal(withActiveBridge('MCP подключён', { serverUrls: [A, B], activeUrl: B }), 'MCP подключён · ' + B);
  assert.equal(withActiveBridge('MCP подключён', { serverUrls: [A], activeUrl: A }), 'MCP подключён');
  assert.equal(withActiveBridge('Не подключён'), 'Не подключён');
});
