import { CHAT_STORAGE_KEY, PAUSED_TABS_KEY, CHAT_PROVIDER_KEY } from './user-interface.js';

import { withActiveBridge } from './bridge-settings.js';

const $ = id => document.getElementById(id);
const explicitTab = new URL(location.href).searchParams.get('tabId');
if (explicitTab !== null) document.body.classList.add('standalone');
let owner = null, tabs = [], paused = false, thread = null, lastRender = '', updating = false, updatePending = false;
let attached = { mentions: [] }, pendingTabs = new Map(), cameraStream = null, recognition = null, speaking = false;
let windowId;
const rpc = async (action, args = {}) => {
  const response = await chrome.runtime.sendMessage({ type: 'bezbrowser.ui', action, args });
  if (!response?.ok) throw new Error(response?.error?.message ?? 'Расширение не ответило. Перезагрузите панель.');
  return response.result;
};
const feedback = (text, error = false) => { $('feedback').textContent = text; $('feedback').classList.toggle('error', error); };
const safe = task => async (...args) => { try { await task(...args); } catch (failure) { feedback(failure.message, true); } };
const label = { pending: 'В очереди агенту', claimed: 'В работе', answered: 'Готово', cancelled: 'Остановлено' };
const time = timestamp => new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function node(tag, className, text) { const result = document.createElement(tag); if (className) result.className = className; if (text != null) result.textContent = text; return result; }
function requireOwner() { if (!owner) throw new Error('Откройте обычную страницу в браузере, затем вернитесь к панели.'); return owner; }

