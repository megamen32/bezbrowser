// Pure helpers of the executor: argument checks, key descriptions, snapshot and screenshot plans.
// No Chrome calls here; executor.js keeps every effect.
import { ExecutorError } from './common.js';

export function fail(code, message, details) { throw new ExecutorError(code, message, details); }

export function tabCreationDecision({ openTabs, tabLimit, reusableTabIds = [] } = {}) {
  if (!Number.isSafeInteger(tabLimit) || tabLimit < 1 || openTabs < tabLimit) return { allowed: true };
  return {
    allowed: false,
    code: 'TAB_LIMIT_REACHED',
    message: `Tab limit ${tabLimit} reached for BezBrowser tabs in this Chrome profile; reuse or close one of your tabs: ${reusableTabIds.join(', ') || 'none'}.`,
    details: { openTabs, tabLimit, reusableTabIds },
  };
}
export function tabId(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_ARGUMENT', 'tabId must be a nonnegative integer.');
  return value;
}
export function text(value, name) {
  if (typeof value !== 'string') fail('INVALID_ARGUMENT', `${name} must be a string.`);
  return value;
}
export function finite(value, name) {
  if (!Number.isFinite(value)) fail('INVALID_ARGUMENT', `${name} must be finite.`);
  return value;
}
export function metadata(tab) {
  return {
    tabId: tab.id, windowId: tab.windowId, title: tab.title, url: tab.url,
    active: Boolean(tab.active), incognito: Boolean(tab.incognito),
    ...(Number.isInteger(tab.groupId) ? { groupId: tab.groupId } : {}),
  };
}
export function short(value, limit = 2000) {
  if (value === undefined || value === null) return undefined;
  return String(value).slice(0, limit);
}

export function keyDescription(input, suppliedCode, suppliedModifiers) {
  const rawKey = text(input, 'key');
  const parts = rawKey === '+' ? ['+'] : rawKey.endsWith('++')
    ? [...rawKey.slice(0, -2).split('+'), '+'] : rawKey.split('+');
  let key = parts.pop();
  let modifiers = suppliedModifiers ?? 0;
  if (!Number.isInteger(modifiers) || modifiers < 0 || modifiers > 15) {
    fail('INVALID_ARGUMENT', 'modifiers must be an integer from 0 to 15.');
  }
  for (const part of parts) {
    const flag = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 }[part.toLowerCase()];
    if (!flag) fail('INVALID_ARGUMENT', `Unknown key modifier: ${part}`);
    modifiers |= flag;
  }
  const aliases = { enter: 'Enter', return: 'Enter', tab: 'Tab', esc: 'Escape', escape: 'Escape',
    backspace: 'Backspace', delete: 'Delete', del: 'Delete', space: ' ', spacebar: ' ',
    arrowleft: 'ArrowLeft', left: 'ArrowLeft', arrowright: 'ArrowRight', right: 'ArrowRight',
    arrowup: 'ArrowUp', up: 'ArrowUp', arrowdown: 'ArrowDown', down: 'ArrowDown',
    home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert' };
  key = aliases[key.toLowerCase()] ?? key;
  if (!key) fail('INVALID_ARGUMENT', 'key cannot be empty.');
  const virtual = { Backspace: 8, Tab: 9, Enter: 13, Escape: 27, ' ': 32, PageUp: 33, PageDown: 34,
    End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46 };
  let code = suppliedCode ?? (key === ' ' ? 'Space' : key);
  let windowsVirtualKeyCode = virtual[key];
  if (/^[a-z]$/i.test(key)) {
    code = suppliedCode ?? `Key${key.toUpperCase()}`;
    windowsVirtualKeyCode = key.toUpperCase().charCodeAt(0);
  } else if (/^\d$/.test(key)) {
    code = suppliedCode ?? `Digit${key}`;
    windowsVirtualKeyCode = key.charCodeAt(0);
  } else if (/^F(?:[1-9]|1\d|2[0-4])$/i.test(key)) {
    key = key.toUpperCase(); code = suppliedCode ?? key;
    windowsVirtualKeyCode = 111 + Number(key.slice(1));
  }
  return {
    key, code, modifiers,
    ...(windowsVirtualKeyCode !== undefined ? { windowsVirtualKeyCode } : {}),
    ...(key.length === 1 && !(modifiers & 7) ? { text: key, unmodifiedText: key } : {}),
  };
}


