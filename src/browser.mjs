import { createHash, randomUUID } from 'node:crypto';
import { BrowserBridge } from './bridge.mjs';
import { LeaseStore, BrowserError, fail } from './leases.mjs';
import { createExtensionManager } from './extension-manager.mjs';
import { searchExtensionSources } from './extension-sources.mjs';

const browserProperty = { browserId: { type: 'string', description: 'Exact browser/profile ID from browser_status. Optional only when exactly one browser is connected.' } };
const sessionIdProperty = { type: 'string', minLength: 1, maxLength: 256,
  description: 'Session for tab leases. Reuse the sessionId returned by the first claim or create through a shared gateway. On list, supply it to see only this session’s live tabs.' };
const leaseProperties = { ...browserProperty,
  tabId: { type: 'integer', minimum: 0, description: 'Exact tab ID returned by browser_tabs.' },
  leaseId: { type: 'string', description: 'Opaque lease returned by browser_tab_claim or browser_tabs create.' },
  requestId: { type: 'string', description: 'Optional stable idempotency key. Reusing it does not replay an uncertain command.' },
  timeoutMs: { type: 'integer', minimum: 1, description: 'Execution deadline in milliseconds.' },
};
const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const tabSchema = (properties = {}, required = []) => schema({ ...leaseProperties, ...properties }, ['tabId', 'leaseId', ...required]);
const tool = (name, description, inputSchema, readOnly = false) => ({ name, description, inputSchema,
  annotations: { readOnlyHint: readOnly, openWorldHint: true, idempotentHint: readOnly } });

