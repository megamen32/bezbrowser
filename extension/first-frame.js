// Chrome drops presses and keys, but not mouse moves, until a page has painted for the first time. A background tab
// is never painted, so after a navigation a click there answered "clicked" and did nothing. A tab that is told it has
// the focus is drawn like the one in front, so it is told so for one frame. A screenshot would not do: in such a tab
// it may hang, and a small one makes the page small for a moment. This runs as its own steps before the input: the
// focus also gives a password manager its chance to cut the debugger off, and here that may be repeated.
import { repeatable, suggestionsSettled } from './foreign-frames.js';

export const NEVER_PAINTED = `document.visibilityState === 'hidden' && performance.getEntriesByType('paint').length === 0`;
const painted = leave => `new Promise(done => {
  setTimeout(done, 1000); new PerformanceObserver(done).observe({ type: 'paint', buffered: true });
  requestAnimationFrame(() => requestAnimationFrame(done));
})${leave ? '.then(() => { document.activeElement?.blur?.(); })' : ''}`;

const PRESSING = new Set(['click', 'key']);
const WITHOUT_INPUT = new Set(['read', 'count']);
const RAW_INPUT = /^Input\.dispatch(Mouse|Key|Touch)Event$/;
export const sendsInput = (operation, args) => PRESSING.has(operation)
  || (operation === 'dom.action' && !WITHOUT_INPUT.has(args?.action)) || (operation === 'cdp' && RAW_INPUT.test(args?.method ?? ''));

// A press gives a background page the focus, and a field that still is the active one gets it before the press does:
// a password manager then opens its suggestions and the press is lost. So the page leaves the field first, as it does
// at any press elsewhere. A page without focus fires no event for that. Keys go to the active field, so it stays.
const PRESSES = new Set(['click', 'dblclick', 'check', 'uncheck', 'setChecked', 'drag']);
export const leavesField = (operation, args) => operation === 'click'
  || (operation === 'dom.action' && PRESSES.has(args?.action)) || (operation === 'cdp' && args?.params?.type === 'mousePressed');
export const readyExpression = leave => `(() => { ${leave ? 'if (!document.hasFocus()) document.activeElement?.blur?.(); ' : ''}return ${NEVER_PAINTED}; })()`;

// What is left to do once the page has said whether it was never painted.
// The first frame also carries out autofocus, so the field is left again after it.
export const preparationPlan = (neverPainted, leave) => !neverPainted ? [] : ['focus', 'draw', 'unfocus', 'settle', ...(leave ? ['ready'] : [])];

// A page that cannot be drawn gets its input as before.
export async function paintFirst(step, leave = false) {
  const focus = enabled => repeatable(() => step('cdp', { method: 'Emulation.setFocusEmulationEnabled', params: { enabled } }, { cleanup: !enabled }));
  const effects = {
    ready: () => repeatable(() => step('evaluate', { expression: readyExpression(leave), awaitPromise: false })),
    focus: () => focus(true),
    draw: () => repeatable(() => step('evaluate', { expression: painted(leave), awaitPromise: true })),
    unfocus: () => focus(false),
    settle: () => suggestionsSettled(step),
  };
  let answer;
  try { answer = await effects.ready(); } catch { return; } // the input itself reports a tab that is gone
  // Each one is tried even if another failed: the focus must not stay, and the field must be left.
  for (const effect of preparationPlan(answer?.result?.value === true, leave)) await effects[effect]().catch(() => {});
}
