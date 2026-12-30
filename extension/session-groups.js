// Group identity belongs to this extension, independent of the editable Chrome title.
// Group IDs and storage.session share the lifetime of the running browser.
import { LEASE_TAB_PREFIX, scheduleLeaseExpiry } from './session-expiry.js';


const managedTabKey = id => `bezbrowser.createdTab.${id}`;

export async function rememberCreatedTab(chrome, tab) {
  if (!chrome.storage.session || !Number.isSafeInteger(tab?.id)) return;
  await chrome.storage.session.set({ [managedTabKey(tab.id)]: true });
}

export async function forgetCreatedTab(chrome, id) {
  if (!chrome.storage.session) return;
  await chrome.storage.session.remove(managedTabKey(id));
}

export async function listCreatedOpenTabs(chrome, openTabs) {
  if (!chrome.storage.session) return [];
  const saved = await chrome.storage.session.get(null);
  const liveIds = new Set(openTabs.map(tab => tab.id));
  const ids = Object.keys(saved).filter(key => key.startsWith('bezbrowser.createdTab.'))
    .map(key => Number(key.slice('bezbrowser.createdTab.'.length)));
  const live = ids.filter(id => Number.isSafeInteger(id) && liveIds.has(id));
  const stale = ids.filter(id => Number.isSafeInteger(id) && !liveIds.has(id));
  if (stale.length) await chrome.storage.session.remove(stale.map(managedTabKey));
  return live;
}

function storageKey(groupId) {
  return `bezbrowser.tabGroup.${groupId}`;
}

export function forgetSessionGroup(chrome, groupId) {
  return chrome.storage.session.remove(storageKey(groupId));
}

async function findGroup(chrome, sessionId, requestedWindow) {
  const groups = await chrome.tabGroups.query(
    requestedWindow === undefined ? {} : { windowId: requestedWindow });
  if (!groups.length) return;
  const owners = await chrome.storage.session.get(groups.map(group => storageKey(group.id)));
  const owned = groups.filter(group => owners[storageKey(group.id)]?.sessionId === sessionId);
  if (requestedWindow !== undefined || !owned.length) return owned[0];

  // A user can focus a different window between commands. Keep agent-created tabs
  // together, but never cross the boundary between regular and incognito windows.
  const current = await chrome.windows.getCurrent();
  return owned.find(group => group.windowId === current.id) ??
    owned.find(group => owners[storageKey(group.id)].incognito === current.incognito);
}

function groupAppearance(session) {
  const colors = ['purple', 'green', 'blue', 'cyan', 'orange', 'pink', 'yellow', 'red'];
  const hash = Array.from(session.id).reduce((value, char) =>
    (Math.imul(value, 31) + char.charCodeAt(0)) >>> 0, 0);
  const suffix = session.id.slice(-6);
  const label = typeof session.label === 'string' && session.label.trim();
  return { title: `bezbrowser · ${label ? label.slice(0, 50) : suffix}`, color: colors[hash % colors.length] };
}

// Chrome mutates groups window-wide: two tabs may create one session group or
// release the last two members of the same original group concurrently.
const pending = new WeakMap();
export function waitForLeaseGroups(chrome) { return pending.get(chrome) ?? Promise.resolve(); }
function queue(chrome, operation) {
  const work = waitForLeaseGroups(chrome).then(operation);
  pending.set(chrome, work.catch(() => {}));
  return work;
}

const tabKey = id => LEASE_TAB_PREFIX + id;
const missingTab = error => /no tab with (?:given )?id|invalid tab id/i.test(error.message);
const missingGroup = error => /no group with (?:given )?id|invalid group id/i.test(error.message);

async function readTab(chrome, id) {
  try { return await chrome.tabs.get(id); }
  catch (error) { if (!missingTab(error)) throw error; }
}
async function readGroup(chrome, id) {
  try { return await chrome.tabGroups.get(id); }
  catch (error) { if (!missingGroup(error)) throw error; }
}
async function recordFor(chrome, id) {
  const key = tabKey(id);
  return (await chrome.storage.session.get(key))[key];
}
async function clearRecord(chrome, id, groupId) {
  await chrome.storage.session.remove(tabKey(id));
  scheduleLeaseExpiry(chrome, id, 0);
  await releaseNativeChildren(chrome, groupId);
}

// Chrome can open a link directly inside its opener's native group. Track
// tabs born there, so manually dragged-in tabs keep their chosen placement.
export function rememberNativeChild(chrome, tab) {
  if (!chrome.storage.session || !(tab.groupId >= 0)) return Promise.resolve();
  return queue(chrome, async () => {
    const key = storageKey(tab.groupId);
    const owner = (await chrome.storage.session.get(key))[key];
    if (!owner || await recordFor(chrome, tab.id)) return;
    await chrome.storage.session.set({ [key]: { ...owner, children: [...new Set([...(owner.children ?? []), tab.id])] } });
    await releaseNativeChildren(chrome, tab.groupId);
  });
}

