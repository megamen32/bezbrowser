import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const MAX_LINE_BYTES = 4 * 1024 * 1024;

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/** A stdio connection forwards to the same daemon and durable owner as HTTP.
 * It does not construct another browser service or open a second task ledger. */
export async function runStdio({ url, token, clientId = randomUUID(), sessionId = process.env.CODEX_THREAD_ID || randomUUID(),
  input = process.stdin, output = process.stdout, signal, fetchImpl = fetch }) {
  const endpoint = new URL(url);
  const pending = new Map();
  const jobs = new Set();
  let closing = false;
  let legacyVersion;
  let sharedClient = false;
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  const write = message => {
    if (!closing && !output.destroyed) output.write(`${JSON.stringify(message)}\n`);
  };
  const emit = message => {
    if (message?.result?.protocolVersion) legacyVersion = message.result.protocolVersion;
    write(message);
  };

  async function receiveSse(response) {
    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const next = await reader.read();
        buffer += decoder.decode(next.value ?? new Uint8Array(), { stream: !next.done });
        let match;
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          const event = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).replace(/^ /, '')).join('\n');
          if (data) emit(JSON.parse(data));
        }
        if (buffer.length > 64 * 1024 * 1024) throw new Error('MCP response frame exceeds 64 MiB');
        if (next.done) break;
      }
    } finally { reader.releaseLock(); }
  }

  async function forward(message) {
    const isRequest = Object.hasOwn(message, 'id');
    const key = isRequest ? JSON.stringify(message.id) : undefined;
    if (key !== undefined && pending.has(key)) { write(rpcError(message.id, -32600, 'Duplicate in-flight request ID')); return; }
    if (pending.size >= 1024) { if (isRequest) write(rpcError(message.id, -32603, 'Too many in-flight requests')); return; }
    if (message.method === 'notifications/cancelled' && message.params?.requestId !== undefined) {
      pending.get(JSON.stringify(message.params.requestId))?.abort(new Error('Client cancelled request'));
      return;
    }
    const controller = new AbortController();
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
        await receiveSse(response);
        return;
      }
      const text = await response.text();
      let decoded;
      try { decoded = JSON.parse(text); } catch {}
      if (decoded?.jsonrpc === '2.0') emit(decoded);
      else if (isRequest) write(rpcError(message.id, -32000,
        response.status === 401 ? 'bezbrowser daemon rejected the configured bearer token'
          : `bezbrowser daemon returned HTTP ${response.status}`));
    } catch (error) {
      if (!controller.signal.aborted && isRequest) {
        write(rpcError(message.id, -32000, `Cannot reach bezbrowser daemon at ${endpoint.origin}${endpoint.pathname}: ${error.message}`));
      }
    } finally { if (key !== undefined) pending.delete(key); }
  }

  let toolChain = Promise.resolve();
  const stop = () => {
    if (closing) return;
    closing = true;
    for (const controller of pending.values()) controller.abort(new Error('Stdio connection closed'));
    lines.close();
  };
  signal?.addEventListener('abort', stop, { once: true });
  const onOutputError = error => { if (error.code === 'EPIPE') stop(); else throw error; };
  output.on('error', onOutputError);
  try {
    await new Promise(resolve => {
      lines.on('line', line => {
        if (closing || !line.trim()) return;
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) { write(rpcError(null, -32600, 'MCP request exceeds 4 MiB')); return; }
        let message;
        try { message = JSON.parse(line); }
        catch { write(rpcError(null, -32700, 'Invalid JSON')); return; }
        if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
          write(rpcError(message?.id, -32600, 'Expected a JSON-RPC request or notification')); return;
        }
        // Tool calls piped on one stdin run in the order they were written, so a
        // claim, type and key sequence behaves like a script. Other requests
        // (cancellation, task polling) are never queued behind a tool call.
        const job = message.method === 'tools/call'
          ? (toolChain = toolChain.then(() => forward(message), () => forward(message)))
          : forward(message);
        jobs.add(job);
        void job.finally(() => jobs.delete(job));
      });
      lines.once('close', () => { stop(); resolve(); });
      if (signal?.aborted) stop();
    });
    await Promise.allSettled([...jobs]);
  } finally {
    stop();
    signal?.removeEventListener('abort', stop);
    output.off('error', onOutputError);
  }
}
