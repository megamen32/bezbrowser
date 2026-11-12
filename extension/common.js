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

export function normalizeConfig(value = {}) {
  return {
    serverUrl: normalizeServerUrl(value.serverUrl),
    deviceKey: typeof value.deviceKey === 'string' ? value.deviceKey : '',
    browserLabel: typeof value.browserLabel === 'string' ? value.browserLabel.trim().slice(0, 200) : '',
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