/** Accessibility nodes an agent can read: not ignored, fields trimmed, at most 400 nodes / ~200 KB. */
export function snapshotNodes(all) {
  const nodes = [];
  let size = 0;
  for (const node of all) {
    if (node.ignored) continue;
    const item = { nodeId: node.nodeId, parentId: node.parentId,
      role: short(node.role?.value), name: short(node.name?.value), value: short(node.value?.value),
      description: short(node.description?.value), backendDOMNodeId: node.backendDOMNodeId,
      childIds: node.childIds?.slice(0, 400),
      properties: node.properties?.slice(0, 24).map(property => ({ name: property.name,
        value: short(property.value?.value) })) };
    size += JSON.stringify(item).length;
    if (nodes.length >= 400 || size > 200000) break;
    nodes.push(item);
  }
  return nodes;
}

/** The snapshot tool's result: page facts plus the summarized accessibility nodes. */
export function snapshotResult(tabId, page, all, summarize) {
  return { tabId, url: short(page?.url, 8192), title: short(page?.title, 4096), readyState: short(page?.readyState, 32),
    ...summarize(snapshotNodes(all), all.length, all.filter(node => !node.ignored).length) };
}

/** Page.captureScreenshot parameters; needsMetrics means a full-page shot must read the layout first. */
export function screenshotParams(args) {
  const params = { format: args.format ?? 'png', fromSurface: true,
    captureBeyondViewport: Boolean(args.fullPage || args.clip),
    ...(args.quality !== undefined ? { quality: args.quality } : {}) };
  if (args.clip) {
    const c = args.clip;
    if (!['x', 'y', 'width', 'height'].every(k => Number.isFinite(c[k])) || c.x < 0 || c.y < 0 || c.width <= 0 || c.height <= 0
      || c.scale !== undefined && (!Number.isFinite(c.scale) || c.scale <= 0 || c.scale > 4))
      fail('INVALID_CLIP', 'Screenshot clip needs nonnegative x/y and positive width/height/scale.');
    params.clip = { x: c.x, y: c.y, width: c.width, height: c.height, scale: c.scale ?? 1 };
    return { params, needsMetrics: false };
  }
  return { params, needsMetrics: Boolean(args.fullPage) };
}

/** Page expression that scrolls the selector's element into view and returns its centre. */
export function clickTargetExpression(selector, checkTarget) {
  return `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) throw new Error('Selector did not match an element');
            (${checkTarget})('click', {disabled:el.matches(':disabled')});
            el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) throw new Error('Element has no visible box');
            return {x:r.x+r.width/2,y:r.y+r.height/2};
          })()`;
}

/** Page expression that focuses the target (selector or active element) and selects it when clearing. */
export function typeTargetExpression(selector, clear, checkTarget) {
  return `(() => {
            const selector = ${JSON.stringify(selector)};
            const el = selector === null ? document.activeElement : document.querySelector(selector);
            if (!el) throw new Error('No element to type into');
            (${checkTarget})('type', {disabled:el.matches(':disabled'),readOnly:el.readOnly});
            el.scrollIntoView({block:'center',inline:'center',behavior:'instant'}); el.focus();
            if (${Boolean(clear)}) {
              if (typeof el.select === 'function') el.select();
              else { const r=document.createRange();r.selectNodeContents(el);
                const s=window.getSelection();s.removeAllRanges();s.addRange(r); }
            }
            return true;
          })()`;
}
