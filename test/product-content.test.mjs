import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { createContentAdapters, googleExportSpec, safeFileName, fetchContentFile, webMcpPage } from '../extension/content-adapters.js';
import { contentOperation, contentToolDefinitions } from '../src/content-tools.mjs';
import { event } from './extension-fixtures.mjs';

const url = 'https://example.test/document';
function hostFixture({ documentUrl = url, evaluate, nativeUnsupported = false, incognito = false } = {}) {
  let loaderId = 'document-1'; const calls = []; const events = event();
  const chrome = { tabs: { get: async id => ({ id, url: documentUrl, title: 'Test / content', incognito }) },
    debugger: { onEvent: events, onDetach: event() } };
  const host = { chrome, guard() {}, emit() {},
    async cdp(command, _connection, method, params) {
      calls.push({ method, params });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1', loaderId, url: documentUrl } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (method === 'Runtime.evaluate') return evaluate?.(method, params) ?? { result: { value: { text: 'Hello', url: documentUrl } } };
      if (method === 'WebMCP.enable') {
        events.emit({ tabId: command.args.tabId }, 'WebMCP.toolsAdded', { tools: [{ toolId: 'native-tool', name: 'add', frameId: 'frame-1', description: 'Add a row', inputSchema: { type: 'object' } }] });
        return {};
      }
      if (method === 'WebMCP.invokeTool') {
        events.emit({ tabId: command.args.tabId }, 'WebMCP.toolResponded', { invocationId: 'inv-1', status: 'Completed', output: { added: true } });
        return { invocationId: 'inv-1' };
      }
      return {};
    },
    async evaluate(_command, _connection, expression) {
      return nativeUnsupported ? { result: { value: { supported: false } } }
        : evaluate?.('evaluate', { expression }) ?? { result: { value: { text: 'Hello', url: documentUrl } } };
    },
  };
  const adapter = createContentAdapters(host);
  return { adapter, host, calls, events, setLoader: value => { loaderId = value; },
    run: (operation, args = {}) => adapter.run({ operation, args: { tabId: 1, ...args } }, { epoch: 'epoch-1' }) };
}

test('Google export recognizes exact origins and supports each documented format', () => {
  assert.equal(googleExportSpec('https://docs.google.com/document/d/abc-123/edit?tab=t.9', 'md').url,
    'https://docs.google.com/document/d/abc-123/export?format=md&tab=t.9');
  assert.equal(googleExportSpec('https://docs.google.com/spreadsheets/d/id/edit?gid=7', 'xlsx').format, 'xlsx');
  assert.equal(googleExportSpec('https://docs.google.com/presentation/d/id/edit', 'pdf').format, 'pdf');
  assert.equal(googleExportSpec('https://docs.google.com.evil.test/document/d/id/edit', 'pdf'), null);
  assert.equal(googleExportSpec('https://docs.google.com/document/d/id/pub', 'pdf'), null);
  assert.throws(() => googleExportSpec('https://docs.google.com/presentation/d/id/edit', 'md'), { code: 'UNSUPPORTED_FORMAT' });
  assert.throws(() => googleExportSpec('https://token@docs.google.com/document/d/id/edit', 'pdf'), { code: 'INVALID_URL' });
  assert.equal(safeFileName('../../Report: 2026 - Google Docs', 'pdf'), '_.._Report_ 2026.pdf');
});

test('content reads use an isolated world and reject a same-URL document replacement', async t => {
  let fixture;
  fixture = hostFixture({ evaluate: () => { fixture.setLoader('document-2'); return { result: { value: { text: 'old content', url } } }; } });
  t.after(() => fixture.adapter.dispose());
  await assert.rejects(fixture.run('content.read', { kind: 'page' }), { code: 'STALE_DOCUMENT' });
  assert.ok(fixture.calls.some(call => call.method === 'Page.createIsolatedWorld'));
  assert.equal(fixture.calls.find(call => call.method === 'Runtime.evaluate').params.contextId, 7);
});

test('page reads return a verified identity and validate explicit target URL', async t => {
  const fixture = hostFixture(); t.after(() => fixture.adapter.dispose());
  const value = await fixture.run('content.read', { kind: 'page', expectedUrl: url });
  assert.equal(value.text, 'Hello'); assert.equal(value.document.loaderId, 'document-1');
  assert.equal(value.untrustedContent, true);
  await assert.rejects(fixture.run('content.read', { expectedUrl: 'https://other.test/' }), { code: 'STALE_DOCUMENT' });
});

test('exports enforce transport bounds and report typed bytes with a safe filename', async t => {
  const bytes = Buffer.from('%PDF-1.7\n');
  const fixture = hostFixture({ evaluate: () => ({ result: { value: { base64: bytes.toString('base64'), bytes: bytes.length, url } } }) });
  t.after(() => fixture.adapter.dispose());
  const output = await fixture.run('content.export', { format: 'pdf', maxBytes: 100 });
  assert.equal(output.filename, 'Test _ content.pdf'); assert.equal(output.mimeType, 'application/pdf');
  assert.equal(Buffer.from(output.base64, 'base64').toString(), '%PDF-1.7\n');
  await assert.rejects(fixture.run('content.export', { maxBytes: 2 }), { code: 'CONTENT_TOO_LARGE' });
  await assert.rejects(fixture.run('content.export', { maxBytes: 64 * 1024 * 1024 }), { code: 'INVALID_ARGUMENT' });
});

