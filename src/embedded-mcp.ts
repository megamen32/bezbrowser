import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  createMcpHandler,
  CLIENT_CAPABILITIES_META_KEY,
  type CallToolResult,
} from '@modelcontextprotocol/server';
import {
  CreateTaskResultV2Schema,
  GetTaskResultV2Schema,
  CancelTaskResultV2Schema,
  TASKS_EXTENSION_ID_V2,
  type GetTaskResultV2,
} from '@modelcontextprotocol/ext-tasks/core/v2';
import { z } from 'zod';
import { TasksServer } from './mcp-tasks-server.mjs';

type Entry = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, unknown>, signal: AbortSignal) => string | Promise<string>;
};
const capabilities = { extensions: { [TASKS_EXTENSION_ID_V2]: {} } };
const resource = 'bezbrowser:tasks';
const endpoint = new URL('https://embedded.invalid/mcp');
const params = z.object({ taskId: z.string().min(1) });
const taskResult = (state: GetTaskResultV2, text: string, now: string, isError: boolean) =>
  GetTaskResultV2Schema.parse({
    ...state,
    status: 'completed',
    lastUpdatedAt: now,
    result: { resultType: 'complete', isError, content: [{ type: 'text', text }] },
  });

// Every exchange gets a new SDK Server. Only the document owns task receipts.
export async function embeddedClient(
  definitions: () => readonly Entry[],
  signal: AbortSignal,
  notify: (method: string) => void = () => {},
) {
  const records = new Map<string, { state: GetTaskResultV2; controller: AbortController }>();
  const lookup = (id: string) => {
    const entry = records.get(id);
    if (!entry) throw Error('Unknown task');
    return entry;
  };
  const cancelLocal = (id: string) => {
    const entry = lookup(id);
    if (entry.state.status !== 'working') return;
    entry.state = GetTaskResultV2Schema.parse({
      ...entry.state,
      status: 'cancelled',
      lastUpdatedAt: new Date().toISOString(),
    });
    entry.controller.abort();
    handler.notify.resourceUpdated(resource);
  };
  const handler = createMcpHandler(
    () => {
      const server = new TasksServer(
        { name: 'bezbrowser-embedded', version: '1' },
        { capabilities: { ...capabilities, tools: { listChanged: true }, resources: { subscribe: true } } },
      );
      server.setRequestHandler('tools/list', async () => ({
        tools: definitions().map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema: { ...inputSchema, type: 'object' as const },
        })),
      }));
      server.setRequestHandler('resources/list', async () => ({
        resources: [{ uri: resource, name: 'Task status' }],
      }));
      server.setRequestHandler('resources/read', async ({ params: { uri } }) => {
        if (uri !== resource) throw Error('Unknown resource');
        return {
          contents: [
            {
              uri,
              text: JSON.stringify(
                [...records.values()].map(({ state: { taskId, status } }) => ({ taskId, status })),
              ),
            },
          ],
        };
      });
      server.setRequestHandler('tools/call', async (request, ctx) => {
        signal.throwIfAborted();
        const tool = definitions().find((t) => t.name === request.params.name);
        if (!tool) throw Error('Unknown tool');
        const args = z.fromJSONSchema(tool.inputSchema).parse(request.params.arguments ?? {}) as Record<
          string,
          unknown
        >;
        if (
          !z
            .object({
              [CLIENT_CAPABILITIES_META_KEY]: z.object({
                extensions: z.object({ [TASKS_EXTENSION_ID_V2]: z.object({}) }),
              }),
            })
            .safeParse(ctx.mcpReq.envelope).success
        ) {
          return { content: [{ type: 'text' as const, text: await tool.run(args, signal) }] };
        }
        const taskId = crypto.randomUUID(),
          now = new Date().toISOString();
        const task = CreateTaskResultV2Schema.parse({
          resultType: 'task',
          taskId,
          status: 'working',
          createdAt: now,
          lastUpdatedAt: now,
          ttlMs: null,
          pollIntervalMs: 500,
        });
        const entry = {
          state: GetTaskResultV2Schema.parse({ ...task, resultType: 'complete' }),
          controller: new AbortController(),
        };
        records.set(taskId, entry);
        const settle = (text: string, failed: boolean) => {
          if (entry.state.status !== 'working') return;
          entry.state = taskResult(entry.state, text, new Date().toISOString(), failed);
          handler.notify.resourceUpdated(resource);
        };
        void Promise.resolve()
          .then(() => tool.run(args, AbortSignal.any([signal, entry.controller.signal])))
          .then(
            (text) => settle(text, false),
            () => settle('Tool failed', true),
          );
        // TasksServer extends SDK's narrower CallToolResult codec at runtime.
        return task as unknown as CallToolResult;
      });
      server.setRequestHandler(
        'tasks/get',
        { params, result: GetTaskResultV2Schema },
        async ({ taskId }) => lookup(taskId).state,
      );
      server.setRequestHandler(
        'tasks/cancel',
        { params, result: CancelTaskResultV2Schema },
        async ({ taskId }) => {
          cancelLocal(taskId);
          return { resultType: 'complete' as const };
        },
      );
      return server;
    },
    { legacy: 'reject' },
  );
  const client = new Client(
    { name: 'embedded-host', version: '1' },
    { capabilities, versionNegotiation: { mode: 'auto' } },
  );
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: async (url, init) => handler.fetch(new Request(url, init)),
  });
  await client.connect(transport);
  const version = client.getNegotiatedProtocolVersion();
  if (version !== '2026-07-28') throw Error('Stateless MCP required');
  const bell = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  let wake = bell();
  client.setNotificationHandler('notifications/resources/updated', (n) => {
    wake.resolve();
    wake = bell();
    notify(n.method);
  });
  client.setNotificationHandler('notifications/tools/list_changed', (n) => notify(n.method));
  const subscription = await client.listen({ toolsListChanged: true, resourceSubscriptions: [resource] });
  // SDK Client.callTool rejects extended result types; use the Tasks v2 wire codec.
  async function exchange(method: string, params: Record<string, unknown>) {
    const response = await handler.fetch(
      new Request(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': method,
          'Mcp-Name': String(params.name ?? params.taskId),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: crypto.randomUUID(),
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': version,
              [CLIENT_CAPABILITIES_META_KEY]: capabilities,
            },
          },
        }),
      }),
    );
    const body = await response.json();
    if (body.error) throw Error(body.error.message);
    return body.result;
  }
  const start = async (name: string, args: Record<string, unknown>) =>
    CreateTaskResultV2Schema.parse(await exchange('tools/call', { name, arguments: args }));
  const get = async (taskId: string) => GetTaskResultV2Schema.parse(await exchange('tasks/get', { taskId }));
  const cancel = async (taskId: string) =>
    CancelTaskResultV2Schema.parse(await exchange('tasks/cancel', { taskId }));
  async function result(taskId: string) {
    for (;;) {
      const changed = wake.promise;
      const task = await get(taskId);
      if (task.status === 'working') {
        await changed;
        continue;
      }
      if (task.status !== 'completed') throw Error('Task stopped');
      const reply = task.result as { content: { text: string }[]; isError?: boolean };
      if (reply.isError) throw Error('Tool failed');
      return reply.content[0]!.text;
    }
  }
  const stop = () => {
    for (const id of records.keys()) cancelLocal(id);
    wake.resolve();
  };
  signal.addEventListener('abort', stop, { once: true });
  return {
    version,
    list: async () => (await client.listTools()).tools,
    start,
    get,
    cancel,
    result,
    invalidate: () => handler.notify.toolsChanged(),
    async close() {
      signal.removeEventListener('abort', stop);
      stop();
      await subscription.close();
      await client.close();
      await handler.close();
      records.clear();
    },
  };
}
