import { ExecutorError } from './common.js';

export const CONTENT_OPERATIONS = new Set([
  'content.read', 'content.export', 'webmcp.discover', 'webmcp.invoke',
]);
export const MAX_CONTENT_BYTES = 32 * 1024 * 1024;
const MAX_CHARS = 200000;
const error = (code, message, details) => { throw new ExecutorError(code, message, details); };
const integer = (value, fallback, min, max, name) => {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) {
    error('INVALID_ARGUMENT', `${name} must be an integer from ${min} to ${max}.`);
  }
  return result;
};
const httpUrl = value => {
  let url;
  try { url = new URL(value); } catch { error('INVALID_URL', 'A readable HTTP(S) page is required.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    error('INVALID_URL', 'Content adapters require an HTTP(S) URL without embedded credentials.');
  }
  return url;
};
const valueOf = response => response?.result?.value;
const serial = (fn, ...args) => `(${fn.toString()})(${args.map(arg => JSON.stringify(arg)).join(',')})`;

/** These formats are actual download formats, not DOM screenshots. */
export function googleExportSpec(pageUrl, format) {
  const url = httpUrl(pageUrl);
  if (url.protocol !== 'https:' || url.hostname !== 'docs.google.com') return null;
  const match = url.pathname.match(/^\/(document|spreadsheets|presentation)\/d\/([A-Za-z0-9_-]+)(?:\/|$)/);
  if (!match || /\/(?:pub|pubhtml)$/.test(url.pathname)) return null;
  const [, type, id] = match;
  const formats = { document: ['md', 'pdf'], spreadsheets: ['xlsx', 'pdf'], presentation: ['pdf'] };
  if (!formats[type].includes(format)) {
    error('UNSUPPORTED_FORMAT', `${type} supports ${formats[type].join(', ')} export.`);
  }
  const target = new URL(`https://docs.google.com/${type}/d/${id}/export`);
  target.searchParams.set('format', format);
  if (url.searchParams.has('tab')) target.searchParams.set('tab', url.searchParams.get('tab'));
  if (url.searchParams.has('gid')) target.searchParams.set('gid', url.searchParams.get('gid'));
  return { url: target.href, type, format, mimeType: {
    md: 'text/markdown', pdf: 'application/pdf',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }[format] };
}

export function safeFileName(title, extension) {
  const base = String(title || 'browser-content').replace(/\s+-\s+Google\s+(?:Docs|Sheets|Slides)$/i, '')
    .replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_').replace(/^\.+|[. ]+$/g, '').slice(0, 150) || 'browser-content';
  return `${base.replace(new RegExp(`\\.${extension}$`, 'i'), '')}.${extension}`;
}

/** Runs in a page or an isolated content-script world. No extension state is reachable. */
export function readPageContent(options = {}) {
  const maxChars = options.maxChars ?? 80000;
  const clean = text => String(text ?? '').replace(/\r\n?/g, '\n');
  let selectedText = '';
  const active = document.activeElement;
  if (active && /^(INPUT|TEXTAREA)$/.test(active.tagName) && active.type !== 'password' && active.type !== 'hidden') {
    if (Number.isInteger(active.selectionStart) && Number.isInteger(active.selectionEnd)) {
      selectedText = String(active.value ?? '').slice(active.selectionStart, active.selectionEnd);
    }
  }
  if (!selectedText && active?.type !== 'password') selectedText = window.getSelection()?.toString() ?? '';
  // Canvas-based document editors expose selected text through their copy handler.
  if (!selectedText && active?.type !== 'password' && options.googleSelection && location.hostname === 'docs.google.com') {
    let target = active ?? document.body;
    try { if (target?.tagName === 'IFRAME') target = target.contentDocument?.activeElement ?? target; } catch {}
    const world = target?.ownerDocument?.defaultView ?? window;
    if (target && typeof world.DataTransfer === 'function' && typeof world.ClipboardEvent === 'function') {
      const transfer = new world.DataTransfer();
      target.dispatchEvent(new world.ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: transfer }));
      selectedText = transfer.getData('text/plain') || '';
    }
  }
  const base = { url: location.href, title: document.title, contentType: document.contentType,
    selectedText: selectedText.slice(0, maxChars), truncated: selectedText.length > maxChars };
  if (options.kind === 'selection') return { ...base, text: base.selectedText };
  const excluded = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'SVG', 'CANVAS']);
  const blocks = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BR']);
  const fragments = []; const links = [];
  let count = 0, length = 0, truncated = base.truncated;
  const append = value => {
    if (length >= maxChars) { truncated = true; return; }
    const text = clean(value);
    fragments.push(text.slice(0, maxChars - length));
    length += text.length;
    if (length > maxChars) truncated = true;
  };
  const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  function walk(node, depth) {
    if (!node || length >= maxChars || ++count > 12000 || depth > 100) { truncated = true; return; }
    if (node.nodeType === 3) { append(options.format === 'html' ? escape(node.textContent) : node.textContent); return; }
    if (node.nodeType !== 1 || excluded.has(node.tagName) || node.hidden || node.getAttribute('aria-hidden') === 'true') return;
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return;
    if (node.tagName === 'INPUT' && ['password', 'hidden', 'file'].includes(node.type)) return;
    const block = blocks.has(node.tagName);
    const tag = node.tagName.toLowerCase();
    const html = options.format === 'html';
    if (html) append(`<${tag}>`);
    else if (block) append('\n');
    if (options.format === 'markdown' && /^H[1-6]$/.test(node.tagName)) append(`${'#'.repeat(Number(node.tagName[1]))} `);
    if (options.format === 'markdown' && node.tagName === 'LI') append('- ');
    if (/^(INPUT|TEXTAREA)$/.test(node.tagName)) append(html ? escape(node.value ?? '') : node.value ?? '');
    else if (node.tagName === 'IMG') append(html ? escape(node.alt ?? '') : node.alt ?? '');
    else {
      for (const child of node.childNodes) walk(child, depth + 1);
      if (node.shadowRoot) for (const child of node.shadowRoot.childNodes) walk(child, depth + 1);
    }
    if (node.tagName === 'A') {
      try {
        const url = new URL(node.getAttribute('href'), location.href);
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
          if (links.length < 200) links.push({ text: clean(node.innerText).slice(0, 300), url: url.href });
          if (options.format === 'markdown') append(` (${url.href})`);
        }
      } catch {}
    }
    if (html) append(`</${tag}>`);
    else if (block) append('\n');
  }
  walk(document.body, 0);
  return { ...base, text: fragments.join('').replace(/\n{3,}/g, '\n\n').trim().slice(0, maxChars),
    ...(options.includeLinks ? { links } : {}), truncated, nodesRead: Math.min(count, 12000) };
}

