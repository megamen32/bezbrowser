# События, диалоги, файлы и Chrome management

Этот слой находится в `extension/browser-features.js`.
Его MCP-схемы и сопоставление операций находятся в `src/feature-tools.mjs`.
Все операции со страницей требуют действующей аренды конкретной вкладки.

## События и логи

`browser_events` включает наблюдение за выбранными доменами CDP и возвращает события с cursor.
`browser_logs` фильтрует тот же поток по console/network, уровню и подстроке.

Пример аргументов:

```json
{
  "tabId": 123,
  "leaseId": "current-lease",
  "domains": ["Page", "Runtime", "Log", "Network"],
  "cursor": 0,
  "limit": 100,
  "waitMs": 0
}
```

Сначала включите наблюдение, затем выполните действие, затем прочитайте события начиная с возвращённого cursor.
Ожидание с `waitMs` рассчитано на действие, которое уже запущено: ожидание события перед ещё не отправленным кликом в последовательной очереди не сможет завершиться этим кликом.

Ответ содержит:

- `events`: cursor, время, CDP method, безопасное представление data и optional frameSessionId.
- `cursor`: позицию для следующего чтения.
- `hasMore`: осталась следующая страница подходящих событий.
- `lostEvents` / `droppedThrough`: часть старого потока уже вытеснена.
- `epoch` / `generation`: область действительности наблюдения.

На вкладку хранится до 256 событий и 512 KiB. Поддерживаются до 64 одновременно наблюдаемых вкладок.
Смена lease/fence или browser connection не передаёт накопленный поток новому владельцу.

Network summaries исключают headers, cookies и request/response bodies.
URL credentials и распространённые token/password поля редактируются.
Console text проходит эвристическое редактирование известных форматов секретов; произвольная строка без узнаваемой структуры не может гарантированно распознаваться как секрет.

## JavaScript dialogs

`browser_dialog_get` возвращает текущий наблюдаемый alert/confirm/prompt/beforeunload.
`browser_dialog_handle` принимает:

```json
{
  "tabId": 123,
  "leaseId": "current-lease",
  "dialogId": "ID из browser_dialog_get",
  "accept": true,
  "promptText": "ответ"
}
```

Передача dialogId предотвращает ответ на уже сменившийся диалог.
Optional frameSessionId адресует дочернюю CDP-сессию. При наблюдаемом диалоге его сессия выбирается автоматически.

Синхронный `onclick="prompt(...)"` может удерживать незавершённым сам CDP mouseReleased.
`Runtime.evaluate(prompt(...))` также ждёт закрытия окна.
Поэтому get/handle проходят узкий отдельный путь управления с сохранением проверок lease/principal/epoch/policy.
При работе напрямую через MCP действие и обработчик запускаются параллельно:

```js
// call — ваш вызов MCP tools/call, возвращающий structuredContent.
await call("browser_dialog_get", ownedTab); // начать наблюдение
const action = call("browser_click", { ...ownedTab, selector: "#open-dialog" });
const { dialog } = await call("browser_dialog_get", { ...ownedTab, waitMs: 2000 });
await call("browser_dialog_handle", {
  ...ownedTab, dialogId: dialog.dialogId, accept: true, promptText: "ответ"
});
await action;
```

Этот отдельный путь предназначен только для JavaScript dialogs; произвольные CDP-команды обход очереди не получают.

## Virtual clipboard

- `browser_clipboard_write`: text и MIME items.
- `browser_clipboard_read`: virtual clipboard, либо source:"page" для page copy handlers / текущего выделения.
- `browser_clipboard_paste`: page paste event; если сайт его не обработал, trusted text insertion в проверенный сфокусированный editable element.

Содержимое относится к доверенной агентской сессии. Для обмена между вкладками переиспользуйте sessionId из browser_tabs / browser_tab_claim.
Scope определяется серверным sessionGroup, а не произвольным публичным ключом clipboard.
При отсутствии sessionGroup действует изоляция одной аренды.

```json
{
  "tabId": 123,
  "text": "обычный текст",
  "items": [
    {"mimeType": "text/html", "data": "<strong>форматированный текст</strong>", "encoding": "utf8"},
    {"mimeType": "image/png", "data": "BASE64", "encoding": "base64"}
  ]
}
```

MIME types должны быть уникальными; text уже занимает text/plain.
Общий лимит — 2 MiB, до 32 items. Допустимы utf8/base64.
Clipboard хранится в памяти активного подключения. Системный clipboard не затрагивается.
Чтение password input запрещено. При page-handled rich paste повторной текстовой вставки нет.

## Upload

### Через chooser

Последовательность:

1. `browser_files_arm({kind:"upload", ...ownedTab})` немедленно возвращает generation/cursor.
2. Выполните обычный клик по upload control.
3. `browser_files_status({generation, kind:"upload", ...ownedTab})` возвращает chooserId/backendNodeId.
4. Передайте chooserId/generation в `browser_files_upload`.

