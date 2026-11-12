import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { TasksServer } from '../src/mcp-tasks-server.mjs';

const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
};

test('SDK 2 transports a validated Tasks extension result without rewriting it', async () => {
  const handler = createMcpHandler(() => {
    const server = new TasksServer({ name: 'test', version: '1' }, {
      capabilities: { tools: {}, extensions: { 'io.modelcontextprotocol/tasks': {} } },
    });
    server.setRequestHandler('tools/call', async () => ({
      resultType: 'task', taskId: 'task-seam', status: 'working',
      createdAt: new Date().toISOString(), lastUpdatedAt: new Date().toISOString(),
      ttlMs: 60000, pollIntervalMs: 100,
    }));
    return server;
  }, { legacy: 'stateless' });
  try {
    const request = new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'test' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'test', arguments: {}, _meta: modernMeta } }),
    });
    const response = await handler.fetch(request);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.result?.resultType, 'task', JSON.stringify(body));
    assert.equal(body.result.taskId, 'task-seam');
    assert.equal(body.result.content, undefined);
  } finally {
    await handler.close();
  }
});