/** Downloads in the page's authenticated session with a hard streaming size bound. */
export async function fetchContentFile(options) {
  if (location.href !== options.expectedUrl) throw new Error('STALE_DOCUMENT');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 25000);
  try {
    const response = await fetch(options.url, { credentials: 'include', cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`CONTENT_HTTP_${response.status}`);
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > options.maxBytes) throw new Error('CONTENT_TOO_LARGE');
    const chunks = []; let size = 0;
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > options.maxBytes) { await reader.cancel(); throw new Error('CONTENT_TOO_LARGE'); }
        chunks.push(value);
      }
    } else {
      const value = new Uint8Array(await response.arrayBuffer());
      if (value.byteLength > options.maxBytes) throw new Error('CONTENT_TOO_LARGE');
      chunks.push(value); size = value.byteLength;
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    if (options.format === 'pdf' && new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') throw new Error('INVALID_PDF');
    if (options.format === 'xlsx' && !(bytes[0] === 80 && bytes[1] === 75)) throw new Error('INVALID_XLSX');
    if (options.format === 'md' && (response.headers.get('content-type') ?? '').includes('text/html')) throw new Error('EXPORT_RETURNED_HTML');
    if (location.href !== options.expectedUrl) throw new Error('STALE_DOCUMENT');
    let binary = '';
    for (let index = 0; index < bytes.length; index += 16384) binary += String.fromCharCode(...bytes.subarray(index, index + 16384));
    return { base64: btoa(binary), bytes: size, sourceUrl: response.url,
      contentType: response.headers.get('content-type') ?? '', url: location.href };
  } finally { clearTimeout(timer); }
}

