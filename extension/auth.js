const $ = name => document.getElementById(name);
let id = '', busy = false;
try { id = decodeURIComponent(location.hash.slice(1)); } catch {}
const clearFields = () => { $('password').value = ''; $('username').value = ''; };
async function send(action, fields = {}) {
  const response = await chrome.runtime.sendMessage({ type: 'bezbrowser.auth', credentialId: id, action, ...fields });
  if (!response?.ok) {
    const error = new Error(response?.error?.message ?? 'Запрос недоступен');
    error.code = response?.error?.code; throw error;
  }
  return response.result;
}
function show(info) {
  $('origin').textContent = info.origin;
  $('credentials').hidden = info.status !== 'waiting';
  $('cancel').hidden = ['applied', 'failed', 'cancelled'].includes(info.status);
  $('cancel').textContent = info.status === 'ready' ? 'Отозвать разрешение' : 'Отмена';
  $('status').textContent = info.status === 'waiting' ? 'Ожидает ввода' : info.status === 'ready'
    ? 'Передано. Агент может заполнить форму. Можно отозвать разрешение до заполнения или закрыть это окно.'
    : 'Состояние: ' + info.status;
}
function showError(error) {
  $('status').textContent = error.message;
  if (['AUTH_REQUEST_EXPIRED', 'AUTH_DOCUMENT_CHANGED', 'UNTRUSTED_SENDER'].includes(error.code)) {
    clearFields(); $('credentials').hidden = true; $('cancel').hidden = true;
  }
}
try { if (!id) throw new Error('В ссылке отсутствует запрос на вход.'); show(await send('info')); }
catch (error) { showError(error); $('credentials').hidden = true; $('cancel').hidden = true; }
$('credentials').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  busy = true;
  const button = event.submitter ?? $('credentials').querySelector('[type=submit]');
  button.disabled = true;
  try {
    const result = await send('submit', { username: $('username').value, password: $('password').value });
    clearFields(); show(result);
  } catch (error) { showError(error); }
  finally { busy = false; button.disabled = false; }
});
$('cancel').addEventListener('click', async () => {
  try { show(await send('cancel')); clearFields(); window.close(); }
  catch (error) { showError(error); }
});
window.addEventListener('pagehide', clearFields);
