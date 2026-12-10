import { createMcpHandler, classifyInboundRequest, InMemoryServerEventBus } from '@modelcontextprotocol/server';
import { TaskSubscriptions } from './mcp-subscriptions.mjs';
import { PROTOCOL_VERSION } from './mcp-wire.mjs';

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function rpcError(status, id, code, message, data) {
  return Response.json({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } }, { status });
}

async function readBody(request) {
  if (!request.body) return undefined;
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) throw Object.assign(new Error('Request too large'), { status: 413 });
  const reader = request.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        throw Object.assign(new Error('Request too large'), { status: 413 });
      }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createMcpHttp({ runtime, onError = () => {} }) {
  const bus = new InMemoryServerEventBus(onError);
  const sdk = createMcpHandler(context => runtime.createServer({
    ...context, principal: context.authInfo?.extra?.principal ?? 'owner',
  }), { legacy: 'stateless', bus, onerror: onError });
  const subscriptions = new TaskSubscriptions({ runtime, bus, onError });
  const unsubscribeResources = runtime.service.resources?.subscribe(event => bus.publish(event));

  return {
    notify: sdk.notify,
    async fetch(request, { principal = 'owner', authInfo } = {}) {
      const verified = authInfo ?? { token: '', clientId: principal, scopes: [], extra: { principal } };
      let body;
      if (request.method === 'POST') {
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          return rpcError(415, null, -32600, 'Use application/json');
        }
        try { body = await readBody(request); }
        catch (error) { return rpcError(error.status ?? 400, null, -32700, error.status ? error.message : 'Invalid JSON'); }
      }
      if (body?.method === 'subscriptions/listen') {
        const route = classifyInboundRequest({ httpMethod: request.method, body,
          protocolVersionHeader: request.headers.get('mcp-protocol-version') ?? undefined,
          mcpMethodHeader: request.headers.get('mcp-method') ?? undefined,
          mcpNameHeader: request.headers.get('mcp-name') ?? undefined });
        if (route.kind === 'modern' && route.messageKind === 'request') {
          if (route.classification.revision !== PROTOCOL_VERSION) {
            return rpcError(400, body.id, -32022, 'Unsupported protocol version',
              { supported: [PROTOCOL_VERSION], requested: route.classification.revision });
          }
          if (!request.headers.has('mcp-protocol-version') || !request.headers.has('mcp-method')) {
            return rpcError(400, body.id, -32020, 'MCP-Protocol-Version and Mcp-Method headers are required');
          }
          if (!request.headers.get('accept')?.includes('text/event-stream')) {
            return rpcError(406, body.id, -32600, 'Subscriptions require Accept: text/event-stream');
          }
          return subscriptions.serve(request, route, { principal, authInfo: verified });
        }
      }
      return sdk.fetch(request, { parsedBody: body, authInfo: verified });
    },
    async close() {
      unsubscribeResources?.();
      await subscriptions.close();
      await sdk.close();
    },
  };
}
