import './ws-runtime.mjs';
import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync, mkdirSync, openSync, closeSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createBrowserService } from './browser.mjs';
import { normalizeExtensionProfiles } from './extension-manager.mjs';
import { TaskStore } from './tasks.mjs';
import { startWalCheckpointer } from './wal-checkpointer.mjs';
import { createMcpRuntime } from './mcp.mjs';
import { createMcpHttp } from './mcp-http.mjs';
import { SERVER_INFO } from './mcp-wire.mjs';
import { DEFAULT_COMMAND_RETENTION_MS, PRUNE_BATCH, shouldContinuePrune } from './command-retention.mjs';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const hash = value => createHash('sha256').update(value).digest();

export function normalizeConfig(input, { baseDir = process.cwd() } = {}) {
  const host = input.host ?? '127.0.0.1';
  const port = input.port ?? 17865;
  if (typeof host !== 'string' || !host || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid server host or port');
  if (typeof input.stateDir !== 'string' || !input.stateDir) throw new Error('config.stateDir is required');
  if (!/^[0-9a-f]{64}$/i.test(input.deviceKey ?? '')) throw new Error('config.deviceKey must contain 64 hexadecimal characters');
  const credentials = [{ id: 'owner', token: input.bearerToken }, ...(input.tokens ?? [])];
  if (!Array.isArray(input.tokens ?? [])) throw new Error('config.tokens must be an array');
  const seenIds = new Set();
  for (const entry of credentials) {
    if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(entry.id ?? '') || seenIds.has(entry.id)) throw new Error('Credential IDs must be unique');
    seenIds.add(entry.id);
    if (typeof entry.token !== 'string' || entry.token.length < 32 || /\s/.test(entry.token)) throw new Error('Each bearer token must contain at least 32 non-whitespace characters');
  }
  if (input.publicUrl !== undefined) {
    const url = new URL(input.publicUrl);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) throw new Error('publicUrl must use HTTPS outside loopback');
  }
  return {
    ...input, version: 1, host, port, credentials,
    stateDir: isAbsolute(input.stateDir) ? input.stateDir : resolve(baseDir, input.stateDir),
    mcpPath: input.mcpPath ?? '/mcp', bridgePath: input.bridgePath ?? '/bridge',
    requestTimeoutMs: input.requestTimeoutMs ?? 60000,
    leaseTtlMs: input.leaseTtlMs ?? (process.env.BEZBROWSER_LEASE_TTL_MS === undefined ? undefined : Number(process.env.BEZBROWSER_LEASE_TTL_MS)),
    extensionProfiles: normalizeExtensionProfiles(input.extensionProfiles),
  };
}

export function loadConfig(filename) {
  const path = resolve(filename);
  if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) {
    throw new Error(`Config must be private (chmod 600): ${path}`);
  }
  return normalizeConfig(JSON.parse(readFileSync(path, 'utf8')), { baseDir: dirname(path) });
}

// Fail open: a prune failure is reported through onError and never stops the server.
function pruneCommandReceipts(store, onError) {
  try {
    const started = performance.now();
    let deleted, passes = 0;
    do {
      deleted = store.pruneCommands({ now: Date.now(), retentionMs: DEFAULT_COMMAND_RETENTION_MS, batch: PRUNE_BATCH });
      passes++;
    } while (shouldContinuePrune({ deleted, batch: PRUNE_BATCH, passes, elapsedMs: performance.now() - started }));
  } catch (error) { onError(error); }
}

function acquireStateLock(stateDir) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const filename = join(stateDir, 'daemon.lock');
  const identity = JSON.stringify({ pid: process.pid, nonce: randomUUID(), owner: process.argv.slice(1).join(' ') });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(filename, 'wx', 0o600);
      try { writeFileSync(fd, identity); } finally { closeSync(fd); }
      return () => { try { if (readFileSync(filename, 'utf8') === identity) unlinkSync(filename); } catch {} };
    } catch (error) {
      if (error.code !== 'EEXIST' || attempt) throw new Error(`Cannot own state directory: ${error.message}`);
      let previous;
      try { previous = JSON.parse(readFileSync(filename, 'utf8')); }
      catch { throw new Error(`State directory has an unreadable owner lock: ${filename}`); }
      let alive = true;
      try { process.kill(previous.pid, 0); }
      catch (check) { if (check.code === 'ESRCH') alive = false; }
      if (alive && process.platform === 'linux') {
        try {
          const command = readFileSync(`/proc/${previous.pid}/cmdline`, 'utf8').replaceAll('\0', ' ');
          const knownOwner = typeof previous.owner === 'string' && previous.owner.trim();
          const matchesOwner = knownOwner && command.includes(knownOwner);
          const looksLikeBezbrowser = command.includes('bezbrowser') || command.includes('src/cli.mjs');
          if (!matchesOwner && !looksLikeBezbrowser) alive = false;
        } catch { /* Keep the conservative live-process result when /proc is unavailable. */ }
      }
      if (alive) throw new Error(`State directory is already owned by process ${previous.pid}`);
      unlinkSync(filename);
    }
  }
  throw new Error('Could not acquire daemon state');
}

