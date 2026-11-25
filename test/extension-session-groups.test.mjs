import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutor } from '../extension/executor.js';
import { forgetSessionGroup } from '../extension/session-groups.js';
import { mockChrome } from './extension-fixtures.mjs';

function setup() {
  const { chrome, tabRows } = mockChrome();
  const groups = new Map([[10, { id: 10, windowId: 1, title: 'bezbrowser · research' }]]);
  const records = new Map();
  const groupCalls = [];
  let currentWindow = 1, nextTab = 2, nextGroup = 11;
  const isIncognito = id => id === 3;
  chrome.windows = { async getCurrent() { return { id: currentWindow, incognito: isIncognito(currentWindow) }; } };
  chrome.storage.session = {
    async get(keys) { return Object.fromEntries(keys.filter(key => records.has(key)).map(key => [key, records.get(key)])); },
    async set(values) { for (const [key, value] of Object.entries(values)) records.set(key, value); },
    async remove(key) { records.delete(key); },
  };
  chrome.tabGroups = {
    async query(filter) { return [...groups.values()].filter(group => !filter.windowId || group.windowId === filter.windowId); },
    async update(id, update) { Object.assign(groups.get(id), update); },
  };
  chrome.tabs.create = async options => {
    assert.equal('sessionGroup' in options, false);
    const id = nextTab++, windowId = options.windowId ?? currentWindow;
    const tab = { ...options, id, windowId, incognito: isIncognito(windowId), groupId: -1 };
    tabRows.set(id, tab);
    return tab;
  };
  chrome.tabs.group = async options => {
    const { groupId, tabIds, createProperties } = options;
    assert.equal(tabIds.length, 1);
    groupCalls.push(options);
    const tab = tabRows.get(tabIds[0]);
    const id = groupId ?? nextGroup++;
    if (groupId === undefined) groups.set(id, { id, windowId: createProperties.windowId });
    if (!groups.has(id)) throw new Error(`No group with id: ${id}.`);
    assert.equal(tab.windowId, groups.get(id).windowId);
    tab.groupId = id;
    return id;
  };
  function connect() {
    const executor = createExecutor({ chrome });
    const connection = executor.createConnection('epoch', () => true);
    let seq = 0;
    return {
      create: (sessionGroup, args = {}) => executor.execute({
        id: 'create-' + ++seq, epoch: 'epoch', operation: 'tabs.create', args, sessionGroup,
      }, connection),
      dispose: () => executor.dispose(),
    };
  }
  return { chrome, groups, groupCalls, records, tabRows, connect, focus: id => { currentWindow = id; } };
}

test('new tabs share exactly their session group across concurrent creates and worker restart', async () => {
  const env = setup();
  const a = { id: 'a0123456', label: 'research' };
  const b = { id: 'b7654321', label: 'research' };
  const first = env.connect();
  const [one, two, other, legacy] = await Promise.all([first.create(a), first.create(a), first.create(b), first.create()]);
  first.dispose();
  assert.equal(one.groupId, two.groupId);
  assert.notEqual(one.groupId, other.groupId);
  assert.notEqual(one.groupId, 10); // personal group with the same visible name
  assert.equal(legacy.groupId, -1);
  assert.equal(one.active, false);
  assert.equal(env.groups.get(one.groupId).title, 'bezbrowser · research');

  env.groups.get(one.groupId).title = 'My renamed group';
  env.focus(2);
  const resumed = env.connect();
  const next = await resumed.create(a);
  const explicit = await resumed.create(a, { windowId: 2 });
  const stillHere = await resumed.create(a);
  assert.equal(next.groupId, one.groupId);
  assert.equal(next.windowId, 1);
  assert.equal(env.groups.get(one.groupId).title, 'My renamed group');
  assert.equal(explicit.windowId, 2);
  assert.notEqual(explicit.groupId, one.groupId);
  assert.equal(stillHere.groupId, explicit.groupId);
  env.focus(3);
  const privateTab = await resumed.create(a);
  assert.equal(privateTab.incognito, true);
  assert.notEqual(privateTab.groupId, next.groupId);
  assert.ok(env.groupCalls.every(call => call.tabIds[0] !== 1 && call.groupId !== 10));
  resumed.dispose();
});

test('closing a group while opening a tab recovers on the new tab without replaying creation', async () => {
  const env = setup(), agent = env.connect(), session = { id: 'abcdef987654' };
  const first = await agent.create(session);
  assert.equal(env.groups.get(first.groupId).title, 'bezbrowser · 987654');
  const group = env.chrome.tabs.group;
  env.chrome.tabs.group = async options => {
    if (options.groupId === first.groupId) {
      env.groups.delete(first.groupId);
      await forgetSessionGroup(env.chrome, first.groupId);
    }
    return group(options);
  };
  const second = await agent.create(session);
  assert.notEqual(second.groupId, first.groupId);
  assert.equal(env.tabRows.size, 3);
  assert.equal(env.records.size, 1);
  env.chrome.tabGroups.update = async () => { throw new Error('Chrome denied group styling'); };
  const partial = await agent.create({ id: 'different-id' });
  assert.ok(partial.tabId > second.tabId);
  assert.ok(partial.groupId >= 0);
  assert.equal(partial.groupingError, 'Chrome denied group styling');
  assert.equal(env.tabRows.size, 4);
  agent.dispose();
});
