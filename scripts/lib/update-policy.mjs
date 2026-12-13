export const DEFAULT_CHANNEL = 'https://github.com/megamen32/bezbrowser/releases/latest/download/stable.json';
const REPOSITORY = 'megamen32/bezbrowser';
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA = /^[a-f0-9]{64}$/;
const assetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const fail = code => { throw Object.assign(new Error(code), { code }); };
const assert = (condition, code) => { if (!condition) fail(code); };
export const updateErrorCode = error => /^[A-Z0-9_]{1,100}$/.test(error?.code ?? '') ? error.code : 'UPDATE_FAILED';


export function compareVersions(a, b) {
  assert(VERSION.test(a) && VERSION.test(b), 'INVALID_UPDATE_VERSION');
  const av = a.split('.').map(Number), bv = b.split('.').map(Number);
  assert([...av, ...bv].every(Number.isSafeInteger), 'INVALID_UPDATE_VERSION');
  for (let i = 0; i < 3; i++) if (av[i] !== bv[i]) return av[i] > bv[i] ? 1 : -1;
  return 0;
}
export function githubAsset(value, channel = false) {
  const url = new URL(value);
  assert(url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash && !url.search && url.hostname === 'github.com', 'INVALID_UPDATE_URL');
  const prefix = '/' + REPOSITORY + '/releases/';
  assert(url.pathname.startsWith(prefix), 'INVALID_UPDATE_REPOSITORY');
  const suffix = url.pathname.slice(prefix.length);
  assert(channel ? suffix === 'latest/download/stable.json' || /^download\/v[\d.]+\/stable\.json$/.test(suffix)
    : /^download\/v[\d.]+\/bezbrowser-[\d.]+-[a-f0-9]{12}\.zip$/.test(suffix), 'INVALID_UPDATE_ASSET');
  return url;
}
export function validateRelease(value, channel = DEFAULT_CHANNEL) {
  githubAsset(channel, true);
  assert(value?.schemaVersion === 1 && VERSION.test(value.version ?? '') && SHA.test(value.sourceDigest ?? ''), 'INVALID_UPDATE_MANIFEST');
  compareVersions(value.version, value.version);
  assert(SHA.test(value.artifact?.sha256 ?? '') && Number.isSafeInteger(value.artifact.bytes) && value.artifact.bytes > 0 && value.artifact.bytes <= 128 * 1024 * 1024, 'INVALID_UPDATE_ARTIFACT');
  const url = githubAsset(value.artifact.url);
  assert(url.pathname === `/${REPOSITORY}/releases/download/v${value.version}/bezbrowser-${value.version}-${value.sourceDigest.slice(0, 12)}.zip`, 'UPDATE_VERSION_BINDING_MISMATCH');
  return { schemaVersion: 1, version: value.version, sourceDigest: value.sourceDigest,
    artifact: { url: url.href, sha256: value.artifact.sha256, bytes: value.artifact.bytes } };
}
export function bodyReadPlan({ ok, hasBody, contentLength }, limit) {
  if (!ok || !hasBody) return { action: 'reject', code: 'UPDATE_HTTP_ERROR' };
  const declared = Number(contentLength);
  return Number.isFinite(declared) && declared > limit
    ? { action: 'reject', code: 'UPDATE_TOO_LARGE' } : { action: 'read' };
}
export function nextBodySize(size, byteLength, limit) {
  const next = size + byteLength;
  assert(next <= limit, 'UPDATE_TOO_LARGE');
  return next;
}
export const publicResponseAction = status => [301, 302, 303, 307, 308].includes(status) ? 'redirect' : 'read';
export function publicRedirect(url, location, redirect) {
  assert(location && redirect < 5, 'UPDATE_REDIRECT_LIMIT');
  const next = new URL(location, url);
  assert(next.protocol === 'https:' && !next.port && !next.username && !next.password && !next.hash &&
    (assetHosts.has(next.hostname) || next.hostname === 'github.com' && next.pathname.startsWith('/' + REPOSITORY + '/releases/')), 'INVALID_UPDATE_REDIRECT');
  return next;
}
export function publicAssetRequest(url) {
  return { url, timeoutMs: 60000, options: { headers: { accept: 'application/octet-stream' }, redirect: 'manual' } };
}
export function centralEndpoint(config) {
  assert(typeof config.bearerToken === 'string' && config.bearerToken.length >= 32, 'CENTRAL_AUTH_REQUIRED');
  const base = new URL(config.publicUrl), endpoint = new URL(config.mcpPath || '/mcp', base);
  const local = config.autoUpdate?.role === 'local' && base.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname);
  assert((base.protocol === 'https:' || local) && endpoint.origin === base.origin && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash, 'CENTRAL_HTTPS_REQUIRED');
  return endpoint;
}
export function centralToolRequest({ endpoint, bearerToken, clientId, sequence, name, args = {} }) {
  const id = sequence + 1, protocol = '2026-07-28';
  return { id, endpoint, timeoutMs: 240000, options: { method: 'POST', redirect: 'error',
    headers: { authorization: 'Bearer ' + bearerToken, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'mcp-protocol-version': protocol,
      'mcp-method': 'tools/call', 'mcp-name': name, 'x-bezbrowser-client-id': clientId },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args,
      _meta: { 'io.modelcontextprotocol/protocolVersion': protocol, 'io.modelcontextprotocol/clientCapabilities': {} } } }) } };
}
export function centralToolResult({ raw, contentType, id }) {
  const body = contentType?.includes('text/event-stream')
    ? raw.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean).map(data => JSON.parse(data)).find(item => item.id === id)
    : JSON.parse(raw);
  assert(body?.id === id && !body.error, 'CENTRAL_RPC_ERROR');
  const result = body.result;
  if (result?.isError) fail(updateErrorCode(result.structuredContent?.error));
  assert(result?.resultType !== 'task', 'CENTRAL_OPERATION_UNCONFIRMED');
  return result?.structuredContent ?? result;
}

