import { ExecutorError } from './common.js';
import { PAUSED_KEY } from './site-policy.js';
import { createChatStore } from './user-interface.js';

export const CONTROL_TAB_OPERATIONS = new Set([
  'navigation.go', 'session.mark', 'session.takeover', 'session.resume', 'auth.manage',
]);
const MARKS_KEY = 'bezbrowser.marks.v1';
const AUTH_PREFIX = 'bezbrowser.auth';
const fail = (code, message) => { throw new ExecutorError(code, message, { dispatched: false }); };

/** Executed only in the isolated execution context of the approved document. */
export function fillCredentialForm(input) {
  const available = element => element instanceof HTMLInputElement && element.ownerDocument === document &&
    element.isConnected && element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== 'hidden' && !element.disabled && !element.readOnly;
  const password = input.passwordSelector ? document.querySelector(input.passwordSelector) :
    [...document.querySelectorAll('input[type="password"]')].find(available);
  if (location.origin !== input.origin || !available(password) || password.type !== 'password') {
    throw new Error('Password field unavailable in the approved document.');
  }
  const username = input.usernameSelector ? document.querySelector(input.usernameSelector) :
    [...(password.form ?? document).querySelectorAll('input')].filter(element =>
      available(element) && ['text', 'email', 'tel'].includes(element.type))
      .findLast(element => element.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING);
  if (input.usernameSelector && (!available(username) || !['text', 'email', 'tel'].includes(username.type))) {
    throw new Error('Username field unavailable in the approved document.');
  }
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const fill = (element, value) => {
    setValue.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const usernameFilled = Boolean(username && input.username);
  if (usernameFilled) fill(username, input.username);
  // An input listener may remove or replace the password field. Never follow it
  // into another document or fall back to whichever control happens to have focus.
  if (location.origin !== input.origin || !available(password) || password.type !== 'password') {
    throw new Error('Password field changed during credential application.');
  }
  fill(password, input.password);
  let submitted = false;
  if (input.submit) {
    const form = password.form;
    if (!form || !form.isConnected || form.ownerDocument !== document) throw new Error('Login form unavailable.');
    HTMLFormElement.prototype.requestSubmit.call(form);
    submitted = true;
  }
  return { usernameFilled, passwordFilled: true, submitted };
}

export function createSessionControl(host) {
  const { chrome, cdp, guard, now = Date.now, emit = () => {} } = host;
  const chatStore = createChatStore(chrome, { now });
  const credentials = new Map();
  const runtimeContexts = new Map();
  let disposed = false;

  function eraseSecret(request) {
    if (request.secret) { request.secret.username = ''; request.secret.password = ''; }
    request.secret = undefined;
  }
  function forget(request) {
    eraseSecret(request); clearTimeout(request.expiryTimer); credentials.delete(request.id);
  }
  function scheduleExpiry(request) {
    const expire = () => {
      if (request.expiresAt <= now()) forget(request);
      else { request.expiryTimer = setTimeout(expire, request.expiresAt - now()); request.expiryTimer?.unref?.(); }
    };
    request.expiryTimer = setTimeout(expire, request.expiresAt - now()); request.expiryTimer?.unref?.();
  }
  const sameDocument = (a, b) => a.origin === b.origin && a.frameId === b.frameId && a.loaderId === b.loaderId;
  const publicRequest = request => ({ credentialId: request.id, tabId: request.tabId, origin: request.origin,
    label: request.label, status: request.status, expiresAt: request.expiresAt });
  function liveLease(request) {
    const connection = request.connection;
    const lease = connection.leases?.get(request.tabId);
    return !disposed && !connection.disconnected && connection.isActive?.() !== false &&
      connection.epoch === request.epoch && lease?.leaseId === request.leaseId &&
      lease?.fence === request.fence && lease.expiresAt > now();
  }
  function prune() {
    for (const request of credentials.values()) if (request.expiresAt <= now() || !liveLease(request)) forget(request);
  }
  const current = async (command, connection) => {
    const result = await cdp(command, connection, 'Page.getFrameTree');
    const frame = result.frameTree?.frame;
    if (!frame?.id || !frame.loaderId) fail('DOCUMENT_UNAVAILABLE', 'Cannot bind credentials to a loaded document.');
    let url;
    try { url = new URL(frame.url); } catch { fail('AUTH_ORIGIN', 'This page has no usable origin.'); }
    if (url.username || url.password || url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
      fail('AUTH_ORIGIN', 'Credential entry requires HTTPS or a loopback test page.');
    }
    return { frameId: frame.id, loaderId: frame.loaderId, origin: url.origin, url: url.href };
  };
  async function checkDocument(command, connection, request) {
    let document;
    try { document = await current(command, connection); }
    catch (error) { forget(request); throw error; }
    if (!sameDocument(document, request)) {
      forget(request);
      fail('AUTH_DOCUMENT_CHANGED', 'The page changed after credential entry. Request a new credential.');
    }
    return document;
  }
  function requestFor(command, connection) {
    prune();
    const request = credentials.get(command.args.credentialId);
    if (!request || request.connection !== connection || request.epoch !== connection.epoch ||
      request.leaseId !== command.lease?.leaseId || request.fence !== command.lease?.fence ||
      request.tabId !== command.args.tabId) {
      fail('AUTH_REQUEST_EXPIRED', 'Credential request is expired or belongs to a different document/lease.');
    }
    return request;
  }
  const trusted = (sender, credentialId) => {
    if (sender?.id !== chrome.runtime.id || typeof sender.url !== 'string' ||
      sender.frameId !== undefined && sender.frameId !== 0) return false;
    try {
      const actual = new URL(sender.url), expected = new URL(chrome.runtime.getURL('auth.html'));
      return actual.protocol === expected.protocol && actual.host === expected.host &&
        actual.pathname === expected.pathname && !actual.search &&
        decodeURIComponent(actual.hash.slice(1)) === credentialId;
    } catch { return false; }
  };
  async function checkPopupRequest(request) {
    if (!liveLease(request) || request.expiresAt <= now() || credentials.get(request.id) !== request) {
      forget(request); fail('AUTH_REQUEST_EXPIRED', 'This credential request expired. Ask the agent to create another.');
    }
    // getFrame does not attach a debugger or reuse a completed command runner.
    // documentId is captured between two matching CDP document snapshots.
    if (request.documentId && chrome.webNavigation?.getFrame) {
      const frame = await chrome.webNavigation.getFrame({ tabId: request.tabId, frameId: 0 });
      let origin; try { origin = new URL(frame?.url).origin; } catch {}
      if (frame?.documentId !== request.documentId || origin !== request.origin) {
        forget(request); fail('AUTH_DOCUMENT_CHANGED', 'The page changed. Ask the agent to create a new credential request.');
      }
    }
    if (!liveLease(request) || request.expiresAt <= now() || credentials.get(request.id) !== request) {
      forget(request); fail('AUTH_REQUEST_EXPIRED', 'This credential request expired. Ask the agent to create another.');
    }
  }
  const listener = (message, sender, respond) => {
    if (message?.type !== AUTH_PREFIX) return;
    if (!trusted(sender, message.credentialId)) {
      respond({ ok: false, error: { code: 'UNTRUSTED_SENDER', message: 'Credential entry is available only in its extension popup.' } });
      return false;
    }
    (async () => {
      prune();
      const request = credentials.get(message.credentialId);
      if (!request) fail('AUTH_REQUEST_EXPIRED', 'This credential request expired. Ask the agent to create another.');
      await checkPopupRequest(request);
      if (message.action === 'info') return publicRequest(request);
      if (message.action === 'cancel') {
        eraseSecret(request);
        if (!['applied', 'failed'].includes(request.status)) request.status = 'cancelled';
        return publicRequest(request);
      }
      if (message.action !== 'submit' || request.status !== 'waiting') fail('INVALID_AUTH_ACTION', 'This request is not accepting credentials.');
      const username = message.username ?? '', password = message.password ?? '';
      if (typeof username !== 'string' || typeof password !== 'string' || username.length > 4096 ||
        !password || password.length > 16384) fail('INVALID_CREDENTIAL', 'Enter a password and a valid username.');
      request.secret = { username, password }; request.status = 'ready';
      emit('auth.status', { credentialId: request.id, tabId: request.tabId, status: request.status });
      return publicRequest(request);
    })().then(result => respond({ ok: true, result }), error => respond({ ok: false,
      error: { code: error.code ?? 'AUTH_ERROR', message: error.code ? error.message : 'Credential request is unavailable.' } }));
    return true;
  };
  chrome.runtime?.onMessage?.addListener(listener);
  // Invalidating eagerly also clears an entered secret while the agent is idle.
  const onNavigation = (source, method, params) => {
    // OOP iframe sessions have their own root frames and numeric context IDs.
    if (source.sessionId) return;
    if (method === 'Runtime.executionContextCreated') {
      const context = params?.context;
      if (context?.name?.startsWith('bezbrowser-credential-entry:')) {
        const contexts = runtimeContexts.get(source.tabId) ?? new Map();
        contexts.set(context.id, context); runtimeContexts.set(source.tabId, contexts);
      }
      return;
    }
    if (method === 'Runtime.executionContextDestroyed') {
      runtimeContexts.get(source.tabId)?.delete(params?.executionContextId); return;
    }
    if (method === 'Runtime.executionContextsCleared') { runtimeContexts.delete(source.tabId); return; }
    if (method !== 'Page.frameNavigated' || params?.frame?.parentId) return;
    for (const request of credentials.values()) if (request.tabId === source.tabId) {
      const frame = params?.frame;
      let origin; try { origin = new URL(frame?.url).origin; } catch {}
      if (frame?.id !== request.frameId || frame?.loaderId !== request.loaderId || origin !== request.origin) forget(request);
    }
  };
  chrome.debugger?.onEvent?.addListener(onNavigation);

  async function mark(command, connection, status) {
    await chatStore.atomic(async () => {
      guard(command, connection, true);
      const data = await chrome.storage.local.get(MARKS_KEY);
      guard(command, connection, true);
      const marks = { ...(data[MARKS_KEY] ?? {}), [command.args.tabId]: {
        status, at: now(), sessionId: command.sessionGroup?.id,
      } };
      await chrome.storage.local.set({ [MARKS_KEY]: marks });
    });
    guard(command, connection, true);
    await chrome.action?.setBadgeText?.({ tabId: command.args.tabId, text: {
      deliverable: '✓', handoff: 'Ⅱ', temporary: '', user: '',
    }[status] });
    await chrome.action?.setBadgeBackgroundColor?.({ tabId: command.args.tabId,
      color: status === 'deliverable' ? '#059669' : '#d97706' });
    return { tabId: command.args.tabId, status };
  }
  async function auth(command, connection) {
    const args = command.args;
    if (!['request', 'status', 'cancel', 'apply'].includes(args.action)) fail('INVALID_AUTH_ACTION', 'Unknown credential action.');
    if (args.action === 'request') {
      prune();
      if (credentials.size >= 100) fail('AUTH_REQUEST_LIMIT', 'Too many active credential requests. Cancel an earlier request.');
      const document = await current(command, connection);
      const tab = await chrome.tabs.get(args.tabId);
      if (tab.incognito) fail('AUTH_ORIGIN', 'Credential entry is unavailable in private tabs.');
      let documentId;
      if (chrome.webNavigation?.getFrame) {
        const frame = await chrome.webNavigation.getFrame({ tabId: args.tabId, frameId: 0 });
        let origin; try { origin = new URL(frame?.url).origin; } catch {}
        if (!frame?.documentId || origin !== document.origin || !sameDocument(document, await current(command, connection))) {
          fail('AUTH_DOCUMENT_CHANGED', 'The page changed while creating the credential request.');
        }
        documentId = frame.documentId;
      }
      guard(command, connection, true);
      const id = crypto.randomUUID();
      const request = { id, ...document, documentId, connection, tabId: args.tabId, epoch: connection.epoch,
        leaseId: command.lease.leaseId, fence: command.lease.fence, label: args.label ?? 'Вход на сайт',
        status: 'waiting', expiresAt: now() + 300000, usernameSelector: args.usernameSelector,
        passwordSelector: args.passwordSelector };
      credentials.set(id, request);
      scheduleExpiry(request);
      const url = chrome.runtime.getURL('auth.html') + '#' + encodeURIComponent(id);
      try {
        if (chrome.windows?.create) await chrome.windows.create({ url, type: 'popup', width: 460, height: 540, focused: true });
        else await chrome.tabs.create({ url, active: true });
        guard(command, connection, true);
        if (credentials.get(id) !== request) fail('AUTH_REQUEST_EXPIRED', 'The credential request expired while opening its popup.');
      } catch (error) { forget(request); throw error; }
      return { ...publicRequest(request), inputUrl: url };
    }
    const request = requestFor(command, connection);
    await checkDocument(command, connection, request);
    if (args.action === 'status') return publicRequest(request);
    if (args.action === 'cancel') {
      eraseSecret(request);
      if (!['applied', 'failed'].includes(request.status)) request.status = 'cancelled';
      return publicRequest(request);
    }
    if (request.status !== 'ready' || !request.secret) fail('AUTH_NOT_READY', 'Credentials have not been entered by the user.');
    const paused = (await chrome.storage.local.get(PAUSED_KEY))[PAUSED_KEY]?.[args.tabId];
    guard(command, connection, true);
    if (paused?.paused) fail('USER_PAUSED', 'The user must resume the tab in the sidepanel before credential application.');
    const secret = request.secret; request.secret = undefined; request.status = 'applying';
    let dispatched = false, credentialInput;
    const assertApplying = () => {
      guard(command, connection, true);
      if (!liveLease(request) || request.expiresAt <= now() || credentials.get(request.id) !== request || request.status !== 'applying') {
        fail('AUTH_REQUEST_EXPIRED', 'Credential application was cancelled or its authority expired.');
      }
    };
    try {
      await cdp(command, connection, 'Runtime.enable');
      const world = await cdp(command, connection, 'Page.createIsolatedWorld', {
        frameId: request.frameId, worldName: `bezbrowser-credential-entry:${request.id}`,
      });
      const context = runtimeContexts.get(request.tabId)?.get(world.executionContextId);
      if (!context?.uniqueId || context.auxData?.frameId !== request.frameId) {
        fail('DOCUMENT_UNAVAILABLE', 'Cannot create a document-bound credential context.');
      }
      await checkDocument(command, connection, request);
      assertApplying();
      credentialInput = { origin: request.origin, username: secret.username, password: secret.password,
        usernameSelector: request.usernameSelector, passwordSelector: request.passwordSelector, submit: Boolean(args.submit) };
      dispatched = true;
      // Unlike Input.insertText, this operation cannot follow focus into a newly
      // navigated document. Chrome rejects a destroyed execution context.
      const result = await cdp(command, connection, 'Runtime.callFunctionOn', {
        uniqueContextId: context.uniqueId, functionDeclaration: fillCredentialForm.toString(),
        arguments: [{ value: credentialInput }],
        returnByValue: true, awaitPromise: false, userGesture: true,
      });
      if (result.exceptionDetails || result.result?.value?.passwordFilled !== true) {
        throw new Error('The approved form could not be filled.');
      }
      request.status = 'applied';
      return { ...publicRequest(request), usernameFilled: Boolean(result.result.value.usernameFilled),
        passwordFilled: true, submitted: Boolean(result.result.value.submitted) };
    } catch (error) {
      if (request.status !== 'cancelled') request.status = 'failed';
      if (!dispatched && error instanceof ExecutorError) throw error;
      throw new ExecutorError('AUTH_APPLY_FAILED',
        'Credential application failed; inspect the page before requesting another credential.',
        { outcomeUnknown: dispatched, dispatched });
    } finally {
      secret.password = ''; secret.username = '';
      if (credentialInput) { credentialInput.password = ''; credentialInput.username = ''; }
    }
  }
  return {
    async run(command, connection) {
      guard(command, connection, true);
      const args = command.args;
      if (command.operation === 'auth.manage') return auth(command, connection);
      if (command.operation === 'navigation.go') {
        if (args.action === 'reload') { await cdp(command, connection, 'Page.reload', { ignoreCache: Boolean(args.ignoreCache) }); return { navigated: true }; }
        if (!['back', 'forward'].includes(args.action)) fail('INVALID_ACTION', 'Expected back, forward or reload.');
        const history = await cdp(command, connection, 'Page.getNavigationHistory');
        const entry = history.entries?.[history.currentIndex + (args.action === 'back' ? -1 : 1)];
        if (!entry) return { navigated: false, reason: 'end_of_history' };
        await host.checkFrame?.(command,connection,{id:`history:${entry.id}`,url:entry.url});
        await cdp(command, connection, 'Page.navigateToHistoryEntry', { entryId: entry.id });
        return { navigated: true, url: entry.url };
      }
      if (command.operation === 'session.mark') {
        if (!['deliverable', 'handoff', 'temporary', 'user'].includes(args.status)) fail('INVALID_MARK', 'Unknown tab mark.');
        return mark(command, connection, args.status);
      }
      if (command.operation === 'session.takeover') {
        const tab = await chrome.tabs.get(args.tabId);
        guard(command, connection, true);
        await chatStore.setPaused(tab, true, 'handoff', () => guard(command, connection, true));
        await mark(command, connection, 'handoff');
        guard(command, connection, true);
        await chrome.tabs.update(args.tabId, { active: true });
        if (tab.windowId !== undefined) await chrome.windows?.update?.(tab.windowId, { focused: true });
        return { tabId: args.tabId, status: 'handoff', userAction: 'Resume this tab in the BezBrowser sidepanel when finished.' };
      }
      if (command.operation === 'session.resume') {
        const saved = await chrome.storage.local.get(PAUSED_KEY);
        if (saved[PAUSED_KEY]?.[args.tabId]?.paused) fail('USER_PAUSED', 'The user must resume the tab in the sidepanel first.');
        return mark(command, connection, 'user');
      }
      fail('UNKNOWN_OPERATION', command.operation);
    },
    forgetTab(tabId) {
      for (const request of credentials.values()) if (request.tabId === tabId) forget(request);
      runtimeContexts.delete(tabId);
    },
    dispose() {
      disposed = true;
      for (const request of credentials.values()) forget(request);
      runtimeContexts.clear();
      chrome.runtime?.onMessage?.removeListener(listener);
      chrome.debugger?.onEvent?.removeListener(onNavigation);
    },
  };
}