async function releaseNativeChildren(chrome, groupId) {
  if (!(groupId >= 0)) return;
  const key = storageKey(groupId);
  const owner = (await chrome.storage.session.get(key))[key];
  if (!owner?.children?.length) return;
  const all = await chrome.storage.session.get(null);
  if (Object.entries(all).some(([name, lease]) => name.startsWith(LEASE_TAB_PREFIX) && lease.groupId === groupId)) return;
  const group = await readGroup(chrome, groupId);
  if (!group || group.title !== owner.title) return;
  const bornInGroup = new Set(owner.children);
  const members = await chrome.tabs.query({ windowId: group.windowId, groupId });
  const ids = members.filter(tab => tab.groupId === groupId && bornInGroup.has(tab.id)).map(tab => tab.id);
  if (ids.length) await chrome.tabs.ungroup(ids);
}

async function saveRecord(chrome, id, record, extra = {}) {
  await chrome.storage.session.set({ [tabKey(id)]: record, ...extra });
  scheduleLeaseExpiry(chrome, id, record.expiresAt);
}

async function restore(chrome, id, record, currentId = id) {
  // Chrome can temporarily reject tab edits during a drag. A failed release
  // remains due for the existing wake-up alarm, even for a long original TTL.
  if (record.expiresAt > 0) await saveRecord(chrome, id, { ...record, expiresAt: 0 });
  const tab = await readTab(chrome, currentId);
  if (tab && !tab.pinned && tab.windowId === record.windowId &&
      ((record.groupId >= 0 && tab.groupId === record.groupId) ||
       (record.pendingGroupId >= 0 && tab.groupId === record.pendingGroupId))) {
    const original = record.original;
    if (!original) {
      await chrome.tabs.ungroup([currentId]);
    } else {
      const group = await readGroup(chrome, original.id);
      if (group?.windowId === tab.windowId) {
        await chrome.tabs.group({ groupId: original.id, tabIds: [currentId] });
      } else if (!group) {
        // Borrowing the last tab removes its old group. Recreate its appearance
        // and point other borrowed members of that same group to its new ID.
        const groupId = await chrome.tabs.group({ tabIds: [currentId], createProperties: { windowId: tab.windowId } });
        const all = await chrome.storage.session.get(null);
        const siblings = {};
        for (const [key, item] of Object.entries(all)) {
          if (key !== tabKey(id) && key.startsWith(LEASE_TAB_PREFIX) &&
              item.original?.id === original.id && item.windowId === tab.windowId) {
            siblings[key] = { ...item, original: { ...item.original, id: groupId } };
          }
        }
        if (Object.keys(siblings).length) await chrome.storage.session.set(siblings);
        await chrome.tabGroups.update(groupId, original.appearance);
      } else {
        await chrome.tabs.ungroup([currentId]);
      }
    }
  }
  await clearRecord(chrome, id, record.groupId);
}

async function place(chrome, tab, record, session, guard = () => {}) {
  const existing = await findGroup(chrome, session.id, tab.windowId);
  // Save the original placement before Chrome can dissolve a one-tab group.
  // For a known destination this also covers interruption immediately after the move.
  if (existing) record.pendingGroupId = existing.id;
  await saveRecord(chrome, tab.id, record);
  let groupId;
  if (existing) {
    try {
      guard();
      groupId = await chrome.tabs.group({ groupId: existing.id, tabIds: [tab.id] });
    } catch (error) { if (!missingGroup(error)) throw error; }
  }
  const fresh = groupId === undefined;
  if (fresh) {
    guard();
    groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
  }
  delete record.pendingGroupId;
  record.groupId = groupId;
  await saveRecord(chrome, tab.id, record, fresh ? {
    [storageKey(groupId)]: { sessionId: session.id, incognito: tab.incognito, title: groupAppearance(session).title },
  } : {});
  if (fresh) {
    guard();
    await chrome.tabGroups.update(groupId, groupAppearance(session));
  }
}

async function originalGroup(chrome, tab) {
  if (!(tab.groupId >= 0)) return null;
  const group = await readGroup(chrome, tab.groupId);
  // A native child tab can already be inside the session's own temporary group.
  // Do not recreate such groups when the lease ends.
  if (!group || (await chrome.storage.session.get(storageKey(group.id)))[storageKey(group.id)]) return null;
  return { id: group.id, appearance: { title: group.title ?? '', color: group.color, collapsed: group.collapsed } };
}