export async function readYouTubeTranscript(options) {
  const expected = new URL(options.expectedUrl);
  if (!['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(expected.hostname) || expected.pathname !== '/watch') {
    return { available: false, reason: 'not_youtube_watch' };
  }
  const videoId = expected.searchParams.get('v');
  if (!/^[\w-]{11}$/.test(videoId ?? '')) return { available: false, reason: 'invalid_video_id' };
  if (location.href !== options.expectedUrl) throw new Error('STALE_DOCUMENT');
  let player = document.querySelector('#movie_player');
  let response;
  try { response = player?.getPlayerResponse?.(); } catch {}
  if (!response || response.videoDetails?.videoId !== videoId) {
    const initial = globalThis.ytInitialPlayerResponse;
    if (initial?.videoDetails?.videoId === videoId) response = initial;
  }
  const tracks = response?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  const track = tracks.find(item => options.language && item.languageCode === options.language)
    ?? tracks.find(item => item.kind !== 'asr') ?? tracks[0];
  const render = items => {
    let size = 0; let truncated = false; const lines = []; const segments = [];
    for (const item of items) {
      const text = String(item.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const seconds = Math.max(0, Math.floor(Number(item.seconds) || 0));
      const stamp = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      const line = `[${stamp}] ${text}`;
      if (segments.length >= 5000 || size + line.length > options.maxChars) { truncated = true; break; }
      lines.push(line); segments.push({ seconds, text }); size += line.length + 1;
    }
    return { available: segments.length > 0, videoId, url: location.href, title: document.title,
      language: track?.languageCode ?? options.language ?? null, autoGenerated: track?.kind === 'asr',
      text: lines.join('\n'), segments, truncated };
  };
  if (track?.baseUrl) {
    const endpoint = new URL(track.baseUrl);
    if (!['youtube.com', 'www.youtube.com'].includes(endpoint.hostname) || endpoint.protocol !== 'https:' || endpoint.pathname !== '/api/timedtext') {
      throw new Error('UNTRUSTED_CAPTION_URL');
    }
    endpoint.searchParams.set('fmt', 'json3');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const result = await fetch(endpoint.href, { credentials: 'include', signal: controller.signal, redirect: 'error' });
      if (!result.ok) throw new Error(`CAPTION_HTTP_${result.status}`);
      const reader = result.body?.getReader(); const chunks = []; let size = 0;
      if (reader) {
        for (;;) {
          const item = await reader.read(); if (item.done) break;
          size += item.value.byteLength;
          if (size > 5 * 1024 * 1024) { await reader.cancel(); throw new Error('CAPTIONS_TOO_LARGE'); }
          chunks.push(item.value);
        }
      } else {
        const bytes = new Uint8Array(await result.arrayBuffer());
        if (bytes.length > 5 * 1024 * 1024) throw new Error('CAPTIONS_TOO_LARGE');
        chunks.push(bytes);
      }
      const data = JSON.parse(await new Blob(chunks).text());
      if (location.href !== options.expectedUrl) throw new Error('STALE_DOCUMENT');
      if (Array.isArray(data.events)) {
        const transcript = render(data.events.map(item => ({ seconds: Number(item.tStartMs) / 1000,
          text: Array.isArray(item.segs) ? item.segs.map(segment => segment.utf8 ?? '').join('') : '' })));
        if (transcript.available) return transcript;
      }
    } catch (failure) {
      if (failure.message === 'STALE_DOCUMENT') throw failure;
      // An already visible transcript remains usable when signed caption URLs expire.
    } finally { clearTimeout(timer); }
  }
  const visible = [...document.querySelectorAll('ytd-transcript-segment-renderer')].map(element => {
    const stamp = element.querySelector('.segment-timestamp')?.textContent?.trim() ?? '';
    const seconds = stamp.split(':').reduce((value, part) => value * 60 + (Number(part) || 0), 0);
    return { seconds, text: element.querySelector('.segment-text')?.textContent ?? '' };
  });
  if (location.href !== options.expectedUrl) throw new Error('STALE_DOCUMENT');
  const result = render(visible);
  return result.available ? result : { ...result, reason: 'captions_unavailable',
    message: 'No readable captions were returned. Open the video transcript or try another caption language.' };
}

/** Native WebMCP handles stay in their own document; never reconstructed from model data. */
export async function webMcpPage(action, args = {}) {
  const candidates = [
    ['document.modelContext', document.modelContext, 'getTools'],
    ['navigator.modelContext', navigator.modelContext, 'getTools'],
    ['navigator.modelContextTesting', navigator.modelContextTesting, 'listTools'],
  ];
  const found = candidates.find(([, context, method]) => typeof context?.[method] === 'function' && typeof context.executeTool === 'function');
  if (!found) return { supported: false, reason: 'native_webmcp_unavailable' };
  const [api, context, method] = found;
  const key = '__bezbrowserNativeWebMcpV1';
  let state = globalThis[key];
  if (!state || state.context !== context || state.url !== location.href) {
    state?.context?.removeEventListener?.('toolchange', state.invalidate);
    state = { context, url: location.href, generation: crypto.randomUUID(), tools: [], invalidated: false };
    state.invalidate = () => { state.invalidated = true; };
    context.addEventListener?.('toolchange', state.invalidate);
    globalThis[key] = state;
  }
  const parseSchema = value => typeof value === 'string' ? JSON.parse(value) : value ?? null;
  const describe = (tool, index) => ({ id: String(index), name: tool.name, title: tool.title ?? '',
    description: tool.description ?? '', origin: tool.origin ?? location.origin,
    inputSchema: parseSchema(tool.inputSchema), outputSchema: parseSchema(tool.outputSchema),
    annotations: tool.annotations ?? {} });
  if (action === 'discover') {
    const tools = await context[method](method === 'getTools' && args.fromOrigins?.length ? { fromOrigins: args.fromOrigins } : undefined);
    if (!Array.isArray(tools)) throw new Error('INVALID_WEBMCP_REGISTRY');
    state.tools = tools.slice(0, 200); state.generation = crypto.randomUUID(); state.invalidated = false;
    state.metadata = state.tools.map(describe);
    return { supported: true, transport: api, generation: state.generation, tools: state.metadata,
      truncated: tools.length > 200, url: location.href };
  }
  if (action !== 'invoke') throw new Error('INVALID_WEBMCP_ACTION');
  if (!args.generation || args.generation !== state.generation || state.invalidated || state.url !== location.href) {
    throw new Error('STALE_WEBMCP_GENERATION');
  }
  let matches = state.metadata.filter(tool => args.toolId != null ? tool.id === args.toolId : tool.name === args.name);
  if (matches.length !== 1) throw new Error(matches.length ? 'AMBIGUOUS_WEBMCP_TOOL' : 'WEBMCP_TOOL_NOT_FOUND');
  const metadata = matches[0]; const tool = state.tools[Number(metadata.id)];
  const current = await context[method](method === 'getTools' && args.fromOrigins?.length ? { fromOrigins: args.fromOrigins } : undefined);
  const source = tool.source ?? tool.window;
  const fresh = current.filter(item => item.name === metadata.name && (item.origin ?? location.origin) === metadata.origin
    && (source == null || (item.source ?? item.window) === source));
  if (state.invalidated || fresh.length !== 1 || JSON.stringify(describe(fresh[0], Number(metadata.id))) !== JSON.stringify(metadata)) {
    throw new Error('STALE_WEBMCP_GENERATION');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), args.timeoutMs ?? 30000);
  try {
    const chromeMajor = Number(navigator.userAgent?.match(/(?:Chrome|Chromium)\/(\d+)/)?.[1]);
    const input = args.arguments ?? {};
    // Choose the documented signature before invocation. Never retry a mutating tool.
    const result = method === 'listTools'
      ? await context.executeTool(metadata.name, JSON.stringify(input))
      : await context.executeTool(tool, chromeMajor && chromeMajor < 155 ? JSON.stringify(input) : input, { signal: controller.signal });
    let output = result;
    if (typeof result === 'string') { try { output = JSON.parse(result); } catch {} }
    const encoded = JSON.stringify(output ?? null);
    if (encoded.length > 500000) throw new Error('WEBMCP_RESULT_TOO_LARGE');
    return { supported: true, transport: api, generation: state.generation, name: metadata.name,
      output: output ?? null, navigated: result === null, untrustedContent: true };
  } finally { clearTimeout(timer); }
}

