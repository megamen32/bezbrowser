# BezBrowser 0.4.0

Дата сборки: 9 декабря 2026 года. База: предоставленный архив BezBrowser 0.3.3. Изменения реализованы в BezBrowser; проприетарный bundle расширения Codex в поставку не включён.

## Изменения

- Семантические и составные локаторы, refs реальных DOM-узлов, компактные снимки области и пагинация. Проверки видимости, доступности, стабильности и перекрытия перед вводом.
- Встроенные ожидания состояния элементов, URL, загрузки и наблюдаемого сетевого покоя. Действия с формами, двойной клик, hover, drag, wheel и последовательный Unicode-ввод. Вложенные same-origin и cross-origin OOPIF frames, открытые shadow roots.
- События с cursor, console/network summaries, JavaScript dialogs. Dialog control не блокируется очередью действия, которое само открыло modal prompt.
- Upload по пути browser host или inline base64, file chooser, наблюдение и управление download. Отдельный виртуальный clipboard для сессии агента.
- Screenshot clip и масштаб CSS pixels. Сохранены фоновые снимки и виртуальный курсор 0.3.3.
- Боковой чат, контекстное меню, выбранный текст/страница/`@`-вкладки, история, camera snapshot и браузерная диктовка при доступном API. Очередь подключённому MCP агенту и дополнительный настраиваемый AI provider.
- Чтение текста/HTML/Markdown, экспорт текущего PDF и Google Workspace, доступные субтитры YouTube. WebMCP consumer с generation fencing и обработкой native/CDP вариантов.
- History, bookmarks, windows, groups, recently closed sessions, top sites, notifications. Ограниченный audit со снимками состояния до изменений.
- Метки deliverable/handoff, финализация сессии, передача вкладки пользователю и пользовательская pause/resume. Временная вкладка закрывается при финализации только если её создала именно эта сессия; исходные вкладки пользователя сохраняются.
- Правила origins/операций и сетевые session rules для арендованных вкладок. Локальный credential dialog с привязкой к документу и аренде; секреты не передаются в ответ MCP.
- `src/browser-sdk.mjs` и `bezbrowser-console`: постоянный локальный Node.js REPL с объектами browser/tab/locator, переменными и top-level await.

Доступно 60 MCP tools, включая прежние инструменты и compatibility aliases. Новые структуры используют существующие lease, principal, fence, epoch, deadline и command receipt. Неизвестный результат принятой изменяющей команды не приводит к автоматическому повтору.

## Обновление существующей установки

1. Распакуйте архив в отдельную папку. Сохраните путь к вашей действующей приватной конфигурации и prefix установки.
2. Используйте существующий установщик для нового release в том же prefix; он сохраняет private config. Инструкция и activation-команда находятся в его JSON-результате. Подробный порядок и откат: [INSTALL.md](INSTALL.md).
3. Переключите сервер на новый release и обновите загруженную папку расширения до `extension/` из той же версии. Для вручную загруженного unpacked extension откройте `chrome://extensions`, обновите путь/файлы и нажмите **Перезагрузить**. Chrome может попросить принять новые разрешения: sidePanel, contextMenus, scripting, downloads, history, bookmarks, sessions, topSites, notifications и network rules.
4. Проверьте соединение в настройках расширения, затем `browser_status`. Используйте прежние адрес bridge, device key и browser identity из вашей установки; архив не содержит заменяющих их тестовых credentials.

Для ручного запуска сервера из распакованного source:

```bash
npm ci --ignore-scripts
node src/cli.mjs serve --config /absolute/private/config.json
```

Frontend build не требуется. Одно обновление расширения без обновления MCP-сервера не добавит серверу новые tools. Нажатие на значок расширения теперь открывает чат; настройки подключения доступны через **Подключение** внизу панели или страницу параметров расширения.

## JavaScript-консоль

```bash
npm run console -- --config /absolute/private/config.json
```

В консоли уже есть `browser`. Примеры и программное подключение: [SDK.md](SDK.md).

## Конкретные границы

Прямой AI provider отвечает по выбранному контексту. Автономные действия выполняет подключённый MCP агент; собственная модель или закрытый доступ к ChatGPT не входят в ZIP. Камера/диктовка требуют поддерживаемого браузера и пользовательского разрешения.

Семантический движок самостоятельный и покрывает описанные локаторы; это не весь Playwright и не полная реализация ARIA. Закрытые shadow roots не обходятся; вращение/skew/mirror/3D iframe отвергается до ввода. `networkidle` означает наблюдаемый период покоя, а не готовность приложения.

Google/YouTube adapters зависят от доступа страницы и форматов сайта. PDF/Workspace export возвращает байты до 32 MiB; upload — до 8 MiB на файл / 16 MiB суммарно. Download path относится к машине с Chrome. WebMCP требует реального API браузера и опубликованных сайтом tools. Автоматический undo по audit не заявлен.

Точные выполненные проверки, доступный Chromium и отдельно не пройденный full-extension acceptance описаны в [VERIFICATION-0.4.0.md](VERIFICATION-0.4.0.md).

## Повторная упаковка

```bash
npm run package:zip -- --output /absolute/bezbrowser-0.4.0.zip
```

ZIP формируется из public source allowlist, включает тесты и готовое расширение, исключает `bootstrap.json`, `node_modules`, `.git` и локальные журналы. Упаковщик не перезаписывает существующий файл. JSON-результат содержит SHA-256 архива и исходников. Старый tar.gz упаковщик сохранён.
