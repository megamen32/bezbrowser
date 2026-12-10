import { z } from 'zod/v4';
import {
  PerRequestHTTPServerTransport,
  SUBSCRIPTION_ID_META_KEY, SERVER_INFO_META_KEY,
} from '@modelcontextprotocol/server';
import { SERVER_INFO, requireTaskCapability, taskNotification, asProtocolError } from './mcp-wire.mjs';

const ListenParams = z.object({ notifications: z.object({
  taskIds: z.array(z.string().min(1)).max(1000).optional(),
  toolsListChanged: z.boolean().optional(),
  promptsListChanged: z.boolean().optional(),
  resourcesListChanged: z.boolean().optional(),
  resourceSubscriptions: z.array(z.string().min(1).max(256)).max(256).optional(),
}) });
export const SUBSCRIPTION_BUFFER_BYTES = 256 * 1024;

/** The SDK enqueues SSE bytes without observing backpressure. Drain its stream
 * into a bounded byte queue; close a slow consumer rather than retaining an
 * unbounded history. A reconnect always reconciles from authoritative state. */
export function boundedSubscriptionResponse(response, abort, { maxBytes = SUBSCRIPTION_BUFFER_BYTES } = {}) {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response;
  const reader = response.body.getReader();
  let stopped = false;
  const body = new ReadableStream({
    start(controller) {
      void (async () => {
        try {
          while (!stopped) {
            const next = await reader.read();
            if (next.done) { if (!stopped) controller.close(); break; }
            if (stopped) break;
            if (next.value.byteLength > (controller.desiredSize ?? 0)) {
              throw new Error('Subscription buffer exceeded; reconnect and reconcile current state');
            }
            controller.enqueue(next.value);
          }
        } catch (error) {
          if (!stopped) { stopped = true; controller.error(error); abort(error); }
          await reader.cancel(error).catch(() => {});
        } finally { reader.releaseLock(); }
      })();
    },
    async cancel(reason) {
      stopped = true;
      abort(reason);
      await reader.cancel(reason).catch(() => {});
    },
  }, { highWaterMark: maxBytes, size: chunk => chunk.byteLength });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** Unified resource/task listen adapter using the SDK's public per-request
 * transport. No ordinary tool call is held open and no resource is polled. */
export class TaskSubscriptions {
  constructor({ runtime, bus, maxSubscriptions = 1024, onError = () => {} }) {
    this.runtime = runtime;
    this.bus = bus;
    this.maxSubscriptions = maxSubscriptions;
    this.onError = onError;
    this.open = new Set();
  }

  async serve(request, route, { principal, authInfo }) {
    if (this.open.size >= this.maxSubscriptions) {
      return Response.json({ jsonrpc: '2.0', id: route.message.id,
        error: { code: -32603, message: 'Subscription limit reached' } });
    }
    const lifetime = new AbortController();
    const abort = reason => lifetime.abort(reason);
    const disconnected = () => abort(request.signal.reason);
    request.signal.addEventListener('abort', disconnected, { once: true });
    if (request.signal.aborted) disconnected();
    const scopedRequest = new Request(request.url, { method: request.method, headers: request.headers, signal: lifetime.signal });
    const server = this.runtime.createServer({ era: 'modern', principal, requestInfo: scopedRequest });
    server.setRequestHandler('subscriptions/listen', { params: ListenParams, result: z.object({}) }, async (params, context) => {
      const taskIds = [...new Set(params.notifications.taskIds ?? [])];
      if (taskIds.length) requireTaskCapability(context);
      try { for (const id of taskIds) this.runtime.tasks.get(id, principal); }
      catch (error) { throw asProtocolError(error); }
      const resources = this.runtime.service.resources;
      const uris = resources ? [...new Set(params.notifications.resourceSubscriptions ?? [])] : [];
      for (const uri of uris) resources.validate(uri);
      const selectedTasks = new Set(taskIds), selectedResources = new Set(uris);
      const meta = { [SUBSCRIPTION_ID_META_KEY]: context.mcpReq.id };
      const honored = {
        ...(taskIds.length ? { taskIds } : {}),
        ...(params.notifications.toolsListChanged ? { toolsListChanged: true } : {}),
        ...(resources && params.notifications.resourcesListChanged ? { resourcesListChanged: true } : {}),
        ...(uris.length ? { resourceSubscriptions: uris } : {}),
      };
      let ready = false, stopped = false, flushing = false;
      // One latest invalidation/state per selected URI/task. Filter cardinality
      // bounds this map; an event burst cannot add an unbounded promise chain.
      const pending = new Map();
      const flush = async () => {
        if (!ready || stopped || flushing) return;
        flushing = true;
        try {
          while (!stopped && pending.size) {
            const [key, message] = pending.entries().next().value;
            pending.delete(key);
            const notification = typeof message === 'function' ? message() : message;
            if (Buffer.byteLength(JSON.stringify(notification)) > SUBSCRIPTION_BUFFER_BYTES / 2) {
              throw new Error('Subscription notification too large; reread the resource or task');
            }
            await context.mcpReq.notify(notification);
          }
        } catch (error) {
          stopped = true;
          pending.clear();
          abort(error);
          this.onError(error);
        } finally { flushing = false; }
      };
      const enqueue = (key, message) => {
        if (stopped) return;
        pending.set(key, message);
        void flush();
      };
      const onTask = event => {
        if (event.owner !== principal || !selectedTasks.has(event.task.taskId)) return;
        enqueue(`task:${event.task.taskId}`, () => ({ method: 'notifications/tasks',
          params: { ...taskNotification(event.task), _meta: meta } }));
      };
      this.runtime.tasks.on('task', onTask);
      const unsubscribeBus = this.bus.subscribe(event => {
        if (honored.toolsListChanged && event.kind === 'tools_list_changed') {
          enqueue('tools', { method: 'notifications/tools/list_changed', params: { _meta: meta } });
        } else if (honored.resourcesListChanged && event.kind === 'resources_list_changed') {
          enqueue('resources', { method: 'notifications/resources/list_changed', params: { _meta: meta } });
        } else if (event.kind === 'resource_updated' && selectedResources.has(event.uri)) {
          enqueue(`resource:${event.uri}`, { method: 'notifications/resources/updated', params: { uri: event.uri, _meta: meta } });
        }
      });
      try {
        // Registration precedes the ACK. Nothing may overtake it on the wire.
        await context.mcpReq.notify({ method: 'notifications/subscriptions/acknowledged', params: { notifications: honored, _meta: meta } });
        for (const id of taskIds) onTask({ owner: principal, task: this.runtime.tasks.get(id, principal) });
        // Initial invalidation closes subscribe/read races and reconnect gaps.
        for (const uri of uris) enqueue(`resource:${uri}`, { method: 'notifications/resources/updated', params: { uri, _meta: meta } });
        ready = true;
        void flush();
        if (Object.keys(honored).length) {
          await new Promise(resolve => {
            if (context.mcpReq.signal.aborted) resolve();
            else context.mcpReq.signal.addEventListener('abort', resolve, { once: true });
          });
        }
        return { _meta: { ...meta, [SERVER_INFO_META_KEY]: SERVER_INFO } };
      } finally {
        stopped = true;
        pending.clear();
        this.runtime.tasks.off('task', onTask);
        unsubscribeBus();
      }
    });
    const transport = new PerRequestHTTPServerTransport({ classification: route.classification, keepAliveMs: 15000 });
    const record = { server, transport, abort };
    this.open.add(record);
    const previous = server.onclose;
    server.onclose = () => {
      this.open.delete(record);
      request.signal.removeEventListener('abort', disconnected);
      abort();
      previous?.();
    };
    try {
      await server.connect(transport);
      return boundedSubscriptionResponse(await transport.handleMessage(route.message, { request: scopedRequest, authInfo }), abort);
    } catch (error) {
      this.open.delete(record);
      request.signal.removeEventListener('abort', disconnected);
      abort(error);
      await server.close().catch(() => {});
      if (request.signal.aborted) throw error;
      const rpc = asProtocolError(error);
      return Response.json({ jsonrpc: '2.0', id: route.message.id,
        error: { code: rpc.code, message: rpc.message, ...(rpc.data ? { data: rpc.data } : {}) } });
    }
  }

  async close() {
    await Promise.allSettled([...this.open].map(({ server, abort }) => { abort(); return server.close(); }));
    this.open.clear();
  }
}