const definitions = [
  tool('browser_status', 'List connected bezbrowser extensions and current leases. Does not connect through Chrome autoConnect.', schema(), true),
  tool('browser_tabs', 'List, create, update or close tabs. Creating a tab returns its lease. Other tab mutations require a lease.', schema({
    ...leaseProperties, action: { type: 'string', enum: ['list', 'create', 'update', 'close'], default: 'list' },
    url: { type: 'string' }, active: { type: 'boolean', default: false }, windowId: { type: 'integer' },
    sessionId: sessionIdProperty,
    owner: { type: 'string', description: 'Optional human-readable agent/run label for the tab group and lease.' },
    update: { type: 'object', additionalProperties: true }, ttlMs: { type: 'integer', minimum: 1000 },
  })),
  tool('browser_tab_claim', 'Acquire or renew an exclusive lease on one existing tab. force:true explicitly transfers it, fencing older commands.', schema({
    ...browserProperty, tabId: { type: 'integer', minimum: 0 }, leaseId: { type: 'string' },
    sessionId: sessionIdProperty, owner: { type: 'string' }, ttlMs: { type: 'integer', minimum: 1000, default: 300000 }, force: { type: 'boolean', default: false },
  }, ['tabId'])),
  tool('browser_tab_release', 'Release the exact current tab lease. Does not implicitly close any tab.', tabSchema()),
  tool('browser_snapshot', 'Read the owned tab accessibility tree and document context.', tabSchema(), true),
  tool('browser_highlight', 'Temporarily highlight a CSS selector in the owned tab main document without scrolling or clicking.', tabSchema({
    selector: { type: 'string', minLength: 1 }, durationMs: { type: 'integer', minimum: 100, maximum: 10000, default: 3000 },
  }, ['selector'])),
  tool('browser_scroll', 'Scroll a CSS selector in the owned tab main document into view without clicking or focusing it.', tabSchema({
    selector: { type: 'string', minLength: 1 },
  }, ['selector'])),
  tool('browser_selection', 'Read the selected text in the owned tab main document, including focused text inputs and textareas (excluding passwords).', tabSchema(), true),
  tool('browser_screenshot', 'Capture the owned tab through CDP, including background tabs.', tabSchema({
    format: { type: 'string', enum: ['png', 'jpeg', 'webp'], default: 'png' }, quality: { type: 'integer', minimum: 0, maximum: 100 }, fullPage: { type: 'boolean' },
  }), true),
  tool('browser_navigate', 'Navigate the owned tab to an explicitly supplied URL.', tabSchema({ url: { type: 'string' } }, ['url'])),
  tool('browser_evaluate', 'Evaluate JavaScript in the owned page through Runtime.evaluate. No product-level action denylist.', tabSchema({
    expression: { type: 'string' }, awaitPromise: { type: 'boolean', default: true },
  }, ['expression'])),
  tool('browser_click', 'Click a CSS selector or viewport coordinates in the owned tab.', tabSchema({
    selector: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string', enum: ['left','right','middle'], default: 'left' },
  })),
  tool('browser_type', 'Insert text into the owned page, optionally focusing and clearing a CSS selector. Does not use the shared clipboard.', tabSchema({
    text: { type: 'string' }, selector: { type: 'string' }, clear: { type: 'boolean', default: false },
  }, ['text'])),
  tool('browser_key', 'Dispatch a keyboard key to the owned tab.', tabSchema({
    key: { type: 'string' }, code: { type: 'string' }, modifiers: { type: 'integer', minimum: 0 },
  }, ['key'])),
  tool('browser_cdp', 'Send a CDP method supported by Chrome debugger to the owned tab or its flat child session. Chrome determines supported domains.', tabSchema({
    method: { type: 'string' }, params: { type: 'object', additionalProperties: true }, sessionId: { type: 'string' },
  }, ['method'])),
  tool('browser_extensions', 'Manage extensions in one exact profile. list/get/enable/disable use the extension directly. Local file updates reload the installed unpacked extension on supported macOS Chrome profiles. Install, restart-mode updates, reload and unattended uninstall use the native browser lifecycle. Without that executor uninstall returns the native Chrome confirmation requirement. status reads the original native requestId. Chrome platform errors are returned without a product action denylist.', schema({
    ...browserProperty, profileId: { type: 'string', description: 'Exact native profile ID from browser_profiles, including offline profiles.' },
    action: { type: 'string', enum: ['list','get','enable','disable','uninstall','install','update','reload','connect','bootstrap','status','fleet_update'] },
    extensionId: { type: 'string' },
    profileIds: { type: 'array', items: { type: 'string' }, description: 'Optional exact subset for fleet_update. Omit to update every configured native profile.' },
    updateMode: { type: 'string', enum: ['files', 'restart'], description: 'For update/fleet_update, a local file or directory defaults to files and reloads only the target extension. Use restart to select the full browser lifecycle.' },
    autoConnect: { type: 'boolean', default: true, description: 'For fleet_update, open profiles whose update finished without a live browser connection and re-check the extension.' },
    verificationTimeoutMs: { type: 'integer', minimum: 1, description: 'How long live extension verification may wait. fleet_update defaults to a short update check before auto-connect.' },
    source: { oneOf: [{ type: 'string', minLength: 1 }, schema({ query: { type: 'string', minLength: 1 } }, ['query'])],
      description: 'Unpacked directory or CRX/ZIP file on the browser host, HTTPS package URL, Chrome Web Store URL/ID, or a query that must resolve to one verified match.' },
    force: { type: 'boolean', default: false, description: 'Allow the requested native operation despite other agents owning leases in affected profiles.' },
    requestId: { type: 'string', maxLength: 256, description: 'Stable native operation key; required when action is status.' },
    recoverStale: { type: 'boolean', default: false, description: 'For status, recover an owner-dead pre-mutation native receipt after checking its durable phase and lock.' },
    timeoutMs: { type: 'integer', minimum: 1, description: 'Waiting deadline. A native mutation already accepted continues independently of request cancellation.' },
  }, ['action'])),
  tool('browser_profiles', 'List native profile bindings and connected browsers. An optional native executor is required only for install/update/reload; direct remote WSS browser control remains independent. probe verifies the configured physical host, user and profile.', schema({
    ...browserProperty, profileId: { type: 'string' },
    action: { type: 'string', enum: ['list','probe'], default: 'list' }, timeoutMs: { type: 'integer', minimum: 1 },
  }), true),
  tool('browser_extension_search', 'Find Chrome Web Store extension candidates by name. Returns verified IDs and URLs; does not choose an ambiguous name or require a local browser executor.', schema({
    query: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 20 },
  }, ['query']), true),
  tool('browser_command_status', 'Read a durable execution receipt. An unknown outcome is never automatically replayed.', schema({ commandId: { type: 'string' } }, ['commandId']), true),
  tool('list_pages', 'List browser tabs. Compatibility alias for browser_tabs list.', schema(browserProperty), true),
  tool('new_page', 'Create a tab and return its exclusive lease. Compatibility alias for browser_tabs create.', schema({
    ...browserProperty, url: { type: 'string' }, active: { type: 'boolean', default: false }, owner: { type: 'string' }, sessionId: sessionIdProperty,
  })),
  tool('close_page', 'Close the explicitly owned tab.', tabSchema()),
  tool('navigate_page', 'Navigate the explicitly owned tab.', tabSchema({ url: { type: 'string' } }, ['url'])),
  tool('take_snapshot', 'Read the explicitly owned tab accessibility tree.', tabSchema(), true),
  tool('take_screenshot', 'Capture the explicitly owned tab.', tabSchema({ format: { type: 'string', enum: ['png','jpeg','webp'] }, fullPage: { type: 'boolean' } }), true),
  tool('evaluate_script', 'Evaluate a JavaScript expression in the explicitly owned tab.', tabSchema({ expression: { type: 'string' }, awaitPromise: { type: 'boolean' } }, ['expression'])),
];

