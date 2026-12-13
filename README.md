# bezbrowser

## Версия 0.4.4

Версия объединяет сохранение владения вкладками при переподключении с публичными релизами и автоматическими обновлениями по расписанию без GitHub-токенов на клиентских машинах. Обновление расширения подтверждается по реально исполняемому коду и ответу бокового чата. Поддерживаются центральный сервер и клиентские установки с сохранением browser ID и нативных квитанций.

Первый перевод профилей на общий адрес выполняется до включения расписания. После подтверждения центрального подключения старый локальный демон можно отключить штатной командой с сохранением данных для отката. Подробнее: [RELEASE-0.4.4](docs/RELEASE-0.4.4.md), [AUTO_UPDATE](docs/AUTO_UPDATE.md), [PUBLIC_RELEASES](docs/PUBLIC_RELEASES.md).

### Durable tab leases

Tab leases default to six hours (minimum one second). Set `leaseTtlMs` in the server config or `BEZBROWSER_LEASE_TTL_MS` in the environment, or supply `ttlMs` when claiming a tab. Config takes precedence over the environment; a per-claim value takes precedence over both.

An idle owner can heartbeat by calling `browser_tab_claim` with the same `tabId` and `leaseId` before expiry. After losing its lease ID, the same authenticated principal can reclaim an unexpired tab by supplying the same non-empty `owner` label; this issues a new lease ID and fences the old one. `browser_tabs` list includes `leased` and `owner` on each tab to support discovery.

Disconnects and server restarts do not themselves revoke leases. When a browser reconnects, leases for tabs absent from its live tab list or with a changed known origin are revoked. Legacy leases with an unknown origin are preserved. The extension does not currently expose a Chrome-lifetime identifier, so a restarted Chrome that reuses a tab ID at the same origin cannot be distinguished from the original tab.

## Версия 0.4.2

В 0.4.2 исправлены два пути установки: нативная factory использует разрешённый для `Extensions.loadUnpacked` pipe-транспорт, а обновление без перезапуска на macOS определяет единственный GUI-процесс Chrome среди процессов привязанного профиля. Дополнительный дочерний процесс больше не является самостоятельной причиной отказа. Factory проверена на настоящем Chrome 148; подробности — в [RELEASE-0.4.2](docs/RELEASE-0.4.2.md).

В 0.4.1 добавлены MCP-подписки на очередь бокового чата: события по существующему WebSocket, компактный ресурс inbox, устойчивая revision и чтение содержимого частями. Сервер не опрашивает очередь по таймеру. GPT Admin и Herder подключаются по общему контракту [CHAT-SUBSCRIPTIONS](docs/CHAT-SUBSCRIPTIONS.md).

Расширение Chrome и самостоятельный MCP-сервер для работы агентов с браузером. В 0.4.0 добавлены семантические локаторы и refs элементов, ожидания и iframe, файлы и события, боковой чат, адаптеры документов, WebMCP consumer, передача управления пользователю, политики сайтов и постоянная JavaScript-консоль. Основа — предоставленная версия 0.3.3; её курсор, leases, группы, receipts и установщик сохранены.

Для новых возможностей **обновите сервер и папку `extension/` вместе**. Папка расширения уже содержит готовые JS/HTML/CSS, отдельная frontend-сборка не требуется. В архив входят исходники, lockfile, документация и тесты. Пароли, bootstrap и пользовательская конфигурация не включены.

| Документ | Что читать |
| --- | --- |
| [RELEASE-0.4.4](docs/RELEASE-0.4.4.md) | Сохранение leases, публичные обновления и центральный сервер |
| [RELEASE-0.4.2](docs/RELEASE-0.4.2.md) | Исправление нативного установщика |
| [VERIFICATION-0.4.2](docs/VERIFICATION-0.4.2.md) | Проверки pipe-транспорта и настоящего Chrome |
| [RELEASE-0.4.1](docs/RELEASE-0.4.1.md) | Подписки и совместимость |
| [CHAT-SUBSCRIPTIONS](docs/CHAT-SUBSCRIPTIONS.md) | Точный контракт для GPT Admin и Herder |
| [VERIFICATION-0.4.1](docs/VERIFICATION-0.4.1.md) | Проверки подписок |
| [RELEASE-0.4.0](docs/RELEASE-0.4.0.md) | Полный список изменений и обновление |
| [FEATURE-MATRIX](docs/FEATURE-MATRIX.md) | Соответствие всем пунктам сравнения с Codex |
| [DOM](docs/DOM.md) | Локаторы, refs, действия, ожидания и frames |
| [FEATURES](docs/FEATURES.md) | Файлы, clipboard, dialogs, события, browser management и audit |
| [UI](docs/UI.md) | Чат, модель/MCP-агент, контекст, документы, YouTube и WebMCP |
| [SDK](docs/SDK.md) | Постоянная JS-консоль и программный API |
| [POLICY-AUTH](docs/POLICY-AUTH.md) | Правила сайтов, пользовательская пауза и ввод credentials |
| [VERIFICATION](docs/VERIFICATION-0.4.0.md) | Выполненные проверки и границы acceptance |

