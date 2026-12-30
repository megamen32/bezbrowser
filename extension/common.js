export const PROTOCOL = 1;
export const RECONNECT_ALARM = 'bezbrowser.reconnect';

export class ExecutorError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ExecutorError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function serializeError(error) {
  return {
    code: typeof error?.code === 'string' ? error.code : 'CHROME_ERROR',
    message: error instanceof Error ? error.message : String(error),
    ...(error?.details !== undefined ? { details: error.details } : {}),
  };
}

export function normalizeServerUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  let url;
  try { url = new URL(value.trim()); } catch {
    throw new ExecutorError('INVALID_CONFIG', 'Введите адрес wss:// сервера или ws:// loopback.');
  }
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol === 'http:') url.protocol = 'ws:';
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' ||
    /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback)) {
    throw new ExecutorError('INVALID_CONFIG', 'Для удалённого сервера нужен wss://; ws:// доступен для loopback.');
  }
  if (url.username || url.password || url.hash) {
    throw new ExecutorError('INVALID_CONFIG', 'Передайте ключ отдельно от адреса сервера.');
  }
  if (url.pathname === '/') url.pathname = '/bridge';
  return url.href;
}

export function splitServerUrlList(value) {
  const parts = typeof value === 'string' ? value.split(/[\r\n,]+/)
    : Array.isArray(value) ? value.filter(item => typeof item === 'string').flatMap(item => item.split(/[\r\n,]+/))
      : [];
  return parts.map(item => item.trim()).filter(Boolean);
}

export function checkServerUrl(raw) {
  let url;
  try { url = new URL(raw); } catch {
    return { ok: false, message: 'Некорректный адрес сервера: ' + raw };
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return { ok: false, message: 'Адрес должен начинаться с ws:// или wss://: ' + raw };
  }
  try {
    return { ok: true, url: normalizeServerUrl(raw) };
  } catch (error) {
    return { ok: false, message: error.message + ' ' + raw };
  }
}

export function resolveServerUrls({ serverUrls, serverUrl } = {}) {
  const legacy = typeof serverUrl === 'string' ? serverUrl.trim() : '';
  const checked = [legacy, ...splitServerUrlList(serverUrls)]
    .filter(Boolean)
    .map(checkServerUrl);
  return {
    serverUrls: [...new Set(checked.filter(item => item.ok).map(item => item.url))],
    warnings: checked.filter(item => !item.ok).map(item => item.message),
  };
}

export function normalizeConfig(value = {}) {
  const legacyOnly = value.serverUrls === undefined || value.serverUrls === null;
  const resolved = legacyOnly
    ? { serverUrls: [normalizeServerUrl(value.serverUrl)].filter(Boolean), warnings: [] }
    : resolveServerUrls(value);
  return {
    serverUrl: resolved.serverUrls[0] ?? '',
    serverUrls: resolved.serverUrls,
    deviceKey: typeof value.deviceKey === 'string' ? value.deviceKey : '',
    browserLabel: typeof value.browserLabel === 'string' ? value.browserLabel.trim().slice(0, 200) : '',
    ...(Number.isSafeInteger(value.tabLimit) && value.tabLimit >= 1 ? { tabLimit: value.tabLimit } : {}),
    ...(resolved.warnings.length ? { warnings: resolved.warnings } : {}),
  };
}

export function planBridgeConnections(currentUrls = [], nextUrls = []) {
  const current = new Set(currentUrls);
  const next = [...new Set(nextUrls)];
  const nextSet = new Set(next);
  return {
    open: next.filter(url => !current.has(url)),
    keep: next.filter(url => current.has(url)),
    close: [...new Set(currentUrls)].filter(url => !nextSet.has(url)),
  };
}

export async function hmacProof(crypto, deviceKey, message) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(deviceKey),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function verifyHmacProof(crypto, deviceKey, message, proof) {
  if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/i.test(proof)) return false;
  const encoder = new TextEncoder();
  const bytes = Uint8Array.from(proof.match(/../g), pair => parseInt(pair, 16));
  const key = await crypto.subtle.importKey('raw', encoder.encode(deviceKey),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, bytes, encoder.encode(message));
}
