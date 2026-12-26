// Password managers put a chrome-extension:// frame with their suggestions into the page when a login field gets
// focus. Chrome lets no other extension debug a page that holds such a frame: it detaches bezbrowser in the middle
// of a call and refuses to attach again. Taking the frame out while it loads is too late, so a tab where this
// happened is "quiet" from then on: the frame is removed once, and the tab is no longer told that it has focus.
// Without focus the password manager shows nothing. Nothing is changed in the other extension.

export const foreignFrameRefusal = message => /Cannot access a chrome-extension:\/\/ URL of different extension/i.test(message ?? '');
export const debuggerLost = error => [error?.code, error?.details?.reason].includes('DEBUGGER_DETACHED') || /Detached while handling command/i.test(error?.message ?? '')
  || foreignFrameRefusal(error?.message);

// Chrome refuses a command before it carries it out, so whatever the command does, it may be sent again.
// A command that was cut off by a detach may have been carried out.
export const sendAgain = (error, attemptsLeft) => attemptsLeft > 0 && foreignFrameRefusal(error?.message);

const siteOf = url => { try { return new URL(url).host; } catch { return ''; } };
// A quiet tab stays quiet while it shows the same site: a sign-in often takes several pages.
export const staysQuiet = (quietSite, url) => quietSite !== '' && siteOf(url) === quietSite;

export const isMouseMove = (method, params) => method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved';

// Runs in the page, in bezbrowser's isolated world, and must not use anything from this module.
// Closed shadow roots are open to an extension through chrome.dom.
function removeForeignFrames(ownOrigin) {
  const shadowOf = node => { try { return chrome.dom.openOrClosedShadowRoot(node); } catch { return null; } };
  const sweep = root => {
    for (const node of root.querySelectorAll('*')) {
      if (node.localName === 'iframe' && node.src.startsWith('chrome-extension://') && !node.src.startsWith(ownOrigin))
        (root instanceof ShadowRoot ? root.host : node).remove();
      else { const shadow = shadowOf(node); if (shadow) sweep(shadow); }
    }
  };
  sweep(document);
}

export function createForeignFrames({ chrome }) {
  const quietTabs = new Map();
  const onCommitted = ({ tabId, frameId, url }) => {
    if (frameId === 0 && quietTabs.has(tabId) && !staysQuiet(quietTabs.get(tabId), url)) quietTabs.delete(tabId);
  };
  const onRemoved = tabId => { quietTabs.delete(tabId); };
  chrome.webNavigation?.onCommitted?.addListener(onCommitted);
  chrome.tabs.onRemoved.addListener(onRemoved);
  async function silence(tabId) {
    quietTabs.set(tabId, siteOf((await chrome.tabs.get(tabId)).url));
    await chrome.scripting.executeScript({ target: { tabId }, func: removeForeignFrames, args: [chrome.runtime.getURL('')], injectImmediately: true });
  }
  async function attach(tabId) {
    return repeatable(async () => {
      try { await chrome.debugger.attach({ tabId }, '1.3'); }
      catch (error) { if (foreignFrameRefusal(error?.message)) await silence(tabId); throw error; }
    });
  }
  // Chrome does not always detach when such a frame appears: then it refuses each command for as long as the frame
  // is there. The check throws when the command was cancelled or lost its tab during the pause.
  async function deliver(target, method, params, check, attemptsLeft = 3) {
    try { return await chrome.debugger.sendCommand(target, method, params); }
    catch (error) {
      if (!sendAgain(error, attemptsLeft)) throw error;
      await silence(target.tabId);
      await new Promise(done => setTimeout(done, 60));
      check();
      await chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
      check();
      return deliver(target, method, params, check, attemptsLeft - 1);
    }
  }
  // Chrome confirms a mouse move with the next drawn frame. A background tab without focus draws none, so the answer
  // takes 5 seconds; the press that follows delivers the move at once, and reports a lost debugger too.
  function send(target, method, params, check = () => {}) {
    const sent = deliver(target, method, params, check);
    if (!quietTabs.has(target.tabId) || !isMouseMove(method, params)) return sent;
    sent.catch(() => {});
    return Promise.resolve({});
  }
  function dispose() {
    chrome.webNavigation?.onCommitted?.removeListener(onCommitted);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  }
  return { attach, send, quiet: tabId => quietTabs.has(tabId), dispose };
}

// Repeats work that may be done twice, when the debugger was lost on the way.
// The pause lets a frame that is just loading or going away settle; no repeat starts when it would outlast `remaining`.
export async function repeatable(work, attempts = 4, pauseMs = 60, remaining = () => Infinity) {
  for (let left = attempts - 1; ; left -= 1) {
    try { return await work(); } catch (error) { if (left <= 0 || !debuggerLost(error) || remaining() < pauseMs) throw error; }
    await new Promise(done => setTimeout(done, pauseMs));
  }
}

// A field that has just got the focus brings the suggestions a moment later, and they cut off whatever runs then.
// Waiting here lets that hit an empty check, which attaches again, instead of the caller's next click.
export const suggestionsSettled = (step, pauseMs = 120) => repeatable(async () => {
  await new Promise(done => setTimeout(done, Math.min(pauseMs, step.remaining?.() ?? pauseMs)));
  await (step.check ?? step)('cdp', { method: 'Runtime.evaluate', params: { expression: '1' } });
}, 4, 60, step.remaining).catch(() => {}); // the text is written; a tab that is really gone fails the next call by itself
