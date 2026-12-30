import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig, planBridgeConnections, resolveServerUrls, splitServerUrlList, checkServerUrl } from '../extension/common.js';

test('splitServerUrlList splits strings on commas and newlines and keeps arrays clean', () => {
  const cases = [
    [undefined, []],
    ['', []],
    [' wss://a.test/bridge ', ['wss://a.test/bridge']],
    ['wss://a.test/bridge, wss://b.test/bridge', ['wss://a.test/bridge', 'wss://b.test/bridge']],
    ['wss://a.test/bridge\nwss://b.test/bridge,,  ,wss://c.test/bridge', ['wss://a.test/bridge', 'wss://b.test/bridge', 'wss://c.test/bridge']],
    [['wss://a.test/bridge', '  ', 7, null, 'wss://b.test/bridge'], ['wss://a.test/bridge', 'wss://b.test/bridge']],
  ];
  for (const [input, expected] of cases) assert.deepEqual(splitServerUrlList(input), expected, JSON.stringify(input));
});

test('checkServerUrl accepts only ws and wss addresses and normalizes them', () => {
  const cases = [
    ['wss://a.test/bridge', true, 'wss://a.test/bridge'],
    ['wss://a.test', true, 'wss://a.test/bridge'],
    ['ws://127.0.0.1:17865/bridge', true, 'ws://127.0.0.1:17865/bridge'],
    ['ws://remote.test/bridge', false, undefined],
    ['https://a.test/bridge', false, undefined],
    ['wss://user:pw@a.test/bridge', false, undefined],
    ['not a url', false, undefined],
  ];
  for (const [raw, ok, url] of cases) {
    const result = checkServerUrl(raw);
    assert.equal(result.ok, ok, raw);
    if (ok) assert.equal(result.url, url, raw);
  }
});

test('resolveServerUrls dedupes, skips empties and reports invalid entries as warnings', () => {
  const cases = [
    [{}, [], 0],
    [{ serverUrls: [] }, [], 0],
    [{ serverUrls: ['wss://a.test/bridge', 'wss://a.test/bridge', ''] }, ['wss://a.test/bridge'], 0],
    [{ serverUrls: ['ws://remote.test/bridge', 'wss://ok.test/bridge', 'https://x.test'] }, ['wss://ok.test/bridge'], 2],
    [{ serverUrl: 'wss://p.test/bridge', serverUrls: ['wss://b.test/bridge', 'wss://p.test/bridge'] }, ['wss://p.test/bridge', 'wss://b.test/bridge'], 0],
  ];
  for (const [input, urls, warnings] of cases) {
    const result = resolveServerUrls(input);
    assert.deepEqual(result.serverUrls, urls, JSON.stringify(input));
    assert.equal(result.warnings.length, warnings, JSON.stringify(input));
  }
});

test('normalizeConfig keeps legacy serverUrl behaviour and exposes serverUrls with serverUrl as the first entry', () => {
  const cases = [
    [{}, { serverUrl: '', serverUrls: [] }],
    [{ serverUrl: 'wss://x.test' }, { serverUrl: 'wss://x.test/bridge', serverUrls: ['wss://x.test/bridge'] }],
    [{ serverUrls: ['wss://a.test/bridge', 'wss://b.test/bridge', 'wss://a.test/bridge', ''] },
      { serverUrl: 'wss://a.test/bridge', serverUrls: ['wss://a.test/bridge', 'wss://b.test/bridge'] }],
    [{ serverUrls: 'wss://a.test/bridge\nwss://b.test/bridge, wss://c.test/bridge' },
      { serverUrl: 'wss://a.test/bridge', serverUrls: ['wss://a.test/bridge', 'wss://b.test/bridge', 'wss://c.test/bridge'] }],
    [{ serverUrl: 'wss://p.test/bridge', serverUrls: ['wss://b.test/bridge', 'wss://p.test/bridge'] },
      { serverUrl: 'wss://p.test/bridge', serverUrls: ['wss://p.test/bridge', 'wss://b.test/bridge'] }],
    [{ serverUrls: ['ws://127.0.0.1:17865/bridge'] }, { serverUrl: 'ws://127.0.0.1:17865/bridge', serverUrls: ['ws://127.0.0.1:17865/bridge'] }],
  ];
  for (const [input, expected] of cases) {
    const config = normalizeConfig(input);
    assert.equal(config.serverUrl, expected.serverUrl, JSON.stringify(input));
    assert.deepEqual(config.serverUrls, expected.serverUrls, JSON.stringify(input));
    assert.equal('warnings' in config, false, JSON.stringify(input));
  }
});

test('normalizeConfig fails open with warnings when some serverUrls entries are invalid', () => {
  const config = normalizeConfig({ serverUrls: ['ws://remote.test/bridge', 'wss://ok.test/bridge', 'https://x.test'] });
  assert.equal(config.serverUrl, 'wss://ok.test/bridge');
  assert.deepEqual(config.serverUrls, ['wss://ok.test/bridge']);
  assert.equal(config.warnings.length, 2);
  assert.ok(config.warnings.every(message => typeof message === 'string'));
});

test('normalizeConfig still throws on an invalid legacy serverUrl when serverUrls is absent', () => {
  assert.throws(() => normalizeConfig({ serverUrl: 'ws://remote.test/bridge' }), { code: 'INVALID_CONFIG' });
  assert.throws(() => normalizeConfig({ serverUrl: 'garbage' }), { code: 'INVALID_CONFIG' });
});

test('normalizeConfig passes deviceKey, browserLabel and a valid tab limit through unchanged', () => {
  const config = normalizeConfig({
    serverUrls: ['wss://a.test/bridge'], deviceKey: 'k'.repeat(64), browserLabel: '  Work  ', tabLimit: 3,
  });
  assert.equal(config.deviceKey, 'k'.repeat(64));
  assert.equal(config.browserLabel, 'Work');
  assert.equal(config.tabLimit, 3);
  assert.equal(normalizeConfig({ serverUrls: [], tabLimit: 0 }).tabLimit, undefined);
});

test('planBridgeConnections computes open, keep and close sets', () => {
  const cases = [
    [[], [], { open: [], keep: [], close: [] }],
    [['a', 'b'], ['b', 'c'], { open: ['c'], keep: ['b'], close: ['a'] }],
    [['a', 'b', 'c'], ['c', 'a'], { open: [], keep: ['c', 'a'], close: ['b'] }],
    [[], ['a', 'a', 'b'], { open: ['a', 'b'], keep: [], close: [] }],
    [['a'], [], { open: [], keep: [], close: ['a'] }],
    [['a', 'b'], ['a', 'b'], { open: [], keep: ['a', 'b'], close: [] }],
  ];
  for (const [current, next, expected] of cases) {
    assert.deepEqual(planBridgeConnections(current, next), expected, JSON.stringify([current, next]));
  }
});