## Управление установленными расширениями

`browser_extensions` installs, enables, disables, updates and uninstalls Chrome extensions through one MCP call. On macOS Chrome, explicit lifecycle:"ui" installs through the open profile's extension UI without restarting Chrome or closing user tabs. Select a profile by name, directory, profile ID, browser ID, `*`, or an array of selectors. Each selected profile returns `{profile, extensionId, version, enabled, ms}`. See [docs/EXTENSIONS.md](docs/EXTENSIONS.md).

Local directories, ZIPs, CRXs and Web Store IDs or URLs use the macOS UI install path only when explicitly selected with `lifecycle:"ui"`. Installs otherwise use the native restart lifecycle; local file updates retain extension-only reload. Enable, disable and uninstall first connect an offline configured profile. Uninstall confirms Chrome's native dialog through the existing macOS Accessibility helper.

Собственный браузерный транспорт: установленное расширение Chrome подключается к самостоятельному `bezbrowser-server-mcp`. Агент получает MCP tools и работает с конкретной вкладкой по lease.

## Ответственность компонентов

| Компонент | Ответственность |
| --- | --- |
| Chrome extension | `chrome.debugger`, вкладки, `chrome.management`, исходящее WS/WSS соединение, автоматическое переподключение |
| bezbrowser-server-mcp | MCP HTTP и stdio, авторизация, подключения, leases, очереди, Tasks, SQLite и результаты команд |
| GPTAdmin Node | Обычный запуск или проксирование child MCP |

Браузерная логика целиком находится в bezbrowser. Для связи расширения с сервером центральный GPTAdmin Hub не требуется. Публичный WSS можно подать через существующий ingress или bezhook прямо на `/bridge` этого процесса.

`chrome.debugger` использует разрешение установленного расширения. Рабочий канал не обращается к DevTools MCP `--autoConnect` и не запрашивает повторное разрешение remote debugging. Chrome может показывать собственную панель отладки и применять ограничения своих API.

## Возможности

- Несколько browser/profile identities и несколько независимых агентов.
- Отдельная аренда каждой вкладки, продление, освобождение и явный `force:true` для передачи управления.
- Параллельная работа разных вкладок. Команды одной вкладки выполняются последовательно; административные изменения профиля ждут текущие команды.
- Навигация, accessibility snapshot, screenshot фоновой вкладки, JavaScript, click/type/key и raw CDP с optional child session.
- Просмотр, включение и отключение расширений через `chrome.management`; установка, обновление, перезагрузка и удаление без диалога через optional native executor.
- MCP SDK 2, stateless Streamable HTTP, современный Tasks extension, legacy MCP compatibility и stdio adapter.
- Durable Tasks и command receipts. После потери ответа действие получает неизвестный исход и не выполняется повторно автоматически.
- Автозапуск user service на macOS/Linux, фиксированный extension ID, private Node bootstrap и проверяемое переключение releases.

По умолчанию действует разрешающая политика, совместимая с прежними версиями. Оператор может включить явные запреты origins и операций через `browser_policy`. Ограничительная политика origins отключает произвольный внешний JavaScript/raw CDP; обычные frame-aware команды остаются доступны на разрешённых сайтах. Фактические ошибки и подтверждения Chrome API передаются вызывающему агенту.

## Установка

Нужен Node.js 22.13 или новее. На Mac Intel со старым Node установщик умеет подготовить собственный зафиксированный runtime.

```bash
git clone https://github.com/megamen32/bezbrowser.git
cd bezbrowser
npm ci
npm test
node --test scripts/install.test.mjs
node scripts/install.mjs --prefix /absolute/path/to/bezbrowser --browser-label workstation
```

Последняя команда готовит release, приватную конфигурацию, bootstrap расширения и готовую stdio child definition. Следующий шаг activation указан в её JSON результате. Полная установка, запуск сервиса, загрузка расширения и откат описаны в [docs/INSTALL.md](docs/INSTALL.md).

