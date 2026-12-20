import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRouteKey, bindingState, bindDecision, projectTab, claimGuard, createdTabOrigin } from '../src/tab-routes.mjs';
import { epochStep, createRouteEpochs } from '../extension/route-epochs.js';

test('route keys accept only bounded opaque ASCII', () => {
  for (const [value, valid] of [['a', true], ['a'.repeat(128), true], ['', false], ['a'.repeat(129), false], ['a b', false], ['a\n', false], [{}, false]])
    assert.equal(parseRouteKey(value), valid);
});

test('failed invalidation cannot revive an epoch after a worker restart', async () => {
  const data = {}; let failRemove = false;
  const events = () => ({ handlers: [], addListener(fn) { this.handlers.push(fn); } });
  const chrome = { tabs: { onRemoved: events(), onDetached: events(), onReplaced: events() },
    webNavigation: { onCommitted: events() }, storage: { session: {
      async get(key) { return key === null ? { ...data } : { [key]: data[key] }; },
      async set(values) { Object.assign(data, values); },
      async remove(keys) { if (failRemove) throw Error('storage failed'); for (const key of [keys].flat()) delete data[key]; },
    } } };
  const tab = { id: 1, windowId: 1, url: 'https://a.test/' };
  const first = createRouteEpochs(chrome, () => 'old');
  assert.equal((await first.snapshot(async () => [tab]))[0].tabEpoch, 'old');
  failRemove = true;
  chrome.webNavigation.onCommitted.handlers[0]({ tabId: 1, frameId: 0, url: 'https://b.test/' });
  await assert.rejects(first.snapshot(async () => [tab]));
  failRemove = false;
  const restarted = createRouteEpochs(chrome, () => 'new');
  assert.notEqual((await restarted.snapshot(async () => [tab]))[0].tabEpoch, 'old');
});

test('failed dirty-marker write cannot revive an old epoch after restart', async () => {
  const data = {}; let failWrite = false;
  const event = () => ({ handlers: [], addListener(fn) { this.handlers.push(fn); } });
  const chrome = { tabs: { onRemoved: event(), onDetached: event(), onReplaced: event() }, webNavigation: { onCommitted: event() },
    storage: { session: { async get(key) { return key === null ? { ...data } : { [key]: data[key] }; },
      async set(values) { if (failWrite) throw Error('storage unavailable'); Object.assign(data, values); },
      async remove(keys) { for (const key of [keys].flat()) delete data[key]; } } } };
  const tab = { id: 1, windowId: 1, url: 'https://a.test/' };
  const first = createRouteEpochs(chrome, () => 'old');
  await first.snapshot(async () => [tab]);
  failWrite = true;
  chrome.webNavigation.onCommitted.handlers[0]({ tabId: 1, frameId: 0, url: 'https://b.test/' });
  await new Promise(resolve => setImmediate(resolve));
  failWrite = false;
  const restarted = createRouteEpochs(chrome, () => 'new');
  assert.notEqual((await restarted.snapshot(async () => [tab]))[0].tabEpoch, 'old');
});

test('snapshot and navigation events serialize across storage operations', async () => {
  const data = {}; let serial = 0, release;
  const event = () => ({ handlers: [], addListener(fn) { this.handlers.push(fn); } });
  const chrome = { tabs: { onRemoved: event(), onDetached: event(), onReplaced: event() }, webNavigation: { onCommitted: event() },
    storage: { session: { async get(key) { return key === null ? { ...data } : { [key]: data[key] }; },
      async set(values) { Object.assign(data, values); }, async remove(keys) { for (const key of [keys].flat()) delete data[key]; } } } };
  const epochs = createRouteEpochs(chrome, () => String(++serial));
  const tab = { id: 1, windowId: 1, url: 'https://a.test/' };
  const old = (await epochs.snapshot(async () => [tab]))[0].tabEpoch;
  let entered; const ready = new Promise(resolve => { entered = resolve; });
  let firstQuery = true;
  const paused = epochs.snapshot(async () => { if (firstQuery) { firstQuery = false; entered(); await new Promise(resolve => { release = resolve; }); } return [tab]; });
  await ready;
  chrome.webNavigation.onCommitted.handlers[0]({ tabId: 1, frameId: 0, url: 'https://b.test/' });
  chrome.webNavigation.onCommitted.handlers[0]({ tabId: 1, frameId: 0, url: 'https://a.test/' });
  const later = epochs.snapshot(async () => [tab]);
  release();
  assert.notEqual((await paused)[0].tabEpoch, old);
  assert.notEqual((await later)[0].tabEpoch, old);
  chrome.tabs.onRemoved.handlers[0](1);
  assert.notEqual((await epochs.snapshot(async () => [tab]))[0].tabEpoch, old);
});

