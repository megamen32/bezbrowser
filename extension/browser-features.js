import { ExecutorError } from './common.js';

export const TAB_FEATURE_OPERATIONS = new Set([
  'events.read', 'logs.read', 'dialogs.get', 'dialogs.handle',
  'clipboard.read', 'clipboard.write', 'clipboard.paste',
  'files.arm', 'files.status', 'files.upload', 'files.download', 'files.saveResource',
]);
export const PROFILE_FEATURE_OPERATIONS = new Set([
  'browser.history', 'browser.bookmarks', 'browser.windows', 'browser.groups',
  'browser.sessions', 'browser.notifications', 'browser.audit',
]);
const EVENT_COUNT = 256;
const EVENT_BYTES = 512 * 1024;
const MAX_TABS = 64;
const CLIPBOARD_BYTES = 2 * 1024 * 1024;
const FILE_BYTES = 8 * 1024 * 1024;
const UPLOAD_BYTES = 16 * 1024 * 1024;
const AUDIT_KEY = 'bezbrowser.featureAudit.v1';
const SECRET_KEY = /(?:password|passwd|secret|token|authorization|cookie|credential|api[-_]?key|session[-_]?id|signature)/i;
const TEXT_LIMIT = 4096;
const fail = (code, message, details) => { throw new ExecutorError(code, message, details); };
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const pick = (object, keys) => Object.fromEntries(keys.filter(key => object[key] !== undefined).map(key => [key, object[key]]));
const integer = (value, name, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) fail('INVALID_ARGUMENT', name + ' is outside its supported range.');
  return value;
};
const string = (value, name, maximum = 16384, allowEmpty = false) => {
  if (typeof value !== 'string' || value.length > maximum || (!allowEmpty && !value.length) || value.includes('\0'))
    fail('INVALID_ARGUMENT', name + ' must be a bounded string.');
  return value;
};
function redactText(value) {
  return String(value).slice(0, TEXT_LIMIT)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/gi, '$1 [redacted]')
    .replace(/\b(password|passwd|secret|token|api[_-]?key|authorization|cookie)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[redacted]');
}
export function resourceSavePlan(args) {
  if ((typeof args.selector === 'string') === Number.isSafeInteger(args.backendNodeId))
    fail('INVALID_ARGUMENT', 'Provide exactly one selector or backendNodeId.');
  if (typeof args.selector === 'string' && (!args.selector || args.selector.length > 16384) ||
      args.backendNodeId !== undefined && (!Number.isSafeInteger(args.backendNodeId) || args.backendNodeId < 1))
    fail('INVALID_ARGUMENT', 'Invalid resource selector or element.');
  for (const name of [args.filename, ...(args.transform ? [args.transformedFilename] : [])]) {
    if (typeof name !== 'string' || !name || name.length > 1024 || /^(?:[/\\]|[A-Za-z]:)/.test(name) || name.split(/[\\/]/).some(part => part === '..'))
      fail('INVALID_PATH', 'Resource filenames must be relative to Chrome’s download directory.');
  }
  if (args.transform && args.transform !== 'png') fail('INVALID_ARGUMENT', 'Only PNG transformation is supported.');
  if (!args.transform && args.transformedFilename !== undefined) fail('INVALID_ARGUMENT', 'A transformed filename requires a transformation.');
  if (args.transform && args.filename === args.transformedFilename) fail('INVALID_PATH', 'Original and transformed filenames must differ.');
  return { selector: args.selector ?? null, backendNodeId: args.backendNodeId, transform: args.transform ?? null };
}
async function selectedResource(selector, transform, maxBytes) {
  const element = selector == null ? this : document.querySelector(selector);
  if (!element) throw new Error('Resource element not found');
  const source = element.currentSrc || element.src || element.href;
  if (!source) throw new Error('Element has no resource URL');
  const url = new URL(source, document.baseURI);
  if (!['http:', 'https:', 'blob:', 'data:'].includes(url.protocol) || url.username || url.password) throw new Error('Unsupported resource URL');
  const response = await fetch(url.href, { credentials:'same-origin', redirect:'error' });
  if (!response.ok) throw new Error('Resource fetch failed');
  if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('Resource exceeds size limit');
  const reader = response.body?.getReader(), chunks = []; let size = 0;
  if (!reader) throw new Error('Resource response has no body');
  try { for (;;) { const {value,done}=await reader.read(); if(done) break; size+=value.length;
    if(size>maxBytes) throw new Error('Resource exceeds size limit'); chunks.push(value); } }
  catch(error) { await reader.cancel(); throw error; }
  const blob = new Blob(chunks,{type:response.headers.get('content-type')?.split(';')[0] || 'application/octet-stream'});
  const serialize = async value => {
    const bytes = new Uint8Array(await value.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error('Resource exceeds size limit');
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
    let binary = ''; for (let i=0;i<bytes.length;i+=32768) binary += String.fromCharCode(...bytes.subarray(i,i+32768));
    return { data: btoa(binary), size: bytes.length, sha256: hash, mimeType: value.type || 'application/octet-stream' };
  };
  const original = await serialize(blob);
  if (!transform) return { original };
  const image = new Image(); const objectUrl = URL.createObjectURL(blob);
  try {
    image.src = objectUrl; await image.decode();
    if (image.naturalWidth * image.naturalHeight > 16000000) throw new Error('Image exceeds pixel limit');
    const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight); canvas.getContext('2d').drawImage(image, 0, 0);
    const transformed = await serialize(await canvas.convertToBlob({ type:'image/png' }));
    return { original, transformed: { ...transformed, width: image.naturalWidth, height: image.naturalHeight } };
  } finally { URL.revokeObjectURL(objectUrl); }
}
function redactUrl(value) {
  if (typeof value !== 'string') return value;
  try {
    const url = new URL(value);
    if (['data:', 'blob:'].includes(url.protocol)) return url.protocol + '[payload omitted]';
    url.username = ''; url.password = '';
    for (const key of [...url.searchParams.keys()]) if (SECRET_KEY.test(key) || /^(?:auth|key|sig)$/i.test(key)) url.searchParams.set(key, '[redacted]');
    if (SECRET_KEY.test(url.hash)) url.hash = '';
    return url.href.slice(0, 8192);
  } catch { return redactText(value); }
}
export function redactFeatureData(value, depth = 0) {
  if (depth > 5) return '[depth limit]';
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 32).map(item => redactFeatureData(item, depth + 1));
  if (!value || typeof value !== 'object') return undefined;
  const output = {};
  for (const [key, item] of Object.entries(value).slice(0, 64)) {
    if (SECRET_KEY.test(key)) output[key] = '[redacted]';
    else if (/^(?:postData|requestBody|responseBody|headers|associatedCookies)$/i.test(key)) output[key] = '[omitted]';
    else if (/url|referrer/i.test(key) && typeof item === 'string') output[key] = redactUrl(item);
    else output[key] = redactFeatureData(item, depth + 1);
  }
  return output;
}
function eventData(method, params = {}) {
  if (method === 'Network.requestWillBeSent') return redactFeatureData({
    requestId: params.requestId, frameId: params.frameId, type: params.type, timestamp: params.timestamp,
    request: pick(params.request || {}, ['url', 'method', 'hasPostData']),
    redirect: params.redirectResponse && pick(params.redirectResponse, ['url', 'status']),
  });
  if (method === 'Network.responseReceived') return redactFeatureData({
    requestId: params.requestId, type: params.type, timestamp: params.timestamp,
    response: pick(params.response || {}, ['url', 'status', 'statusText', 'mimeType', 'fromDiskCache', 'fromServiceWorker']),
  });
  if (method === 'Runtime.consoleAPICalled') return redactFeatureData({
    type: params.type, timestamp: params.timestamp,
    args: (params.args || []).slice(0, 32).map(arg => has(arg, 'value') ? arg.value : {
      type: arg.type, description: arg.description, unserializableValue: arg.unserializableValue,
    }),
  });
  if (method === 'Runtime.exceptionThrown') return redactFeatureData({
    timestamp: params.timestamp, exception: {
      text: params.exceptionDetails?.text, url: params.exceptionDetails?.url,
      lineNumber: params.exceptionDetails?.lineNumber,
      description: params.exceptionDetails?.exception?.description,
    },
  });
  return redactFeatureData(params);
}
function base64Size(data, maxBytes, name) {
  string(data, name, Math.ceil(maxBytes / 3) * 4 + 4, true);
  if (data.length % 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data))
    fail('INVALID_BASE64', name + ' is not canonical base64.');
  const size = data.length * 3 / 4 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  if (size > maxBytes) fail('PAYLOAD_TOO_LARGE', name + ' exceeds its byte limit.');
  return size;
}
function clipboardItems(args) {
  const values = args.items === undefined ? [] : args.items;
  if (!Array.isArray(values) || values.length > 32) fail('INVALID_ARGUMENT', 'items must contain at most 32 MIME items.');
  const items = values.map(value => ({ mimeType: string(value?.mimeType, 'mimeType', 128).toLowerCase(),
    data: value.data, encoding: value.encoding ?? 'utf8' }));
  if (args.text !== undefined) items.unshift({ mimeType: 'text/plain', data: args.text, encoding: 'utf8' });
  if (!items.length) fail('INVALID_ARGUMENT', 'Supply text or MIME items.');
  let bytes = 0;
  const unique = new Set();
  for (const item of items) {
    if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(item.mimeType) || unique.has(item.mimeType))
      fail('INVALID_ARGUMENT', 'MIME types must be valid and unique.');
    unique.add(item.mimeType);
    if (item.encoding === 'base64') bytes += base64Size(item.data, CLIPBOARD_BYTES, 'clipboard data');
    else if (item.encoding === 'utf8') bytes += new TextEncoder().encode(string(item.data, 'clipboard data', CLIPBOARD_BYTES, true)).byteLength;
    else fail('INVALID_ARGUMENT', 'encoding must be utf8 or base64.');
  }
  if (bytes > CLIPBOARD_BYTES) fail('PAYLOAD_TOO_LARGE', 'Virtual clipboard is limited to 2 MiB.');
  return { items, bytes };
}
function copyPage(selector) {
  const element = selector ? document.querySelector(selector) : document.activeElement;
  if (selector && !element) throw new Error('Selector did not match an element.');
  if (element?.matches?.('input[type=password]')) throw new Error('Password fields cannot be copied.');
  const transfer = new DataTransfer();
  (element || document).dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: transfer }));
  const items = [...transfer.types].filter(type => type !== 'Files').map(mimeType => ({ mimeType, data: transfer.getData(mimeType), encoding: 'utf8' }));
  if (!items.length) {
    let text = '';
    if (element && typeof element.selectionStart === 'number' && typeof element.selectionEnd === 'number') {
      text = String(element.value || '').slice(element.selectionStart, element.selectionEnd);
    } else {
      const selection = getSelection();
      text = selection?.toString() || '';
      if (selection?.rangeCount) {
        const container = document.createElement('div');
        container.append(selection.getRangeAt(0).cloneContents());
        if (container.innerHTML) items.push({ mimeType: 'text/html', data: container.innerHTML, encoding: 'utf8' });
      }
    }
    items.unshift({ mimeType: 'text/plain', data: text, encoding: 'utf8' });
  }
  return items;
}
function pastePage(selector, items) {
  const element = selector ? document.querySelector(selector) : document.activeElement;
  if (!element || !element.isConnected) throw new Error('No connected paste target.');
  if (element.disabled || element.readOnly) throw new Error('Paste target is not editable.');
  element.focus();
  const transfer = new DataTransfer();
  for (const item of items) {
    if (item.encoding === 'utf8') transfer.setData(item.mimeType, item.data);
    else {
      const decoded = atob(item.data);
      const bytes = Uint8Array.from(decoded, char => char.charCodeAt(0));
      transfer.items.add(new File([bytes], 'clipboard.' + (item.mimeType.split('/')[1] || 'bin'), { type: item.mimeType }));
    }
  }
  const accepted = element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
  const editable = element.isContentEditable || element.matches('textarea,input:not([type=button]):not([type=submit]):not([type=reset]):not([type=file]):not([type=checkbox]):not([type=radio]):not([type=hidden])');
  return { handled: !accepted, editable, focused: document.activeElement === element || element.contains(document.activeElement) };
}
function assignPayloadFiles(files) {
  if (!(this instanceof HTMLInputElement) || this.type !== 'file') throw new Error('Target is not a file input.');
  if (this.disabled) throw new Error('File input is disabled.');
  if (!this.multiple && files.length > 1) throw new Error('File input does not accept multiple files.');
  const transfer = new DataTransfer();
  for (const file of files) {
    const bytes = Uint8Array.from(atob(file.data), char => char.charCodeAt(0));
    transfer.items.add(new File([bytes], file.name, { type: file.mimeType || 'application/octet-stream' }));
  }
  this.files = transfer.files;
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return { count: this.files.length, names: [...this.files].map(file => file.name) };
}
const script = (fn, ...args) => '(' + fn.toString() + ')(' + args.map(arg => JSON.stringify(arg)).join(',') + ')';

