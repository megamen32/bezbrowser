import './ws-runtime.mjs';
import { EventEmitter } from 'node:events';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { BrowserError, fail } from './leases.mjs';

const hmac = (key, message) => createHmac('sha256', key).update(message).digest('hex');
const equal = (a, b) => typeof a === 'string' && /^[0-9a-f]{64}$/i.test(a) &&
  timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export class BrowserBridge extends EventEmitter {
  constructor({ deviceKey, requestTimeoutMs = 60000, onCommand, onOutcome }) {
    super({ captureRejections: true });
    if (typeof deviceKey !== 'string' || deviceKey.length < 32) fail('CONFIG_ERROR', 'A deviceKey with at least 32 characters is required.');
    this.deviceKey = deviceKey; this.requestTimeoutMs = requestTimeoutMs;
    this.onCommand = onCommand; this.onOutcome = onOutcome;
    this.connections = new Map(); this.pending = new Map();
    this.on('error', error => this.reportError('EVENT_HANDLER_FAILED', 'A browser bridge event handler failed.', null, error));
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
    this.wss.on('connection', socket => this.accept(socket));
    this.timer = setInterval(() => this.heartbeat(), 20000); this.timer.unref();
  }

  attach(server, { path = '/bridge' } = {}) {
    this.httpServer = server;
    this.upgrade = (req, socket, head) => {
      let pathname; try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { socket.destroy(); return; }
      if (pathname !== path) { socket.destroy(); return; }
      this.wss.handleUpgrade(req, socket, head, ws => this.wss.emit('connection', ws, req));
    };
    server.on('upgrade', this.upgrade);
  }

  send(connection, frame) {
    if (connection.socket.readyState !== WebSocket.OPEN) fail('BROWSER_OFFLINE', 'Browser connection is not open.');
    connection.socket.send(JSON.stringify(frame));
  }

  reportError(code, message, connection, cause) {
    const safe = { code, message,
      ...(connection ? { browserId: connection.browserId, epoch: connection.epoch } : {}),
      ...(cause ? { errorName: typeof cause.name === 'string' ? cause.name : 'Error' } : {}) };
    // Diagnostics never contain the raw frame, authentication proof or device key.
    // Consumers may inspect the original Error in memory; the default stderr report
    // deliberately logs only the safe fields above.
    const write = diagnostic => console.error(`[bezbrowser.bridge] ${JSON.stringify(diagnostic)}`);
    const listeners = this.rawListeners('protocolError');
    if (!listeners.length) { write(safe); return; }
    for (const listener of listeners) {
      try {
        Promise.resolve(listener.call(this, { ...safe, ...(cause ? { cause } : {}) })).catch(() =>
          write({ code: 'DIAGNOSTIC_HANDLER_FAILED', message: 'A protocolError observer rejected.', originalCode: code }));
      } catch {
        write({ code: 'DIAGNOSTIC_HANDLER_FAILED', message: 'A protocolError observer threw.', originalCode: code });
      }
    }
  }

  accept(socket) {
    const nonce = randomBytes(32).toString('base64url');
    let connection = null;
    const timer = setTimeout(() => socket.close(1008, 'authentication_timeout'), 10000); timer.unref();
    socket.send(JSON.stringify({ type: 'challenge', protocol: 1, nonce }));
    const rejectFrame = (code, message, closeCode, reason, error) => {
      this.reportError(code, message, connection, error);
      if (connection) {
        try { this.disconnect(connection, message); }
        catch (failure) { this.reportError('DISCONNECT_HANDLER_FAILED', 'A browser disconnect handler failed.', connection, failure); }
      }
      socket.close(closeCode, reason);
    };
    socket.on('message', raw => {
      let message;
      try { message = JSON.parse(raw.toString()); }
      catch (error) { rejectFrame('INVALID_JSON', 'A browser frame contained invalid JSON.', 1007, 'invalid_json', error); return; }
      if (!isRecord(message) || typeof message.type !== 'string' || !message.type) {
        rejectFrame('INVALID_MESSAGE', 'A browser frame must be an object with a message type.', 1008, 'invalid_message'); return;
      }
      try {
      if (!connection) {
        const idOk = typeof message.browserId === 'string' && /^[\w.-]{1,128}$/.test(message.browserId);
        const bootOk = typeof message.bootId === 'string' && /^[\w.-]{1,128}$/.test(message.bootId);
        if (message.type !== 'hello' || message.protocol !== 1 || !idOk || !bootOk ||
          !equal(message.proof, hmac(this.deviceKey, `bezbrowser:v1:${nonce}:${message.browserId}:${message.bootId}`))) {
          rejectFrame('AUTHENTICATION_FAILED', 'A browser authentication attempt failed.', 1008, 'authentication_failed'); return;
        }
        clearTimeout(timer);
        const previous = this.connections.get(message.browserId);
        connection = { socket, browserId: message.browserId, browserLabel: String(message.browserLabel || '').slice(0,256),
          bootId: message.bootId, extensionVersion: String(message.extensionVersion || ''),
          runtimeCodeVersion: typeof message.runtimeCodeVersion === 'string' ? message.runtimeCodeVersion.slice(0, 64) : undefined,
          userScripts: message.userScripts === 'available' ? 'available' : 'disabled',
          routeLabelsVersion: message.routeLabelsVersion === 1 ? 1 : undefined,
          epoch: randomUUID(), connectedAt: Date.now(), lastSeen: Date.now() };
        if (previous) {
          this.disconnect(previous, 'Browser connection replaced; an in-flight outcome may be unknown.');
          previous.socket.close(1012, 'superseded');
        }
        this.connections.set(connection.browserId, connection);
        this.send(connection, { type: 'welcome', protocol: 1, epoch: connection.epoch,
          proof: hmac(this.deviceKey, `bezbrowser:v1:welcome:${nonce}:${connection.browserId}:${connection.bootId}:${connection.epoch}`) });
        this.emit('connected', this.publicConnection(connection));
        return;
      }
      if (this.connections.get(connection.browserId) !== connection) return;
      connection.lastSeen = Date.now();
      if (message.type === 'ping') { this.send(connection, { type: 'pong', id: message.id }); return; }
      if (message.type === 'pong') return;
      if (message.epoch !== connection.epoch) return;
      if (message.type === 'event') {
        if (typeof message.event !== 'string' || !message.event) {
          rejectFrame('INVALID_EVENT', 'A browser event must have an event name.', 1008, 'invalid_event'); return;
        }
        this.emit('browserEvent', { browserId: connection.browserId, epoch: connection.epoch, event: message.event, data: message.data });
      } else if (message.type === 'result') {
        const hasResult = Object.hasOwn(message, 'result');
        const hasError = Object.hasOwn(message, 'error');
        if (typeof message.id !== 'string' || !message.id || hasResult === hasError ||
          (hasError && (!isRecord(message.error) || typeof message.error.code !== 'string' || typeof message.error.message !== 'string'))) {
          rejectFrame('INVALID_RESULT', 'A browser result must contain a command id and either result or error.', 1008, 'invalid_result'); return;
        }
        const pending = this.pending.get(message.id);
        if (!pending || pending.connection !== connection) return;
        const error = message.error ? new BrowserError(message.error.code || 'EXECUTOR_ERROR', message.error.message || 'Browser operation failed.',
          { ...(isRecord(message.error.details) ? message.error.details :
            message.error.details === undefined ? {} : { details: message.error.details }), commandId: message.id }) : null;
        pending.finish(message.result, error);
      } else {
        rejectFrame('INVALID_MESSAGE_TYPE', 'An authenticated browser sent an unsupported frame type.', 1008, 'invalid_message_type');
      }
      } catch (error) {
        rejectFrame('FRAME_PROCESSING_FAILED', 'Processing a browser frame failed.', 1011, 'frame_processing_failed', error);
      }
    });
    socket.on('close', () => {
      clearTimeout(timer);
      if (connection) {
        try { this.disconnect(connection, 'Browser disconnected after dispatch.'); }
        catch (error) { this.reportError('DISCONNECT_HANDLER_FAILED', 'A browser disconnect handler failed.', connection, error); }
      }
    });
    socket.on('error', error => {
      this.reportError('SOCKET_ERROR', 'A browser WebSocket failed.', connection, error);
      if (connection) {
        try { this.disconnect(connection, 'Browser socket failed after dispatch.'); }
        catch (failure) { this.reportError('DISCONNECT_HANDLER_FAILED', 'A browser disconnect handler failed.', connection, failure); }
      }
    });
  }

  publicConnection(c) {
    return { browserId: c.browserId, browserLabel: c.browserLabel, bootId: c.bootId, epoch: c.epoch,
      extensionVersion: c.extensionVersion, runtimeCodeVersion: c.runtimeCodeVersion, userScripts: c.userScripts, ...(c.routeLabelsVersion ? { routeLabelsVersion: c.routeLabelsVersion } : {}), connectedAt: c.connectedAt, lastSeen: c.lastSeen, status: 'connected' };
  }

  list() { return [...this.connections.values()].map(c => this.publicConnection(c)); }

  resolve(browserId) {
    if (browserId) {
      const c = this.connections.get(browserId);
      if (!c) fail('BROWSER_OFFLINE', 'The requested browser is not connected.', { browserId });
      return c;
    }
    if (this.connections.size !== 1) fail(this.connections.size ? 'BROWSER_REQUIRED' : 'BROWSER_OFFLINE',
      this.connections.size ? 'Choose an explicit browserId from browser_status.' : 'No bezbrowser extension is connected.', { browsers: this.list() });
    return this.connections.values().next().value;
  }

  setLease(browserId, lease, sessionGroup) {
    const c = this.resolve(browserId);
    this.send(c, { type: 'lease', epoch: c.epoch, lease, ...(sessionGroup ? { sessionGroup } : {}) });
  }

  command({ browserId, operation, args = {}, lease, sessionGroup, signal, taskId, requestId, requestHash, principal = 'owner', timeoutMs, recordReceipt = true }) {
    if (signal?.aborted) return Promise.reject(new BrowserError('ABORTED', 'Operation was cancelled before dispatch.', { dispatched: false }));
    const connection = this.resolve(browserId);
    const id = randomUUID(); const duration = timeoutMs ?? this.requestTimeoutMs;
    if (lease) this.setLease(connection.browserId, lease);
    return new Promise((resolve, reject) => {
      let timer; let sent = false;
      const abort = () => {
        if (sent && this.connections.get(connection.browserId) === connection) {
          try { this.send(connection, { type: 'cancel', id, epoch: connection.epoch }); } catch {}
        }
        // Chrome may already have accepted a CDP operation. Do not call that rollback or confirmed cancellation.
        finish(undefined, new BrowserError(sent ? 'OUTCOME_UNKNOWN' : 'ABORTED',
          sent ? 'Cancellation requested after dispatch; the action may already have taken effect.' : 'Cancelled before dispatch.',
          { commandId: id, outcomeUnknown: sent, dispatched: sent, cancellationRequested: true }));
      };
      const finish = (result, error) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id); clearTimeout(timer); signal?.removeEventListener('abort', abort);
        try { if (recordReceipt) this.onOutcome?.(id, result, error); }
        catch (storeError) { error = new BrowserError('RECEIPT_WRITE_FAILED', 'Execution finished but its receipt could not be persisted.', { commandId: id, outcomeUnknown: true, cause: storeError.message }); }
        error ? reject(error) : resolve(result);
      };
      this.pending.set(id, { id, connection, operation, tabId: args.tabId, finish });
      try {
        if (recordReceipt) this.onCommand?.({ id, browserId: connection.browserId, connectionEpoch: connection.epoch,
          operation, tabId: args.tabId, taskId, requestId, requestHash, principal });
        timer = setTimeout(() => {
          try { this.send(connection, { type: 'cancel', id, epoch: connection.epoch }); } catch {}
          finish(undefined, new BrowserError('OUTCOME_UNKNOWN', 'No result arrived before the deadline; inspect the command receipt and browser before retrying.', { commandId: id, outcomeUnknown: true }));
        }, duration);
        timer.unref(); signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) { abort(); return; }
        this.send(connection, { type: 'command', id, epoch: connection.epoch, operation, args, lease, ...(sessionGroup ? { sessionGroup } : {}), deadline: Date.now() + duration });
        sent = true;
      } catch (error) { finish(undefined, error); }
    });
  }

  disconnect(connection, reason) {
    if (this.connections.get(connection.browserId) === connection) {
      this.connections.delete(connection.browserId);
      this.emit('disconnected', this.publicConnection(connection));
    }
    for (const pending of [...this.pending.values()]) {
      if (pending.connection === connection) pending.finish(undefined,
        new BrowserError('OUTCOME_UNKNOWN', reason, { commandId: pending.id, outcomeUnknown: true, browserId: connection.browserId }));
    }
  }

  heartbeat() {
    for (const c of this.connections.values()) {
      if (Date.now() - c.lastSeen > 55000) { this.disconnect(c, 'Browser heartbeat expired after dispatch.'); c.socket.terminate(); }
      else { try { this.send(c, { type: 'ping', id: randomUUID() }); } catch { c.socket.terminate(); } }
    }
  }

  async close() {
    clearInterval(this.timer);
    if (this.httpServer && this.upgrade) this.httpServer.off('upgrade', this.upgrade);
    for (const c of [...this.connections.values()]) { this.disconnect(c, 'Server is stopping.'); c.socket.terminate(); }
    for (const socket of this.wss.clients) socket.terminate();
    await new Promise(resolve => this.wss.close(resolve));
  }
}
