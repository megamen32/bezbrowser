import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutor } from '../extension/executor.js';
import { cleanupOtherEpochs, forgetSessionGroup, reconcileLeaseTab, waitForLeaseGroups } from '../extension/session-groups.js';
import { mockChrome } from './extension-fixtures.mjs';

const A = { id: 'a0123456', label: 'research' };
const B = { id: 'b7654321', label: 'research' };
const leaseKey = id => 'bezbrowser.leaseTab.' + id;
const appearance = { title: 'bezbrowser · research', color: 'blue', collapsed: true };

function setup() {
  const { chrome, tabRows } = mockChrome();
  tabRows.get(1).groupId = 10;
  const groups = new Map([[10, { id: 10, windowId: 1, ...appearance }]]);
  const records = new Map();
  let currentWindow = 1, nextTab = 2, nextGroup = 11, nextEpoch = 1;
  const isIncognito = id => id === 3;
  chrome.windows = { async getCurrent() { return { id: currentWindow, incognito: isIncognito(currentWindow) }; } };
  chrome.storage.session = {
    async get(keys) {
      const names = keys === null ? [...records.keys()] : [keys].flat();
      return Object.fromEntries(names.filter(k => records.has(k)).map(k => [k, structuredClone(records.get(k))]));
    },
    async set(values) { for (const [k, v] of Object.entries(values)) records.set(k, structuredClone(v)); },
    async remove(key) { records.delete(key); },
  };
  chrome.tabGroups = {
    async get(id) {
      if (!groups.has(id)) throw new Error('No group with id: ' + id);
      return { ...groups.get(id) };
    },
    async query(filter) { return [...groups.values()].filter(g => !filter.windowId || g.windowId === filter.windowId); },
    async update(id, update) { Object.assign(groups.get(id), update); },
  };
  chrome.tabs.get = async id => {
    if (!tabRows.has(id)) throw new Error('No tab with id: ' + id);
    return { ...tabRows.get(id) };
  };
  chrome.tabs.create = async options => {
    assert.equal('sessionGroup' in options, false);
    const id = nextTab++, windowId = options.windowId ?? currentWindow;
    const tab = { ...options, id, windowId, incognito: isIncognito(windowId), groupId: -1 };
    tabRows.set(id, tab);
    return { ...tab };
  };
  async function move(id, destination) {
    const tab = tabRows.get(id);
    const previous = tab.groupId;
    tab.groupId = destination;
    if (previous >= 0 && ![...tabRows.values()].some(row => row.groupId === previous)) {
      groups.delete(previous);
      await forgetSessionGroup(chrome, previous);
    }
  }
  chrome.tabs.group = async ({ groupId, tabIds, createProperties }) => {
    const id = groupId ?? nextGroup++;
    if (groupId === undefined) groups.set(id, { id, windowId: createProperties.windowId, color: 'grey', collapsed: false });
    if (!groups.has(id)) throw new Error('No group with id: ' + id);
    for (const tabId of tabIds) {
      assert.equal(tabRows.get(tabId).windowId, groups.get(id).windowId);
      await move(tabId, id);
    }
    return id;
  };
  chrome.tabs.ungroup = async ids => { for (const id of [ids].flat()) await move(id, -1); };
  function connect() {
    const executor = createExecutor({ chrome });
    const epoch = 'epoch-' + nextEpoch++;
    const connection = executor.createConnection(epoch, () => true);
    let seq = 0;
    return {
      create: (sessionGroup, args = {}) => executor.execute({
        id: 'create-' + ++seq, epoch, operation: 'tabs.create', args, sessionGroup,
      }, connection),
      async lease(id, fence, session, expiresAt = Date.now() + 60000) {
        const accepted = executor.updateLease(connection,
          { tabId: id, leaseId: 'lease-' + fence, fence, expiresAt }, session);
        await waitForLeaseGroups(chrome);
        return accepted;
      },
      async dispose() { executor.dispose(); await waitForLeaseGroups(chrome); },
    };
  }
  return { chrome, groups, records, tabRows, connect, focus: id => { currentWindow = id; } };
}

test('concurrent creates share their own session group and disconnect releases tabs without closing them', async () => {
  const env = setup(), first = env.connect();
  const [one, two, other, legacy] = await Promise.all([first.create(A), first.create(A), first.create(B), first.create()]);
  assert.equal(one.groupId, two.groupId);
  assert.notEqual(one.groupId, other.groupId);
  assert.notEqual(one.groupId, 10); // same visible title as a personal group
  assert.equal(legacy.groupId, -1);
  assert.equal(one.active, false);
  assert.equal(env.groups.get(one.groupId).title, 'bezbrowser · research');
  env.groups.get(one.groupId).title = 'My renamed group';
  env.focus(2);
  assert.equal((await first.create(A)).windowId, 1);
  const explicit = await first.create(A, { windowId: 2 });
  assert.equal(explicit.windowId, 2);
  assert.notEqual(explicit.groupId, one.groupId);
  assert.equal((await first.create(A)).groupId, explicit.groupId);
  env.focus(3);
  const incognito = await first.create(A);
  assert.equal(incognito.incognito, true);
  assert.notEqual(incognito.groupId, one.groupId);
  const count = env.tabRows.size;
  await first.dispose();
  assert.equal(env.tabRows.size, count);
  for (const tab of env.tabRows.values()) assert.equal(tab.groupId, tab.id === 1 ? 10 : -1);
  assert.equal([...env.records.keys()].filter(key => key.startsWith('bezbrowser.createdTab.')).length, count - 1);
  assert.equal([...env.records.keys()].some(key => key.startsWith('bezbrowser.leaseTab.')), false);
  const resumed = env.connect();
  await resumed.lease(one.tabId, 3, A);
  assert.ok(env.tabRows.get(one.tabId).groupId >= 0);
  assert.equal(env.tabRows.get(two.tabId).groupId, -1);
  await resumed.dispose();
});

