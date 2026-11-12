import { z } from 'zod/v4';
import {
  PerRequestHTTPServerTransport, ProtocolError,
  SUBSCRIPTION_ID_META_KEY, SERVER_INFO_META_KEY,
} from '@modelcontextprotocol/server';
import { SERVER_INFO, requireTaskCapability, taskNotification, asProtocolError } from './mcp-wire.mjs';

const ListenParams = z.object({ notifications: z.object({
  taskIds: z.array(z.string().min(1)).max(1000).optional(),
  toolsListChanged: z.boolean().optional(),
  promptsListChanged: z.boolean().optional(),
  resourcesListChanged: z.boolean().optional(),
  resourceSubscriptions: z.array(z.string()).optional(),
}) });

/** The SDK's built-in listen router predates taskIds. This adapter uses its
 * public per-request transport and normal protocol validation instead. */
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
    const server = this.runtime.createServer({ era: 'modern', principal, requestInfo: request });
    server.setRequestHandler('subscriptions/listen', { params: ListenParams, result: z.object({}) }, async (params, context) => {
      requireTaskCapability(context);
      const taskIds = [...new Set(params.notifications.taskIds ?? [])];
      try { for (const id of taskIds) this.runtime.tasks.get(id, principal); }
      catch (error) { throw asProtocolError(error); }
      const selected = new Set(taskIds);
      const subscriptionId = context.mcpReq.id;
      const meta = { [SUBSCRIPTION_ID_META_KEY]: subscriptionId };
      const honored = {
        ...(taskIds.length ? { taskIds } : {}),
        ...(params.notifications.toolsListChanged ? { toolsListChanged: true } : {}),
      };
      let ready = false;
      let stopped = false;
      let pending = [];
      let outgoing = Promise.resolve();
      const send = notification => {
        if (stopped) return;
        outgoing = outgoing.then(() => stopped ? undefined : context.mcpReq.notify(notification));
        void outgoing.catch(this.onError);
      };
      const onTask = event => {
        if (event.owner !== principal || !selected.has(event.task.taskId)) return;
        const message = { method: 'notifications/tasks', params: { ...taskNotification(event.task), _meta: meta } };
        if (ready) send(message); else pending.push(message);
      };
      this.runtime.tasks.on('task', onTask);
      const unsubscribeBus = this.bus.subscribe(event => {
        if (params.notifications.toolsListChanged && event.kind === 'tools_list_changed') {
          const message = { method: 'notifications/tools/list_changed', params: { _meta: meta } };
          if (ready) send(message); else pending.push(message);
        }
      });
      try {
        await context.mcpReq.notify({ method: 'notifications/subscriptions/acknowledged', params: { notifications: honored, _meta: meta } });
        ready = true;
        for (const message of pending) send(message);
        pending = [];
        // A full current snapshot after acknowledgement closes missed-event gaps.
        for (const id of taskIds) onTask({ owner: principal, task: this.runtime.tasks.get(id, principal) });
        if (Object.keys(honored).length) {
          await new Promise(resolve => {
            if (context.mcpReq.signal.aborted) resolve();
            else context.mcpReq.signal.addEventListener('abort', resolve, { once: true });
          });
        }
        return { _meta: { ...meta, [SERVER_INFO_META_KEY]: SERVER_INFO } };
      } finally {
        stopped = true;
        pending = [];
        this.runtime.tasks.off('task', onTask);
        unsubscribeBus();
      }
    });
    const transport = new PerRequestHTTPServerTransport({ classification: route.classification, keepAliveMs: 15000 });
    const record = { server, transport };
    this.open.add(record);
    const previous = server.onclose;
    server.onclose = () => { this.open.delete(record); previous?.(); };
    try {
      await server.connect(transport);
      return await transport.handleMessage(route.message, { request, authInfo });
    } catch (error) {
      this.open.delete(record);
      await server.close().catch(() => {});
      if (request.signal.aborted) throw error;
      const rpc = asProtocolError(error);
      return Response.json({ jsonrpc: '2.0', id: route.message.id,
        error: { code: rpc.code, message: rpc.message, ...(rpc.data ? { data: rpc.data } : {}) } });
    }
  }

  async close() {
    await Promise.allSettled([...this.open].map(({ server }) => server.close()));
    this.open.clear();
  }
}