test('epoch decisions keep same-origin observations and drop invalidations', () => {
  const previous = { windowId: 1, origin: 'https://example.com', tabEpoch: 'old' };
  for (const [event, expected] of [
    [{ type: 'snapshot', windowId: 1, url: 'https://example.com/a' }, 'keep'],
    [{ type: 'snapshot', windowId: 1, url: 'https://example.com/b' }, 'keep'],
    [{ type: 'snapshot', windowId: 1, pendingUrl: 'https://other.test', url: 'https://example.com' }, 'unknown'],
    [{ type: 'committed', frameId: 1, url: 'https://other.test' }, 'keep'],
    [{ type: 'committed', frameId: 0, url: 'https://example.com:444/' }, 'drop'],
    [{ type: 'committed', frameId: 0, url: 'http://example.com/' }, 'drop'],
    [{ type: 'removed' }, 'drop'], [{ type: 'replaced' }, 'drop'], [{ type: 'detached' }, 'drop'],
    [{ type: 'snapshot', windowId: 2, url: 'https://example.com' }, 'put'],
  ]) assert.equal(epochStep(previous, event, 'new').kind, expected);
  assert.equal(epochStep(null, { type: 'snapshot', windowId: 1, url: 'https://example.com' }, 'new').kind, 'put');
});

test('binding, projection and conditional claim decisions', () => {
  const snapshot = { browserId: 'b', windowId: 1, tabId: 2, epoch: 'e', origin: 'https://a', reliable: true };
  const row = { ...snapshot, principal: 'alice', routeKey: 'route' };
  assert.equal(bindingState(row, snapshot), 'live');
  for (const key of ['browserId', 'windowId', 'tabId', 'epoch', 'origin'])
    assert.equal(bindingState(row, { ...snapshot, [key]: 'other' }), 'stale', key);
  assert.equal(bindingState(row, { ...snapshot, reliable: false }), 'unknown');
  for (const [state, existing, principal, key, lease, expected] of [
    ['stale', row, 'alice', 'new', true, 'insert'], ['live', null, 'alice', 'new', true, 'insert'],
    ['live', row, 'alice', 'route', true, 'noop'], ['live', row, 'alice', 'new', true, 'conflict'],
    ['live', row, 'bob', 'route', true, 'conflict'], ['unknown', row, 'alice', 'route', true, 'deny'],
    ['live', row, 'alice', 'route', false, 'deny'],
  ]) assert.equal(bindDecision(state, existing, principal, key, lease), expected);
  assert.deepEqual(projectTab({ tabId: 2, tabEpoch: 'e' }, null, row, 'alice', 1), { tabId: 2, leased: false, owner: null, routeKey: 'route' });
  assert.deepEqual(projectTab({ tabId: 2, tabEpoch: 'e' }, { owner: 'x' }, row, 'bob', 1), { tabId: 2, leased: true, owner: 'x' });
  assert.equal(projectTab({ tabId: 2 }, null, row, 'alice', 0).routeKey, undefined);
  const expected = { windowId: 1, routeKey: 'route' };
  for (const [condition, snap, binding, principal, current, options, result] of [
    [null, snapshot, row, 'alice', null, {}, 'legacy'],
    [expected, snapshot, row, 'alice', null, {}, 'allow'],
    [expected, snapshot, row, 'alice', { expires_at: 10 }, {}, 'allow'],
    [expected, snapshot, row, 'alice', { expires_at: 11 }, {}, 'busy'],
    [expected, snapshot, row, 'bob', null, {}, 'mismatch'],
    [expected, { ...snapshot, epoch: 'new' }, row, 'alice', null, {}, 'mismatch'],
    [{ ...expected, windowId: 2 }, snapshot, row, 'alice', null, {}, 'mismatch'],
    [{ ...expected, routeKey: 'other' }, snapshot, row, 'alice', null, {}, 'mismatch'],
    [expected, snapshot, null, 'alice', null, {}, 'mismatch'],
    [expected, snapshot, row, 'alice', null, { force: true }, 'invalid'],
    [expected, snapshot, row, 'alice', null, { leaseId: 'x' }, 'invalid'],
  ]) assert.equal(claimGuard(condition, snap, binding, principal, current, 10, options), result);
});

test('a created tab lease is bound to the requested origin until its navigation commits', () => {
  assert.equal(createdTabOrigin('https://chatgpt.com/', ''), 'https://chatgpt.com');
  assert.equal(createdTabOrigin('https://chatgpt.com/c/abc', ''), 'https://chatgpt.com');
  assert.equal(createdTabOrigin('https://chatgpt.com/', 'https://chatgpt.com/c/abc'), 'https://chatgpt.com');
  assert.equal(createdTabOrigin('https://a.example/', 'https://b.example/path'), 'https://b.example');
  assert.equal(createdTabOrigin(undefined, ''), null);
  assert.equal(createdTabOrigin('about:blank', ''), null);
  assert.equal(createdTabOrigin('file:///tmp/x.html', ''), null);
});
