import { Server } from '@modelcontextprotocol/server';
import { CreateTaskResultV1Schema } from '@modelcontextprotocol/ext-tasks/core/v1';
import { CreateTaskResultV2Schema } from '@modelcontextprotocol/ext-tasks/core/v2';

// The SDK validates tools/call as CallToolResult even when the Tasks extension
// was negotiated. Its outbound codec already supports extended result types.
// Use the protected role-validation hook, leaving input validation, request
// state checks, error handling and all non-task results with the SDK.
class TaskResultReturn extends Error {
  constructor(result) {
    super('Internal Tasks result');
    this.result = result;
  }
}

export class TasksServer extends Server {
  _wrapHandler(method, handler) {
    if (method !== 'tools/call') return super._wrapHandler(method, handler);
    const wrapped = super._wrapHandler(method, async (request, context) => {
      const result = await handler(request, context);
      if (result?.resultType === 'task') {
        throw new TaskResultReturn(CreateTaskResultV2Schema.parse(result));
      }
      if (result?.task && !Object.hasOwn(result, 'content')) {
        throw new TaskResultReturn(CreateTaskResultV1Schema.parse(result));
      }
      return result;
    });
    return async (request, context) => {
      try {
        return await wrapped(request, context);
      } catch (error) {
        if (error instanceof TaskResultReturn) return error.result;
        throw error;
      }
    };
  }
}