function renderMessages() {
  const signature = JSON.stringify(thread?.messages ?? []);
  if (signature === lastRender) return;
  lastRender = signature;
  const list = $('messages');
  const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 110;
  const content = document.createDocumentFragment();
  if (!thread?.messages?.length) {
    const empty = node('div', 'empty-state');
    empty.append(node('span', 'empty-mark', 'b.'), node('h1', '', 'Работаем со страницей'),
      node('p', '', 'Задайте вопрос или поручите задачу. Прикрепите выделение, страницу или несколько вкладок.'));
    content.append(empty);
  }
  for (const message of thread?.messages ?? []) {
    const article = node('article', `message ${message.role}`);
    const head = node('header', 'message-header');
    head.append(node('span', 'message-author', message.role === 'user' ? 'Вы' : message.role === 'assistant' ? 'Агент' : 'BezBrowser'),
      node('time', '', time(message.createdAt)));
    if (message.state) head.append(node('span', 'message-state', label[message.state] ?? message.state));
    const copy = node('button', 'message-copy', 'Копировать'); copy.type = 'button';
    copy.addEventListener('click', safe(async () => { await navigator.clipboard.writeText(message.text); feedback('Текст скопирован'); }));
    head.append(copy);
    if (message.requestId && ['pending', 'claimed'].includes(message.state)) {
      const cancel = node('button', 'cancel-request', 'Отменить'); cancel.type = 'button';
      cancel.addEventListener('click', safe(async () => { await rpc('cancel', { requestId: message.requestId }); await refresh(); }));
      head.append(cancel);
    }
    article.append(head, node('div', 'message-body', message.text));
    if (message.context?.primary || message.context?.mentions?.length || message.context?.images?.length) {
      const details = node('details');
      const count = (message.context.primary ? 1 : 0) + (message.context.mentions?.length ?? 0) + (message.context.images?.length ?? 0);
      details.append(node('summary', '', `Прикреплено: ${count}`));
      for (const item of [message.context.primary, ...(message.context.mentions ?? [])].filter(Boolean)) {
        details.append(node('strong', '', item.title || item.url), node('p', '', item.url));
        if (item.selectedText || item.text) details.append(node('pre', '', item.selectedText || item.text));
      }
      for (const image of message.context.images ?? []) {
        const preview = node('img'); preview.src = image.dataUrl; preview.alt = image.name; preview.style.maxWidth = '100%';
        details.append(preview);
      }
      article.append(details);
    }
    content.append(article);
  }
  list.replaceChildren(content);
  if (nearBottom || !thread?.messages?.length) list.scrollTop = list.scrollHeight;
}
function renderAttachments() {
  const area = $('attachments'); const fragment = document.createDocumentFragment();
  const items = [
    ...(attached.primary ? [{ type: 'primary', value: attached.primary }] : []),
    ...attached.mentions.map(value => ({ type: 'mention', value })),
    ...(attached.images ?? []).map((value, index) => ({ type: 'image', value, index })),
  ];
  for (const { type, value, index } of items) {
    const wrapper = node('div'); const row = node('div', 'attachment');
    if (type === 'image') { const img = node('img'); img.src = value.dataUrl; img.alt = value.name; row.append(img); }
    const title = node('div', 'attachment-label');
    title.append(node('strong', '', type === 'image' ? value.name : value.title || value.url),
      node('small', '', type === 'image' ? 'Изображение' : type === 'mention' ? value.url
        : value.text ? `Текст страницы · ${value.text.length.toLocaleString()} знаков${value.truncated ? ' · сокращено' : ''}` : `Выделение · ${value.selectedText?.length ?? 0} знаков`));
    const remove = node('button', '', '×'); remove.type = 'button'; remove.setAttribute('aria-label', 'Убрать вложение');
    remove.addEventListener('click', () => {
      if (type === 'primary') delete attached.primary;
      else if (type === 'mention') attached.mentions = attached.mentions.filter(item => item.tabId !== value.tabId);
      else attached.images.splice(index, 1);
      renderAttachments();
    });
    row.append(title, remove); wrapper.append(row);
    if (type === 'primary' && (value.selectedText || value.text)) {
      const details = node('details'); details.append(node('summary', 'muted', 'Предпросмотр'),
        node('pre', 'attachment-preview', (value.selectedText || value.text).slice(0, 4000))); wrapper.append(details);
    }
    fragment.append(wrapper);
  }
  area.replaceChildren(fragment);
}
async function refresh() {
  if (updating) { updatePending = true; return; }
  updating = true;
  try {
    tabs = await rpc('tabs');
    if (explicitTab !== null) owner = tabs.find(tab => tab.tabId === Number(explicitTab)) ?? null;
    else {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      windowId ??= active?.windowId;
      owner = tabs.find(tab => tab.tabId === active?.id) ?? tabs.find(tab => tab.tabId === owner?.tabId) ?? null;
    }
    $('current-tab').textContent = owner?.title || 'Выберите вкладку';
    $('current-url').textContent = owner?.url || 'Откройте страницу в браузере';
    for (const id of ['pause', 'open-chat', 'attach-selection', 'attach-page', 'send']) $(id).disabled = !owner;
    const state = await rpc('state', { tabId: owner?.tabId });
    const connected = state.status.state === 'connected';
    $('connection').textContent = withActiveBridge(connected ? 'MCP подключён' : ({ backoff: 'Переподключение', connecting: 'Подключение', stopped: 'Не подключён', authenticating: 'Авторизация' }[state.status.state] ?? state.status.state), state.status);
    $('connection').classList.toggle('connected', connected);
    paused = Boolean(state.paused); $('paused-notice').hidden = !paused;
    $('pause').textContent = paused ? 'Продолжить управление' : 'Приостановить';
    $('pause').setAttribute('aria-pressed', String(paused));
    thread = state.thread; renderMessages();
    if (state.prefill && state.prefill.url === owner?.url && Date.now() - state.prefill.createdAt < 300000) {
      attached.primary = state.prefill; renderAttachments(); $('prompt').focus();
    }
  } finally { updating = false; if (updatePending) { updatePending = false; await refresh(); } }
}

