import { normalizeConfig } from './common.js';

const $ = id => document.getElementById(id);
const form = $('settings');
let hasDeviceKey = false;
function notice(message, error = false) {
  $('notice').textContent = message;
  $('notice').classList.toggle('error', error);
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
    $('identity').textContent = status?.browserId ? `Профиль ${status.browserId}` : '';
    $('version').textContent = `v${chrome.runtime.getManifest().version}`;
  } catch { $('state').textContent = 'Расширение перезапускается'; }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    const existing = await chrome.storage.local.get('deviceKey');
    const config = normalizeConfig({ serverUrl: $('serverUrl').value,
      deviceKey: $('deviceKey').value || existing.deviceKey,
      browserLabel: $('browserLabel').value });
    if (!config.serverUrl || !config.deviceKey) throw new Error('Введите адрес сервера и ключ подключения.');
    await chrome.storage.local.set({ ...config, explicitOptions: true });
    hasDeviceKey = true;
    $('deviceKey').value = '';
    $('deviceKey').placeholder = 'Ключ сохранён; введите новый для замены';
    $('keyHint').textContent = 'Пустое поле сохраняет действующий ключ.';
    notice('Настройки сохранены.');
    await chrome.runtime.sendMessage({ type: 'bezbrowser.reconnect' });
    await refreshStatus();
  } catch (error) { notice(error.message, true); }
  finally { submit.disabled = false; }
});
$('reconnect').addEventListener('click', async () => {
  try { await chrome.runtime.sendMessage({ type: 'bezbrowser.reconnect' }); await refreshStatus(); }
  catch { notice('Не удалось переподключиться. Перезагрузите страницу настроек.', true); }
});

const saved = await chrome.storage.local.get(['serverUrl', 'browserLabel', 'deviceKey']);
$('serverUrl').value = saved.serverUrl ?? '';
$('browserLabel').value = saved.browserLabel ?? '';
hasDeviceKey = Boolean(saved.deviceKey);
if (hasDeviceKey) {
  $('deviceKey').placeholder = 'Ключ сохранён; введите новый для замены';
  $('keyHint').textContent = 'Пустое поле сохраняет действующий ключ.';
}
await refreshStatus();
setInterval(refreshStatus, 2500);
