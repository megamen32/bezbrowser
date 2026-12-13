import Ajv from 'ajv';
import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { ProtocolError, ProtocolErrorCode, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import { TasksServer } from './mcp-tasks-server.mjs';
import { extensionUpdateHint } from './browser-tools.mjs';
import {
  TASKS_EXTENSION, SERVER_INFO, PROTOCOL_VERSION, taskCapability, requireTaskCapability,
  legacyTask, createdTask, detailedTask, asProtocolError, toolResult, toolErrorResult,
} from './mcp-wire.mjs';

const TaskIdParams = z.object({ taskId: z.string().min(1) });
const AnyResult = z.record(z.string(), z.unknown());
const ajv = new Ajv({ allErrors: true, strict: false });

// Durable task records must not keep a typed password.
const redactSensitive = args => args && typeof args === 'object' && 'password' in args
  ? { ...args, password: '[redacted]' } : args;

export function taskEligible(tool) {
  if (tool.taskSupport === 'forbidden') return false;
  if (tool.taskSupport === 'optional' || tool.taskSupport === 'required') return true;
  return !/(?:lease|tab_claim|tab_release|status|health|(?:^|[_.])list(?:$|[_.]))/i.test(tool.name)
    && tool.annotations?.readOnlyHint !== true;
}

/** A single tool registry is shared by both protocol generations. */
export function createMcpRuntime({ service, tasks, onError = () => {} }) {
  const validators = new Map();
  const definitions = () => service.toolDefinitions();
  function validateArguments(tool, args) {
    const schemaKey = `${tool.name}:${JSON.stringify(tool.inputSchema)}`;
    let validate = validators.get(schemaKey);
    if (!validate) { validate = ajv.compile(tool.inputSchema); validators.set(schemaKey, validate); }
    if (!validate(args)) throw new ProtocolError(ProtocolErrorCode.InvalidParams,
      `Invalid arguments for ${tool.name}: ${ajv.errorsText(validate.errors)}`);
  }

  function createServer({ era = 'legacy', principal = 'owner', requestInfo } = {}) {
    const server = new TasksServer(SERVER_INFO, {
      instructions: extensionUpdateHint,
      supportedProtocolVersions: [PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS],
      capabilities: {
        tools: { listChanged: true },
        ...(service.resources ? { resources: era === 'modern' ? { subscribe: true, listChanged: true } : {} } : {}),
        ...(era === 'modern'
          ? { extensions: { [TASKS_EXTENSION]: {} } }
          : { tasks: { list: {}, requests: { tools: { call: {} } } } }),
      },
    });
    server.onerror = onError;
    if (service.resources) {
      server.setRequestHandler('resources/list', async request => service.resources.list(request.params ?? {}));
      server.setRequestHandler('resources/templates/list', async () => service.resources.templates());
      server.setRequestHandler('resources/read', async (request, context) =>
        service.resources.read(request.params.uri, { principal, signal: context.mcpReq.signal }));
      // The legacy HTTP facade is stateless: it can read resources but cannot
      // retain session subscriptions. Modern listen is one live exchange.
    }
    server.setRequestHandler('tools/list', async () => ({
      tools: definitions().map(tool => {
        const { taskSupport, ...definition } = tool;
        return { ...definition, ...(era === 'legacy' ? { execution: { taskSupport: taskEligible(tool) ? 'optional' : 'forbidden' } } : {}) };
      }),
    }));

    server.setRequestHandler('tools/call', async (request, context) => {
      const { name, arguments: args = {} } = request.params;
      const tool = definitions().find(candidate => candidate.name === name);
      if (!tool) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown tool: ${name}`);
      validateArguments(tool, args);
      const meta = request.params._meta;
      const headers = requestInfo?.headers;
      const sharedClient = headers?.get('x-bezbrowser-session-mode') === 'shared' ||
        meta?.['io.modelcontextprotocol/clientInfo']?.name === 'shellmcp-go';
      const sessionHint = [
        meta?.['com.bezrabotnyi/sessionId'],
        headers?.get('x-bezbrowser-session-id'), headers?.get('x-gptadmin-native-session-id'),
        ...(!sharedClient ? [headers?.get('mcp-session-id'), headers?.get('x-bezbrowser-client-id')] : []),
      ].find(id => typeof id === 'string' && id.length > 0 && id.length <= 256);
      const eligible = taskEligible(tool);
      const legacyTaskRequested = era === 'legacy' && request.params.task !== undefined;
      if (legacyTaskRequested && !eligible) {
        throw new ProtocolError(ProtocolErrorCode.MethodNotFound, `${name} does not support task execution`);
      }
      const useTask = eligible && (era === 'modern' ? taskCapability(context) : legacyTaskRequested);
      if (useTask) {
        const task = tasks.create({ owner: principal, request: { name, arguments: redactSensitive(args) },
          ...(legacyTaskRequested && request.params.task?.ttl !== undefined ? { ttlMs: request.params.task.ttl } : {}) });
        void tasks.run(task.taskId, principal, async execution => {
          const result = await service.callTool(name, args, { ...execution, principal, sessionHint });
          return toolResult(result);
        });
        return createdTask(task, era);
      }
      const explicitId = request.params._meta?.['com.bezrabotnyi/idempotencyKey']
        ?? requestInfo?.headers.get('idempotency-key');
      const requestId = typeof explicitId === 'string' && explicitId.length > 0 && explicitId.length <= 256 ? explicitId : randomUUID();
      try {
        return toolResult(await service.callTool(name, args, {
          signal: context.mcpReq.signal, principal, requestId, sessionHint,
        }));
      } catch (error) {
        return toolErrorResult(error);
      }
    });

    const taskHandler = fn => async (params, context) => {
      if (era === 'modern') requireTaskCapability(context);
      try { return await fn(params, context); } catch (error) { throw asProtocolError(error); }
    };
    server.setRequestHandler('tasks/get', { params: TaskIdParams, result: AnyResult }, taskHandler(params =>
      detailedTask(tasks.get(params.taskId, principal), era)));
    if (era === 'modern') {
      // Legacy cancellation requires an immediate terminal cancelled status,
      // which cannot truthfully represent an in-flight browser mutation.
      server.setRequestHandler('tasks/cancel', { params: TaskIdParams, result: AnyResult }, taskHandler(params => {
        tasks.cancel(params.taskId, principal);
        return {};
      }));
      server.setRequestHandler('tasks/update', { params: TaskIdParams, result: AnyResult }, taskHandler((params, context) => {
        tasks.update(params.taskId, principal, context.mcpReq.inputResponses);
        return {};
      }));
    } else {
      server.setRequestHandler('tasks/list', { params: z.object({ cursor: z.string().optional() }), result: AnyResult }, taskHandler(params => {
        const page = tasks.list(principal, params);
        return { ...page, tasks: page.tasks.map(legacyTask) };
      }));
      server.setRequestHandler('tasks/result', { params: TaskIdParams, result: AnyResult }, taskHandler(async (params, context) => {
        const task = await tasks.wait(params.taskId, principal, { signal: context.mcpReq.signal });
        if (task.status === 'completed') return { ...task.result, _meta: {
          ...task.result._meta, 'io.modelcontextprotocol/related-task': { taskId: task.taskId },
        } };
        if (task.status === 'failed') throw asProtocolError(task.error);
        throw new ProtocolError(-32000, 'Task was cancelled');
      }));
    }
    return server;
  }

  return { service, tasks, createServer, definitions };
}