function contextForFetch(fetch) {
  return vm.createContext({ location: { href: url }, fetch, AbortController, setTimeout, clearTimeout,
    TextDecoder, TextEncoder, Uint8Array, Blob, URL, btoa: text => Buffer.from(text, 'binary').toString('base64') });
}
test('authenticated file fetch refuses oversized streaming responses without reading them fully', async () => {
  let cancelled = false; let reads = 0;
  const sandbox = contextForFetch(async () => ({ ok: true, url, headers: new Headers(), body: { getReader: () => ({
    async read() { reads++; return { done: false, value: new Uint8Array(8) }; },
    async cancel() { cancelled = true; },
  }) } }));
  await assert.rejects(vm.runInContext(`(${fetchContentFile.toString()})(${JSON.stringify({ expectedUrl: url, url, maxBytes: 10, format: 'pdf' })})`, sandbox), /CONTENT_TOO_LARGE/);
  assert.equal(cancelled, true); assert.equal(reads, 2);
});

test('a sign-in HTML response is not returned as a successful PDF export', async () => {
  const sandbox = contextForFetch(async () => new Response('<html>sign in</html>', { headers: { 'content-type': 'text/html' } }));
  await assert.rejects(vm.runInContext(`(${fetchContentFile.toString()})(${JSON.stringify({ expectedUrl: url, url, maxBytes: 100, format: 'pdf' })})`, sandbox), /INVALID_PDF/);
});

function nativeFixture(execute = async (_tool, input) => ({ answer: input.answer })) {
  const handlers = new Map(); let invocations = 0;
  const tool = { name: 'answer', description: 'Reply', inputSchema: { type: 'object' }, origin: 'https://example.test' };
  const context = { async getTools() { return [tool]; }, async executeTool(...args) { invocations++; return await execute(...args); },
    addEventListener(type, handler) { handlers.set(type, handler); }, removeEventListener() {} };
  const sandbox = vm.createContext({ document: { modelContext: context }, navigator: { userAgent: 'Chrome/158.0.0.0' },
    location: { href: url, origin: 'https://example.test' }, crypto: { randomUUID }, AbortController, setTimeout, clearTimeout });
  const run = (action, args) => vm.runInContext(`(${webMcpPage.toString()})(${JSON.stringify(action)}, ${JSON.stringify(args ?? {})})`, sandbox);
  return { run, change: () => handlers.get('toolchange')?.(), invocations: () => invocations };
}
test('native WebMCP keeps a discovered handle and rejects stale generations before mutations', async () => {
  const fixture = nativeFixture(); const discovery = await fixture.run('discover');
  assert.equal(discovery.transport, 'document.modelContext'); assert.equal(discovery.tools[0].name, 'answer');
  await assert.rejects(fixture.run('invoke', { generation: 'not-current', name: 'answer' }), /STALE_WEBMCP_GENERATION/);
  assert.equal(fixture.invocations(), 0);
  const output = await fixture.run('invoke', { generation: discovery.generation, toolId: '0', arguments: { answer: 42 } });
  assert.equal(output.output.answer, 42); assert.equal(fixture.invocations(), 1);
  fixture.change();
  await assert.rejects(fixture.run('invoke', { generation: discovery.generation, name: 'answer' }), /STALE_WEBMCP_GENERATION/);
  assert.equal(fixture.invocations(), 1);
});

test('native WebMCP does not retry an operation after a tool error', async () => {
  const fixture = nativeFixture(async () => { throw new Error('Already applied, response failed'); });
  const discovery = await fixture.run('discover');
  await assert.rejects(fixture.run('invoke', { generation: discovery.generation, name: 'answer' }), /Already applied/);
  assert.equal(fixture.invocations(), 1);
});

test('private tabs can run WebMCP but cannot export or read page content', async t => {
  const fixture = hostFixture({ nativeUnsupported: true, incognito: true }); t.after(() => fixture.adapter.dispose());
  for (const operation of ['content.read', 'content.export']) {
    await assert.rejects(fixture.run(operation), { code: 'PRIVATE_TAB' });
  }
  const { generation, tools } = await fixture.run('webmcp.discover');
  const result = await fixture.run('webmcp.invoke', { generation, toolId: tools[0].id, arguments: {} });
  assert.equal(result.output.added, true);
});

test('CDP WebMCP fallback receives early completion events and fences registry changes', async t => {
  const fixture = hostFixture({ nativeUnsupported: true }); t.after(() => fixture.adapter.dispose());
  const discovered = await fixture.run('webmcp.discover');
  assert.equal(discovered.transport, 'cdp'); assert.equal(discovered.tools[0].id, 'native-tool');
  const output = await fixture.run('webmcp.invoke', { generation: discovered.generation, toolId: 'native-tool', arguments: {} });
  assert.equal(output.output.added, true);
  fixture.events.emit({ tabId: 1 }, 'WebMCP.toolsRemoved', { tools: [{ toolId: 'native-tool' }] });
  await assert.rejects(fixture.run('webmcp.invoke', { generation: discovered.generation, toolId: 'native-tool' }));
  assert.equal(fixture.calls.filter(call => call.method === 'WebMCP.invokeTool').length, 1);
});

test('tool routes map to content dispatch and WebMCP remains mutating', () => {
  assert.equal(contentOperation('browser_webmcp', { action: 'invoke' }), 'webmcp.invoke');
  const specs = contentToolDefinitions({ tool: (name, description, schema, readOnly = false) => ({ name, schema, readOnly }),
    tabSchema: properties => ({ properties }) });
  assert.equal(specs.find(item => item.name === 'browser_webmcp').readOnly, false);
  assert.equal(specs.find(item => item.name === 'browser_export').schema.properties.maxBytes.maximum, 33554432);
});
