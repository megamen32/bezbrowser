// Group identity belongs to this extension, independent of the editable Chrome title.
// Group IDs and storage.session share the lifetime of the running browser.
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

// The executor serializes tabs.create through its existing profile queue. Joining
// happens only here, for the exact tab just created by this agent.
export async function createSessionTab(chrome, options, session, guard) {
  if (!session?.id || typeof session.id !== 'string') {
    guard();
    return { tab: await chrome.tabs.create(options) };
  }

  let group;
  let groupingError;
  try { group = await findGroup(chrome, session.id, options.windowId); }
  catch (error) { groupingError = error.message; }

  const followGroup = group && options.windowId === undefined;
  guard();
  let tab;
  try { tab = await chrome.tabs.create(followGroup ? { ...options, windowId: group.windowId } : options); }
  catch (error) {
    // Chrome rejected creation if the group's window closed during lookup.
    if (!followGroup || !/no window with id/i.test(error.message)) throw error;
    guard();
    tab = await chrome.tabs.create(options);
    group = undefined;
  }
  if (groupingError) return { tab, groupingError };

  try {
    if (group) {
      try {
        guard();
        const groupId = await chrome.tabs.group({ groupId: group.id, tabIds: [tab.id] });
        return { tab: { ...tab, groupId } };
      } catch (error) {
        // Closing the last group member removes the group. Recover on this same
        // new tab, without creating a duplicate or touching an existing tab.
        if (!/no group with id/i.test(error.message)) throw error;
      }
    }
    guard();
    const groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
    tab = { ...tab, groupId };
    await chrome.storage.session.set({ [storageKey(groupId)]: { sessionId: session.id, incognito: tab.incognito } });
    guard();
    await chrome.tabGroups.update(groupId, groupAppearance(session));
    return { tab };
  } catch (error) {
    // Preserve the successful tab creation (and its subsequent server lease)
    // even if Chrome denied the optional grouping or styling operation.
    return { tab, groupingError: error.message };
  }
}
