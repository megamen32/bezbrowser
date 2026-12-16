import { authorizeTab, nativePlan, type Request, type Ready } from './context-route.js';
import { createExecutor } from './executor.js';
import type { Cursor } from '../contract.js';
import type { embeddedRuntime } from '../src/embedded.mjs';
import type { pageRuntime } from '../src/webmcp-page.mjs';
declare global {
  var BezBrowserWebMCP: ReturnType<typeof embeddedRuntime> & Pick<ReturnType<typeof pageRuntime>, 'snapshot'>;
  var contextAction: (session: string, target: string, command: Request) => Promise<unknown>;
}

// Only the browser owner can invoke contextAction. No network or shared profile identity.
const executor = createExecutor({ chrome, projectCursor: false, emulateFocus: false });
const epoch = crypto.randomUUID(),
  connection = executor.createConnection(epoch, () => true);
const pending = new Map<string, { tabId: number; run: (message: Ready) => Promise<void> }>();
let owner: string | undefined;
chrome.tabs.onUpdated.addListener(() => {});
chrome.runtime.onMessage.addListener((message: Ready, sender, reply) => {
  const work = pending.get(message?.nonce);
  if (!work || sender.tab?.id !== work.tabId || sender.frameId !== 0 || !sender.tab.incognito) return;
  pending.delete(message.nonce);
  work.run(message).then(
    () => reply(true),
    () => reply(false),
  );
  return true;
});

// This function runs in the extension's isolated world, never in the site's JS realm.
async function pageAction(sessionId: string, command: Request, nonce: string) {
  try {
    const api = globalThis.BezBrowserWebMCP;
    let cursor: Cursor | undefined;
    const page = api.connect({
      document,
      sessionId,
      tabId: command.tabId,
      storage: null,
      onCursor: (event) => {
        cursor = event;
        api.paintCursor(event.action, event.x, event.y);
      },
      nativeInput: async (point, steps) => {
        if (!(await chrome.runtime.sendMessage({ nonce, point, steps }))) throw Error('Input not confirmed');
      },
    });
    if (command.name === 'browser_snapshot') {
      const state = page.snapshot({ limit: 500 });
      if (command.web) return { ...state, ...api.snapshot(document) };
      // The MCP host filters and paginates after collecting one consistent observation.
      while (state.nextOffset !== null && state.nodes.length < 5000) {
        const next = page.snapshot({ offset: state.nextOffset, limit: 500 });
        if (next.revision !== state.revision) return { status: 'stale' };
        state.nodes.push(...next.nodes);
        state.nextOffset = next.nextOffset;
        state.truncated = next.truncated;
      }
      return state;
    }
    const result = await page.execute(command);
    return { ...result, cursor };
  } catch {
    return { status: 'unknown' };
  }
}

globalThis.contextAction = async (session, targetId, command) => {
  const [targets, tabs] = await Promise.all([chrome.debugger.getTargets(), chrome.tabs.query({})]);
  const tabId = authorizeTab(session, targetId, targets, tabs, owner);
  if (tabId === null) throw Error('Tab outside private context');
  owner = session;
  const lease = { tabId, leaseId: targetId, fence: 1, expiresAt: Date.now() + 15000 };
  if (!executor.updateLease(connection, lease)) throw Error('Tab lease lost');
  const nonce = crypto.randomUUID();
  pending.set(nonce, {
    tabId,
    run: async (message) => {
      for (const { operation, args } of nativePlan(command, message))
        await executor.execute(
          {
            epoch,
            lease,
            operation,
            args: { ...args, tabId },
            id: crypto.randomUUID(),
            deadline: lease.expiresAt,
          },
          connection,
        );
    },
  });
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageAction,
      args: [session, command, nonce],
    });
    return frame?.result;
  } finally {
    pending.delete(nonce);
  }
};