Постоянная установка расширения в существующий профиль выполняется одной командой, включая автоматическое восстановление браузера:

```bash
node scripts/install-extension.mjs --browser chrome --profile "Default" \
  --extension /absolute/final/extension --restart
```

Команда также поддерживает Brave, Edge, Chromium и произвольные unpacked extensions. Временный профиль браузера сам создаёт корректные записи установки; личному профилю не требуется CDP-разрешение. Список профилей: `node scripts/install-extension.mjs --browser chrome --list-profiles`. Подробности и пакетная установка из готового шаблона: [docs/native-profile-install.md](docs/native-profile-install.md).

Фиксированный extension ID: `gobhoocjlpfamhhjpnckaclmedbidoha`.

Сервер по умолчанию слушает `127.0.0.1:17865`: MCP endpoint `/mcp`, исходящие соединения расширений `/bridge`, проверка процесса `/health`. Ключи генерируются при установке и остаются в приватных локальных файлах.

## Работа агента

1. `browser_status` показывает подключённые профили.
2. `browser_tabs` с `action: "create"` возвращает новую вкладку и lease. Для существующей вкладки используются `browser_tabs` и `browser_tab_claim`.
3. В команды передаются точные `browserId`, `tabId`, `leaseId`. Автоматического выбора активной вкладки нет.
4. `browser_tab_release` освобождает аренду; `browser_tabs` с `action: "close"` закрывает принадлежащую агенту вкладку.

Открытые и взятые в аренду вкладки одной сессии получают общую группу Chrome в своём окне. При освобождении или истечении аренды вкладка остаётся открытой и возвращается в прежнюю группу, если пользователь сам её не переместил. Закреплённая вкладка сохраняет закрепление.

При работе через общий шлюз сохраните `sessionId` из первого `browser_tab_claim` или `browser_tabs` с `action: "create"`. Передавайте его в следующих вызовах захвата и создания. Чтобы получить только вкладки с действующей арендой этой сессии, вызовите `browser_tabs({action: "list", sessionId})`. При прямом подключении через stdio сессия определяется автоматически.

В видимой вкладке виртуальный курсор плавно перемещается между действиями. Чёрная стрелка с белым контуром и голубым свечением остаётся на странице до 60 секунд бездействия, затем плавно исчезает. Движение, клик, ввод, клавиша и прокрутка заново запускают этот таймер. Кольцо клика отмечает точное место нажатия; короткие подписи «Клик», «Ввод», «Клавиша» и «Прокрутка» скрываются отдельно, не убирая стрелку. При включённом в системе уменьшении анимации курсор перемещается без переходов. Подробнее об обновлении и настройке задержки: [docs/CURSOR.md](docs/CURSOR.md).

У HTTP клиентов заголовок `X-Bezbrowser-Client-Id`, у stdio параметр `--client-id` задают стабильный namespace агента. При общем bearer credential это разделение координации. Для отдельных аутентифицированных клиентов сервер также принимает отдельные credentials в `tokens`.

`requestId` позволяет запросить результат той же команды. Потерянный ответ не является основанием повторять действие. Исторический результат `tabs.create` после смены соединения не выдаёт новую аренду на старый номер вкладки: агент заново проверяет текущие вкладки. `browser_command_status` читает сохранённый receipt.

## Проверки

Основной набор проверяет настоящий HTTP MCP, stdio subprocess, authenticated WebSocket, Tasks после полного перезапуска, fencing, изоляцию очередей, отмену и неизвестные исходы. Chrome API в этих проверках моделируется.

Для полного теста с отдельным временным Chromium profile:

```bash
BEZBROWSER_CHROME=/absolute/path/to/chromium node --test test/chrome-integration.test.mjs
```

Он запускает собственный браузер с расширением, создаёт две тестовые вкладки, выполняет ввод и CDP, проверяет PNG screenshot, Tasks и автоматическое восстановление соединения. Chromium должен поддерживать загрузку unpacked extension в тестовом процессе. Пользовательский профиль для этого теста не используется.

Результаты проверки фоновых снимков и известная особенность Chromium 153 описаны в [docs/CHROME_SCREENSHOTS.md](docs/CHROME_SCREENSHOTS.md). Эмуляция фокуса относится к отдельному target и не переключает активную вкладку браузера.

Контракт внутреннего транспорта: [docs/PROTOCOL.md](docs/PROTOCOL.md).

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
