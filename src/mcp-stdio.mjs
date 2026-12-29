import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const MAX_LINE_BYTES = 4 * 1024 * 1024;
/** Pure: the call that only listens, for up to 25 s. */
export const isChatWait = params => params?.name === 'browser_chat' && params.arguments?.action === 'wait';

export const MAX_STDIO_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_PENDING = 1024;

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/** A stdio connection forwards to the same daemon and durable owner as HTTP.
 * It does not construct another browser service or open a second task ledger. */
export async function runStdio({ url, token, clientId = randomUUID(), sessionId = process.env.CODEX_THREAD_ID || randomUUID(),
  input = process.stdin, output = process.stdout, signal, fetchImpl = fetch }) {
  const endpoint = new URL(url);
  const pending = new Map();
  const activeControllers = new Set();
  const jobs = new Set();
  let closing = false;
  let failure;
  let legacyVersion;
  let sharedClient = false;
  let outputBlocked = false;
  let queuedOutputBytes = 0;
  let queuedWriters = 0;
  const drainWaiters = new Set();
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  const wakeWriters = () => {
    outputBlocked = false;
    for (const finish of [...drainWaiters]) finish();
  };
  const waitForDrain = requestSignal => new Promise(resolve => {
    const finish = () => {
      drainWaiters.delete(finish);
      requestSignal?.removeEventListener('abort', finish);
      resolve();
    };
    drainWaiters.add(finish);
    requestSignal?.addEventListener('abort', finish, { once: true });
    if (closing || requestSignal?.aborted || !outputBlocked) finish();
  });
  // One shared drain gate prevents independent subscription streams from each
  // filling stdout while it is backpressured. Waiting frames are byte/count
  // bounded, and cancellation removes its waiter instead of retaining a chain
  // of promises until the consumer starts reading again.
  const write = async (message, requestSignal) => {
    if (closing || requestSignal?.aborted || output.destroyed) return false;
    const line = `${JSON.stringify(message)}\n`;
    const bytes = Buffer.byteLength(line);
    const bufferedBytes = output.writableLength ?? 0;
    if (bytes - 1 > MAX_STDIO_FRAME_BYTES || bufferedBytes + queuedOutputBytes + bytes > MAX_STDIO_FRAME_BYTES + 1 || queuedWriters >= MAX_PENDING) {
      stop(new Error('MCP stdio output buffer exceeded; reconnect and reconcile current state'));
      return false;
    }
    queuedOutputBytes += bytes; queuedWriters++;
    let written = false;
    try {
      while (outputBlocked && !closing && !requestSignal?.aborted) await waitForDrain(requestSignal);
      if (closing || requestSignal?.aborted || output.destroyed) return false;
      // Once written the Writable owns these bytes. Its writableLength keeps
      // them in the global budget even if this request is later cancelled.
      queuedOutputBytes -= bytes; written = true;
      if (!output.write(line)) {
        outputBlocked = true;
        await waitForDrain(requestSignal);
      }
      return !closing && !requestSignal?.aborted;
    } catch (error) {
      stop(error?.code === 'EPIPE' ? undefined : error);
      return false;
    } finally { if (!written) queuedOutputBytes -= bytes; queuedWriters--; }
  };
  const emit = async (message, requestSignal) => {
    if (message?.result?.protocolVersion) legacyVersion = message.result.protocolVersion;
    return write(message, requestSignal);
  };

  async function receiveSse(response, requestSignal) {
    if (!response.body) return;
    const reader = response.body.getReader();
    const cancelRead = () => { void reader.cancel(requestSignal.reason).catch(() => {}); };
    requestSignal.addEventListener('abort', cancelRead, { once: true });
    if (requestSignal.aborted) cancelRead();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!closing && !requestSignal.aborted) {
        const next = await reader.read();
        buffer += decoder.decode(next.value ?? new Uint8Array(), { stream: !next.done });
        let match;
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          const event = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).replace(/^ /, '')).join('\n');
          if (Buffer.byteLength(data) > MAX_STDIO_FRAME_BYTES) throw new Error('MCP response frame exceeds 64 MiB');
          if (data && !await emit(JSON.parse(data), requestSignal)) return;
        }
        if (Buffer.byteLength(buffer) > MAX_STDIO_FRAME_BYTES) throw new Error('MCP response frame exceeds 64 MiB');
        if (next.done) break;
      }
    } finally {
      requestSignal.removeEventListener('abort', cancelRead);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function forward(message) {
    if (closing) return;
    const isRequest = Object.hasOwn(message, 'id');
    const key = isRequest ? JSON.stringify(message.id) : undefined;
    if (message.method === 'notifications/cancelled' && message.params?.requestId !== undefined) {
      pending.get(JSON.stringify(message.params.requestId))?.abort(new Error('Client cancelled request'));
      return;
    }
    if (key !== undefined && pending.has(key)) { await write(rpcError(message.id, -32600, 'Duplicate in-flight request ID')); return; }
    if (pending.size >= MAX_PENDING) { if (isRequest) await write(rpcError(message.id, -32603, 'Too many in-flight requests')); return; }
    const controller = new AbortController();
    activeControllers.add(controller);
    if (key !== undefined) pending.set(key, controller);
    const meta = message.params?._meta;
    const version = meta?.['io.modelcontextprotocol/protocolVersion'];
    if (message.method === 'initialize' || message.method === 'server/discover') {
      const info = message.params?.clientInfo ?? meta?.['io.modelcontextprotocol/clientInfo'];
      // GPTAdmin multiplexes unrelated callers onto this one stdio child.
      sharedClient = info?.name === 'shellmcp-go';
    }
    const modern = typeof version === 'string' && version >= '2026-07-28';
    const headers = {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`, 'x-bezbrowser-client-id': clientId,
      ...(sharedClient ? { 'x-bezbrowser-session-mode': 'shared' } : { 'x-bezbrowser-session-id': sessionId }),
      ...(version || legacyVersion ? { 'mcp-protocol-version': version ?? legacyVersion } : {}),
    };
    if (modern || message.method === 'server/discover') {
      headers['mcp-method'] = message.method;
      const name = message.method.startsWith('tasks/') ? message.params?.taskId
        : message.method === 'resources/read' ? message.params?.uri : message.params?.name;
      if (typeof name === 'string') headers['mcp-name'] = name;
    }
    try {
      const response = await fetchImpl(endpoint, { method: 'POST', headers,
        body: JSON.stringify(message), signal: controller.signal });
      if (response.status === 202 || response.status === 204) return;
      if (response.headers.get('content-type')?.includes('text/event-stream')) {
        await receiveSse(response, controller.signal);
        return;
      }
      const text = await response.text();
      let decoded;
      try { decoded = JSON.parse(text); } catch {}
      if (decoded?.jsonrpc === '2.0') await emit(decoded, controller.signal);
      else if (isRequest) await write(rpcError(message.id, -32000,
        response.status === 401 ? 'bezbrowser daemon rejected the configured bearer token'
          : `bezbrowser daemon returned HTTP ${response.status}`), controller.signal);
    } catch (error) {
      if (!controller.signal.aborted && isRequest) {
        await write(rpcError(message.id, -32000, `Cannot reach bezbrowser daemon at ${endpoint.origin}${endpoint.pathname}: ${error.message}`), controller.signal);
      }
    } finally { activeControllers.delete(controller); if (key !== undefined) pending.delete(key); }
  }

  let toolChain = Promise.resolve();
  const stop = error => {
    if (closing) return;
    if (error instanceof Error) failure = error;
    closing = true;
    for (const controller of activeControllers) controller.abort(new Error('Stdio connection closed'));
    wakeWriters();
    lines.close();
  };
  const onAbort = () => stop();
  signal?.addEventListener('abort', onAbort, { once: true });
  const onOutputError = error => stop(error.code === 'EPIPE' ? undefined : error);
  const onOutputClose = () => stop();
  output.on('error', onOutputError);
  output.on('drain', wakeWriters);
  output.on('close', onOutputClose);
  try {
    await new Promise(resolve => {
      lines.on('line', line => {
        if (closing || !line.trim()) return;
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) { void write(rpcError(null, -32600, 'MCP request exceeds 4 MiB')); return; }
        let message;
        try { message = JSON.parse(line); }
        catch { void write(rpcError(null, -32700, 'Invalid JSON')); return; }
        if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
          void write(rpcError(message?.id, -32600, 'Expected a JSON-RPC request or notification')); return;
        }
        // Cancellation must remain usable even when every ordinary call slot is
        // occupied. Bound queued tools too, before they enter the serial chain.
        if (message.method !== 'notifications/cancelled' && jobs.size >= MAX_PENDING) {
          stop(new Error('MCP stdio pending request limit exceeded'));
          return;
        }
        // Tool calls piped on one stdin run in the order they were written, so a
        // claim, type and key sequence behaves like a script. Other requests
        // (cancellation, task polling) are never queued behind a tool call, and
        // no tool call waits behind the long wait for a person's chat message.
        const job = message.method === 'tools/call' && !isChatWait(message.params)
          ? (toolChain = toolChain.then(() => forward(message), () => forward(message)))
          : forward(message);
        jobs.add(job);
        void job.then(() => jobs.delete(job), () => jobs.delete(job));
      });
      lines.once('close', () => { stop(); resolve(); });
      if (signal?.aborted) stop();
    });
    await Promise.allSettled([...jobs]);
    if (failure) throw failure;
  } finally {
    stop();
    signal?.removeEventListener('abort', onAbort);
    output.off('error', onOutputError);
    output.off('drain', wakeWriters);
    output.off('close', onOutputClose);
  }
}
