import { createTransport } from './transport.js';
import { cleanupOtherEpochs, forgetSessionGroup, reconcileLeaseTab } from './session-groups.js';
import { listenForLeaseExpiry } from './session-expiry.js';
import { RECONNECT_ALARM } from './common.js';
import {installUserInterface} from './user-interface.js';
import { createRouteEpochs } from './route-epochs.js';
import { installUpdateCheck } from './update-check.js';

const routeEpochs = createRouteEpochs(chrome);
const transport = createTransport({ routeEpochs });
installUserInterface({chrome,transport});
installUpdateCheck({ chrome });
listenForLeaseExpiry(chrome, tabId => reconcileLeaseTab(chrome, tabId));
// The previous worker's socket and its server leases ended with that worker.
// Finish its visual cleanup before this worker can receive fresh lease grants.
const recovered = cleanupOtherEpochs(chrome, null).catch(() => {});
const start = () => { void recovered.then(() => transport.start()).catch(() => {}); };

chrome.tabGroups?.onRemoved.addListener(group => { void forgetSessionGroup(chrome, group.id).catch(() => {}); });
chrome.runtime.onStartup.addListener(start);
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onExtensionLoaded?.addListener(start);
chrome.runtime.onEnabled?.addListener(start);
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === RECONNECT_ALARM) void recovered.then(() => transport.wake()).catch(() => {});
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ['serverUrl', 'serverUrls', 'deviceKey', 'browserLabel'].some(key => key in changes)) {
    void transport.reconfigure();
  }
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === 'bezbrowser.status') {
    respond(transport.getStatus()); return;
  }
  if (message?.type === 'bezbrowser.reconnect') {
    recovered.then(() => transport.reconnect()).then(respond, () => respond({ state: 'error' }));
    return true;
  }
});

// Every service-worker activation can recover its connection, including restart
// after suspension. Listener registration above is synchronous.
start();
