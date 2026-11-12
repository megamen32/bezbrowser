import { ExecutorError } from './common.js';

const TAB_OPERATIONS = new Set([
  'tabs.update', 'tabs.close', 'cdp', 'snapshot', 'screenshot', 'evaluate',
  'navigate', 'click', 'type', 'key',
]);
const PROFILE_MUTATIONS = new Set(['tabs.create', 'extensions.enable', 'extensions.uninstall']);
const BUTTONS = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };

function fail(code, message, details) { throw new ExecutorError(code, message, details); }
function tabId(value) {
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_ARGUMENT', 'tabId must be a nonnegative integer.');
  return value;
}
function text(value, name) {
  if (typeof value !== 'string') fail('INVALID_ARGUMENT', `${name} must be a string.`);
  return value;
}
function finite(value, name) {
  if (!Number.isFinite(value)) fail('INVALID_ARGUMENT', `${name} must be finite.`);
  return value;
}
function metadata(tab) {
  return {
    tabId: tab.id, windowId: tab.windowId, title: tab.title, url: tab.url,
    active: Boolean(tab.active), incognito: Boolean(tab.incognito),
  };
}
function short(value, limit = 2000) {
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

/** All Chrome calls originate here. The server remains the durable lease authority. */
export function createExecutor({ chrome, now = Date.now } = {}) {
  if (!chrome) throw new TypeError('chrome is required');
  const queues = new Map();
  const attached = new Set();
  const heldInputs = new Map();
  let latestConnection;
  let disposed = false;

  function emit(event, data) {
    const connection = latestConnection;
    if (connection?.isActive()) connection.emit(event, data);
  }
  const onDebuggerEvent = (source, method, params) => emit('cdp', {
    ...(source.tabId !== undefined ? { tabId: source.tabId } : {}),
    ...(source.sessionId !== undefined ? { sessionId: source.sessionId } : {}),
    method, params,
  });
  const onDetach = (source, reason) => {
    attached.delete(source.tabId);
    heldInputs.delete(source.tabId);
    emit('debugger.detached', { tabId: source.tabId, reason });
  };
  const onRemoved = (id, info) => {
    attached.delete(id);
    heldInputs.delete(id);
    latestConnection?.leases.delete(id);
    emit('tab.closed', { tabId: id, ...info });
  };
  const onReplaced = (addedTabId, removedTabId) => {
    attached.delete(removedTabId);
    heldInputs.delete(removedTabId);
    latestConnection?.leases.delete(removedTabId);
    emit('tab.replaced', { addedTabId, removedTabId });
  };
  chrome.debugger.onEvent.addListener(onDebuggerEvent);
  chrome.debugger.onDetach.addListener(onDetach);
  chrome.tabs.onRemoved.addListener(onRemoved);
  chrome.tabs.onReplaced?.addListener(onReplaced);

  function createConnection(epoch, isActive, emitEvent = () => {}) {
    const connection = { epoch, isActive, emit: emitEvent, leases: new Map(), cancelled: new Set() };
    latestConnection = connection;
    return connection;
  }

  function updateLease(connection, lease) {
    if (connection !== latestConnection || !connection.isActive()) return false;
    const id = tabId(lease?.tabId);
    if (typeof lease.leaseId !== 'string' || !lease.leaseId ||
        !Number.isSafeInteger(lease.fence) || lease.fence < 1 ||
        !Number.isFinite(lease.expiresAt) || lease.expiresAt < 0) {
      fail('INVALID_LEASE', 'Invalid lease control message.');
    }
    const previous = connection.leases.get(id);
    if (previous && (lease.fence < previous.fence ||
      (lease.fence === previous.fence && (lease.leaseId !== previous.leaseId ||
        (previous.expiresAt === 0 && lease.expiresAt !== 0))))) return false;
    connection.leases.set(id, { tabId: id, leaseId: lease.leaseId, fence: lease.fence, expiresAt: lease.expiresAt });
    return true;
  }

  function guard(command, connection, leased, { cleanup = false } = {}) {
    if (disposed || connection !== latestConnection || !connection.isActive() || command.epoch !== connection.epoch) {
      fail('STALE_EPOCH', 'This command belongs to an inactive browser connection.');
    }
    if (!cleanup && connection.cancelled.has(command.id)) fail('CANCELLED', 'Command cancelled.');
    if (!cleanup && command.deadline !== undefined &&
        (!Number.isFinite(command.deadline) || command.deadline <= now())) {
      fail('DEADLINE_EXCEEDED', 'The command deadline has elapsed.');
    }
    if (leased) {
      const id = tabId(command.args?.tabId);
      const lease = command.lease;
      const current = connection.leases.get(id);
      if (!lease || lease.tabId !== id || !current ||
          lease.leaseId !== current.leaseId || lease.fence !== current.fence) {
        fail('LEASE_LOST', 'The command does not hold the current tab lease.', { tabId: id });
      }
      if (current.expiresAt <= now()) fail('LEASE_EXPIRED', 'The tab lease has expired.', { tabId: id });
    }
  }

  async function attach(command, connection) {
    guard(command, connection, true);
    const id = command.args.tabId;
    if (!attached.has(id)) {
      await chrome.debugger.attach({ tabId: id }, '1.3');
      attached.add(id);
    }
    // A lease handoff, disconnect or cancellation may have happened during attach.
    guard(command, connection, true);
  }

  async function cdp(command, connection, method, params = {}, { sessionId, cleanup = false } = {}) {
    if (!cleanup) await attach(command, connection);
    guard(command, connection, true, { cleanup });
    return chrome.debugger.sendCommand({ tabId: command.args.tabId,
      ...(sessionId ? { sessionId } : {}) }, method, params);
  }

  async function evaluate(command, connection, expression, awaitPromise = false) {
    const response = await cdp(command, connection, 'Runtime.evaluate', {
      expression, awaitPromise, returnByValue: true,
    });
    if (response?.exceptionDetails) fail('EVALUATION_ERROR',
      response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'JavaScript evaluation failed.',
      response.exceptionDetails);
    return response;
  }

  function rememberInput(id, value) {
    const values = heldInputs.get(id) ?? [];
    values.push(value); heldInputs.set(id, values);
  }
  function forgetInput(id, value) {
    const values = heldInputs.get(id);
    if (!values) return;
    const index = values.indexOf(value);
    if (index !== -1) values.splice(index, 1);
    if (!values.length) heldInputs.delete(id);
  }
  async function releaseInput(command, connection, value) {
    // Cleanup is allowed after cooperative cancellation, but never after lease loss.
    await cdp(command, connection, value.method, value.params, { cleanup: true });
    forgetInput(command.args.tabId, value);
  }
  async function resetHeldInputs(command, connection) {
    for (const value of [...(heldInputs.get(command.args.tabId) ?? [])]) {
      await releaseInput(command, connection, value);
    }
  }
  async function dispatchKey(command, connection, description) {
    const { text: keyText, unmodifiedText, ...up } = description;
    const release = { method: 'Input.dispatchKeyEvent', params: { type: 'keyUp', ...up } };
    rememberInput(command.args.tabId, release);
    try {
      await cdp(command, connection, 'Input.dispatchKeyEvent', { type: 'keyDown', ...description });
    } finally {
      await releaseInput(command, connection, release);
    }
  }

  async function run(command, connection) {
    const args = command.args ?? {};
    const leased = TAB_OPERATIONS.has(command.operation);
    // This check runs AFTER the tab queue, immediately before execution.
    guard(command, connection, leased);
    if (leased) await resetHeldInputs(command, connection);
    let result;
    switch (command.operation) {
      case 'status':
        result = { extensionVersion: chrome.runtime.getManifest().version,
          protocol: 1, epoch: connection.epoch, attachedTabs: [...attached],
          activeLeases: [...connection.leases.values()].filter(lease => lease.expiresAt > now()).length };
        break;
      case 'tabs.list':
        result = (await chrome.tabs.query(args)).map(metadata);
        break;
      case 'tabs.create':
        guard(command, connection, false);
        result = metadata(await chrome.tabs.create({ ...args, active: args.active ?? false }));
        break;
      case 'tabs.update':
        guard(command, connection, true);
        result = metadata(await chrome.tabs.update(args.tabId, args.update ?? {}));
        break;
      case 'tabs.close':
        guard(command, connection, true);
        await chrome.tabs.remove(args.tabId); result = { closed: true, tabId: args.tabId };
        break;
      case 'cdp':
        result = await cdp(command, connection, text(args.method, 'method'), args.params ?? {},
          { sessionId: args.sessionId });
        break;
      case 'evaluate':
        result = await evaluate(command, connection, text(args.expression, 'expression'), args.awaitPromise ?? false);
        break;
      case 'navigate':
        result = await cdp(command, connection, 'Page.navigate', { url: text(args.url, 'url') });
        break;
      case 'snapshot': {
        const tree = await cdp(command, connection, 'Accessibility.getFullAXTree');
        const document = await evaluate(command, connection,
          '({url:location.href,title:document.title,readyState:document.readyState})');
        const all = tree.nodes ?? [];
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
        result = { tabId: args.tabId, url: short(document.result?.value?.url, 8192),
          title: short(document.result?.value?.title, 4096), readyState: short(document.result?.value?.readyState, 32), nodes,
          totalNodes: all.length, truncated: nodes.length < all.filter(node => !node.ignored).length };
        break;
      }
      case 'screenshot': {
        const params = { format: args.format ?? 'png', fromSurface: true,
          captureBeyondViewport: Boolean(args.fullPage),
          ...(args.quality !== undefined ? { quality: args.quality } : {}) };
        if (args.fullPage) {
          const metrics = await cdp(command, connection, 'Page.getLayoutMetrics');
          const size = metrics.cssContentSize ?? metrics.contentSize;
          if (size) params.clip = { x: size.x ?? 0, y: size.y ?? 0, width: size.width, height: size.height, scale: 1 };
        }
        result = { ...(await cdp(command, connection, 'Page.captureScreenshot', params)),
          format: params.format, tabId: args.tabId };
        break;
      }
      case 'click': {
        let x = args.x; let y = args.y;
        if (args.selector !== undefined) {
          const response = await evaluate(command, connection, `(() => {
            const el = document.querySelector(${JSON.stringify(text(args.selector, 'selector'))});
            if (!el) throw new Error('Selector did not match an element');
            el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) throw new Error('Element has no visible box');
            return {x:r.x+r.width/2,y:r.y+r.height/2};
          })()`);
          ({ x, y } = response.result?.value ?? {});
        }
        finite(x, 'x'); finite(y, 'y');
        const button = args.button ?? 'left';
        if (!(button in BUTTONS)) fail('INVALID_ARGUMENT', 'Unsupported mouse button.');
        await cdp(command, connection, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
        const release = { method: 'Input.dispatchMouseEvent',
          params: { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: 1 } };
        rememberInput(args.tabId, release);
        try {
          await cdp(command, connection, 'Input.dispatchMouseEvent',
            { type: 'mousePressed', x, y, button, buttons: BUTTONS[button], clickCount: 1 });
        } finally {
          await releaseInput(command, connection, release);
        }
        result = { clicked: true, tabId: args.tabId, x, y };
        break;
      }
      case 'type': {
        const value = text(args.text, 'text');
        if (args.selector !== undefined || args.clear) {
          const selector = args.selector === undefined ? null : text(args.selector, 'selector');
          await evaluate(command, connection, `(() => {
            const selector = ${JSON.stringify(selector)};
            const el = selector === null ? document.activeElement : document.querySelector(selector);
            if (!el) throw new Error('No element to type into');
            el.scrollIntoView({block:'center',inline:'center',behavior:'instant'}); el.focus();
            if (${Boolean(args.clear)}) {
              if (typeof el.select === 'function') el.select();
              else { const r=document.createRange();r.selectNodeContents(el);
                const s=window.getSelection();s.removeAllRanges();s.addRange(r); }
            }
            return true;
          })()`);
        }
        if (args.clear) await dispatchKey(command, connection, keyDescription('Backspace'));
        await cdp(command, connection, 'Input.insertText', { text: value });
        result = { typed: true, tabId: args.tabId, characters: value.length };
        break;
      }
      case 'key':
        await dispatchKey(command, connection, keyDescription(args.key, args.code, args.modifiers));
        result = { pressed: true, tabId: args.tabId };
        break;
      case 'extensions.list': result = await chrome.management.getAll(); break;
      case 'extensions.get': result = await chrome.management.get(text(args.extensionId, 'extensionId')); break;
      case 'extensions.enable':
        if (typeof args.enabled !== 'boolean') fail('INVALID_ARGUMENT', 'enabled must be boolean.');
        guard(command, connection, false);
        await chrome.management.setEnabled(text(args.extensionId, 'extensionId'), args.enabled);
        result = await chrome.management.get(args.extensionId);
        break;
      case 'extensions.uninstall':
        guard(command, connection, false);
        await chrome.management.uninstall(text(args.extensionId, 'extensionId'));
        result = { uninstalled: true, extensionId: args.extensionId };
        break;
      default: fail('UNKNOWN_OPERATION', `Unknown operation: ${command.operation}`);
    }
    // A cancelled or disconnected call must not report a fresh success.
    guard(command, connection, false);
    return result ?? null;
  }

  async function execute(command, connection) {
    if (!command || typeof command.id !== 'string' || !command.id) fail('INVALID_COMMAND', 'Command id is required.');
    const leased = TAB_OPERATIONS.has(command.operation);
    guard(command, connection, leased);
    const queueKey = leased ? `tab:${tabId(command.args?.tabId)}` :
      PROFILE_MUTATIONS.has(command.operation) ? 'profile' : undefined;
    const previous = queueKey === undefined ? undefined : queues.get(queueKey);
    const result = (previous ?? Promise.resolve()).catch(() => {}).then(() => run(command, connection));
    if (queueKey !== undefined) queues.set(queueKey, result);
    try { return await result; }
    finally {
      connection.cancelled.delete(command.id);
      if (queueKey !== undefined && queues.get(queueKey) === result) queues.delete(queueKey);
    }
  }

  function dispose() {
    disposed = true;
    chrome.debugger.onEvent.removeListener(onDebuggerEvent);
    chrome.debugger.onDetach.removeListener(onDetach);
    chrome.tabs.onRemoved.removeListener(onRemoved);
    chrome.tabs.onReplaced?.removeListener(onReplaced);
  }

  return { createConnection, updateLease, execute,
    cancel: (connection, id) => connection.cancelled.add(id), dispose };
}
