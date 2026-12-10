# Проверка BezBrowser 0.4.0

Проверено 9 декабря 2026 года. Основа релиза — предоставленный BezBrowser 0.3.3. На исходной версии было 231 проверка: 225 passed, 6 skipped, 0 failed.

## Итог релиза

| Набор | Результат |
| --- | --- |
| Полный `npm test` с доступным Chromium для DOM/CDP/UI | **364 tests: 357 passed, 0 failed, 7 skipped** |
| Установщик `node --test scripts/install.test.mjs` | **1 passed, 0 failed** |
| Публичные MCP JSON schemas | **60 уникальных tools, все схемы компилируются** |
| Синтаксис production JS/MJS | **61 файл, ошибок нет** |
| Manifest, imports, HTML/CSS/JS/icons | **51 reference, отсутствующих файлов нет** |
| package/lock/manifest/server | Согласованная версия **0.4.0**, зависимости package и lock совпадают |
| ZIP writer | Повторяемый output, чтение независимым Python ZIP parser, CRC и UTF-8 проверены |

Полный журнал основного запуска: [TEST-RESULTS-0.4.0.txt](TEST-RESULTS-0.4.0.txt). Журнал установщика: [INSTALLER-TEST-RESULTS-0.4.0.txt](INSTALLER-TEST-RESULTS-0.4.0.txt).

## Что проверялось на настоящей странице

Использовался Chromium headless shell 158.0.8127.0. DOM и file/clipboard tests отправляли настоящие CDP команды; UI тесты отрисовывали реальные HTML/CSS/JS в Chromium, моделируя Chrome extension APIs.

- Semantic locators, strict ambiguity, open shadow DOM, refs и pagination, stale navigation.
- Visibility/disabled/overlay waits; native keyboard, Unicode, select/check, hover/drag/wheel.
- Вложенные same-origin и настоящие cross-origin OOPIF frames, масштабирование iframe, отказ перед вводом для неподдерживаемого transform и запрещённого frame origin.
- Отсутствие повторного клика после намеренно потерянного ответа на уже принятый `mousePressed`.
- Inline File bytes/change, text/rich virtual clipboard copy/paste, настоящие console events, синхронные prompt из click и Runtime.evaluate.
- Чтение видимого DOM/выделения, исключение password/hidden values, экранирование HTML.
- Панель при ширине 390 px: контекст и `@`tabs, отправка сообщения, pause/resume, отсутствие горизонтального переполнения и page errors.

Дополнительно отдельно проверялся документный auth context: реальный `uniqueContextId`, заполнение HTML формы, input/submit и отказ старого context после reload. Это не входит в число 364 как дополнительный формализованный end-to-end тест.

## Что проверялось на реальном транспорте и моделируемых Chrome APIs

Настоящие HTTP MCP, stdio subprocess, authenticated WebSocket, durable Tasks, SQLite receipts и restart/fencing проходят основной suite. JavaScript SDK отдельно подключался к настоящему HTTP MCP серверу.

Chrome privileged API tests проверяют uploads/download ownership, generations, виртуальный clipboard, audit/before-state, topSites, history/bookmarks/windows/groups, политики и DNR compilation/ordering/cleanup. DNR тест проверяет явное включение `main_frame`, allowlist и приоритет deny.

Executor tests проверяют отмену принятого ввода, одно отпускание кнопки/клавиши, cleanup после pause, bounded recovery, запрет старого release после передачи lease. Normal mouse release с открытым prompt может ждать ответа пользователя дольше 1,5 секунды; OOB dialog handling не заменяет основного runner и не блокируется его очередью.

Session/auth tests используют настоящий executor с моделируемым Chrome transport: проверяются origin/frame/loader/document/lease, sender popup, expiry, одноразовость, маскировка результатов и запрет применения после паузы. Финализация сессии проверяет происхождение вкладок и сохраняет чужие/пользовательские tabs.

## Что не было подтверждено здесь

Полный Chrome for Testing 151.0.7922.34 завершался **до запуска расширения** с `ProcessSingleton: socket() failed: Operation not permitted`. Headless shell пригоден для страниц и CDP, но не подтверждает установку MV3 расширения. Ограничения окружения не обходились.

Поэтому следующие семь optional checks в основном запуске пропущены:

1. Полный extension → bridge → server сценарий с двумя агентами, screenshots, Tasks и reconnect.
2. Реальный Chrome Web Store search/download/CRX verification.
3. Реальная native installation/update/reload/uninstall в изолированном browser profile.
4. Реальное обновление unsigned ZIP с сохранением physical path, extension ID и данных.
5. macOS GUI worker и recovery после потери вызывающего процесса.
6. Полный feature lifecycle установленного расширения: chooser, clipboard, dialogs, downloads, logs и audit.
7. Построение постоянного native template настоящим браузером.

Google Workspace и YouTube adapters не проверялись на авторизованных пользовательских аккаунтах. Проверены структуры/ограничения/ошибки и доступные page API пути. WebMCP требует реализации native API в браузере/сайте; registry fencing и варианты API покрыты моделируемыми tests. Нативное исполнение DNR и `chrome.downloads` в установленном расширении не выдаётся за проверенное только на основании unit tests.

## Повторить проверки

```bash
npm ci --ignore-scripts
BEZBROWSER_DOM_CHROME=/absolute/path/to/chromium \
BEZBROWSER_FEATURES_CDP_CHROME=/absolute/path/to/chromium \
BEZBROWSER_PRODUCT_CHROME=/absolute/path/to/chromium \
BEZBROWSER_PLAYWRIGHT_MODULE=/absolute/path/to/playwright \
npm test
node --test scripts/install.test.mjs
```

Для полного installed-extension acceptance нужен Chrome/Chromium, поддерживающий unpacked extensions, и среда, разрешающая его временный профиль:

```bash
BEZBROWSER_CHROME=/absolute/path/to/full-chrome \
node --test test/chrome-integration.test.mjs test/features-chrome.test.mjs
```

Эти тесты создают отдельные временные profiles. Они не требуют и не используют личный профиль пользователя. Дополнительные native/macOS/Chrome Web Store проверки включаются своими флагами, описанными в соответствующих test files и документации установки.
