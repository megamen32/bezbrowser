# BezBrowser: работа агента и проверки

## Работа агента

1. `browser_status` показывает подключённые профили.
2. `browser_tabs` с `action: "create"` возвращает новую вкладку и lease. Для существующей вкладки используются `browser_tabs` и `browser_tab_claim`.
3. В команды передаются точные `browserId`, `tabId`, `leaseId`. Автоматического выбора активной вкладки нет.
4. `browser_tab_release` освобождает аренду; `browser_tabs` с `action: "close"` закрывает принадлежащую агенту вкладку.

Открытые и взятые в аренду вкладки одной сессии получают общую группу Chrome в своём окне. При освобождении или истечении аренды вкладка остаётся открытой и возвращается в прежнюю группу, если пользователь сам её не переместил. Закреплённая вкладка сохраняет закрепление.

При работе через общий шлюз сохраните `sessionId` из первого `browser_tab_claim` или `browser_tabs` с `action: "create"`. Передавайте его в следующих вызовах захвата и создания. Чтобы получить только вкладки с действующей арендой этой сессии, вызовите `browser_tabs({action: "list", sessionId})`. При прямом подключении через stdio сессия определяется автоматически.

В видимой вкладке виртуальный курсор плавно перемещается между действиями. Чёрная стрелка с белым контуром и голубым свечением остаётся на странице до 60 секунд бездействия, затем плавно исчезает. Движение, клик, ввод, клавиша и прокрутка заново запускают этот таймер. Кольцо клика отмечает точное место нажатия; короткие подписи «Клик», «Ввод», «Клавиша» и «Прокрутка» скрываются отдельно, не убирая стрелку. При включённом в системе уменьшении анимации курсор перемещается без переходов. Подробнее об обновлении и настройке задержки: [docs/CURSOR.md](CURSOR.md).

У HTTP клиентов заголовок `X-Bezbrowser-Client-Id`, у stdio параметр `--client-id` задают стабильный namespace агента. При общем bearer credential это разделение координации. Для отдельных аутентифицированных клиентов сервер также принимает отдельные credentials в `tokens`.

`requestId` позволяет запросить результат той же команды. Потерянный ответ не является основанием повторять действие. Исторический результат `tabs.create` после смены соединения не выдаёт новую аренду на старый номер вкладки: агент заново проверяет текущие вкладки. `browser_command_status` читает сохранённый receipt.

## Проверки

Основной набор проверяет настоящий HTTP MCP, stdio subprocess, authenticated WebSocket, Tasks после полного перезапуска, fencing, изоляцию очередей, отмену и неизвестные исходы. Chrome API в этих проверках моделируется.

Для полного теста с отдельным временным Chromium profile:

```bash
BEZBROWSER_CHROME=/absolute/path/to/chromium node --test test/chrome-integration.test.mjs
```

Он запускает собственный браузер с расширением, создаёт две тестовые вкладки, выполняет ввод и CDP, проверяет PNG screenshot, Tasks и автоматическое восстановление соединения. Chromium должен поддерживать загрузку unpacked extension в тестовом процессе. Пользовательский профиль для этого теста не используется.

Результаты проверки фоновых снимков и известная особенность Chromium 153 описаны в [docs/CHROME_SCREENSHOTS.md](CHROME_SCREENSHOTS.md). Эмуляция фокуса относится к отдельному target и не переключает активную вкладку браузера.

Контракт внутреннего транспорта: [docs/PROTOCOL.md](PROTOCOL.md).

## UI attention tools

Use `browser_snapshot` to inspect the leased tab's accessibility tree and document context.
The following tools use the same tabId / leaseId (and optional browserId) as existing browser calls:

- `browser_highlight({tabId, leaseId, selector, durationMs?})` — highlight a CSS selector temporarily (default 3000 ms); does not click, focus or scroll.
- `browser_scroll({tabId, leaseId, selector})` — scroll the element into view without clicking or focusing.
- `browser_selection({tabId, leaseId})` — selected text (up to 16384 characters), including focused text inputs and textareas, excluding passwords.

The selector tools return the element's viewport rectangle and whether it intersects the viewport. They target the main document; use the existing evaluate/CDP tools for frame-specific or shadow DOM targets. A CSS selector can be obtained with the existing browser evaluation tool. The highlight is a temporary Web Animation with no permanent inline style changes. The extension does not need updating.

### Embedded WebMCP adapter

`src/browser-tools.mjs` is the shared source of the native browser MCP
tool definitions. `src/webmcp-page.mjs` generates a dependency-free browser
bundle for an existing webpage viewer. Its driver handles the viewer's
session and tabs; the adapter registers the compatible browser tools with
`document.modelContext` when available. It does not require Chrome extension
privileges or expose native profile, lease or arbitrary evaluation commands.
The local driver uses DOM events, not trusted CDP input; sites requiring
trusted keyboard/pointer events still need the native executor.

Build the bundle with:
`node --input-type=module -e 'import {buildPageBundle} from "./src/webmcp-page.mjs";process.stdout.write(buildPageBundle())'`
# Tab route labels

When `browser_tabs` list returns `routeLabelsVersion: 1`, a client can bind an
opaque `routeKey` with `browser_tab_label_set` using the exact browser, window,
tab and an explicit live lease. A binding cannot be changed for the lifetime of
its observed tab epoch. List without `sessionId` to find your own label after
release; other principals do not see it. A stable client ID is required across
calls. Shared bearer credentials and client IDs are coordination namespaces, not
isolation between mutually untrusted clients.

Use `browser_tab_claim` with `expectedRoute: { windowId, routeKey }` to claim
only a matching, currently unleased tab. This cannot be combined with `force`
or `leaseId`. After claiming, recheck the live tab and URL before acting: a
human can navigate or close a tab at any time. Old extensions do not advertise
the capability and reject these operations; ordinary claims are unchanged.

For fail-closed recovery, restarting or waking the extension service worker
invalidates its tab epochs, even if Chrome continues running. Labels then become
unavailable until a new tab is explicitly bound. This is stricter than the
original design, which intended to preserve epochs across worker suspension.