test('group removal and denied styling keep exactly one new tab per creation', async () => {
  const env = setup(), agent = env.connect(), session = { id: 'abcdef987654' };
  const first = await agent.create(session);
  assert.equal(env.groups.get(first.groupId).title, 'bezbrowser · 987654');
  const group = env.chrome.tabs.group;
  env.chrome.tabs.group = async options => {
    if (options.groupId === first.groupId) await env.chrome.tabs.ungroup(first.tabId);
    return group(options);
  };
  const second = await agent.create(session);
  assert.ok(second.groupId >= 0 && second.groupId !== first.groupId);
  assert.equal(env.tabRows.size, 3);
  env.chrome.tabGroups.update = async () => { throw new Error('Chrome denied group styling'); };
  const partial = await agent.create(B);
  assert.ok(partial.tabId > second.tabId && partial.groupId >= 0);
  assert.equal(partial.groupingError, 'Chrome denied group styling');
  assert.equal(env.tabRows.size, 4);
  await agent.dispose();
});

test('claim, renewal, forced handoff and release restore the original singleton group', async () => {
  const env = setup(), agent = env.connect();
  await agent.lease(1, 1, A);
  const first = env.tabRows.get(1).groupId;
  assert.equal(env.groups.has(10), false);
  const later = Date.now() + 120000;
  await agent.lease(1, 1, A, later);
  assert.equal(env.records.get(leaseKey(1)).expiresAt, later);
  assert.equal(env.tabRows.get(1).groupId, first);
  await agent.lease(1, 2, B);
  assert.notEqual(env.tabRows.get(1).groupId, first);
  assert.equal(await agent.lease(1, 1, A, 0), false);
  await agent.lease(1, 3, undefined, 0);
  const restored = env.groups.get(env.tabRows.get(1).groupId);
  assert.deepEqual(restored, { ...appearance, id: restored.id, windowId: 1 });
  assert.equal(env.records.has(leaseKey(1)), false);
  await agent.dispose();
});

test('two borrowed tabs return to a single original group, including when Chrome removed that group', async () => {
  const env = setup(), agent = env.connect();
  const two = await env.chrome.tabs.create({});
  await env.chrome.tabs.group({ groupId: 10, tabIds: [two.id] });
  await agent.lease(1, 1, A);
  await agent.lease(1, 2, undefined, 0);
  assert.equal(env.tabRows.get(1).groupId, 10);
  await Promise.all([agent.lease(1, 3, A), agent.lease(two.id, 1, B)]);
  assert.equal(env.groups.has(10), false);
  await Promise.all([agent.lease(two.id, 2, undefined, 0), agent.lease(1, 4, undefined, 0)]);
  const original = env.tabRows.get(1).groupId;
  assert.equal(env.tabRows.get(two.id).groupId, original);
  assert.deepEqual(env.groups.get(original), { id: original, windowId: 1, ...appearance });
  await agent.dispose();
});

test('manual placement wins through renew, force and release; pinned tabs are skipped', async () => {
  const env = setup(), agent = env.connect();
  const open = await env.chrome.tabs.create({});
  await agent.lease(open.id, 1, A);
  await env.chrome.tabs.group({ groupId: 10, tabIds: [open.id] });
  await agent.lease(open.id, 1, A);
  await agent.lease(open.id, 2, B);
  assert.equal(env.tabRows.get(open.id).groupId, 10);
  await agent.lease(open.id, 3, undefined, 0);
  assert.equal(env.tabRows.get(open.id).groupId, 10);
  const pinned = await env.chrome.tabs.create({ pinned: true });
  await agent.lease(pinned.id, 1, A);
  assert.equal(env.tabRows.get(pinned.id).groupId, -1);
  assert.equal(env.records.has(leaseKey(pinned.id)), false);
  await agent.dispose();
});

test('provisional membership expires after a lost create reply; stale worker records clear independently', async () => {
  const env = setup(), agent = env.connect();
  const provisional = await agent.create(A);
  const current = await agent.create(B);
  const key = leaseKey(provisional.tabId);
  assert.equal(env.records.get(key).fence, 0);
  env.records.get(key).expiresAt = Date.now() - 1;
  await reconcileLeaseTab(env.chrome, provisional.tabId);
  assert.equal(env.tabRows.get(provisional.tabId).groupId, -1);
  assert.equal(env.records.has(key), false);
  await agent.lease(current.tabId, 1, B);
  const ownedGroup = env.tabRows.get(current.tabId).groupId;
  await cleanupOtherEpochs(env.chrome, env.records.get(leaseKey(current.tabId)).epoch);
  assert.equal(env.tabRows.get(current.tabId).groupId, ownedGroup);
  await cleanupOtherEpochs(env.chrome, null);
  assert.equal(env.tabRows.get(current.tabId).groupId, -1);
  assert.equal(env.tabRows.size, 3);
  await agent.dispose();
});