const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');

// A shared bearer alone cannot distinguish sessions on a stateless gateway.
function tabSession(args, context, requestId) {
  const principal = context.principal || 'owner';
  const sessionId = args.sessionId ?? hash([principal, context.sessionHint || requestId]).slice(0, 32);
  return { sessionId, sessionGroup: { id: hash([principal, sessionId]),
    ...(args.owner ? { label: args.owner.slice(0, 80) } : {}) } };
}

export function createBrowserService({ stateDir, deviceKey, requestTimeoutMs = 60000, extensionProfiles = [], bridge: suppliedBridge }) {
  const store = new LeaseStore(stateDir);
  // A fresh server must never reuse tab IDs from an unobserved Chrome incarnation.
  store.revokeBrowser();
  const bridge = suppliedBridge ?? new BrowserBridge({ deviceKey, requestTimeoutMs,
    onCommand: command => store.commandStart(command), onOutcome: (id, result, error) => store.commandFinish(id, result, error) });
  const queues = new Map(); const profileGates = new Map(); const inFlight = new Map();
  // Visual session membership lives only for the current browser connection.
  // LeaseStore remains authoritative for fences, expiry and access.
  const tabSessions = new Map();
  function publishLease(connection, lease, session) {
    let tabs = tabSessions.get(connection.browserId);
    if (!tabs) {
      tabs = new Map();
      tabSessions.set(connection.browserId, tabs);
    }
    const existing = tabs.get(lease.tabId);
    if (existing?.fence === lease.fence) session = existing.session;
    tabs.set(lease.tabId, { fence: lease.fence, session });
    bridge.setLease(connection.browserId, lease, session.sessionGroup);
    return session.sessionId;
  }
  function forgetTab(browserId, tabId) {
    tabSessions.get(browserId)?.delete(tabId);
    store.revokeTab(browserId, tabId);
  }
  bridge.on('disconnected', connection => {
    tabSessions.delete(connection.browserId);
    store.revokeBrowser(connection.browserId);
  });
  bridge.on('browserEvent', event => {
    if (event.event === 'tabClosed' || event.event === 'tab.closed' || event.event === 'tabRemoved') {
      const id = event.data?.tabId; if (Number.isSafeInteger(id)) forgetTab(event.browserId, id);
    }
    if (event.event === 'tab.replaced' && Number.isSafeInteger(event.data?.removedTabId))
      forgetTab(event.browserId, event.data.removedTabId);
  });

  function enqueue(key, run) {
    const previous = queues.get(key) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(run);
    queues.set(key, work);
    work.finally(() => { if (queues.get(key) === work) queues.delete(key); }).catch(() => {});
    return work;
  }

  function caller(context) { return context?.principal || 'owner'; }

  function profileOperation(browserIds, run, { waitForTabs = true } = {}) {
    const ids = [...new Set(Array.isArray(browserIds) ? browserIds : [browserIds])];
    const waits = waitForTabs ? [...queues.entries()].filter(([key]) => ids.some(id => key.startsWith(id + ':tab:'))).map(([,work]) => work) : [];
    for (const id of ids) if (profileGates.has(id)) waits.push(profileGates.get(id));
    const work = Promise.allSettled(waits).then(run);
    for (const id of ids) profileGates.set(id, work);
    work.finally(() => {
      for (const id of ids) if (profileGates.get(id) === work) profileGates.delete(id);
    }).catch(() => {});
    return work;
  }
  const extensions = createExtensionManager({ profiles: extensionProfiles, store, bridge, profileOperation });

  async function dispatch(connection, operation, args, context, lease, options = {}) {
    if (context.signal?.aborted) fail('ABORTED', 'Cancelled before dispatch.', { dispatched: false });
    if (bridge.resolve(connection.browserId) !== connection)
      fail('BROWSER_RECONNECTED', 'Browser reconnected while this command was queued. Inspect the current browser before continuing.', { dispatched: false });
    const requestId = options.requestId ?? args.requestId ?? context.requestId ?? randomUUID();
    const requestFields = { browserId: connection.browserId, operation, args, leaseId: lease?.leaseId, fence: lease?.fence };
    const requestHash = hash({ ...requestFields, sessionGroup: options.sessionGroup });
    const principal = caller(context); const flightKey = `${principal}\0${requestId}`;
    const prior = store.commandFind(requestId, principal);
    if (prior) {
      // Releases before session groups hashed only Chrome's create arguments.
      // Their durable receipts still fence retries, including across an upgrade.
      const legacyCreate = operation === 'tabs.create' && prior.requestHash === hash(requestFields);
      if (prior.requestHash !== requestHash && !legacyCreate) fail('IDEMPOTENCY_CONFLICT', 'This requestId was already used for different arguments.', { commandId: prior.commandId });
      if (prior.status === 'completed') {
        if (operation === 'tabs.create' && prior.connectionEpoch !== connection.epoch)
          fail('BROWSER_RECONNECTED', 'This tab was created in an earlier connection. Its recorded tab ID cannot receive a new lease automatically. Inspect the current tabs and claim the intended tab.',
            { commandId: prior.commandId, historicalResult: prior.result, dispatched: false });
        return prior.result;
      }
      if (inFlight.has(flightKey)) return inFlight.get(flightKey);
      throw new BrowserError(prior.error?.code || 'OUTCOME_UNKNOWN', prior.error?.message || 'This command has no confirmed result. It will not be replayed.',
        { ...prior.error?.details, commandId: prior.commandId, status: prior.status });
    }
    const timeoutMs = options.timeoutMs ?? args.timeoutMs ?? requestTimeoutMs;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) fail('INVALID_TIMEOUT', 'timeoutMs must be a positive integer.');
    const work = bridge.command({ browserId: connection.browserId, operation, args, lease, sessionGroup: options.sessionGroup,
      signal: context.signal, principal, taskId: context.taskId, requestId, requestHash, timeoutMs });
    inFlight.set(flightKey, work);
    try { return await work; } finally { if (inFlight.get(flightKey) === work) inFlight.delete(flightKey); }
  }

  async function withLease(connection, args, context, operation, operationArgs) {
    if (!Number.isSafeInteger(args.tabId)) fail('INVALID_TAB', 'An explicit integer tabId is required.');
    if (typeof args.leaseId !== 'string' || !args.leaseId) fail('LEASE_REQUIRED', 'Claim the tab and supply its leaseId.');
    const profileBarrier = profileGates.get(connection.browserId) ?? Promise.resolve();
    return enqueue(`${connection.browserId}:tab:${args.tabId}`, async () => {
      await profileBarrier.catch(() => {});
      if (bridge.resolve(connection.browserId) !== connection) fail('BROWSER_RECONNECTED', 'Browser reconnected while this command was queued. Inspect its tabs and claim again.');
      const lease = store.check({ browserId: connection.browserId, tabId: args.tabId, leaseId: args.leaseId, principal: caller(context) });
      return dispatch(connection, operation, { ...operationArgs, tabId: args.tabId, ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}) }, context, lease,
        { requestId: args.requestId ?? context.requestId });
    });
  }

  async function callTool(name, input = {}, context = {}) {
    const args = { ...input };
    const aliases = { list_pages: 'browser_tabs', new_page: 'browser_tabs', close_page: 'browser_tabs',
      navigate_page: 'browser_navigate', take_snapshot: 'browser_snapshot', take_screenshot: 'browser_screenshot', evaluate_script: 'browser_evaluate' };
    if (name === 'new_page') args.action = 'create';
    if (name === 'close_page') args.action = 'close';
    if (name === 'list_pages') args.action = 'list';
    name = aliases[name] || name;
    if (!definitions.some(def => def.name === name)) fail('UNKNOWN_TOOL', `Unknown browser tool: ${name}`);
    if (name === 'browser_status') return { service: 'bezbrowser-server-mcp', protocol: 1,
      browsers: bridge.list(), leases: store.list(), pendingCommands: bridge.pending?.size ?? 0 };
    if (name === 'browser_command_status') {
      const result = store.commandGet(args.commandId, caller(context)); delete result.principal; delete result.requestHash; return result;
    }
    if (name === 'browser_profiles') {
      if ((args.action || 'list') === 'list') return extensions.descriptors();
      if (args.action === 'probe') return extensions.call('probe', args, context);
      fail('INVALID_ACTION', 'Unsupported profile action.');
    }
    if (name === 'browser_extension_search') return searchExtensionSources({ query: args.query, limit: args.limit, signal: context.signal });
    if (name === 'browser_extensions') {
      if (['install', 'update', 'reload', 'connect', 'bootstrap', 'status', 'fleet_update'].includes(args.action)) return extensions.call(args.action, args, context);
      if (args.action === 'uninstall' && (args.profileId !== undefined
        || (args.browserId !== undefined && extensions.descriptors().profiles.some(profile => profile.browserId === args.browserId))))
        return extensions.call('uninstall', args, context);
      if (args.profileId !== undefined) {
        const profile = extensions.select(args);
        if (!profile.browserId) fail('BROWSER_NOT_BOUND', 'This native profile has no browserId binding. Native operations remain available.');
        args.browserId = profile.browserId;
      }
    }
    const connection = bridge.resolve(args.browserId);
    if (name === 'browser_extensions' && args.action === 'uninstall'
      && extensions.descriptors().profiles.some(profile => profile.browserId === connection.browserId))
      return extensions.call('uninstall', { ...args, browserId: connection.browserId }, context);
    if (name === 'browser_tab_claim') return profileOperation(connection.browserId, async () => {
      // Verify this ID exists in the connected profile; never resolve an active/first tab.
      const tabs = await bridge.command({ browserId: connection.browserId, operation: 'tabs.list', args: {}, signal: context.signal, principal: caller(context) });
      const list = Array.isArray(tabs) ? tabs : tabs.tabs;
      if (!Array.isArray(list) || !list.some(tab => (tab.tabId ?? tab.id) === args.tabId)) fail('TAB_NOT_FOUND', 'The requested tab is not in this connected browser.', { tabId: args.tabId });
      if (bridge.resolve(connection.browserId) !== connection) fail('BROWSER_RECONNECTED', 'The browser changed while claiming its tab. Inspect again.');
      const lease = store.acquire({ ...args, browserId: connection.browserId, principal: caller(context) });
      const session = tabSession(args, context, context.requestId ?? randomUUID());
      return { ...lease, sessionId: publishLease(connection, lease, session) };
    }, { waitForTabs: false });
    if (name === 'browser_tab_release') {
      const lease = store.release({ ...args, browserId: connection.browserId, principal: caller(context) });
      tabSessions.get(connection.browserId)?.delete(lease.tabId);
      bridge.setLease(connection.browserId, lease); return { released: true, browserId: lease.browserId, tabId: lease.tabId, fence: lease.fence };
    }
    if (name === 'browser_tabs') {
      const action = args.action || 'list';
      if (action === 'list') {
        const tabs = await dispatch(connection, 'tabs.list', {}, context, undefined,
          { requestId: args.requestId ?? context.requestId, timeoutMs: args.timeoutMs });
        let leases = store.list(connection.browserId);
        if (!args.sessionId) return { browserId: connection.browserId, tabs, leases };
        const { sessionGroup } = tabSession(args, context);
        const membership = tabSessions.get(connection.browserId);
        leases = leases.filter(lease => {
          const record = membership?.get(lease.tabId);
          return record?.fence === lease.fence && record.session.sessionGroup.id === sessionGroup.id;
        });
        const ids = new Set(leases.map(lease => lease.tabId));
        return { browserId: connection.browserId, tabs: tabs.filter(tab => ids.has(tab.tabId ?? tab.id)), leases };
      }
      if (action === 'create') return profileOperation(connection.browserId, async () => {
        const requestId = args.requestId ?? context.requestId ?? randomUUID();
        const { sessionId, sessionGroup } = tabSession(args, context, requestId);
        const replay = store.commandFind(requestId, caller(context))?.status === 'completed';
        const result = await dispatch(connection, 'tabs.create', { url: args.url || 'about:blank', active: args.active ?? false,
          ...(args.windowId !== undefined ? { windowId: args.windowId } : {}) }, context, undefined,
          { requestId, sessionGroup, timeoutMs: args.timeoutMs });
        if (bridge.resolve(connection.browserId) !== connection) fail('BROWSER_RECONNECTED', 'Browser reconnected after tab creation. Inspect tabs before continuing.');
        const tabId = result.tabId ?? result.id;
        const owned = store.owned(connection.browserId, tabId, caller(context));
        const current = tabSessions.get(connection.browserId)?.get(tabId);
        if (replay && (!owned || current?.fence !== owned.fence || current.session.sessionGroup.id !== sessionGroup.id)) {
          fail('LEASE_LOST', 'This tab was previously created and its lease has ended or changed. Claim it explicitly to resume.', { tabId });
        }
        const lease = owned ?? store.acquire({ browserId: connection.browserId, tabId, principal: caller(context), owner: args.owner, ttlMs: args.ttlMs });
        const activeSession = publishLease(connection, lease, { sessionId, sessionGroup });
        return { browserId: connection.browserId, tab: result, lease, sessionId: activeSession };
      });
      if (action === 'update') return withLease(connection, args, context, 'tabs.update', { update: args.update || { ...(args.url ? { url: args.url } : {}), ...(args.active !== undefined ? { active: args.active } : {}) } });
      if (action === 'close') {
        const result = await withLease(connection, args, context, 'tabs.close', {});
        forgetTab(connection.browserId, args.tabId); return result;
      }
      fail('INVALID_ACTION', 'Unsupported tabs action.');
    }
    if (name === 'browser_extensions') {
      const operations = { list: 'extensions.list', get: 'extensions.get', enable: 'extensions.enable', disable: 'extensions.enable', uninstall: 'extensions.uninstall' };
      const operation = operations[args.action]; if (!operation) fail('INVALID_ACTION', 'Unsupported extensions action.');
      if (args.action !== 'list' && !args.extensionId) fail('EXTENSION_REQUIRED', 'An explicit extensionId is required.');
      return profileOperation(connection.browserId, () => dispatch(connection, operation,
        { ...(args.extensionId ? { extensionId: args.extensionId } : {}), ...(['enable','disable'].includes(args.action) ? { enabled: args.action === 'enable' } : {}) },
        context, undefined, { requestId: args.requestId ?? context.requestId, timeoutMs: args.timeoutMs }));
    }
    // UI attention tools reuse the existing leased evaluate operation. No extension upgrade is needed.
    if (['browser_highlight', 'browser_scroll', 'browser_selection'].includes(name)) {
      let expression;
      if (name === 'browser_selection') {
        expression = `(() => {
          const el = document.activeElement;
          const isInput = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
          if (isInput && el.type === 'password') return { text: '', source: 'none', truncated: false };
          const input = isInput && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number';
          const text = input ? el.value.slice(el.selectionStart, el.selectionEnd) : (getSelection()?.toString() ?? '');
          return { text: text.slice(0, 16384), source: text ? (input ? 'input' : 'document') : 'none', truncated: text.length > 16384 };
        })()`;
      } else {
        if (typeof args.selector !== 'string' || !args.selector.trim()) fail('INVALID_SELECTOR', 'Supply a CSS selector.');
        const duration = args.durationMs ?? 3000;
        if (name === 'browser_highlight' && (!Number.isInteger(duration) || duration < 100 || duration > 10000))
          fail('INVALID_DURATION', 'durationMs must be an integer between 100 and 10000.');
        const action = name === 'browser_scroll'
          ? "el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});"
          : `el.animate([{outline:'3px solid #a855f7',outlineOffset:'3px'},{outline:'3px solid #a855f7',outlineOffset:'3px'}], {duration:${duration},fill:'none'});`;
        expression = `(() => {
          const el = document.querySelector(${JSON.stringify(args.selector)});
          if (!el) throw new Error('Selector did not match an element');
          if (!el.getClientRects().length) throw new Error('Element has no rendered box');
          ${action}
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height,
            inViewport: r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight };
        })()`;
      }
      const result = await withLease(connection, args, context, 'evaluate', { expression, awaitPromise: false });
      return result.result.value;
    }
    const operations = { browser_snapshot: 'snapshot', browser_screenshot: 'screenshot', browser_navigate: 'navigate',
      browser_evaluate: 'evaluate', browser_click: 'click', browser_type: 'type', browser_key: 'key', browser_cdp: 'cdp' };
    const operation = operations[name]; if (!operation) fail('UNKNOWN_TOOL', name);
    const operationArgs = { ...args }; for (const k of ['browserId','leaseId','requestId','timeoutMs']) delete operationArgs[k];
    const result = await withLease(connection, args, context, operation, operationArgs);
    if (operation === 'screenshot') {
      if (result.image) return result;
      const data = typeof result === 'string' ? result : result.data;
      return { image: { data, mimeType: `image/${args.format === 'jpeg' ? 'jpeg' : args.format === 'webp' ? 'webp' : 'png'}` } };
    }
    return result;
  }

  return { bridge, store, extensions, toolDefinitions: () => definitions, callTool,
    async close() { await extensions.close(); await bridge.close(); store.close(); } };
}
