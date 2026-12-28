import { buildBridgeSave, bridgeUrlsText, activeBridgeLine } from './bridge-settings.js';

const $ = id => document.getElementById(id);
const form = $('settings');
let hasDeviceKey = false;
function notice(message, error = false) {
  $('notice').textContent = message;
  $('notice').classList.toggle('error', error);
}
function showWarnings(warnings) {
  $('urlWarnings').textContent = warnings.join(' ');
}
async function refreshStatus() {
  try {
    const status = await chrome.runtime.sendMessage({ type: 'bezbrowser.status' });
    const labels = { stopped: 'Остановлено', unconfigured: 'Нужно настроить подключение',
      connecting: 'Подключаемся', authenticating: 'Проверяем ключ сервера',
      connected: 'Подключено', backoff: 'Ожидаем повторного подключения' };
    $('state').textContent = labels[status?.state] ?? 'Статус недоступен';
    $('indicator').classList.toggle('connected', status?.state === 'connected');
    $('detail').textContent = status?.error?.message ?? (status?.state === 'connected'
      ? 'MCP-сервер может работать с этим профилем.' : 'Расширение подключается автоматически.');
    $('activeUrl').textContent = activeBridgeLine(status);
    $('identity').textContent = status?.browserId ? 'Профиль ' + status.browserId : '';
    $('version').textContent = 'v' + chrome.runtime.getManifest().version;
  } catch { $('state').textContent = 'Расширение перезапускается'; }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    const existing = await chrome.storage.local.get('deviceKey');
    const saved = buildBridgeSave({ text: $('serverUrls').value,
      deviceKey: $('deviceKey').value || existing.deviceKey,
      browserLabel: $('browserLabel').value });
    showWarnings(saved.warnings);
    if (!saved.serverUrl || !saved.deviceKey) throw new Error('Введите адрес сервера и ключ подключения.');
    await chrome.storage.local.set({ serverUrl: saved.serverUrl, serverUrls: saved.serverUrls,
      deviceKey: saved.deviceKey, browserLabel: saved.browserLabel, explicitOptions: true });
    hasDeviceKey = true;
    $('deviceKey').value = '';
    $('deviceKey').placeholder = 'Ключ сохранён; введите новый для замены';
    $('keyHint').textContent = 'Пустое поле сохраняет действующий ключ.';
    notice(saved.warnings.length ? 'Настройки сохранены без некорректных адресов.' : 'Настройки сохранены.');
    await chrome.runtime.sendMessage({ type: 'bezbrowser.reconnect' });
    await refreshStatus();
  } catch (error) { notice(error.message, true); }
  finally { submit.disabled = false; }
});
$('reconnect').addEventListener('click', async () => {
  try { await chrome.runtime.sendMessage({ type: 'bezbrowser.reconnect' }); await refreshStatus(); }
  catch { notice('Не удалось переподключиться. Перезагрузите страницу настроек.', true); }
});
$('serverUrls').addEventListener('input', () => showWarnings(buildBridgeSave({ text: $('serverUrls').value }).warnings));

const saved = await chrome.storage.local.get(['serverUrl', 'serverUrls', 'browserLabel', 'deviceKey']);
$('serverUrls').value = bridgeUrlsText(saved);
$('browserLabel').value = saved.browserLabel ?? '';
hasDeviceKey = Boolean(saved.deviceKey);
if (hasDeviceKey) {
  $('deviceKey').placeholder = 'Ключ сохранён; введите новый для замены';
  $('keyHint').textContent = 'Пустое поле сохраняет действующий ключ.';
}
await refreshStatus();
setInterval(refreshStatus, 2500);