$('composer').addEventListener('submit', event => {
  event.preventDefault();
  void safe(async () => {
    const tab = requireOwner(); const text = $('prompt').value.trim(); if (!text) return;
    $('send').disabled = true;
    try {
      const result = await rpc('send', { tabId: tab.tabId, text, context: attached,
        mode: $('mode').value, clientRequestId: crypto.randomUUID() });
      $('prompt').value = ''; attached = { mentions: [] }; renderAttachments();
      feedback($('mode').value === 'agent' ? 'Запрос в очереди подключённому агенту' : 'Провайдер готовит ответ');
      await refresh(); $('messages').scrollTop = $('messages').scrollHeight;
    } finally { $('send').disabled = !owner; }
  })();
});
$('prompt').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('composer').requestSubmit(); }
  if (event.key === '@' && !event.ctrlKey && !event.metaKey) void showTabs();
});
$('attach-selection').addEventListener('click', safe(async () => {
  const result = await rpc('context', { tabId: requireOwner().tabId, kind: 'selection' });
  if (!result.selectedText) throw new Error('На странице нет выделенного текста. Выделите текст и нажмите ещё раз.');
  attached.primary = result; renderAttachments(); feedback('Выделение прикреплено');
}));
$('attach-page').addEventListener('click', safe(async () => {
  attached.primary = await rpc('context', { tabId: requireOwner().tabId, kind: 'page' });
  renderAttachments(); feedback('Текст страницы прикреплён. Можно проверить его в предпросмотре.');
}));
$('current-tab').addEventListener('click', safe(async () => { await rpc('focus-tab', { tabId: requireOwner().tabId }); }));
$('pause').addEventListener('click', safe(async () => {
  await rpc(paused ? 'resume' : 'pause', { tabId: requireOwner().tabId }); await refresh();
}));
$('open-chat').addEventListener('click', safe(async () => { await rpc('open-tab', { tabId: requireOwner().tabId }); }));

function renderTabResults() {
  const query = $('tab-search').value.toLowerCase(); const fragment = document.createDocumentFragment();
  for (const tab of tabs.filter(item => `${item.title} ${item.url}`.toLowerCase().includes(query))) {
    const row = node('label', 'tab-result'); const input = node('input'); input.type = 'checkbox'; input.checked = pendingTabs.has(tab.tabId);
    input.addEventListener('change', () => {
      if (input.checked && pendingTabs.size >= 10) { input.checked = false; feedback('Можно прикрепить не более 10 вкладок', true); return; }
      if (input.checked) pendingTabs.set(tab.tabId, tab); else pendingTabs.delete(tab.tabId);
    });
    const description = node('span'); description.append(node('strong', '', tab.title || tab.url), node('small', '', tab.url));
    row.append(input, description); fragment.append(row);
  }
  $('tab-results').replaceChildren(fragment);
}
async function showTabs() {
  try {
    tabs = await rpc('tabs'); pendingTabs = new Map(attached.mentions.map(tab => [tab.tabId, tab]));
    $('tab-search').value = ''; renderTabResults(); if (!$('tabs-dialog').open) $('tabs-dialog').showModal(); $('tab-search').focus();
  } catch (failure) { feedback(failure.message, true); }
}
$('attach-tabs').addEventListener('click', showTabs);
$('tab-search').addEventListener('input', renderTabResults);
$('use-tabs').addEventListener('click', () => { attached.mentions = [...pendingTabs.values()]; renderAttachments(); $('tabs-dialog').close(); $('prompt').focus(); });
for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => $(button.dataset.close).close());

$('settings').addEventListener('click', safe(async () => {
  const settings = await rpc('provider.read');
  $('provider-url').value = settings.endpoint; $('provider-model').value = settings.model;
  $('provider-token').value = ''; $('clear-token').checked = false; $('provider-enabled').checked = settings.enabled;
  $('token-state').textContent = settings.hasToken ? 'Ключ уже сохранён. Пустое поле оставит его без изменений.' : 'Ключ не сохранён. Локальный провайдер может работать без ключа.';
  $('provider-error').textContent = ''; $('settings-dialog').showModal();
}));
$('provider-form').addEventListener('submit', event => {
  event.preventDefault();
  rpc('provider.save', { endpoint: $('provider-url').value, model: $('provider-model').value,
    token: $('provider-token').value, clearToken: $('clear-token').checked, enabled: $('provider-enabled').checked })
    .then(() => { $('provider-token').value = ''; $('settings-dialog').close(); feedback('Настройки провайдера сохранены'); })
    .catch(failure => { $('provider-error').textContent = failure.message; });
});
$('settings-dialog').addEventListener('close', () => { $('provider-token').value = ''; });
$('clear-chat').addEventListener('click', safe(async () => {
  if (!confirm('Удалить историю чата этой вкладки?')) return;
  await rpc('clear', { tabId: requireOwner().tabId }); lastRender = ''; await refresh();
}));
$('export-chat').addEventListener('click', safe(async () => {
  if (!thread?.messages?.length) throw new Error('История пока пуста.');
  const text = `# ${thread.title || 'BezBrowser'}\n\n${thread.url}\n\n${thread.messages.map(message => `## ${message.role} · ${new Date(message.createdAt).toISOString()}\n\n${message.text}`).join('\n\n')}`;
  const href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const link = node('a'); link.href = href; link.download = `bezbrowser-chat-${thread.tabId}.md`; link.click();
  setTimeout(() => URL.revokeObjectURL(href), 10000);
}));