export function createContentAdapters(host) {
  const { chrome, cdp, evaluate, guard = () => {}, emit = () => {} } = host;
  if (!chrome || typeof cdp !== 'function' || typeof evaluate !== 'function') throw new TypeError('Content adapter host is incomplete.');
  const registries = new Map(); const invocations = new Map();
  const clock = host.now ?? Date.now;
  const uuid = () => globalThis.crypto.randomUUID();
  const onEvent = (source, method, params = {}) => {
    if (source.sessionId || source.tabId == null) return;
    const registry = registries.get(source.tabId);
    if (method === 'WebMCP.toolsAdded' && registry) {
      for (const item of params.tools ?? []) registry.tools.set(item.toolId ?? `${item.frameId}:${item.name}`, item);
      registry.generation = uuid();
    } else if (method === 'WebMCP.toolsRemoved' && registry) {
      for (const item of params.tools ?? []) registry.tools.delete(item.toolId ?? `${item.frameId}:${item.name}`);
      registry.generation = uuid();
    } else if (method === 'WebMCP.toolResponded') {
      const pending = invocations.get(`${source.tabId}:${params.invocationId}`);
      if (pending) pending.resolve(params);
      else if (registry) { registry.results.set(params.invocationId, params); if (registry.results.size > 50) registry.results.delete(registry.results.keys().next().value); }
    } else if (method === 'Page.frameNavigated' && !params.frame?.parentId && registry) {
      registry.generation = uuid(); registry.tools.clear();
    }
    if (registry && ['WebMCP.toolsAdded', 'WebMCP.toolsRemoved'].includes(method)) {
      emit('webmcp.changed', { tabId: source.tabId, generation: registry.generation });
    }
  };
  const onDetach = source => { if (source.tabId != null) registries.delete(source.tabId); };
  chrome.debugger?.onEvent?.addListener(onEvent);
  chrome.debugger?.onDetach?.addListener(onDetach);

  async function identity(command, connection) {
    guard(command, connection, true);
    const id = command.args.tabId;
    const tab = await chrome.tabs.get(id);
    if (tab.incognito && command.operation !== 'webmcp.discover' && command.operation !== 'webmcp.invoke') {
      error('PRIVATE_TAB', 'Context export from private browsing is disabled.');
    }
    const url = httpUrl(tab.url);
    if (command.args.expectedUrl && command.args.expectedUrl !== url.href) error('STALE_DOCUMENT', 'The tab URL no longer matches expectedUrl.');
    const tree = await cdp(command, connection, 'Page.getFrameTree');
    const frame = tree?.frameTree?.frame;
    if (!frame?.id || !frame.loaderId) error('DOCUMENT_UNAVAILABLE', 'Chrome did not return a document identity.');
    const frameUrl = frame.url + (frame.urlFragment && !frame.url.includes('#') ? frame.urlFragment : '');
    if (frameUrl !== tab.url) error('STALE_DOCUMENT', 'The tab is navigating. Read it again after navigation.');
    guard(command, connection, true);
    return { tabId: id, url: url.href, origin: url.origin, title: tab.title, frameId: frame.id, loaderId: frame.loaderId };
  }
  async function verify(command, connection, before) {
    const after = await identity(command, connection);
    if (after.url !== before.url || after.frameId !== before.frameId || after.loaderId !== before.loaderId) {
      error('STALE_DOCUMENT', 'The tab document changed while content was being read.');
    }
    return after;
  }
  async function page(command, connection, fn, ...args) {
    let result;
    if (fn === readPageContent || fn === fetchContentFile) {
      const { frameTree } = await cdp(command, connection, 'Page.getFrameTree');
      const world = await cdp(command, connection, 'Page.createIsolatedWorld', {
        frameId: frameTree.frame.id, worldName: 'bezbrowser-content',
      });
      result = await cdp(command, connection, 'Runtime.evaluate', { expression: serial(fn, ...args),
        contextId: world.executionContextId, awaitPromise: true, returnByValue: true });
      if (result?.exceptionDetails) error('CONTENT_READ_FAILED',
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'Content read failed.');
    } else result = await evaluate(command, connection, serial(fn, ...args), true);
    const value = valueOf(result);
    if (value === undefined) error('CONTENT_READ_FAILED', 'The page did not return a serializable result.');
    return value;
  }
  async function discoverCdp(command, connection, before) {
    let registry = registries.get(before.tabId);
    const identityKey = `${connection.epoch}:${before.loaderId}`;
    if (!registry || registry.identityKey !== identityKey) {
      registry = { identityKey, generation: uuid(), tools: new Map(), results: new Map() };
      registries.set(before.tabId, registry);
      try { await cdp(command, connection, 'WebMCP.enable'); }
      catch (failure) {
        registries.delete(before.tabId);
        if (/not found|wasn't found|unknown method|not supported|not available/i.test(failure.message)) {
          return { supported: false, reason: 'webmcp_unavailable', tools: [], message: 'Neither native WebMCP nor the Chrome WebMCP debugging domain is available.' };
        }
        throw failure;
      }
    }
    await verify(command, connection, before);
    return { supported: true, transport: 'cdp', generation: registry.generation,
      tools: [...registry.tools.values()].slice(0, 200).map(tool => ({ id: tool.toolId ?? `${tool.frameId}:${tool.name}`,
        name: tool.name, description: tool.description ?? '', frameId: tool.frameId,
        inputSchema: tool.inputSchema ?? null, outputSchema: tool.outputSchema ?? null,
        annotations: tool.annotations ?? {} })), truncated: registry.tools.size > 200 };
  }
  async function invokeCdp(command, connection, before) {
    const args = command.args; const registry = registries.get(before.tabId);
    if (!registry || registry.identityKey !== `${connection.epoch}:${before.loaderId}` || args.generation !== registry.generation) {
      error('STALE_WEBMCP_GENERATION', 'Discover WebMCP tools again before invocation.');
    }
    const candidates = [...registry.tools.entries()].filter(([id, tool]) => args.toolId ? id === args.toolId : tool.name === args.name);
    if (candidates.length !== 1) error(candidates.length ? 'AMBIGUOUS_WEBMCP_TOOL' : 'WEBMCP_TOOL_NOT_FOUND', 'Select one toolId from the latest discovery.');
    const [, tool] = candidates[0];
    const response = await cdp(command, connection, 'WebMCP.invokeTool', { frameId: tool.frameId,
      ...(tool.toolId ? { toolId: tool.toolId } : { toolName: tool.name }), input: args.arguments ?? {} });
    if (!response?.invocationId) error('WEBMCP_PROTOCOL_ERROR', 'Chrome did not return an invocation ID.');
    const key = `${before.tabId}:${response.invocationId}`;
    let timer;
    try {
      const result = registry.results.get(response.invocationId) ?? await new Promise((resolve, reject) => {
        invocations.set(key, { resolve, reject });
        timer = setTimeout(() => {
          cdp(command, connection, 'WebMCP.cancelInvocation', { invocationId: response.invocationId }).catch(() => {});
          reject(new ExecutorError('OUTCOME_UNKNOWN', 'WebMCP invocation timed out; do not retry automatically.', { invocationId: response.invocationId }));
        }, Math.min(args.timeoutMs ?? 30000, 60000));
      });
      guard(command, connection, true);
      if (result.status !== 'Completed') error('WEBMCP_TOOL_ERROR', result.errorText ?? `WebMCP returned ${result.status}.`, { invocationId: response.invocationId, status: result.status });
      if (JSON.stringify(result.output ?? null).length > 500000) error('CONTENT_TOO_LARGE', 'WebMCP result exceeds 500000 characters.');
      return { supported: true, transport: 'cdp', invocationId: response.invocationId, output: result.output ?? null, untrustedContent: true };
    } finally { clearTimeout(timer); invocations.delete(key); registry.results.delete(response.invocationId); }
  }
  async function run(command, connection) {
    if (!CONTENT_OPERATIONS.has(command.operation)) error('UNSUPPORTED_OPERATION', 'Unknown content operation.');
    const args = command.args ?? {};
    const before = await identity(command, connection);
    let result;
    if (command.operation === 'content.read') {
      const maxChars = integer(args.maxChars, 80000, 1, MAX_CHARS, 'maxChars');
      let kind = args.kind ?? 'auto';
      if (kind === 'auto') kind = /^(?:www\.|m\.)?youtube\.com$/.test(new URL(before.url).hostname) ? 'youtube' : 'page';
      if (!['page', 'selection', 'youtube'].includes(kind)) error('INVALID_ARGUMENT', 'kind must be auto, page, selection, or youtube.');
      if (!['text', 'html', 'markdown'].includes(args.format ?? 'text')) error('INVALID_ARGUMENT', 'Invalid content format.');
      result = kind === 'youtube'
        ? await page(command, connection, readYouTubeTranscript, { expectedUrl: before.url, maxChars, language: args.language })
        : await page(command, connection, readPageContent, { kind, maxChars, format: args.format ?? 'text', googleSelection: true, includeLinks: Boolean(args.includeLinks) });
      await verify(command, connection, before);
      return { ...result, tabId: before.tabId, document: { frameId: before.frameId, loaderId: before.loaderId }, untrustedContent: true };
    }
    if (command.operation === 'content.export') {
      const maxBytes = integer(args.maxBytes, 8 * 1024 * 1024, 1, MAX_CONTENT_BYTES, 'maxBytes');
      const format = args.format ?? 'pdf';
      const kind = args.kind ?? 'auto';
      if (!['auto', 'pdf', 'google'].includes(kind)) error('INVALID_ARGUMENT', 'Invalid export kind.');
      if (!['pdf', 'md', 'xlsx'].includes(format)) error('INVALID_ARGUMENT', 'Invalid export format.');
      const google = kind !== 'pdf' ? googleExportSpec(before.url, format) : null;
      if (kind === 'google' && !google) error('UNSUPPORTED_PAGE', 'The tab is not an editable Google Docs, Sheets, or Slides document.');
      if (!google && format !== 'pdf') error('UNSUPPORTED_FORMAT', 'Only Google Workspace supports md/xlsx exports.');
      result = await page(command, connection, fetchContentFile, { url: google?.url ?? before.url,
        expectedUrl: before.url, format, maxBytes, timeoutMs: Math.min(args.timeoutMs ?? 25000, 60000) });
      await verify(command, connection, before);
      if (typeof result.base64 !== 'string' || !Number.isSafeInteger(result.bytes) || result.bytes < 0 || result.bytes > maxBytes
        || result.base64.length !== Math.ceil(result.bytes / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(result.base64)) {
        error('CONTENT_TOO_LARGE', 'The exported result exceeds the requested limit.');
      }
      return { ...result, tabId: before.tabId, filename: safeFileName(before.title, format), format,
        mimeType: google?.mimeType ?? 'application/pdf', exportedAt: clock(), untrustedContent: true };
    }
    const fromOrigins = args.fromOrigins ?? [];
    if (!Array.isArray(fromOrigins) || fromOrigins.length > 20 || fromOrigins.some(origin => {
      try { const url = new URL(origin); return url.protocol !== 'https:' || url.origin !== origin; } catch { return true; }
    })) error('INVALID_ARGUMENT', 'fromOrigins must contain up to 20 explicit HTTPS origins.');
    if (command.operation === 'webmcp.discover') {
      result = await page(command, connection, webMcpPage, 'discover', { fromOrigins });
      await verify(command, connection, before);
      return result.supported ? { ...result, tabId: before.tabId, untrustedContent: true } : await discoverCdp(command, connection, before);
    }
    if (!args.generation || typeof args.generation !== 'string') error('INVALID_ARGUMENT', 'generation from discovery is required.');
    if (typeof args.arguments !== 'object' && args.arguments !== undefined || args.arguments === null || Array.isArray(args.arguments)) error('INVALID_ARGUMENT', 'arguments must be a JSON object.');
    if (registries.get(before.tabId)?.generation === args.generation) return await invokeCdp(command, connection, before);
    result = await page(command, connection, webMcpPage, 'invoke', { generation: args.generation, name: args.name,
      toolId: args.toolId, arguments: args.arguments ?? {}, fromOrigins, timeoutMs: Math.min(args.timeoutMs ?? 30000, 60000) });
    if (!result.supported) error('WEBMCP_UNAVAILABLE', 'This document no longer exposes the discovered WebMCP API.');
    // A WebMCP action may deliberately navigate; do not turn a completed mutation into a retryable stale read.
    guard(command, connection, true);
    return { ...result, tabId: before.tabId };
  }
  function dispose() {
    chrome.debugger?.onEvent?.removeListener(onEvent); chrome.debugger?.onDetach?.removeListener(onDetach);
    registries.clear();
    for (const pending of invocations.values()) pending.reject(new ExecutorError('OUTCOME_UNKNOWN', 'WebMCP executor was disposed.'));
    invocations.clear();
  }
  return { run, dispose };
}