export function createBrowserFeatures(host) {
  const { chrome, cdp, guard, emit = () => {}, now = Date.now } = host;
  const tabs = new Map();
  const clipboards = new Map();
  const unclaimedDownloads = new Map();
  const captureCleanups = new Map();
  let nextGeneration = 0;
  let nextEvent = 0;
  let auditSequence = 0;
  let audit = [];
  let auditQueue = Promise.resolve();
  let auditLoadError;
  let disposed = false;
  const auditLoaded = chrome.storage?.local?.get ? chrome.storage.local.get(AUDIT_KEY).then(result => {
    const stored = result?.[AUDIT_KEY];
    if (Array.isArray(stored)) {
      audit = stored.filter(item => Number.isSafeInteger(item?.cursor)).slice(-500);
      auditSequence = Math.max(0, ...audit.map(item => item.cursor));
    }
  }).catch(error => { auditLoadError = error; }) : Promise.resolve();

  const api = (namespace, method) => {
    if (typeof chrome[namespace]?.[method] !== 'function')
      fail('CAPABILITY_UNAVAILABLE', 'Chrome ' + namespace + '.' + method + ' is unavailable. Check Chrome version and extension permissions.');
    return chrome[namespace][method].bind(chrome[namespace]);
  };
  const requireAction = (args, fallback, allowed) => {
    const action = args.action ?? fallback;
    if (!allowed.includes(action)) fail('INVALID_ACTION', 'Unsupported action: ' + action);
    return action;
  };
  const sessionOptions = (args = {}) => args.frameSessionId ? { sessionId: string(args.frameSessionId, 'frameSessionId', 1024) } : {};
  const guardState = (command, connection, leased = true) => {
    if (disposed) fail('FEATURES_DISPOSED', 'Browser feature executor has stopped.');
    guard(command, connection, leased);
  };
  function scopeKey(command, connection) {
    const lease = command.lease || connection.leases?.get(command.args?.tabId);
    if (!lease) fail('LEASE_REQUIRED', 'A current tab lease is required.');
    return String(connection.epoch) + ':' + lease.leaseId + ':' + lease.fence;
  }
  function isOwned(state) {
    if (disposed || state.connection.disconnected || state.connection.isActive?.() === false) return false;
    const lease = state.connection.leases?.get(state.tabId);
    return !state.connection.leases || Boolean(lease && lease.leaseId === state.leaseId && lease.fence === state.fence && lease.expiresAt > now());
  }
  function dropClipboardIfUnused(key) {
    if (![...tabs.values()].some(state => state.clipboardKey === key && isOwned(state))) clipboards.delete(key);
  }
  function queueCaptureCleanup(state) {
    if (!state?.armed?.upload || !chrome.debugger?.sendCommand) return;
    const target = { tabId: state.tabId, ...(state.armed.frameSessionId ? { sessionId: state.armed.frameSessionId } : {}) };
    const work = (captureCleanups.get(state.tabId) || Promise.resolve()).then(() =>
      chrome.debugger.sendCommand(target, 'Page.setInterceptFileChooserDialog', { enabled: false })).catch(() => {});
    captureCleanups.set(state.tabId, work);
    void work.finally(() => { if (captureCleanups.get(state.tabId) === work) captureCleanups.delete(state.tabId); });
  }
  async function settle(tabId) { await captureCleanups.get(tabId); }
  function forgetTab(tabId) {
    const old = tabs.get(tabId);
    queueCaptureCleanup(old);
    tabs.delete(tabId);
    if (old) { for (const wake of old.waiters) wake(); old.waiters.clear(); dropClipboardIfUnused(old.clipboardKey); }
  }
  function prepare(command, connection) {
    const tabId = command.args?.tabId;
    if (!Number.isSafeInteger(tabId) || !command.lease) return;
    const key = scopeKey(command, connection);
    let state = tabs.get(tabId);
    if (state?.key === key) { state.connection = connection; return state; }
    if (state) forgetTab(tabId);
    if (tabs.size >= MAX_TABS) {
      const expired = [...tabs.values()].find(candidate => !isOwned(candidate));
      if (expired) forgetTab(expired.tabId);
      else fail('FEATURE_CAPACITY', 'Too many observed tabs. Release an unused tab before observing another.');
    }
    const group = command.sessionGroup?.id || connection.leases?.get(tabId)?.sessionGroup?.id;
    const clipboardKey = String(connection.epoch) + ':' + (group || command.lease.leaseId);
    state = { key, tabId, connection, leaseId: command.lease.leaseId, fence: command.lease.fence,
      epoch: String(connection.epoch), generation: String(connection.epoch) + ':' + (++nextGeneration),
      clipboardKey, events: [], bytes: 0, droppedThrough: 0, enabled: new Set(), waiters: new Set(),
      downloads: new Map(), frames: new Map(), chooser: null, dialog: null, armed: null };
    tabs.set(tabId, state);
    return state;
  }
  function stateFor(command, connection) {
    guardState(command, connection);
    const state = prepare(command, connection);
    if (!state) fail('LEASE_REQUIRED', 'A current tab lease is required.');
    const args = command.args || {};
    if (args.epoch !== undefined && String(args.epoch) !== state.epoch) fail('STALE_EPOCH', 'The event cursor belongs to an earlier browser connection.');
    if (args.generation !== undefined && args.generation !== state.generation) fail('STALE_GENERATION', 'The event/file generation belongs to an earlier lease or arm operation.');
    return state;
  }
  function push(state, method, params, sessionId) {
    const event = { cursor: ++nextEvent, time: now(), method, ...(sessionId ? { frameSessionId: sessionId } : {}), data: eventData(method, params) };
    const size = JSON.stringify(event).length;
    if (size > EVENT_BYTES) { state.droppedThrough = event.cursor; return; }
    state.events.push({ event, size }); state.bytes += size;
    while (state.events.length > EVENT_COUNT || state.bytes > EVENT_BYTES) {
      const removed = state.events.shift(); state.bytes -= removed.size; state.droppedThrough = removed.event.cursor;
    }
    for (const wake of state.waiters) wake();
    state.waiters.clear();
  }
  async function enable(command, connection, state, domains, options = {}) {
    for (const domain of domains) {
      if (!['Page', 'Runtime', 'Log', 'Network'].includes(domain)) fail('INVALID_ARGUMENT', 'Unsupported observation domain.');
      const key = (options.sessionId || 'main') + ':' + domain;
      if (state.enabled.has(key)) continue;
      await cdp(command, connection, domain + '.enable', {}, options);
      state.enabled.add(key);
    }
  }
  async function evaluateValue(command, connection, expression, args = {}, awaitPromise = false) {
    const result = await cdp(command, connection, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise }, sessionOptions(args));
    if (result?.exceptionDetails) fail('PAGE_ACTION_FAILED', redactText(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Page action failed.'));
    return result?.result?.value;
  }
  async function waitUntil(command, connection, state, predicate, waitMs = 0) {
    integer(waitMs, 'waitMs', 0, 30000);
    const deadline = Math.min(now() + waitMs, command.deadline ?? Infinity);
    while (!predicate() && now() < deadline) {
      guardState(command, connection);
      if (tabs.get(state.tabId) !== state || !isOwned(state)) fail('LEASE_LOST', 'The observed tab lease ended.');
      await new Promise(resolve => {
        let timer;
        const wake = () => { clearTimeout(timer); state.waiters.delete(wake); resolve(); };
        state.waiters.add(wake);
        timer = setTimeout(wake, Math.max(1, Math.min(100, deadline - now())));
      });
    }
    guardState(command, connection);
  }
  async function appendAudit(entry) {
    const work = auditQueue.then(async () => {
      await auditLoaded;
      if (auditLoadError) fail('AUDIT_STORAGE_UNAVAILABLE', 'Could not load the durable audit trail; mutation was not dispatched.');
      const item = { cursor: ++auditSequence, time: now(), ...redactFeatureData(entry) };
      audit.push(item); audit = audit.slice(-500);
      if (chrome.storage?.local?.set) await chrome.storage.local.set({ [AUDIT_KEY]: audit });
      return item;
    });
    auditQueue = work.catch(() => {});
    return work;
  }
  function compactResource(value, kind) {
    if (!value) return null;
    const keys = kind === 'tab' ? ['id', 'windowId', 'index', 'groupId', 'url', 'title', 'active', 'pinned', 'incognito']
      : kind === 'window' ? ['id', 'type', 'state', 'focused', 'incognito', 'left', 'top', 'width', 'height']
      : kind === 'group' ? ['id', 'windowId', 'title', 'color', 'collapsed', 'shared']
      : kind === 'bookmark' ? ['id', 'parentId', 'index', 'title', 'url', 'dateAdded', 'dateGroupModified', 'unmodifiable']
      : ['id', 'url', 'title', 'lastVisitTime', 'visitCount', 'typedCount'];
    const record = pick(value, keys);
    for (const [key, item] of Object.entries(record)) if (typeof item === 'string') {
      record[key] = /url/i.test(key) ? redactUrl(item).slice(0, 2048) : redactText(item).slice(0, 512);
    }
    return record;
  }
  function fitBeforeSnapshot(input) {
    const snapshot = redactFeatureData({ captured: true, ...input,
      limits: { items: 32, bytes: 16384 }, truncated: Boolean(input.truncated) });
    const byteSize = () => new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
    while (byteSize() > 16384 && snapshot.items?.length) {
      snapshot.items.pop();
      snapshot.truncated = true;
      snapshot.byteLimited = true;
    }
    if (snapshot.items) snapshot.recordedItems = snapshot.items.length;
    if (byteSize() > 16384) return { captured: true, kind: input.kind, resource: redactFeatureData(input.resource),
      truncated: true, byteLimited: true, limits: { items: 32, bytes: 16384 }, recordedItems: 0 };
    return snapshot;
  }
  async function beforeSnapshot(command, connection, action) {
    const args = command.args || {};
    const operation = command.operation;
    if (!['browser.history', 'browser.bookmarks', 'browser.windows', 'browser.groups'].includes(operation)) return undefined;
    guardState(command, connection, false);
    let result;
    if (operation === 'browser.history') {
      const specific = ['add', 'deleteUrl'].includes(action);
      const query = { text: specific ? args.url : '', startTime: action === 'deleteRange' ? args.startTime : 0,
        ...(action === 'deleteRange' ? { endTime: args.endTime } : {}), maxResults: 33 };
      const rows = await api('history', 'search')(query);
      const items = (Array.isArray(rows) ? rows : []).slice(0, 32).map(item => compactResource(item, 'history'));
      const truncated = rows.length > 32;
      result = { kind: 'history', resource: specific ? { url: redactUrl(args.url) } : { all: action === 'deleteAll',
        ...(action === 'deleteRange' ? pick(args, ['startTime', 'endTime']) : {}) },
        query: { ...query, text: specific ? redactUrl(query.text) : '' }, items, sampledUrls: items.length,
        totalMatchingUrls: truncated ? null : rows.length, truncated,
        coverage: specific ? 'bounded URL/text search, not an exact visit enumeration' : 'bounded URL summary for the requested range',
        omitted: ['individual visits', 'page contents'] };
    } else if (operation === 'browser.windows') {
      if (action === 'create') {
        const rows = await api('windows', 'getAll')({ populate: false });
        result = { kind: 'windows', resource: { createsNewWindow: true }, target: null,
          items: rows.slice(0, 32).map(item => compactResource(item, 'window')), totalWindows: rows.length, truncated: rows.length > 32 };
      } else {
        const window = await api('windows', 'get')(integer(args.windowId, 'windowId'), { populate: true });
        const rows = window.tabs || [];
        result = { kind: 'windows', resource: { windowId: args.windowId }, target: compactResource(window, 'window'),
          items: rows.slice(0, 32).map(item => compactResource(item, 'tab')), totalTabs: rows.length, truncated: rows.length > 32,
          omitted: ['page contents'] };
      }
    } else if (operation === 'browser.bookmarks') {
      const id = args.id;
      const parent = args.parentId === undefined ? undefined : (await api('bookmarks', 'get')(string(args.parentId, 'parentId', 256)))?.[0];
      if (action === 'create') {
        result = { kind: 'bookmarks', resource: { createsNewBookmark: true }, target: null,
          parent: compactResource(parent, 'bookmark'), parentSelection: args.parentId === undefined ? 'Chrome default parent' : 'explicit', truncated: false };
      } else {
        const target = (await api('bookmarks', 'get')(string(id, 'id', 256)))?.[0];
        if (!target) fail('BOOKMARK_NOT_FOUND', 'The bookmark no longer exists.');
        const items = [];
        let truncated = false;
        if (action === 'removeTree' && !target.url) {
          const pending = [target.id];
          while (pending.length && items.length < 32) {
            const children = await api('bookmarks', 'getChildren')(pending.shift());
            for (const child of children) {
              if (items.length >= 32) { truncated = true; break; }
              items.push(compactResource(child, 'bookmark'));
              if (!child.url) pending.push(child.id);
            }
          }
          if (pending.length) truncated = true;
        }
        result = { kind: 'bookmarks', resource: { id }, target: compactResource(target, 'bookmark'),
          ...(parent ? { destinationParent: compactResource(parent, 'bookmark') } : {}), items,
          sampledDescendants: items.length, totalDescendants: action !== 'removeTree' || truncated ? null : items.length,
          truncated, ...(truncated ? { coverage: 'bounded breadth-first subtree sample' } : {}) };
      }
    } else if (operation === 'browser.groups') {
      const group = args.groupId === undefined ? null : await api('tabGroups', 'get')(integer(args.groupId, 'groupId'));
      let rows, totalTabs;
      if (['group', 'ungroup'].includes(action)) {
        const ids = args.tabIds || [];
        rows = await Promise.all(ids.slice(0, 32).map(id => api('tabs', 'get')(integer(id, 'tabId'))));
        totalTabs = ids.length;
      } else {
        rows = await api('tabs', 'query')({ groupId: integer(args.groupId, 'groupId') });
        totalTabs = rows.length;
      }
      result = { kind: 'groups', resource: { ...(args.groupId === undefined ? { createsNewGroup: action === 'group' } : { groupId: args.groupId }) },
        target: compactResource(group, 'group'), items: rows.slice(0, 32).map(item => compactResource(item, 'tab')),
        totalAffectedTabs: totalTabs, truncated: totalTabs > 32, omitted: ['page contents'] };
    }
    guardState(command, connection, false);
    return fitBeforeSnapshot(result);
  }


  async function audited(command, connection, action, invoke) {
    guardState(command, connection, TAB_FEATURE_OPERATIONS.has(command.operation));
    const args = command.args || {};
    let before;
    try { before = await beforeSnapshot(command, connection, action); }
    catch (error) {
      await appendAudit({ operation: command.operation, action, status: 'rejected', commandId: command.id,
        before: { captured: false }, error: { code: error.code || 'CHROME_ERROR', message: redactText(error.message) } });
      throw error;
    }
    await appendAudit({ operation: command.operation, action, status: 'attempted', commandId: command.id,
      ...(before ? { before } : {}), resource: pick(args, ['tabId', 'windowId', 'groupId', 'id', 'downloadId', 'notificationId']) });
    guardState(command, connection, TAB_FEATURE_OPERATIONS.has(command.operation));
    let dispatched = false;
    try {
      dispatched = true;
      const result = await invoke();
      guardState(command, connection, TAB_FEATURE_OPERATIONS.has(command.operation));
      await appendAudit({ operation: command.operation, action, status: 'completed', commandId: command.id });
      return result;
    } catch (error) {
      await appendAudit({ operation: command.operation, action, status: 'failed', commandId: command.id,
        error: { code: error.code || 'CHROME_ERROR', message: redactText(error.message) } }).catch(() => {});
      if (dispatched && ['STALE_EPOCH', 'LEASE_LOST', 'LEASE_EXPIRED', 'CANCELLED', 'DEADLINE_EXCEEDED'].includes(error.code))
        fail('OUTCOME_UNKNOWN', 'The browser may already have applied this operation.', { outcomeUnknown: true, reason: error.code, commandId: command.id });
      throw error;
    }
  }
  function downloadPublic(item) {
    return pick(item, ['id', 'guid', 'url', 'finalUrl', 'filename', 'suggestedFilename', 'state', 'error', 'bytesReceived', 'totalBytes',
      'fileSize', 'startTime', 'endTime', 'exists', 'paused', 'canResume', 'danger', 'correlation']);
  }
  function mergeDownload(state, item, extra = {}) {
    const key = item.id === undefined ? 'guid:' + item.guid : 'id:' + item.id;
    const existing = state.downloads.get(key) || {};
    state.downloads.set(key, { ...existing, ...downloadPublic(item), ...extra });
    while (state.downloads.size > 64) state.downloads.delete(state.downloads.keys().next().value);
    push(state, 'BezBrowser.download', downloadPublic(state.downloads.get(key)));
  }
  function correlateDownloads() {
    for (const [id, item] of unclaimedDownloads) {
      if (now() - item.observedAt > 15000) { unclaimedDownloads.delete(id); continue; }
      const candidates = [];
      for (const state of tabs.values()) {
        if (!isOwned(state) || !state.armed?.download) continue;
        for (const download of state.downloads.values()) {
          if (!download.guid || download.id !== undefined || download.url !== item.url || !item.referrer) continue;
          if (item.referrer !== (state.frames.get(download.frameId) || state.pageUrl)) continue;
          if (Math.abs(item.observedAt - download.observedAt) > 5000) continue;
          candidates.push({ state, download });
        }
      }
      if (candidates.length === 1) {
        const { state, download } = candidates[0];
        state.downloads.delete('guid:' + download.guid);
        mergeDownload(state, item, { guid: download.guid, correlation: 'page-event+url+referrer' });
        unclaimedDownloads.delete(id);
      }
    }
  }
  function onDownloadCreated(item) {
    if (disposed || !Number.isSafeInteger(item?.id)) return;
    unclaimedDownloads.set(item.id, { ...downloadPublic(item), referrer: item.referrer, observedAt: now() });
    while (unclaimedDownloads.size > 64) unclaimedDownloads.delete(unclaimedDownloads.keys().next().value);
    correlateDownloads();
  }
  function onDownloadChanged(delta) {
    if (disposed) return;
    for (const state of tabs.values()) {
      if (!isOwned(state)) continue;
      const current = state.downloads.get('id:' + delta.id);
      if (!current) continue;
      const changes = {};
      for (const key of ['state', 'error', 'filename', 'paused', 'canResume', 'exists', 'totalBytes', 'fileSize', 'endTime', 'danger'])
        if (delta[key] && has(delta[key], 'current')) changes[key] = delta[key].current;
      mergeDownload(state, { ...current, ...changes });
    }
  }
  chrome.downloads?.onCreated?.addListener(onDownloadCreated);
  chrome.downloads?.onChanged?.addListener(onDownloadChanged);

  function onEvent(source, method, params = {}) {
    const state = tabs.get(source?.tabId);
    if (!state || !isOwned(state)) return;
    if (method === 'Page.frameNavigated' && params.frame?.id) {
      state.frames.set(params.frame.id, params.frame.url);
      if (!params.frame.parentId) {
        if (state.armed && (state.pageUrl !== params.frame.url || state.loaderId !== params.frame.loaderId)) {
          state.generation = state.epoch + ':' + (++nextGeneration);
          queueCaptureCleanup(state);
          state.armed = null;
        }
        state.pageUrl = params.frame.url; state.loaderId = params.frame.loaderId; state.chooser = null; state.dialog = null;
      }
    }
    if (method === 'Page.javascriptDialogOpening') state.dialog = {
      dialogId: state.generation + ':dialog:' + (nextEvent + 1), type: params.type,
      message: redactText(params.message || ''), url: redactUrl(params.url), hasBrowserHandler: params.hasBrowserHandler,
      ...(source.sessionId ? { frameSessionId: source.sessionId } : {}),
    };
    if (method === 'Page.javascriptDialogClosed') state.dialog = null;
    if (method === 'Page.fileChooserOpened' && state.armed?.upload) state.chooser = {
      chooserId: state.generation + ':chooser:' + (nextEvent + 1),
      backendNodeId: params.backendNodeId, frameId: params.frameId, mode: params.mode,
      ...(source.sessionId ? { frameSessionId: source.sessionId } : {}),
    };
    if (method === 'Page.downloadWillBegin' && state.armed?.download) {
      const item = { guid: params.guid, url: params.url, suggestedFilename: params.suggestedFilename, state: 'in_progress',
        correlation: 'cdp-target', frameId: params.frameId, observedAt: now() };
      mergeDownload(state, item, { frameId: item.frameId, observedAt: item.observedAt });
      correlateDownloads();
    }
    if (method === 'Page.downloadProgress') {
      for (const download of state.downloads.values()) if (download.guid === params.guid)
        mergeDownload(state, { ...download, state: params.state === 'completed' ? 'complete' : params.state === 'canceled' ? 'interrupted' : 'in_progress',
          bytesReceived: params.receivedBytes, totalBytes: params.totalBytes });
    }
    push(state, method, params, source.sessionId);
  }


  function eventSelection(state, args, logs = false) {
    const cursor = args.cursor ?? 0;
    integer(cursor, 'cursor');
    const limit = args.limit ?? 100;
    integer(limit, 'limit', 1, 256);
    if (args.methods !== undefined && (!Array.isArray(args.methods) || args.methods.length > 32))
      fail('INVALID_ARGUMENT', 'methods must contain at most 32 names.');
    const methods = args.methods && new Set(args.methods);
    const kind = args.kind ?? 'all';
    if (logs && !['console', 'network', 'all'].includes(kind)) fail('INVALID_ARGUMENT', 'Unknown log kind.');
    const match = event => {
      if (event.cursor <= cursor || (methods && !methods.has(event.method))) return false;
      if (args.frameSessionId && event.frameSessionId !== args.frameSessionId) return false;
      if (logs) {
        const network = event.method.startsWith('Network.');
        const console = ['Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Log.entryAdded'].includes(event.method);
        if (!(kind === 'all' ? network || console : kind === 'network' ? network : console)) return false;
        const level = event.data?.type || event.data?.entry?.level || (event.method === 'Runtime.exceptionThrown' ? 'error' : '');
        if (args.levels?.length && !args.levels.includes(level)) return false;
        if (args.contains && !JSON.stringify(event.data).toLowerCase().includes(String(args.contains).toLowerCase())) return false;
      }
      return true;
    };
    const matches = state.events.map(item => item.event).filter(match);
    const events = matches.slice(0, limit);
    const lastObserved = state.events.at(-1)?.event.cursor ?? cursor;
    return { epoch: state.epoch, generation: state.generation, events,
      cursor: matches.length > limit ? events.at(-1).cursor : Math.max(cursor, lastObserved),
      hasMore: matches.length > limit, lostEvents: cursor < state.droppedThrough,
      droppedThrough: state.droppedThrough, oldestCursor: state.events[0]?.event.cursor ?? null };
  }
  async function refreshDownloads(command, connection, state) {
    if (!chrome.downloads?.search) return;
    for (const entry of [...state.downloads.values()]) {
      if (entry.id === undefined) continue;
      guardState(command, connection);
      const result = await chrome.downloads.search({ id: entry.id });
      guardState(command, connection);
      if (result?.[0]?.id === entry.id) {
        const updated = { ...entry, ...downloadPublic(result[0]) };
        state.downloads.set('id:' + entry.id, updated);
      }
    }
  }
  function fileSnapshot(state, args) {
    let downloads = [...state.downloads.values()];
    if (args.downloadId !== undefined) {
      integer(args.downloadId, 'downloadId');
      downloads = downloads.filter(item => item.id === args.downloadId);
      if (!downloads.length) fail('DOWNLOAD_NOT_OWNED', 'This download does not belong to the current tab lease.');
    }
    return { epoch: state.epoch, generation: state.generation, armed: Boolean(state.armed), chooser: state.chooser,
      downloads: downloads.map(item => {
        const result = downloadPublic(item);
        if (result.url) result.url = redactUrl(result.url);
        if (result.finalUrl) result.finalUrl = redactUrl(result.finalUrl);
        return result;
      }) };
  }
  async function upload(command, connection, state) {
    const args = command.args;
    const paths = args.paths;
    const files = args.files;
    if (Boolean(paths) === Boolean(files)) fail('INVALID_ARGUMENT', 'Supply exactly one of paths or files.');
    if (paths) {
      if (!Array.isArray(paths) || !paths.length || paths.length > 32) fail('INVALID_ARGUMENT', 'Supply 1–32 absolute browser-host paths.');
      for (const path of paths) {
        string(path, 'path', 4096);
        if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path)) fail('INVALID_PATH', 'Upload paths must be absolute on the browser host.');
      }
    } else {
      if (!Array.isArray(files) || !files.length || files.length > 32) fail('INVALID_ARGUMENT', 'Supply 1–32 inline files.');
      let total = 0;
      for (const file of files) {
        string(file?.name, 'file name', 255);
        if (/[\\/\0]/.test(file.name) || ['.', '..'].includes(file.name)) fail('INVALID_ARGUMENT', 'Inline file name cannot contain a path.');
        if (file.mimeType !== undefined) string(file.mimeType, 'mimeType', 128);
        total += base64Size(file.data, FILE_BYTES, 'file data');
      }
      if (total > UPLOAD_BYTES) fail('PAYLOAD_TOO_LARGE', 'Inline upload is limited to 16 MiB total.');
    }
    if (args.chooserId !== undefined && args.chooserId !== state.chooser?.chooserId) fail('STALE_CHOOSER', 'File chooser changed. Inspect browser_files_status again.');
    const frameSessionId = args.frameSessionId || state.chooser?.frameSessionId;
    const options = frameSessionId ? { sessionId: frameSessionId } : {};
    let target;
    if (args.backendNodeId !== undefined) target = { backendNodeId: integer(args.backendNodeId, 'backendNodeId', 1) };
    else if (args.selector) {
      const document = await cdp(command, connection, 'DOM.getDocument', { depth: 0, pierce: true }, options);
      const found = await cdp(command, connection, 'DOM.querySelector', { nodeId: document.root.nodeId, selector: string(args.selector, 'selector') }, options);
      if (!found.nodeId) fail('ELEMENT_NOT_FOUND', 'Upload selector did not match a file input.');
      target = { nodeId: found.nodeId };
    } else if (state.chooser?.backendNodeId) target = { backendNodeId: state.chooser.backendNodeId };
    else fail('FILE_CHOOSER_REQUIRED', 'Arm and open a file chooser, or provide a selector/backendNodeId.');
    return audited(command, connection, 'upload', async () => {
      let result;
      if (paths) {
        await cdp(command, connection, 'DOM.setFileInputFiles', { ...target, files: paths }, options);
        result = { uploaded: true, source: 'browser-host-paths', count: paths.length };
      } else {
        const resolved = await cdp(command, connection, 'DOM.resolveNode', target, options);
        const objectId = resolved.object?.objectId;
        if (!objectId) fail('ELEMENT_NOT_FOUND', 'The file input no longer exists.');
        try {
          const response = await cdp(command, connection, 'Runtime.callFunctionOn', { objectId,
            functionDeclaration: assignPayloadFiles.toString(), arguments: [{ value: files }],
            returnByValue: true, awaitPromise: false }, options);
          if (response.exceptionDetails) fail('UPLOAD_FAILED', redactText(response.exceptionDetails.exception?.description || response.exceptionDetails.text));
          result = { uploaded: true, source: 'inline-base64', ...response.result?.value };
        } finally {
          await cdp(command, connection, 'Runtime.releaseObject', { objectId }, options).catch(() => {});
        }
      }
      if (state.armed?.upload) {
        await cdp(command, connection, 'Page.setInterceptFileChooserDialog', { enabled: false }, options);
        state.armed.upload = false;
      }
      state.chooser = null;
      return { ...result, generation: state.generation };
    });
  }
  async function download(command, connection, state) {
    const args = command.args;
    const action = requireAction(args, 'start', ['start', 'pause', 'resume', 'cancel']);
    if (action !== 'start') {
      const id = integer(args.downloadId, 'downloadId');
      if (!state.downloads.has('id:' + id)) fail('DOWNLOAD_NOT_OWNED', 'This download does not belong to the current tab lease.');
      return audited(command, connection, action, async () => {
        await api('downloads', action)(id);
        await refreshDownloads(command, connection, state);
        return fileSnapshot(state, { downloadId: id });
      });
    }
    let url;
    try { url = new URL(string(args.url, 'url')); } catch { fail('INVALID_URL', 'Download requires an absolute HTTP(S) URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      fail('INVALID_URL', 'Download requires HTTP(S) without embedded credentials.');
    if (args.filename !== undefined) {
      string(args.filename, 'filename', 1024);
      if (/^(?:[/\\]|[A-Za-z]:)/.test(args.filename) || args.filename.split(/[\\/]/).some(part => part === '..'))
        fail('INVALID_PATH', 'Download filename must be relative to Chrome’s download directory without parent traversal.');
    }
    if (args.conflictAction && !['uniquify', 'overwrite', 'prompt'].includes(args.conflictAction)) fail('INVALID_ARGUMENT', 'Invalid conflictAction.');
    return audited(command, connection, 'download', async () => {
      const id = await api('downloads', 'download')({ url: url.href,
        ...(args.filename ? { filename: args.filename } : {}), saveAs: args.saveAs ?? false, conflictAction: args.conflictAction ?? 'uniquify' });
      integer(id, 'Chrome download ID');
      const observed = unclaimedDownloads.get(id);
      unclaimedDownloads.delete(id);
      mergeDownload(state, { ...observed, id, url: url.href, state: observed?.state || 'in_progress' }, { correlation: 'explicit-download-id' });
      await refreshDownloads(command, connection, state);
      return fileSnapshot(state, { downloadId: id });
    });
  }
  async function saveResource(command, connection, state) {
    const args = command.args, plan = resourceSavePlan(args), options = sessionOptions(args);
    return audited(command, connection, 'saveResource', async () => {
      let objectId;
      try {
        if (plan.backendNodeId) objectId = (await cdp(command, connection, 'DOM.resolveNode', { backendNodeId:plan.backendNodeId }, options)).object?.objectId;
        const expression = plan.backendNodeId
          ? await cdp(command, connection, 'Runtime.callFunctionOn', { objectId, functionDeclaration:selectedResource.toString(),
            arguments:[{}, { value:plan.transform }, { value:FILE_BYTES }], returnByValue:true, awaitPromise:true }, options)
          : await cdp(command, connection, 'Runtime.evaluate', { expression:`(${selectedResource.toString()})(${JSON.stringify(plan.selector)},${JSON.stringify(plan.transform)},${FILE_BYTES})`, returnByValue:true, awaitPromise:true }, options);
        if (expression.exceptionDetails) fail('RESOURCE_READ_FAILED', 'Resource could not be read or transformed under the page permissions.');
        const result = expression.result?.value;
        if (!result?.original) fail('RESOURCE_READ_FAILED', 'Resource returned no bytes.');
        const save = async (item, filename) => {
          const id = await api('downloads', 'download')({ url:`data:application/octet-stream;base64,${item.data}`, filename, conflictAction:'uniquify', saveAs:false });
          integer(id, 'Chrome download ID');
          mergeDownload(state, { id, state:'in_progress' }, { correlation:'explicit-download-id' });
          const snapshot = () => fileSnapshot(state, { downloadId:id }).downloads[0];
          await waitUntil(command, connection, state, () => ['complete','interrupted'].includes(snapshot().state), 30000);
          await refreshDownloads(command, connection, state);
          const observed = snapshot();
          if (observed.state !== 'complete' || observed.fileSize !== item.size) fail('RESOURCE_SAVE_UNCONFIRMED', 'Download completion or size could not be verified.', { downloadId:id });
          const { data, ...metadata } = item;
          return { ...metadata, hashScope:'source-bytes', download:observed };
        };
        const original = await save(result.original, args.filename);
        const transformed = result.transformed ? await save(result.transformed, args.transformedFilename) : undefined;
        return { original, ...(transformed ? { transformed } : {}) };
      } finally { if (objectId) await cdp(command, connection, 'Runtime.releaseObject', { objectId }, options).catch(()=>{}); }
    });
  }

  async function profileRun(command, connection) {
    const args = command.args || {};
    const mutation = (action, fn) => audited(command, connection, action, fn);
    switch (command.operation) {
      case 'browser.audit': {
        await auditLoaded; await auditQueue;
        if (auditLoadError) fail('AUDIT_STORAGE_UNAVAILABLE', 'Could not load the durable audit trail.');
        const cursor = integer(args.cursor ?? 0, 'cursor');
        const limit = integer(args.limit ?? 100, 'limit', 1, 500);
        const matches = audit.filter(item => item.cursor > cursor && (!args.operation || item.operation === args.operation));
        const entries = matches.slice(0, limit);
        return { entries, cursor: matches.length > limit ? entries.at(-1).cursor : Math.max(cursor, auditSequence),
          hasMore: matches.length > limit, lostEntries: Boolean(audit.length && cursor < audit[0].cursor - 1),
          durable: Boolean(chrome.storage?.local?.set) };
      }
      case 'browser.history': {
        const action = requireAction(args, 'search', ['search', 'getVisits', 'add', 'deleteUrl', 'deleteRange', 'deleteAll']);
        if (action === 'search') return api('history', 'search')({ text: args.text ?? '',
          maxResults: integer(args.maxResults ?? 100, 'maxResults', 1, 100), ...pick(args, ['startTime', 'endTime']) });
        if (['getVisits', 'add', 'deleteUrl'].includes(action)) {
          const url = string(args.url, 'url');
          return action === 'getVisits' ? api('history', 'getVisits')({ url }) : mutation(action, () => api('history', action === 'add' ? 'addUrl' : 'deleteUrl')({ url }));
        }
        if (action === 'deleteRange') {
          if (!Number.isFinite(args.startTime) || !Number.isFinite(args.endTime) || args.startTime < 0 || args.endTime < args.startTime)
            fail('INVALID_ARGUMENT', 'deleteRange requires a valid startTime/endTime interval.');
          return mutation(action, () => api('history', 'deleteRange')(pick(args, ['startTime', 'endTime'])));
        }
        return mutation(action, () => api('history', 'deleteAll')());
      }
      case 'browser.bookmarks': {
        const action = requireAction(args, 'getTree', ['getTree', 'search', 'get', 'getChildren', 'create', 'update', 'move', 'remove', 'removeTree']);
        const limit = integer(args.limit ?? 500, 'limit', 1, 2000);
        if (['getTree', 'search', 'get', 'getChildren'].includes(action)) {
          const raw = await api('bookmarks', action)(...(
            action === 'getTree' ? [] : action === 'search' ? [string(args.query, 'query', 4096, true)] : [string(args.id, 'id', 256)]));
          let count = 0, truncated = false;
          const visit = (nodes, depth = 0) => {
            const result = [];
            for (const node of nodes || []) {
              if (count >= limit || depth > 64) { truncated = true; break; }
              count++;
              const item = { ...node }; delete item.children;
              if (node.children) item.children = visit(node.children, depth + 1);
              result.push(item);
            }
            return result;
          };
          return { nodes: visit(raw), truncated };
        }
        if (action === 'create') {
          const details = pick(args, ['parentId', 'index', 'title', 'url']);
          if (details.title === undefined) details.title = '';
          return mutation(action, () => api('bookmarks', 'create')(details));
        }
        const id = string(args.id, 'id', 256);
        if (action === 'update') {
          const changes = pick(args, ['title', 'url']);
          if (!Object.keys(changes).length) fail('INVALID_ARGUMENT', 'update requires title or url.');
          return mutation(action, () => api('bookmarks', 'update')(id, changes));
        }
        if (action === 'move') {
          const destination = pick(args, ['parentId', 'index']);
          if (!Object.keys(destination).length) fail('INVALID_ARGUMENT', 'move requires parentId or index.');
          return mutation(action, () => api('bookmarks', 'move')(id, destination));
        }
        return mutation(action, () => api('bookmarks', action)(id));
      }
      case 'browser.windows': {
        const action = requireAction(args, 'list', ['list', 'get', 'create', 'update', 'remove']);
        if (action === 'list') return api('windows', 'getAll')({ populate: args.populate ?? false });
        if (action === 'get') return api('windows', 'get')(integer(args.windowId, 'windowId'), { populate: args.populate ?? false });
        if (action === 'create') return mutation(action, () => api('windows', 'create')(pick(args, ['url', 'left', 'top', 'width', 'height', 'focused', 'incognito', 'type', 'state'])));
        const id = integer(args.windowId, 'windowId');
        if (action === 'remove') return mutation(action, () => api('windows', 'remove')(id));
        const changes = pick(args, ['left', 'top', 'width', 'height', 'focused', 'state']);
        if (!Object.keys(changes).length) fail('INVALID_ARGUMENT', 'update requires at least one window property.');
        return mutation(action, () => api('windows', 'update')(id, changes));
      }
      case 'browser.groups': {
        const action = requireAction(args, 'list', ['list', 'get', 'update', 'group', 'ungroup', 'move']);
        if (action === 'list') return api('tabGroups', 'query')(pick(args, ['windowId', 'title', 'color', 'collapsed']));
        if (action === 'get') return api('tabGroups', 'get')(integer(args.groupId, 'groupId'));
        if (['group', 'ungroup'].includes(action)) {
          if (!Array.isArray(args.tabIds) || !args.tabIds.length || args.tabIds.length > 100) fail('INVALID_ARGUMENT', 'Supply 1–100 exact tab IDs.');
          for (const id of args.tabIds) integer(id, 'tabId');
          if (action === 'ungroup') return mutation(action, () => api('tabs', 'ungroup')(args.tabIds));
          const options = { tabIds: args.tabIds };
          if (args.groupId !== undefined) options.groupId = integer(args.groupId, 'groupId');
          else if (args.windowId !== undefined) options.createProperties = { windowId: integer(args.windowId, 'windowId') };
          return mutation(action, () => api('tabs', 'group')(options));
        }
        const id = integer(args.groupId, 'groupId');
        if (action === 'move') {
          const options = { index: integer(args.index, 'index', -1), ...pick(args, ['windowId']) };
          return mutation(action, () => api('tabGroups', 'move')(id, options));
        }
        const changes = pick(args, ['title', 'color', 'collapsed']);
        if (!Object.keys(changes).length) fail('INVALID_ARGUMENT', 'update requires title, color or collapsed.');
        return mutation(action, () => api('tabGroups', 'update')(id, changes));
      }
      case 'browser.sessions': {
        const action = requireAction(args, 'list', ['list', 'devices', 'topSites', 'restore']);
        if (action === 'topSites') return api('topSites', 'get')();
        if (action === 'restore') {
          const sessionId = string(args.sessionId, 'sessionId', 1024);
          return mutation(action, () => api('sessions', 'restore')(sessionId));
        }
        return api('sessions', action === 'list' ? 'getRecentlyClosed' : 'getDevices')({ maxResults: integer(args.maxResults ?? 10, 'maxResults', 1, 25) });
      }
      case 'browser.notifications': {
        const action = requireAction(args, 'list', ['list', 'create', 'update', 'clear']);
        if (action === 'list') return api('notifications', 'getAll')();
        if (action === 'clear') return mutation(action, () => api('notifications', 'clear')(string(args.notificationId, 'notificationId', 256)));
        const options = pick(args, ['title', 'message', 'contextMessage', 'iconUrl', 'type', 'progress', 'requireInteraction', 'silent']);
        if (action === 'create') {
          string(args.title, 'title', 200); string(args.message, 'message', 4000, true);
          options.type ??= 'basic';
          options.iconUrl ??= chrome.runtime?.getURL?.('images/icon128.png') || 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
          if (options.type === 'progress') integer(options.progress ?? 0, 'progress', 0, 100);
          if (options.type === 'progress') options.progress ??= 0;
          return mutation(action, () => api('notifications', 'create')(args.notificationId || ('bezbrowser-' + command.id), options));
        }
        if (!Object.keys(options).length) fail('INVALID_ARGUMENT', 'update requires notification properties.');
        return mutation(action, () => api('notifications', 'update')(string(args.notificationId, 'notificationId', 256), options));
      }
      default: fail('UNKNOWN_OPERATION', 'Unknown browser feature: ' + command.operation);
    }
  }

  async function run(command, connection) {
    const args = command.args || {};
    if (PROFILE_FEATURE_OPERATIONS.has(command.operation)) {
      guardState(command, connection, false);
      const result = await profileRun(command, connection);
      guardState(command, connection, false);
      return result ?? { ok: true };
    }
    if (!TAB_FEATURE_OPERATIONS.has(command.operation)) fail('UNKNOWN_OPERATION', 'Unknown browser feature: ' + command.operation);
    const state = stateFor(command, connection);
    await settle(state.tabId);
    guardState(command, connection);
    let result;
    switch (command.operation) {
      case 'events.read':
      case 'logs.read': {
        const logs = command.operation === 'logs.read';
        const domains = logs ? (args.kind === 'network' ? ['Network'] : args.kind === 'console' ? ['Runtime', 'Log'] : ['Runtime', 'Log', 'Network'])
          : (args.domains ?? ['Page', 'Runtime', 'Log', 'Network']);
        await enable(command, connection, state, domains, sessionOptions(args));
        await waitUntil(command, connection, state, () => eventSelection(state, args, logs).events.length > 0, args.waitMs ?? 0);
        result = eventSelection(state, args, logs);
        break;
      }
      case 'dialogs.get':
        await enable(command, connection, state, ['Page'], sessionOptions(args));
        await waitUntil(command, connection, state, () => Boolean(state.dialog), args.waitMs ?? 0);
        result = { dialog: state.dialog, generation: state.generation };
        break;
      case 'dialogs.handle': {
        if (typeof args.accept !== 'boolean') fail('INVALID_ARGUMENT', 'accept must be boolean.');
        const dialog = state.dialog;
        if (!dialog) fail('DIALOG_NOT_FOUND', 'No observed JavaScript dialog is open. Enable page observation before opening one.');
        if (args.dialogId !== undefined && args.dialogId !== dialog.dialogId) fail('STALE_DIALOG', 'A different JavaScript dialog is now open.');
        if (args.promptText !== undefined) string(args.promptText, 'promptText', 16384, true);
        result = await audited(command, connection, 'handle', async () => {
          await cdp(command, connection, 'Page.handleJavaScriptDialog', {
            accept: args.accept, ...(args.promptText !== undefined ? { promptText: args.promptText } : {}),
          }, sessionOptions({ frameSessionId: args.frameSessionId || dialog.frameSessionId }));
          if (state.dialog === dialog) state.dialog = null;
          return { handled: true, accepted: args.accept, dialogId: dialog.dialogId };
        });
        break;
      }
      case 'clipboard.read':
        if ((args.source ?? 'virtual') === 'page') {
          const items = await evaluateValue(command, connection, script(copyPage, args.selector || null), args);
          const normalized = clipboardItems({ items });
          clipboards.set(state.clipboardKey, { ...normalized, updatedAt: now() });
        } else if (args.source !== undefined && args.source !== 'virtual') fail('INVALID_ARGUMENT', 'source must be virtual or page.');
        result = { ...(clipboards.get(state.clipboardKey) || { items: [], bytes: 0 }), scope: 'agent-session', systemClipboard: false };
        break;
      case 'clipboard.write': {
        const normalized = clipboardItems(args);
        clipboards.set(state.clipboardKey, { ...normalized, updatedAt: now() });
        result = { written: true, bytes: normalized.bytes, mimeTypes: normalized.items.map(item => item.mimeType), systemClipboard: false };
        break;
      }
      case 'clipboard.paste': {
        const clipboard = clipboards.get(state.clipboardKey);
        if (!clipboard) fail('CLIPBOARD_EMPTY', 'This session has no virtual clipboard content.');
        const response = await evaluateValue(command, connection, script(pastePage, args.selector || null, clipboard.items), args);
        const text = clipboard.items.find(item => item.mimeType === 'text/plain' && item.encoding === 'utf8')?.data;
        if (!response?.handled && text !== undefined && (!response?.editable || !response?.focused))
          fail('NOT_EDITABLE', 'Paste target did not handle the event and is not the focused editable element.');
        if (!response?.handled && text !== undefined) await cdp(command, connection, 'Input.insertText', { text }, sessionOptions(args));
        result = { pasted: Boolean(response?.handled || text !== undefined), handledByPage: Boolean(response?.handled),
          insertedTextFallback: !response?.handled && text !== undefined, mimeTypes: clipboard.items.map(item => item.mimeType), systemClipboard: false };
        break;
      }
      case 'files.arm': {
        const kind = args.kind ?? 'both';
        if (!['upload', 'download', 'both'].includes(kind)) fail('INVALID_ARGUMENT', 'Invalid file observation kind.');
        if (args.enabled !== undefined && typeof args.enabled !== 'boolean') fail('INVALID_ARGUMENT', 'enabled must be boolean.');
        await enable(command, connection, state, ['Page'], sessionOptions(args));
        const upload = kind !== 'download';
        const active = args.enabled !== false;
        if (upload || state.armed?.upload) await cdp(command, connection, 'Page.setInterceptFileChooserDialog',
          { enabled: active && upload }, sessionOptions(args));
        state.generation = state.epoch + ':' + (++nextGeneration);
        state.chooser = null;
        state.armed = active ? { upload, download: kind !== 'upload', frameSessionId: args.frameSessionId, time: now() } : null;
        if (active && kind !== 'upload') state.pageUrl = await evaluateValue(command, connection, 'location.href', args);
        result = { armed: active, kind, epoch: state.epoch, generation: state.generation,
          cursor: state.events.at(-1)?.event.cursor ?? 0, next: active ? 'Perform the page action, then inspect browser_files_status or upload.' : undefined };
        break;
      }
      case 'files.status': {
        await refreshDownloads(command, connection, state);
        const kind = args.kind ?? 'any';
        if (!['upload', 'download', 'any'].includes(kind)) fail('INVALID_ARGUMENT', 'Invalid file status kind.');
        const ready = () => {
          const snapshot = fileSnapshot(state, args);
          const upload = Boolean(snapshot.chooser);
          const download = snapshot.downloads.some(item => ['complete', 'interrupted'].includes(item.state));
          return kind === 'upload' ? upload : kind === 'download' ? download : upload || download;
        };
        await waitUntil(command, connection, state, ready, args.waitMs ?? 0);
        await refreshDownloads(command, connection, state);
        result = { ...fileSnapshot(state, args), pending: !ready() };
        break;
      }
      case 'files.upload': result = await upload(command, connection, state); break;
      case 'files.download': result = await download(command, connection, state); break;
      case 'files.saveResource': result = await saveResource(command, connection, state); break;
    }
    guardState(command, connection);
    return result;
  }

  function dispose() {
    disposed = true;
    chrome.downloads?.onCreated?.removeListener(onDownloadCreated);
    chrome.downloads?.onChanged?.removeListener(onDownloadChanged);
    for (const tabId of [...tabs.keys()]) forgetTab(tabId);
    clipboards.clear(); unclaimedDownloads.clear();
  }
  return { run, prepare, settle, onEvent, forgetTab, dispose };
}

