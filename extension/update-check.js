// "A newer version exists" notice. Chrome itself installs updates from manifest.update_url;
// this only tells the user when a release is published but not yet installed here.
export const UPDATE_ALARM = 'bezbrowser-update-check';
export const UPDATES_URL = 'https://github.com/megamen32/bezbrowser/releases/latest/download/updates.xml';
const CHECK_PERIOD_MINUTES = 360;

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

export function installUpdateCheck({ chrome = globalThis.chrome, fetchImpl = globalThis.fetch } = {}) {
  const current = chrome.runtime.getManifest().version;
  const run = async () => {
    const latest = await latestVersion(fetchImpl);
    const available = latest !== null && isNewer(latest, current);
    await chrome.storage.local.set({ updateAvailable: available ? { latest, current } : null }).catch(() => {});
    await chrome.action.setBadgeText({ text: available ? '↑' : '' }).catch(() => {});
    if (available) await chrome.action.setTitle({ title: `bezbrowser ${latest} is available (installed ${current})` }).catch(() => {});
  };
  chrome.alarms.create(UPDATE_ALARM, { delayInMinutes: 1, periodInMinutes: CHECK_PERIOD_MINUTES });
  chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === UPDATE_ALARM) void run(); });
  return run;
}