function authenticate(request, config) {
  const authorization = request.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return;
  const token = authorization.slice(7);
  if (token.length > 4096) return;
  const digest = hash(token);
  const credential = config.credentials.find(item => timingSafeEqual(hash(item.token), digest));
  if (!credential) return;
  const clientId = request.headers.get('x-bezbrowser-client-id');
  if (clientId !== null && !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(clientId)) {
    throw Object.assign(new Error('Invalid X-Bezbrowser-Client-Id'), { status: 400 });
  }
  // With a shared credential, clientId is a coordination namespace. It is
  // not an additional authentication boundary or proof of agent identity.
  const principal = clientId ? `${credential.id}/client:${clientId}` : credential.id;
  return { principal, authInfo: { token, clientId: credential.id, scopes: [], extra: { principal } } };
}

function boundaryAllowed(request, config, actualPort) {
  const allowedHosts = new Set([
    `127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`,
    `${config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host}:${actualPort}`,
    ...(config.publicUrl ? [new URL(config.publicUrl).host] : []),
    ...(config.allowedHosts ?? []),
  ]);
  const host = request.headers.get('host') ?? new URL(request.url).host;
  if (!allowedHosts.has(host)) return false;
  const origin = request.headers.get('origin');
  if (origin === null) return true;
  const origins = new Set([
    `http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`, `http://[::1]:${actualPort}`,
    ...(config.publicUrl ? [new URL(config.publicUrl).origin] : []),
    ...(config.allowedOrigins ?? []),
  ]);
  return origins.has(origin);
}

export async function startServer(input, { service: suppliedService, onError = error => process.stderr.write(`[bezbrowser] ${error.message}\n`) } = {}) {
  const config = normalizeConfig(input);
  let service, tasks, mcp, unlock, checkpointer, closed = false, closing, pruneTimer;
  const httpServer = createServer(toNodeHandler({
    async fetch(request) {
      const actualPort = httpServer.address()?.port ?? config.port;
      if (!boundaryAllowed(request, config, actualPort)) return Response.json({ error: 'Host or Origin not allowed' }, { status: 403 });
      const path = new URL(request.url).pathname;
      if (path === '/health' && request.method === 'GET') {
        return Response.json({ ok: Boolean(mcp), service: SERVER_INFO.name, version: SERVER_INFO.version }, { status: mcp ? 200 : 503 });
      }
      if (path !== config.mcpPath) return Response.json({ error: 'Not found' }, { status: 404 });
      if (!mcp) return Response.json({ error: 'Server is starting' }, { status: 503 });
      let identity;
      try { identity = authenticate(request, config); }
      catch (error) { return Response.json({ error: error.message }, { status: error.status ?? 400 }); }
      if (!identity) return Response.json({ error: 'Valid bearer token required' }, {
        status: 401, headers: { 'www-authenticate': 'Bearer realm="bezbrowser"', 'cache-control': 'no-store' },
      });
      try {
        const response = await mcp.fetch(request, identity);
        response.headers.set('cache-control', 'no-store');
        return response;
      } catch (error) {
        if (!request.signal.aborted) onError(error);
        return Response.json({ error: 'MCP request failed' }, { status: 500 });
      }
    },
  }));
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 15000;
  httpServer.on('clientError', (_error, socket) => { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
  const closeHttp = () => new Promise(resolveClose => {
    httpServer.close(resolveClose);
    httpServer.closeIdleConnections();
  });
  try {
    // Reserve the listener before opening state. A duplicate start must not
    // invalidate another daemon's live leases during service construction.
    await new Promise((resolveListen, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(config.port, config.host, () => { httpServer.off('error', reject); resolveListen(); });
    });
    unlock = acquireStateLock(config.stateDir);
    service = suppliedService ?? createBrowserService({ stateDir: config.stateDir, deviceKey: config.deviceKey,
      requestTimeoutMs: config.requestTimeoutMs, leaseTtlMs: config.leaseTtlMs, extensionProfiles: config.extensionProfiles });
    tasks = new TaskStore({ stateDir: config.stateDir });
    // Checkpoints run on a worker thread so the event loop never waits on an fsync.
    checkpointer = startWalCheckpointer({ dbPath: join(config.stateDir, 'browser.sqlite'), onError });
    tasks.on('schedulerError', onError);
    const runtime = createMcpRuntime({ service, tasks, onError });
    mcp = createMcpHttp({ runtime, onError });
    service.bridge.attach(httpServer, { path: config.bridgePath });
    pruneTimer = setInterval(() => { try { tasks.prune(); service.accounts?.purge(); } catch (error) { onError(error); } pruneCommandReceipts(service.store, onError); }, 60000);
    pruneTimer.unref();
  } catch (error) {
    await mcp?.close().catch(() => {});
    await checkpointer?.close().catch(() => {});
    await service?.close().catch(() => {});
    await tasks?.close().catch(() => {});
    await closeHttp();
    unlock?.();
    throw error;
  }
  return {
    httpServer, service, tasks, mcp, config,
    get address() { return httpServer.address(); },
    close() {
      if (closing) return closing;
      closing = (async () => {
        if (closed) return;
        closed = true;
        clearInterval(pruneTimer);
        await checkpointer?.close();
        await mcp.close();
        await service.close();
        await tasks.close();
        await closeHttp();
        unlock();
      })();
      return closing;
    },
  };
}