async function boundedBody(response, limit) {
  let plan = bodyReadPlan({ ok: response.ok, hasBody: Boolean(response.body) }, limit);
  if (plan.action === 'read') plan = bodyReadPlan({ ok: true, hasBody: true, contentLength: response.headers.get('content-length') }, limit);
  if (plan.action === 'reject') { await response.body?.cancel().catch(() => {}); fail(plan.code); }
  const reader = response.body.getReader(), chunks = []; let size = 0;
  try {
    for (;;) { const { value, done } = await reader.read(); if (done) break; size = nextBodySize(size, value.byteLength, limit); chunks.push(Buffer.from(value)); }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}
export async function fetchPublicAsset(input, limit, fetchImpl = fetch, channel = false) {
  let url = githubAsset(input, channel);
  for (let redirect = 0; redirect <= 5; redirect++) {
    // Deliberately no Authorization: releases are public; signed asset query
    // strings are never persisted or included in errors.
    const request = publicAssetRequest(url);
    const response = await fetchImpl(request.url, { ...request.options, signal: AbortSignal.timeout(request.timeoutMs) });
    if (publicResponseAction(response.status) === 'redirect') {
      await response.body?.cancel().catch(() => {});
      url = publicRedirect(url, response.headers.get('location'), redirect); continue;
    }
    return boundedBody(response, limit);
  }
  fail('UPDATE_REDIRECT_LIMIT');
}

export function centralClient(config, clientId, fetchImpl = fetch) {
  const endpoint = centralEndpoint(config);
  let sequence = 0;
  return async (name, args = {}) => {
    const request = centralToolRequest({ endpoint, bearerToken: config.bearerToken, clientId, sequence, name, args });
    sequence = request.id;
    const response = await fetchImpl(request.endpoint, { ...request.options, signal: AbortSignal.timeout(request.timeoutMs) });
    const raw = (await boundedBody(response, 4 * 1024 * 1024)).toString('utf8');
    return centralToolResult({ raw, contentType: response.headers.get('content-type'), id: request.id });
  };
}
