import { PROTOCOL, RECONNECT_ALARM, ExecutorError, normalizeConfig,
  planBridgeConnections, serializeError, hmacProof, verifyHmacProof } from './common.js';
import { createExecutor, RUNTIME_CODE_VERSION } from './executor.js';
import { createPageScripts } from './page-scripts.js';
import { tabTools } from './tab-tools.js';
import { judgeLease } from './lease-judge.js';

export function heartbeatExpired(lastReceived, now) {
  // Wall time includes laptop sleep. A clock moved backwards invalidates that sample.
  return now < lastReceived || now - lastReceived > 45000;
}

export function heartbeatAction(authenticated, lastReceived, now) {
  if (!authenticated) return 'ignore';
  return heartbeatExpired(lastReceived, now) ? 'close' : 'ping';
}

/** Browser-side, outbound-only transport. No Chrome remote-debugging endpoint is used.
 *  One socket per configured bridge URL; every bridge authenticates independently. */
export function createTransport({
  chrome = globalThis.chrome,
  WebSocket = globalThis.WebSocket,
  crypto = globalThis.crypto,
  fetch = globalThis.fetch?.bind(globalThis),
  now = Date.now,
  random = Math.random,
  setTimeout = globalThis.setTimeout.bind(globalThis),
  clearTimeout = globalThis.clearTimeout.bind(globalThis),
  setInterval = globalThis.setInterval.bind(globalThis),
  clearInterval = globalThis.clearInterval.bind(globalThis),
  routeEpochs,
  executor = createExecutor({ chrome, now, setTimeout, clearTimeout, routeEpochs }),
} = {}) {
  const bootId = crypto.randomUUID();
  let browserId;
  let config = { serverUrl: '', serverUrls: [], deviceKey: '', browserLabel: '' };
  const contexts = new Map(); // url -> live context
  const retries = new Map(); // url -> { failures, timer }; backoff survives context replacement
  const errors = new Map(); // url -> last error of that bridge
  const leases = new Map();
  let lastError;
  let desired = false;
  let state = 'stopped';
  let configurationWork = Promise.resolve();
  const connectedListeners = new Set();
  const pageScripts = createPageScripts({ chrome,
    send: packet => broadcast(packet),
    fallback: scripts => executor.syncScripts(scripts) });

  function isCurrent(context) { return desired && contexts.get(context.url) === context && !context.closed; }
  function isAuthenticated(context) { return isCurrent(context) && context.authenticated; }
  function authenticatedContexts() {
    return config.serverUrls.map(url => contexts.get(url)).filter(context => context && isAuthenticated(context));
  }
  function bridgeStatus(url) {
    const context = contexts.get(url);
    const error = errors.get(url);
    const extra = error ? { error } : {};
    if (context && isAuthenticated(context)) {
      return { url, state: 'connected', epoch: context.epoch, connectedSince: context.connectedSince, ...extra };
    }
    return { url, state: context && isCurrent(context) ? 'connecting' : 'waiting', ...extra };
  }
  function getStatus() {
    const live = authenticatedContexts();
    const first = live[0];
    return { state: live.length ? 'connected' : state, serverUrl: config.serverUrl, serverUrls: [...config.serverUrls],
      bridges: config.serverUrls.map(url => bridgeStatus(url)), browserId, browserLabel: config.browserLabel,
      bootId, protocol: PROTOCOL, runtimeCodeVersion: RUNTIME_CODE_VERSION, extensionVersion: chrome.runtime.getManifest().version,
      hasDeviceKey: Boolean(config.deviceKey),
      ...(first ? { epoch: first.epoch, connectedSince: first.connectedSince } : {}),
      ...(lastError ? { error: lastError } : {}) };
  }

  function send(context, packet) {
    if (!isCurrent(context) || context.socket.readyState !== 1) return false;
    try { context.socket.send(JSON.stringify(packet)); return true; }
    catch { closeContext(context, 'CONNECTION_LOST', 'Соединение с сервером прервано.'); return false; }
  }

  // Events fan out to every authenticated bridge; true when at least one accepted the packet.
  // Command responses never use this path: each goes back on the socket that carried the command.
  function broadcast(packet) {
    return authenticatedContexts().reduce((sent, context) =>
      send(context, { type: 'event', epoch: context.epoch, ...packet }) || sent, false);
  }
  function emitEvent(event, data) {
    if (typeof event !== 'string' || !event) return false;
    return broadcast({ event, data });
  }
  function onConnected(listener) {
    connectedListeners.add(listener);
    if (authenticatedContexts().length) {
      try { Promise.resolve(listener(getStatus())).catch(() => {}); } catch {}
    }
    return () => connectedListeners.delete(listener);
  }

  function setError(url, error) { errors.set(url, error); lastError = error; }
  function clearRetry(url) {
    const retry = retries.get(url);
    if (!retry) return;
    if (retry.timer !== undefined) clearTimeout(retry.timer);
    retries.delete(url);
  }
  function clearAllRetries() { for (const url of [...retries.keys()]) clearRetry(url); }
  function scheduleReconnect(url) {
    if (!desired || !config.deviceKey || !config.serverUrls.includes(url)) return;
    const retry = retries.get(url) ?? { failures: 0, timer: undefined };
    if (retry.timer !== undefined) return;
    retries.set(url, retry);
    state = 'backoff';
    const delay = Math.min(30000, 500 * 2 ** Math.min(retry.failures++, 6));
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      ensureConnected();
    }, Math.round(delay * (0.8 + random() * 0.4)));
  }
  function endContext(context) {
    if (context.closed) return;
    context.closed = true;
    for (const [key, lease] of leases) if (lease.serverUrl === context.url) leases.delete(key);
    executor.disconnect(context.connection);
    if (context.handshakeTimer !== undefined) clearTimeout(context.handshakeTimer);
    if (context.heartbeatTimer !== undefined) clearInterval(context.heartbeatTimer);
    if (contexts.get(context.url) !== context) return;
    contexts.delete(context.url);
    if (!authenticatedContexts().length && state === 'connected') state = 'backoff';
    scheduleReconnect(context.url);
  }
  function closeContext(context, code, message) {
    if (!context || context.closed) return;
    if (isCurrent(context) && code) setError(context.url, { code, message });
    endContext(context);
    try { context.socket.close(1000, code ? 'Transport reset' : 'Reconfigured'); } catch { /* already closed */ }
  }
  function closeAll() { for (const context of [...contexts.values()]) closeContext(context); }
  function dropBridge(url) {
    closeContext(contexts.get(url));
    clearRetry(url);
    errors.delete(url);
  }
  function protocolError(context, message = 'Сервер прислал недопустимое сообщение протокола.') {
    closeContext(context, 'PROTOCOL_ERROR', message);
  }

  // Unpacked installs ship bootstrap.json; a policy-installed CRX cannot, so the same values may come
  // from chrome.storage.managed (enterprise policy 3rdparty/extensions/<id>). Credentials are never logged.
  async function readBootstrapDocument() {
    try {
      const response = await fetch(chrome.runtime.getURL('bootstrap.json'), { cache: 'no-store' });
      if (response.ok) return await response.json();
    } catch { /* bootstrap.json is optional */ }
    try {
      const managed = await chrome.storage.managed?.get(null);
      if (managed && ((typeof managed.serverUrl === 'string' && managed.serverUrl) ||
          (Array.isArray(managed.serverUrls) && managed.serverUrls.length) ||
          (Number.isSafeInteger(managed.tabLimit) && managed.tabLimit >= 1))) return managed;
    } catch { /* no managed policy */ }
    return null;
  }

  async function loadConfiguration({ refreshBootstrap = false } = {}) {
    const stored = await chrome.storage.local.get([
      'serverUrl', 'serverUrls', 'deviceKey', 'browserLabel', 'browserId', 'bootstrapInitialized', 'bootstrapRevision', 'explicitOptions',
    ]);
    const writes = {};
    if (!stored.browserId || typeof stored.browserId !== 'string') {
      writes.browserId = crypto.randomUUID();
    }
    browserId = writes.browserId ?? stored.browserId;
    if (refreshBootstrap && fetch && !stored.explicitOptions) {
      const document = await readBootstrapDocument();
      if (document) {
        const bootstrap = normalizeConfig(document);
        const revision = typeof document?.bootstrapRevision === 'string' && document.bootstrapRevision.trim()
          ? document.bootstrapRevision.trim() : chrome.runtime.getManifest().version;
        // Repair stale managed bindings until the user explicitly saves options.
        for (const key of ['serverUrl', 'deviceKey', 'browserLabel', 'tabLimit']) {
          if (bootstrap[key]) writes[key] = bootstrap[key];
        }
        if (bootstrap.serverUrls.length) writes.serverUrls = bootstrap.serverUrls;
        writes.bootstrapRevision = revision;
        writes.bootstrapInitialized = true;
      }
    }
    if (Object.keys(writes).length) await chrome.storage.local.set(writes);
    return normalizeConfig({ ...stored, ...writes });
  }

  function checkHeartbeat(context, checkedAt) {
    const action = heartbeatAction(isAuthenticated(context), context.lastReceived, checkedAt);
    if (action === 'close') closeContext(context, 'HEARTBEAT_TIMEOUT', 'Сервер перестал отвечать.');
    return action;
  }

  function startHeartbeats(context) {
    context.heartbeatTimer = setInterval(() => {
      if (checkHeartbeat(context, now()) === 'ping') send(context, { type: 'ping', id: crypto.randomUUID() });
    }, 20000);
  }

  async function handleMessage(context, message) {
    if (!isCurrent(context)) return;
    if (!message || typeof message !== 'object' || Array.isArray(message)) return protocolError(context);
    context.lastReceived = now();
    if (message.type === 'challenge') {
      if (context.nonce || context.authenticated || message.protocol !== PROTOCOL ||
          typeof message.nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(message.nonce)) {
        return protocolError(context);
      }
      context.nonce = message.nonce;
      state = 'authenticating';
      const proof = await hmacProof(crypto, context.deviceKey,
        `bezbrowser:v1:${message.nonce}:${browserId}:${bootId}`);
      send(context, { type: 'hello', protocol: PROTOCOL, browserId,
        browserLabel: config.browserLabel, bootId,
        tabTools: Array.from(tabTools.values(), tool=>tool.schema),
        runtimeCodeVersion: RUNTIME_CODE_VERSION, extensionVersion: chrome.runtime.getManifest().version, userScripts: pageScripts.status(), ...(routeEpochs ? { routeLabelsVersion: 1 } : {}), proof });
      return;
    }
    if (message.type === 'welcome') {
      if (!context.nonce || context.authenticated || message.protocol !== PROTOCOL ||
          !((typeof message.epoch === 'string' && message.epoch.length > 0) || Number.isSafeInteger(message.epoch))) {
        return protocolError(context);
      }
      const valid = await verifyHmacProof(crypto, context.deviceKey,
        `bezbrowser:v1:welcome:${context.nonce}:${browserId}:${bootId}:${message.epoch}`, message.proof);
      if (!isCurrent(context)) return;
      if (!valid) return closeContext(context, 'SERVER_AUTH_FAILED', 'Не удалось подтвердить ключ сервера.');
      context.epoch = message.epoch;
      context.authenticated = true;
      context.connectedSince = now();
      context.connection = executor.createConnection(context.epoch,
        () => isAuthenticated(context),
        (event, data) => send(context, { type: 'event', epoch: context.epoch, event, data }));
      clearTimeout(context.handshakeTimer);
      context.handshakeTimer = undefined;
      clearRetry(context.url);
      errors.delete(context.url);
      lastError = undefined; state = 'connected';
      startHeartbeats(context);
      for (const listener of connectedListeners) {
        try { Promise.resolve(listener(getStatus())).catch(() => {}); } catch {}
      }
      return;
    }
    if (message.type === 'error') {
      return closeContext(context, 'SERVER_REJECTED', 'Сервер отклонил подключение.');
    }
    if (!context.authenticated) return protocolError(context, 'Команда получена до подтверждения сервера.');
    if (message.type === 'ping') return send(context, { type: 'pong', id: message.id });
    if (message.type === 'pong') return;
    if (message.type === 'scripts') {
      if (message.epoch !== context.epoch || !Number.isSafeInteger(message.revision) || !Array.isArray(message.scripts)) return protocolError(context);
      await pageScripts.sync({ revision: message.revision, scripts: message.scripts });
      send(context, { type: 'event', epoch: context.epoch, event: 'scripts.synced',
        data: { revision: message.revision, scripts: message.scripts.map(({ name, revision }) => ({ name, revision })), userScripts: pageScripts.status() } });
      return;
    }
    if (message.type === 'lease') {
      if (message.epoch !== context.epoch) return;
      const lease = { ...message.lease, serverUrl: context.url, purpose: message.lease?.purpose ?? message.lease?.owner };
      const decision = judgeLease({ leases: [...leases.values()], candidate: lease, now: now() });
      if (!decision.allowed) {
        context.rejectedLeases ??= new Map();
        context.rejectedLeases.set(lease.tabId, decision.holder);
        return;
      }
      context.rejectedLeases?.delete(lease.tabId);
      for (const [key, active] of leases) {
        if (active.tabId === lease.tabId && active.serverUrl !== context.url) leases.delete(key);
      }
      const key = `${context.url}:${lease.tabId}`;
      if (lease.expiresAt > now()) leases.set(key, lease); else leases.delete(key);
      executor.updateLease(context.connection, lease, message.sessionGroup);
      return;
    }
    if (message.type === 'cancel') {
      if (message.epoch === context.epoch && context.inflight.has(message.id)) {
        executor.cancel(context.connection, message.id);
      }
      return;
    }
    if (message.type !== 'command') return protocolError(context);
    if (typeof message.id !== 'string' || !message.id) return protocolError(context);
    const rejected = context.rejectedLeases?.get(message.lease?.tabId);
    if (rejected) {
      send(context, { type: 'result', id: message.id, epoch: message.epoch,
        error: { code: 'TAB_LEASED', message: 'This tab is leased by another server.',
          details: { holder: rejected.owner, purpose: rejected.purpose } } });
      return;
    }
    if (context.seen.has(message.id)) {
      send(context, { type: 'result', id: message.id, epoch: message.epoch,
        error: { code: 'DUPLICATE_COMMAND', message: 'This command id was already received on this connection.' } });
      return;
    }
    context.seen.add(message.id);
    context.inflight.add(message.id);
    // Do not await execution in the message pump: lease revocations and cancellation
    // must be processed while a Chrome command is in flight.
    void executor.execute(message, context.connection).then(result => {
      send(context, { type: 'result', id: message.id, epoch: message.epoch, result });
    }, error => {
      send(context, { type: 'result', id: message.id, epoch: message.epoch, error: serializeError(error) });
    }).finally(() => context.inflight.delete(message.id));
  }

  // Opens a socket for every configured bridge that has neither a live context nor a pending retry.
  function ensureConnected() {
    if (!desired || !config.deviceKey) return;
    for (const url of config.serverUrls) {
      const context = contexts.get(url);
      if (context && !context.closed) continue;
      if (retries.get(url)?.timer !== undefined) continue;
      connect(url);
    }
  }
  function connect(url) {
    state = 'connecting';
    let socket;
    try { socket = new WebSocket(url); }
    catch {
      setError(url, { code: 'CONNECTION_FAILED', message: 'Не удалось открыть соединение с сервером.' });
      scheduleReconnect(url); return;
    }
    const context = { url, socket, deviceKey: config.deviceKey, closed: false, authenticated: false,
      lastReceived: now(), inflight: new Set(), seen: new Set(), messagePump: Promise.resolve() };
    contexts.set(url, context);
    context.handshakeTimer = setTimeout(() => closeContext(context,
      'HANDSHAKE_TIMEOUT', 'Сервер не завершил подтверждение подключения.'), 15000);
    socket.onmessage = event => {
      context.messagePump = context.messagePump.then(async () => {
        if (!isCurrent(context)) return;
        let message;
        try { message = JSON.parse(event.data); } catch { return protocolError(context); }
        await handleMessage(context, message);
      }).catch(() => protocolError(context));
    };
    socket.onerror = () => closeContext(context, 'CONNECTION_FAILED', 'Не удалось связаться с сервером.');
    socket.onclose = event => {
      if (isCurrent(context) && !context.authenticated && event?.code === 1008) {
        setError(url, { code: 'AUTHENTICATION_FAILED', message: 'Сервер не принял ключ подключения.' });
      }
      endContext(context);
    };
  }

  async function applyConfiguration(options = {}) {
    let next;
    try { next = await loadConfiguration(options); }
    catch (error) {
      closeAll();
      config = { serverUrl: '', serverUrls: [], deviceKey: '', browserLabel: '' };
      clearAllRetries(); state = 'unconfigured';
      lastError = error instanceof ExecutorError ? serializeError(error) :
        { code: 'CONFIGURATION_FAILED', message: 'Не удалось прочитать настройки расширения.' };
      return getStatus();
    }
    const previous = config;
    config = next;
    executor.setTabLimit?.(next.tabLimit);
    const identityChanged = next.deviceKey !== previous.deviceKey || next.browserLabel !== previous.browserLabel;
    if (identityChanged) {
      closeAll(); clearAllRetries();
    } else {
      // Removed bridges are dropped here; added ones are opened by ensureConnected below; kept ones are untouched.
      const plan = planBridgeConnections(previous.serverUrls, next.serverUrls);
      plan.close.forEach(dropBridge);
    }
    if (!config.serverUrls.length || !config.deviceKey) {
      closeAll(); clearAllRetries(); state = 'unconfigured';
    } else if (desired) ensureConnected();
    return getStatus();
  }

  function reconfigure(options = {}) {
    configurationWork = configurationWork.catch(() => {}).then(() => applyConfiguration(options));
    return configurationWork;
  }
  function wake() {
    const checkedAt = now();
    for (const context of contexts.values()) checkHeartbeat(context, checkedAt);
    return reconfigure({ refreshBootstrap: true });
  }
  async function start() {
    desired = true;
    try { await chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }); } catch { /* older Chrome */ }
    await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 }).catch(() => {
      console.warn('[bezbrowser] Could not arm the reconnect alarm; socket retries remain active.');
    });
    // User-script registration may fail after restart (e.g. unavailable permissions
    // or an invalid cached registration). It must not strand the whole bridge.
    await pageScripts.start().catch(() => {
      console.warn('[bezbrowser] Could not restore cached page scripts; continuing bridge startup.');
    });
    return reconfigure({ refreshBootstrap: true });
  }
  function reconnect() {
    clearAllRetries();
    closeAll();
    clearAllRetries();
    return start();
  }
  function stop() {
    desired = false;
    clearAllRetries();
    closeAll();
    state = 'stopped';
  }
  function dispose() { stop(); connectedListeners.clear(); pageScripts.dispose(); executor.dispose(); }

  return { start, stop, wake, reconfigure, reconnect, ensureConnected, getStatus, emitEvent, onConnected, dispose };
}
