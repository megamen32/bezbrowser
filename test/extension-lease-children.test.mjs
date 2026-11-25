import assert from 'node:assert/strict';
import test from 'node:test';
import { applyGroupLease, rememberNativeChild } from '../extension/session-groups.js';

test('last release removes only still-inherited children of a temporary group', async () => {
  for (const renamed of [false, true]) {
    const title = 'bezbrowser · session';
    const group = { id: 12, windowId: 1, title };
    const tabs = new Map([1, 2, 3, 4, 5].map(id => [id, { id, windowId: 1, groupId: group.id }]));
    const claim = { epoch: 'live', sessionId: 'session', fence: 1, groupId: 12, windowId: 1,
      original: null, expiresAt: Date.now() + 60000 };
    const state = { 'bezbrowser.tabGroup.12': { sessionId: 'session', title },
      'bezbrowser.leaseTab.1': claim, 'bezbrowser.leaseTab.2': claim };
    const chrome = {
      storage: { session: {
        async get(key) { return key ? { [key]: state[key] } : { ...state }; },
        async set(values) { Object.assign(state, values); }, async remove(key) { delete state[key]; },
      } },
      tabs: { async get(id) { return tabs.get(id); },
        async query({groupId, windowId}) { return [...tabs.values()].filter(tab => tab.windowId === windowId && tab.groupId === groupId); },
        async ungroup(ids) { for (const id of ids) tabs.get(id).groupId = -1; },
      },
      tabGroups: { async get(id) { return id === group.id ? group : undefined; } },
    };
    await rememberNativeChild(chrome, tabs.get(3)); // target=_blank
    await rememberNativeChild(chrome, tabs.get(4)); // user subsequently moves this one
    tabs.get(4).groupId = 90;
    if (renamed) group.title = 'My reading list';
    const release = id => applyGroupLease(chrome, 'live', { tabId: id, fence: 2, expiresAt: 0 });
    await release(1);
    assert.equal(tabs.get(3).groupId, 12);
    await release(2);
    assert.deepEqual([1, 2, 3, 4, 5].map(id => tabs.get(id).groupId),
      [-1, -1, renamed ? 12 : -1, 90, 12]); // tab 5 was manually dragged in
  }
});
