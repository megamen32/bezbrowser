import { normalizeConfig, splitServerUrlList } from './common.js';

// Pure helpers for the bridge address list shown on the options page and in
// the side panel. No I/O: callers read storage and status, then render.

export function bridgeUrlsText(stored = {}) {
  const urls = splitServerUrlList(stored.serverUrls);
  if (urls.length) return urls.join('\n');
  return typeof stored.serverUrl === 'string' ? stored.serverUrl : '';
}

export function buildBridgeSave({ text = '', deviceKey = '', browserLabel = '' } = {}) {
  const config = normalizeConfig({ serverUrls: splitServerUrlList(text), deviceKey, browserLabel });
  return {
    serverUrl: config.serverUrl,
    serverUrls: config.serverUrls,
    deviceKey: config.deviceKey,
    browserLabel: config.browserLabel,
    warnings: config.warnings ?? [],
  };
}

// Only meaningful with a list: a single address has no failover to show.
export function activeUrlFor(status = {}) {
  const urls = Array.isArray(status.serverUrls) ? status.serverUrls : [];
  return urls.length > 1 && typeof status.activeUrl === 'string' ? status.activeUrl : '';
}

export function activeBridgeLine(status = {}) {
  const url = activeUrlFor(status);
  return url ? 'Активный адрес: ' + url : '';
}

export function withActiveBridge(label, status = {}) {
  const url = activeUrlFor(status);
  return url ? label + ' · ' + url : label;
}
