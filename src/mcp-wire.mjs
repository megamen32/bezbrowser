import {
  CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode,
} from '@modelcontextprotocol/server';
import { GetTaskResultV2Schema, CreateTaskResultV2Schema } from '@modelcontextprotocol/ext-tasks/core/v2';
import { TaskV1Schema, CreateTaskResultV1Schema } from '@modelcontextprotocol/ext-tasks/core/v1';
import { RUNTIME_CODE_VERSION } from '../extension/executor.js';

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const PROTOCOL_VERSION = '2026-07-28';
export const SERVER_INFO = { name: 'bezbrowser-server-mcp', version: RUNTIME_CODE_VERSION };

export function taskCapability(context) {
  const entry = context?.mcpReq?.envelope?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[TASKS_EXTENSION];
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).length === 0;
}

export function requireTaskCapability(context) {
  if (!taskCapability(context)) {
    throw new ProtocolError(ProtocolErrorCode.MissingRequiredClientCapability,
      'The request must declare the Tasks extension capability',
      { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
  }
}

export function legacyTask(task) {
  // The 2025 protocol classifies a tool isError result as failed. The 2026
  // extension keeps that same tool result in a completed task.
  const toolFailed = task.status === 'completed' && task.result?.isError === true;
  return TaskV1Schema.parse({
    taskId: task.taskId, status: toolFailed ? 'failed' : task.status,
    ...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
    ...(task.status === 'failed' && !task.statusMessage ? { statusMessage: task.error?.message } : {}),
    ...(toolFailed && !task.statusMessage ? { statusMessage: 'The tool returned an error result.' } : {}),
    createdAt: task.createdAt, lastUpdatedAt: task.lastUpdatedAt,
    ttl: task.ttlMs, pollInterval: task.pollIntervalMs,
  });
}

export function createdTask(task, era) {
  if (era === 'legacy') return CreateTaskResultV1Schema.parse({ task: legacyTask(task),
    _meta: { 'io.modelcontextprotocol/related-task': { taskId: task.taskId } } });
  const { result, error, inputRequests, ...state } = task;
  return CreateTaskResultV2Schema.parse({ ...state, resultType: 'task' });
}

export function detailedTask(task, era = 'modern') {
  if (era === 'legacy') return legacyTask(task);
  return GetTaskResultV2Schema.parse({
    ...task, resultType: 'complete',
    ...(task.status === 'completed' ? { result: { ...task.result, resultType: 'complete' } } : {}),
  });
}

export function taskNotification(task) {
  const { resultType, ...state } = detailedTask(task);
  return state;
}

export function asProtocolError(error) {
  if (error instanceof ProtocolError) return error;
  const code = Number.isInteger(error?.code) && error.code < 0 ? error.code : -32603;
  return new ProtocolError(code, error?.message ?? String(error), error?.data ?? error?.details);
}

export function toolResult(value) {
  if (value?.image && typeof value.image.data === 'string' && typeof value.image.mimeType === 'string') {
    const { image, ...details } = value;
    return {
      content: [
        { type: 'image', data: image.data, mimeType: image.mimeType },
        ...(Object.keys(details).length ? [{ type: 'text', text: JSON.stringify(details) }] : []),
      ],
      ...(Object.keys(details).length ? { structuredContent: details } : {}),
    };
  }
  const serializable = value === undefined ? null : value;
  return {
    content: [{ type: 'text', text: JSON.stringify(serializable) }],
    structuredContent: serializable !== null && typeof serializable === 'object' && !Array.isArray(serializable)
      ? serializable : { value: serializable },
  };
}

export function toolErrorResult(error) {
  const detail = { code: error?.code ?? 'BROWSER_ERROR', message: error?.message ?? String(error),
    ...(error?.details || error?.data ? { details: error.details ?? error.data } : {}) };
  return { content: [{ type: 'text', text: JSON.stringify(detail) }], structuredContent: { error: detail }, isError: true };
}