export function applyGroupLease(chrome, epoch, lease, session, now = Date.now) {
  if (!chrome.storage.session) return Promise.resolve();
  return queue(chrome, async () => {
    const id = lease.tabId;
    let old = await recordFor(chrome, id);
    if (old?.epoch === epoch && lease.fence < old.fence) return;
    if (!lease.expiresAt || lease.expiresAt <= now()) {
      if (old) await restore(chrome, id, old);
      return;
    }
    if (old && (old.epoch !== epoch || old.expiresAt <= now())) {
      await restore(chrome, id, old);
      old = undefined;
    }
    if (old && (!session?.id || (session.id === old.sessionId && (old.groupId >= 0 || old.manual)))) {
      // Renewals update only time/fence, preserving any manual Chrome move.
      await saveRecord(chrome, id, { ...old, fence: lease.fence, expiresAt: lease.expiresAt });
      return;
    }
    if (!session?.id) return;
    const tab = await readTab(chrome, id);
    if (!tab || tab.pinned) { if (old) await clearRecord(chrome, id, old.groupId); return; }
    if (old && (old.manual || (old.groupId >= 0 && tab.groupId !== old.groupId) || tab.windowId !== old.windowId)) {
      // The user already moved the tab while borrowed. Keep their choice.
      await saveRecord(chrome, id, { ...old, epoch, sessionId: session.id, fence: lease.fence,
        expiresAt: lease.expiresAt, groupId: -1, manual: true });
      await releaseNativeChildren(chrome, old.groupId);
      return;
    }
    const record = { epoch, sessionId: session.id, fence: lease.fence, expiresAt: lease.expiresAt,
      windowId: tab.windowId, groupId: old?.groupId ?? -1,
      original: old ? old.original : await originalGroup(chrome, tab) };
    await place(chrome, tab, record, session);
    if (old && old.groupId !== record.groupId) await releaseNativeChildren(chrome, old.groupId);
  });
}

export function reconcileLeaseTab(chrome, id) {
  return queue(chrome, async () => {
    const record = await recordFor(chrome, id);
    if (record && record.expiresAt <= Date.now()) await restore(chrome, id, record);
  });
}

function cleanEpochs(chrome, matches) {
  if (!chrome.storage.session) return Promise.resolve();
  return queue(chrome, async () => {
    const all = await chrome.storage.session.get(null);
    let firstError;
    for (const [key, record] of Object.entries(all)) {
      if (!key.startsWith(LEASE_TAB_PREFIX) || !matches(record.epoch)) continue;
      const id = Number(key.slice(LEASE_TAB_PREFIX.length));
      // A prior restoration can change the surviving original group ID.
      const current = await recordFor(chrome, id);
      if (current) {
        try { await restore(chrome, id, current); }
        catch (error) { firstError ??= error; }
      }
    }
    if (firstError) throw firstError;
  });
}
export const cleanupOtherEpochs = (chrome, epoch) => cleanEpochs(chrome, saved => saved !== epoch);
export const cleanupClosedEpoch = (chrome, epoch) => cleanEpochs(chrome, saved => saved === epoch);

export function removeLeaseTab(chrome, oldId, replacementId) {
  if (!chrome.storage.session) return Promise.resolve();
  return queue(chrome, async () => {
    const record = await recordFor(chrome, oldId);
    if (!record) return;
    if (replacementId === undefined) await clearRecord(chrome, oldId, record.groupId);
    else await restore(chrome, oldId, record, replacementId);
  });
}

export function createSessionTab(chrome, options, session, guard, epoch) {
  return queue(chrome, async () => {
    if (!session?.id) { guard(); const tab = await chrome.tabs.create(options); await rememberCreatedTab(chrome, tab); return { tab }; }
    let group;
    let groupingError;
    try { group = await findGroup(chrome, session.id, options.windowId); }
    catch (error) { groupingError = error.message; }

    const followGroup = group && options.windowId === undefined;
    guard();
    let tab;
    try { tab = await chrome.tabs.create(followGroup ? { ...options, windowId: group.windowId } : options); await rememberCreatedTab(chrome, tab); }
    catch (error) {
      if (!followGroup || !/no window with id/i.test(error.message)) throw error;
      guard();
      tab = await chrome.tabs.create(options); await rememberCreatedTab(chrome, tab);
    }
    if (groupingError) return { tab, groupingError };
    // Chrome creates the tab before the server can issue the lease. Give that
    // provisional membership a bounded life even if the grant or reply is lost.
    const record = { epoch, sessionId: session.id, fence: 0, expiresAt: Date.now() + 30000,
      windowId: tab.windowId, original: null, groupId: -1 };
    try { await place(chrome, tab, record, session, guard); }
    catch (error) { groupingError = error.message; }
    return { tab: { ...tab, groupId: record.groupId }, groupingError };
  });
}