Можно сразу указать selector либо backendNodeId вместо открытого chooser.

### Два источника файлов

```json
{
  "tabId": 123,
  "selector": "input[type=file]",
  "paths": ["/absolute/path/on/browser-host/report.pdf"]
}
```

Paths относятся к компьютеру, на котором работает Chrome.
Файл на MCP-сервере не становится файлом на browser host автоматически.

```json
{
  "tabId": 123,
  "selector": "input[type=file]",
  "files": [
    {"name": "hello.txt", "mimeType": "text/plain", "data": "aGVsbG8="}
  ]
}
```

Inline data всегда base64. Лимиты: 8 MiB один файл, 16 MiB суммарно, максимум 32 файла.
Передавайте ровно один из paths/files. Filename inline-файла не должен содержать путь.
После успешного upload interception выключается.
Повторный arm, смена документа или смена аренды инвалидируют прежнюю generation.
При release/disconnect/dispose выполняется фиксированный cleanup interception.

## Downloads

`browser_files_download` с action:"start" выполняет HTTP(S) download, закреплённый за текущим lease:

```json
{
  "tabId": 123,
  "url": "https://example.com/report.csv",
  "filename": "reports/report.csv",
  "saveAs": false,
  "conflictAction": "uniquify"
}
```

Filename — относительный путь внутри download directory Chrome, без parent traversal.
Ответ содержит download ID. `browser_files_status` возвращает completion/error, bytes, путь на browser host и optional wait.
Pause/resume/cancel требуют ID, принадлежащий этой аренде.

Для клика по ссылке можно заранее выполнить arm kind:"download".
CDP Page download events связываются с конкретной вкладкой; Chrome download ID дополнительно сопоставляется только при единственном совпадении URL/referrer/времени.
Поле correlation явно показывает способ связывания:

- explicit-download-id: ID непосредственно возвращён вызовом downloads.download.
- cdp-target: известны target и download guid.
- page-event+url+referrer: уникальное сопоставление с Chrome DownloadItem.

Chrome DownloadItem не гарантирует tabId, а поддержка Page download events зависит от Chrome.
Если надёжного сопоставления нет, произвольная пользовательская загрузка не присваивается агенту; локальный путь не выдумывается.

## История, закладки, окна, группы и сессии

| Инструмент | Actions |
|---|---|
| browser_history | search, getVisits, add, deleteUrl, deleteRange, deleteAll |
| browser_bookmarks | getTree, search, get, getChildren, create, update, move, remove, removeTree |
| browser_windows | list, get, create, update, remove |
| browser_groups | list, get, update, group, ungroup, move |
| browser_sessions | list, devices, topSites, restore |
| browser_notifications | list, create, update, clear |
| browser_audit | чтение ограниченного журнала |

Top sites вызывают реальный chrome.topSites.get.
Restore требует явно выбранный sessionId.
Bookmark trees возвращают truncated при достижении лимита.
Недоступный optional Chrome API возвращает CAPABILITY_UNAVAILABLE.

Profile mutations проходят серверную координацию. При затрагивании чужих аренд windows/groups/session mutations могут возвращать PROFILE_BUSY.
Имена нативных методов выбираются из фиксированных allowlists.

## Audit before-state

Перед мутацией выполняется awaited запись в chrome.storage.local.
Ошибка записи либо обязательного before-state чтения прекращает операцию до native mutation.
Журнал хранит до 500 записей и сохраняет cursor между перезапусками.

Для bookmarks/windows/groups/history attempted-запись содержит bounded sanitized before:

- Закладка: прежние title, URL, parent, index; для removeTree ограниченный обход потомков.
- Окно: состояние и геометрия, метаданные вкладок.
- Группа: прежние параметры группы и размещение затрагиваемых вкладок.
- История: диапазон или URL/text search и ограниченная выборка history records.

Лимиты snapshot: 32 записи, 16 KiB.
Truncated/byteLimited/recordedItems явно описывают усечение.
History bulk capture запрашивает максимум 33 URL records, чтобы определить усечение выборки из 32.
При усечении totalMatchingUrls:null; точное число всех посещений не заявляется.
URL credentials и известные секреты редактируются; page contents, payload файлов и ввод prompt/clipboard в audit не сохраняются.

## Проверки

```bash
node --test test/features-browser.test.mjs

# Реальная страница и CDP; Chrome extension APIs проверяет следующий full-extension test.
BEZBROWSER_FEATURES_CDP_CHROME=/path/to/headless_shell \
  node --test test/features-cdp.test.mjs

# Полное расширение, настоящий MCP transport, chooser, downloads и isolated temporary profile.
BEZBROWSER_CHROME=/path/to/full-chrome \
  node --test test/features-chrome.test.mjs
```

Full-extension test требует Chrome build с поддержкой unpacked extensions и среды, допускающей обычный запуск Chrome.
Без соответствующих environment variables optional tests пропускаются (CDP test также использует /tmp/chromium, если он имеется).
Все live fixtures создают собственный временный профиль и loopback test server.

