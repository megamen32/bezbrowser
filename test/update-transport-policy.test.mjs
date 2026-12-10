import test from 'node:test';
import assert from 'node:assert/strict';
import { bodyReadPlan, nextBodySize, publicResponseAction, publicRedirect, publicAssetRequest,
  centralEndpoint, centralToolRequest, centralToolResult, updateErrorCode } from '../scripts/lib/update-policy.mjs';

const release = 'https://github.com/megamen32/bezbrowser/releases/download/v0.4.3/bezbrowser-0.4.3-aaaaaaaaaaaa.zip';
const origin = 'https://bezbrowser.bezrabotnyi.com';
const token = 'fixture-token-'.repeat(8);

test('body admission and accumulated size decisions use observations only', () => {
  for (const [observation, expected] of [
    [{ ok: false, hasBody: true }, { action: 'reject', code: 'UPDATE_HTTP_ERROR' }],
    [{ ok: true, hasBody: false }, { action: 'reject', code: 'UPDATE_HTTP_ERROR' }],
    [{ ok: true, hasBody: true, contentLength: '5' }, { action: 'reject', code: 'UPDATE_TOO_LARGE' }],
    [{ ok: true, hasBody: true, contentLength: '4' }, { action: 'read' }],
    [{ ok: true, hasBody: true, contentLength: null }, { action: 'read' }],
    [{ ok: true, hasBody: true, contentLength: 'not-a-size' }, { action: 'read' }],
  ]) assert.deepEqual(bodyReadPlan(observation, 4), expected);
  for (const [size, chunk, expected] of [[0, 0, 0], [1, 3, 4]]) assert.equal(nextBodySize(size, chunk, 4), expected);
  assert.throws(() => nextBodySize(3, 2, 4), { code: 'UPDATE_TOO_LARGE' });
});

test('public redirect plans retain the exact host allowlist and finite redirect bound', () => {
  for (const status of [301, 302, 303, 307, 308]) assert.equal(publicResponseAction(status), 'redirect');
  for (const status of [200, 201, 304, 400, 500]) assert.equal(publicResponseAction(status), 'read');
  for (const location of [
    'https://release-assets.githubusercontent.com/owned.zip?signature=fixture',
    'https://objects.githubusercontent.com/owned.zip',
    '/megamen32/bezbrowser/releases/download/v0.4.3/owned.zip',
  ]) assert.equal(publicRedirect(release, location, 4).href, new URL(location, release).href);
  for (const location of [
    'http://release-assets.githubusercontent.com/owned.zip',
    'https://unrelated.example/owned.zip',
    'https://github.com/another/repository/releases/download/v1/file.zip',
    'https://release-assets.githubusercontent.com:444/owned.zip',
    'https://user:password@release-assets.githubusercontent.com/owned.zip',
    'https://release-assets.githubusercontent.com/owned.zip#fragment',
  ]) assert.throws(() => publicRedirect(release, location, 0), { code: 'INVALID_UPDATE_REDIRECT' });
  for (const [location, index] of [[null, 0], [release, 5]]) {
    assert.throws(() => publicRedirect(release, location, index), { code: 'UPDATE_REDIRECT_LIMIT' });
  }
});

test('public and central request plans keep credentials and sequence state separate', () => {
  const publicRequest = publicAssetRequest(new URL(release));
  assert.deepEqual(publicRequest.options, { headers: { accept: 'application/octet-stream' }, redirect: 'manual' });
  assert.equal(publicRequest.timeoutMs, 60000);
  const endpoint = centralEndpoint({ publicUrl: origin, bearerToken: token });
  assert.equal(endpoint.href, origin + '/mcp');
  for (const [config, code] of [
    [{ publicUrl: origin, bearerToken: 'short' }, 'CENTRAL_AUTH_REQUIRED'],
    [{ publicUrl: 'http://central.example', bearerToken: token }, 'CENTRAL_HTTPS_REQUIRED'],
    [{ publicUrl: origin, bearerToken: token, mcpPath: 'https://foreign.example/mcp' }, 'CENTRAL_HTTPS_REQUIRED'],
    [{ publicUrl: origin, bearerToken: token, mcpPath: '/mcp?secret=fixture' }, 'CENTRAL_HTTPS_REQUIRED'],
  ]) assert.throws(() => centralEndpoint(config), { code });
  const input = Object.freeze({ endpoint, bearerToken: token, clientId: 'owner', sequence: 4, name: 'browser_status', args: {} });
  const request = centralToolRequest(input);
  assert.equal(input.sequence, 4); assert.equal(request.id, 5);
  assert.equal(request.options.headers.authorization, 'Bearer ' + token);
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.timeoutMs, 240000);
  const body = JSON.parse(request.options.body);
  assert.equal(body.id, 5); assert.equal(body.params.name, 'browser_status');
  assert.deepEqual(body.params._meta['io.modelcontextprotocol/clientCapabilities'], {});
});

test('central response parsing preserves JSON/SSE binding and rejects unknown task outcomes', () => {
  const ready = { id: 3, result: { structuredContent: { status: 'ready' } } };
  for (const [contentType, raw] of [
    ['application/json', JSON.stringify(ready)],
    ['text/event-stream; charset=utf-8', 'event: message\r\ndata: {"id":2,"result":{}}\r\n\r\ndata: ' + JSON.stringify(ready) + '\r\n\r\n'],
  ]) assert.deepEqual(centralToolResult({ contentType, raw, id: 3 }), { status: 'ready' });
  assert.deepEqual(centralToolResult({ raw: JSON.stringify({ id: 3, result: { value: 1 } }), id: 3 }), { value: 1 });
  for (const [body, code] of [
    [{ id: 2, result: {} }, 'CENTRAL_RPC_ERROR'],
    [{ id: 3, error: { message: token } }, 'CENTRAL_RPC_ERROR'],
    [{ id: 3, result: { resultType: 'task' } }, 'CENTRAL_OPERATION_UNCONFIRMED'],
    [{ id: 3, result: { isError: true, structuredContent: { error: { code: 'PROFILE_BUSY', message: token } } } }, 'PROFILE_BUSY'],
    [{ id: 3, result: { isError: true, structuredContent: { error: { code: token } } } }, 'UPDATE_FAILED'],
  ]) assert.throws(() => centralToolResult({ raw: JSON.stringify(body), id: 3 }), error => error.code === code && !error.message.includes(token));
  assert.throws(() => centralToolResult({ raw: 'not-json', id: 3 }), SyntaxError);
  for (const [error, expected] of [[{}, 'UPDATE_FAILED'], [{ code: 'SAFE_123' }, 'SAFE_123'],
    [{ code: 'unsafe path /secret' }, 'UPDATE_FAILED'], [{ code: 'A'.repeat(101) }, 'UPDATE_FAILED']]) {
    assert.equal(updateErrorCode(error), expected);
  }
});
