// Chrome installs updates from manifest.update_url, but on its own schedule (hours) and an
// MV3 worker that never idles (the bridge socket keeps it alive) never applies a downloaded
// update. So when a newer release is published we ask Chrome to fetch it now and reload into
// it once downloaded. Everything here fails open: a problem only leaves the notice.
export const UPDATE_ALARM = 'bezbrowser-update-check';
export const UPDATES_URL = 'https://github.com/megamen32/bezbrowser/releases/latest/download/updates.xml';
const CHECK_PERIOD_MINUTES = 60;
const RELOAD_DELAY_MS = 2000;

export function parseUpdatesXml(text) {
  const match = /<updatecheck\b[^>]*\bversion=['"]([0-9]+(?:\.[0-9]+){0,3})['"]/.exec(String(text));
  return match ? match[1] : null;
}

export function isNewer(candidate, current) {
  const a = String(candidate).split('.').map(Number), b = String(current).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const delta = (a[i] || 0) - (b[i] || 0);
    if (delta) return delta > 0;
  }
  return false;
}

/** Fail open: any network or parse problem means "no notice", never an error. */
export async function latestVersion(fetchImpl = fetch, url = UPDATES_URL) {
  try {
    const response = await fetchImpl(url, { cache: 'no-store' });
    return response.ok ? parseUpdatesXml(await response.text()) : null;
  } catch { return null; }
}

export const updateAction = ({ latest, current }) =>
  latest !== null && latest !== undefined && isNewer(latest, current) ? 'request' : 'none';

export function installUpdateCheck({ chrome = globalThis.chrome, fetchImpl = globalThis.fetch, reloadDelayMs = RELOAD_DELAY_MS } = {}) {
  const current = chrome.runtime.getManifest().version;
  chrome.runtime.onUpdateAvailable?.addListener(() => {
    setTimeout(() => { try { chrome.runtime.reload(); } catch {} }, reloadDelayMs);
  });
  const run = async () => {
    const latest = await latestVersion(fetchImpl);
    const available = updateAction({ latest, current }) === 'request';
    await chrome.storage.local.set({ updateAvailable: available ? { latest, current } : null }).catch(() => {});
    await chrome.action.setBadgeText({ text: available ? '↑' : '' }).catch(() => {});
    if (available) await chrome.action.setTitle({ title: `bezbrowser ${latest} is available (installed ${current})` }).catch(() => {});
    if (available) await chrome.runtime.requestUpdateCheck?.().catch(() => {});
  };
  chrome.alarms.create(UPDATE_ALARM, { delayInMinutes: 1, periodInMinutes: CHECK_PERIOD_MINUTES });
  chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === UPDATE_ALARM) void run(); });
  return run;
}