function stopCamera() {
  cameraStream?.getTracks().forEach(track => track.stop()); cameraStream = null;
  $('camera-preview').srcObject = null; $('camera-capture').disabled = true;
}
$('camera').addEventListener('click', safe(async () => {
  if ((attached.images?.length ?? 0) >= 3) throw new Error('Можно прикрепить не более трёх изображений.');
  $('camera-error').textContent = ''; $('camera-dialog').showModal();
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { width: { ideal: 1280 }, height: { ideal: 720 } } });
    if (!$('camera-dialog').open) { stopCamera(); return; }
    $('camera-preview').srcObject = cameraStream;
    await $('camera-preview').play(); $('camera-capture').disabled = false;
  } catch { stopCamera(); $('camera-error').textContent = 'Не удалось открыть камеру. Разрешите доступ в настройках браузера и попробуйте снова.'; }
}));
$('camera-dialog').addEventListener('close', stopCamera);
$('camera-capture').addEventListener('click', safe(async () => {
  const video = $('camera-preview'); if (!video.videoWidth) throw new Error('Камера ещё не готова.');
  const ratio = Math.min(1, 960 / video.videoWidth); const canvas = node('canvas');
  canvas.width = Math.round(video.videoWidth * ratio); canvas.height = Math.round(video.videoHeight * ratio);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
  if (dataUrl.length > 1400000) throw new Error('Снимок слишком большой. Попробуйте ещё раз.');
  attached.images ??= []; attached.images.push({ name: `camera-${Date.now()}.jpg`, dataUrl });
  stopCamera(); $('camera-dialog').close(); renderAttachments(); feedback('Снимок прикреплён');
}));
const SpeechRecognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
if (!SpeechRecognition) { $('dictate').disabled = true; $('dictate').title = 'Этот браузер не предоставляет распознавание речи'; }
else $('dictate').addEventListener('click', () => {
  if (speaking) { recognition?.stop(); return; }
  recognition = new SpeechRecognition(); recognition.lang = navigator.language || 'ru-RU';
  recognition.continuous = true; recognition.interimResults = true;
  const before = $('prompt').value;
  recognition.onstart = () => { speaking = true; $('dictate').classList.add('recording'); $('dictate').setAttribute('aria-label', 'Остановить диктовку'); feedback('Идёт диктовка через службу распознавания браузера. Нажмите ещё раз, чтобы закончить.'); };
  recognition.onresult = event => {
    const transcript = [...event.results].map(result => result[0]?.transcript ?? '').join(' ');
    $('prompt').value = `${before}${before && !/\s$/.test(before) ? ' ' : ''}${transcript}`.slice(0, 20000);
  };
  recognition.onerror = event => { feedback(event.error === 'not-allowed' ? 'Разрешите микрофон для диктовки.' : `Диктовка недоступна: ${event.error}`, true); };
  recognition.onend = () => { speaking = false; $('dictate').classList.remove('recording'); $('dictate').setAttribute('aria-label', 'Начать диктовку'); };
  try { recognition.start(); } catch { feedback('Не удалось начать диктовку. Попробуйте ещё раз.', true); }
});
window.addEventListener('pagehide', () => { stopCamera(); recognition?.abort(); });
let refreshTimer;
function scheduleRefresh() { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => { void safe(refresh)(); }, 80); }
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && [CHAT_STORAGE_KEY, PAUSED_TABS_KEY, CHAT_PROVIDER_KEY].some(key => key in changes)
    || area === 'session' && Object.keys(changes).some(key => key.startsWith('bezbrowser.prefill.'))) scheduleRefresh();
});
chrome.tabs.onActivated.addListener(info => { if (explicitTab === null && (windowId == null || info.windowId === windowId)) scheduleRefresh(); });
chrome.tabs.onUpdated.addListener((id, change) => { if (id === owner?.tabId && (change.url || change.title || change.status)) scheduleRefresh(); });
chrome.tabs.onRemoved.addListener(id => { if (id === owner?.tabId) scheduleRefresh(); });
void safe(refresh)();
