import { PROTOCOL, RECONNECT_ALARM, ExecutorError, normalizeConfig,
  serializeError, hmacProof, verifyHmacProof, chooseBridge, recordBridgeFailure, recordBridgeSuccess,
  pruneRetryState, isUsableBootstrap } from './common.js';
import { createExecutor, RUNTIME_CODE_VERSION } from './executor.js';
import { createPageScripts } from './page-scripts.js';
import { tabTools } from './tab-tools.js';

/** Browser-side, outbound-only transport. No Chrome remote-debugging endpoint is used. */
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
  let current;
  let reconnectTimer;
  let retryState = {};
  let desired = false;
  let state = 'stopped';
  let lastError;
  let configurationWork = Promise.resolve();
  const connectedListeners = new Set();
  const pageScripts = createPageScripts({ chrome,
    send: packet => current?.authenticated && send(current, { type: 'event', epoch: current.epoch, ...packet }),
    fallback: scripts => executor.syncScripts(scripts) });

  function isCurrent(context) { return desired && current === context && !context.closed; }
  function isAuthenticated(context) { return isCurrent(context) && context.authenticated; }
  function getStatus() {
    return { state, serverUrl: config.serverUrl, serverUrls: config.serverUrls, activeUrl: current?.url,
      browserId, browserLabel: config.browserLabel,
      bootId, protocol: PROTOCOL, runtimeCodeVersion: RUNTIME_CODE_VERSION, extensionVersion: chrome.runtime.getManifest().version,
      hasDeviceKey: Boolean(config.deviceKey),
      ...(current?.authenticated ? { epoch: current.epoch, connectedSince: current.connectedSince } : {}),
      ...(lastError ? { error: lastError } : {}) };
  }

  function send(context, packet) {
    if (!isCurrent(context) || context.socket.readyState !== 1) return false;
    try { context.socket.send(JSON.stringify(packet)); return true; }
    catch { closeContext(context, 'CONNECTION_LOST', 'Соединение с сервером прервано.'); return false; }
  }

  // Notifications use the already authenticated outbound socket. A failed send
  // is an invalidation gap, not a reason to replay a browser command.
  function emitEvent(event, data) {
    const context = current;
    if (!context || !isAuthenticated(context) || typeof event !== 'string' || !event) return false;
    return send(context, { type: 'event', epoch: context.epoch, event, data });
  }
  function onConnected(listener) {
    connectedListeners.add(listener);
    if (current && isAuthenticated(current)) {
      try { Promise.resolve(listener(getStatus())).catch(() => {}); } catch {}
    }
    return () => connectedListeners.delete(listener);
  }

  function clearReconnect() {
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  function scheduleReconnect(waitMs) {
    if (!desired || reconnectTimer !== undefined) return;
    state = 'backoff';
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      ensureConnected();
    }, waitMs);
  }
  function endContext(context, failed = false) {
    if (context.closed) return;
    context.closed = true;
    executor.disconnect(context.connection);
    if (context.handshakeTimer !== undefined) clearTimeout(context.handshakeTimer);
    if (context.heartbeatTimer !== undefined) clearInterval(context.heartbeatTimer);
    if (current === context) {
      current = undefined;
      if (failed) retryState = recordBridgeFailure(retryState, context.url, now(), random);
      ensureConnected();
    }
  }
  function closeContext(context, code, message) {
    if (!context || context.closed) return;
    if (isCurrent(context) && code) lastError = { code, message };
    endContext(context, Boolean(code));
    try { context.socket.close(1000, code ? 'Transport reset' : 'Reconfigured'); } catch { /* already closed */ }
  }
  function protocolError(context, message = 'Сервер прислал недопустимое сообщение протокола.') {
    closeContext(context, 'PROTOCOL_ERROR', message);
  }

  // Unpacked installs ship bootstrap.json; a policy-installed CRX cannot, so the same three values may come
  // from chrome.storage.managed (enterprise policy 3rdparty/extensions/<id>). Credentials are never logged.
  async function readBootstrapDocument() {
    try {
      const response = await fetch(chrome.runtime.getURL('bootstrap.json'), { cache: 'no-store' });
      if (response.ok) return await response.json();
    } catch { /* bootstrap.json is optional */ }
    try {
      const managed = await chrome.storage.managed?.get(null);
      if (isUsableBootstrap(managed)) return managed;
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
        for (const key of ['serverUrl', 'deviceKey', 'browserLabel']) {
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

  function startHeartbeats(context) {
    context.heartbeatTimer = setInterval(() => {
      if (!isAuthenticated(context)) return;
      if (now() - context.lastReceived > 45000) {
        closeContext(context, 'HEARTBEAT_TIMEOUT', 'Сервер перестал отвечать.');
        return;
      }
      send(context, { type: 'ping', id: crypto.randomUUID() });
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
      retryState = recordBridgeSuccess(retryState, context.url); lastError = undefined; state = 'connected';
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
      executor.updateLease(context.connection, message.lease, message.sessionGroup);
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

  // Sequential failover: exactly one socket at a time, chosen by chooseBridge.
  function ensureConnected() {
    if (!desired || current || !config.serverUrls.length || !config.deviceKey) return;
    clearReconnect();
    const choice = chooseBridge(config.serverUrls, retryState, now());
    if (choice.url === undefined) { scheduleReconnect(choice.waitMs); return; }
    openSocket(choice.url);
  }
  function openSocket(url) {
    state = 'connecting';
    let socket;
    try { socket = new WebSocket(url); }
    catch {
      lastError = { code: 'CONNECTION_FAILED', message: 'Не удалось открыть соединение с сервером.' };
      retryState = recordBridgeFailure(retryState, url, now(), random);
      ensureConnected(); return;
    }
    const context = { url, socket, deviceKey: config.deviceKey, closed: false, authenticated: false,
      lastReceived: now(), inflight: new Set(), seen: new Set(), messagePump: Promise.resolve() };
    current = context;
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
        lastError = { code: 'AUTHENTICATION_FAILED', message: 'Сервер не принял ключ подключения.' };
      }
      endContext(context, true);
    };
  }

  async function applyConfiguration(options = {}) {
    let next;
    try { next = await loadConfiguration(options); }
    catch (error) {
      if (current) closeContext(current);
      config = { serverUrl: '', deviceKey: '', browserLabel: '' };
      clearReconnect(); state = 'unconfigured';
      config = { serverUrl: '', serverUrls: [], deviceKey: '', browserLabel: '' };
      lastError = error instanceof ExecutorError ? serializeError(error) :
        { code: 'CONFIGURATION_FAILED', message: 'Не удалось прочитать настройки расширения.' };
      return getStatus();
    }
    const keyChanged = next.deviceKey !== config.deviceKey || next.browserLabel !== config.browserLabel;
    const activeRemoved = Boolean(current) && !next.serverUrls.includes(current.url);
    config = next;
    retryState = keyChanged ? {} : pruneRetryState(retryState, next.serverUrls);
    if (keyChanged || activeRemoved) {
      clearReconnect();
      if (current) closeContext(current);
    }
    if (!config.serverUrls.length || !config.deviceKey) {
      if (current) closeContext(current);
      clearReconnect(); state = 'unconfigured';
    } else if (desired) ensureConnected();
    return getStatus();
  }

  function reconfigure(options = {}) {
    configurationWork = configurationWork.catch(() => {}).then(() => applyConfiguration(options));
    return configurationWork;
  }
  async function start() {
    desired = true;
    await pageScripts.start();
    try { await chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }); } catch { /* older Chrome */ }
    await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
    return reconfigure({ refreshBootstrap: true });
  }
  function reconnect() {
    clearReconnect();
    retryState = {};
    if (current) closeContext(current);
    clearReconnect();
    return start();
  }
  function stop() {
    desired = false;
    clearReconnect();
    if (current) closeContext(current);
    state = 'stopped';
  }
  function dispose() { stop(); connectedListeners.clear(); pageScripts.dispose(); executor.dispose(); }

  return { start, stop, reconfigure, reconnect, ensureConnected, getStatus, emitEvent, onConnected, dispose };
}
