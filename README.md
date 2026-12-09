# bezbrowser

`browser_extensions` installs, enables, disables, updates and uninstalls Chrome extensions through one MCP call. On macOS Chrome, explicit `lifecycle:"ui"` installs through the open profile's extension UI without restarting Chrome or closing user tabs. Select a profile by name, directory, profile ID, browser ID, `*`, or an array of selectors. Each selected profile returns `{profile, extensionId, version, enabled, ms}`. See [docs/EXTENSIONS.md](docs/EXTENSIONS.md).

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

Дополнительных продуктовых запретов на удаление, отправку или raw CDP нет. Фактические ошибки и подтверждения самой Chrome API передаются вызывающему агенту.

## Установка

Нужен Node.js 22.13 или новее. На Mac Intel со старым Node установщик умеет подготовить собственный зафиксированный runtime.

```bash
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

При клике в видимой вкладке виртуальный курсор отмечает место нажатия. При вводе рядом с полем появляется слово «Ввод», при отдельном нажатии клавиши появляется «Клавиша». Индикатор исчезает через 1,2 секунды.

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
