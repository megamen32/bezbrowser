# Проверка BezBrowser 0.4.1

Даты: 9–10 декабря 2026 года. Проверен изолированный кандидат на основе переданного архива 0.4.0; рабочие daemon, браузерные профили, GPT Admin, Herder и их расписания этим этапом не обновлялись.

## Результаты

| Проверка | Результат |
| --- | --- |
| Полный `npm test` с headless Chromium для CDP/DOM/панели | 391 тест: 384 passed, 0 failed, 7 skipped |
| Финальная проверка HTTP/stdio/resources и медленного stdout | 21 passed, 0 failed, 0 skipped |
| `node --test scripts/install.test.mjs` | 1 passed, 0 failed |
| Production JS/MJS syntax | 62 файла проверены `node --check` |
| MCP tool JSON schemas | Все 60 схем скомпилированы AJV |
| Версии package / lockfile / manifest / SERVER_INFO | 0.4.1 |
| Extension signing key | Совпадает с 0.4.0; прежний extension ID сохраняется |
| JSON examples в контракте и двух заданиях | Все 17 примеров разобраны JSON parser |
| Самостоятельные задания и копии внутри архива | Побайтно одинаковы |

Полный набор включает прежние проверки браузерной функциональности и новые случаи подписок. Финальный отдельный набор прогнан после уточнения общего учёта буфера stdio, чтобы written-but-cancelled frames не выпадали из лимита. Installer тест проверяет staging, исключение private credentials и fencing активации в изолированном fixture; это не установка в пользовательский браузер.

Команды воспроизведения:

```bash
npm ci --ignore-scripts
BEZBROWSER_PRODUCT_CHROME=/path/to/chromium BEZBROWSER_FEATURES_CDP_CHROME=/path/to/chromium npm test
node --test test/mcp-stdio-backpressure.test.mjs test/chat-resources.test.mjs test/mcp-server.test.mjs
node --test scripts/install.test.mjs
```

Для DOM fixture Chromium ищется также через BEZBROWSER_DOM_CHROME; для panel rendering требуется Playwright (из runtime modules либо BEZBROWSER_PLAYWRIGHT_MODULE). Сам продукт не получает новую runtime-зависимость Playwright. В текущем прогоне использовался Node 24.22.3 и headless Chromium из существующего тестового окружения. Заявленный minimum Node не менялся: >=22.13.0; отдельный полный прогон на Node22 в этом этапе не выполнялся.

## Что проверено по новой функции

### Настоящие локальные транспорты

`chat-pipeline.test.mjs` и `chat-resources.test.mjs` запускают настоящий daemon, аутентифицированный WebSocket, HTTP/SSE и SDK-клиентов HTTP/stdio. В полном chat pipeline работают реальные модули расширения `createTransport`, `createExecutor`, `createChatStore` и UI bridge, при этом Chrome API storage/tabs/debugger подменены контролируемым fixture.

Проверен путь enqueue → durable commit → chat.changed → MCP notification → resources/read → metadata-only claim → chunked get → reply. Отдельные bearer credentials проверяют отсутствие доступа к чужому claim/get/reply. По уведомлениям нельзя получить текст, page context, URL, заголовок, изображение или claimedBy. Малформированный snapshot не превращается в пустую очередь.

Проверены ack-before-event, начальная invalidation, отсутствие вызовов poll/read от самой подписки, exact URI matching, offline subscribe, offline read error, переподключение browser/stdio, неизменность queueId/revision при обычном чтении и восстановление после офлайн enqueue. Смешанные Tasks/resource subscriptions сохраняют проверку владельца Tasks; пустой taskIds не требует Tasks capability.

### Устойчивое состояние и размеры

Проверены migration старого chat storage, сохранение conversation UUID при перезапуске service worker, архивирование при новой browser session и защита от перепривязки позднего ответа к переиспользованному tabId. Повреждённая revision создаёт новый queueId, переполнение счётчика не делает wraparound. Сбой storage.set не публикует ложное изменение.

Контент с Unicode и изображением восстанавливается побайтно из 16 KiB raw chunks. Размер полного MCP tool result каждого chunk, включая text и structuredContent, меньше 64 KiB. Другой principal не может прочитать контент; собственные claimed доступны для восстановления. Повтор reply с прежним replyId возвращает прежний responseId, в чате остаётся один ответ.

### Backpressure и освобождение ресурсов

SSE проверен с намеренно медленным потребителем: byte queue ограничена, переполнение прерывает upstream. Повторные subscribe/cancel не увеличивают число listeners. Stdio тестируется с настоящим Node Writable и задержанными callbacks: чтение SSE приостанавливается, независимый tool dispatch выполняется, cancel/EOF освобождает drain waiters, продолжение сохраняет порядок, queued calls ограничены. Проверен крупный корректный UTF-8 frame.

## Семь пропусков и live-границы

Пропущены сценарии, требующие установленного полноценного Chrome extension или платформенной/внешней инфраструктуры:

1. Полный extension E2E: два агента, CDP, screenshot, Tasks и reconnect в установленном расширении.
2. Реальный Chrome Web Store search/download/CRX.
3. Нативный install → disabled update → reload → uninstall в изолированном установленном browser profile.
4. Реальный unsigned ZIP update с проверкой физического пути.
5. macOS GUI worker после потери вызывающего процесса.
6. Полный browser-features E2E с установленным расширением.
7. Создание постоянного native template настоящим браузером.

Эти пропуски не обозначены как успешные проверки. Настоящие локальные сетевые транспорты проверены, но окончательная приёмка 0.4.1 в пользовательском установленном Chrome, через доработанный GPT Admin и workflow Herder ещё предстоит на этапе выкатки. Код GPT Admin/Herder в этой поставке представлен заданиями, а не выполненными изменениями.

Остановка daemon может завершить поток обрывом без итогового успешного result listen. Клиент обязан восстановить подписку и перечитать ресурс. Это не удаляет сохранённые задания. Claim TTL/автоматический takeover, выбор архивных бесед в UI и exactly-once внешние действия не заявляются.

## Исправление жизненного цикла DOM-теста перед merge

10 декабря локально воспроизведена утечка HTTP-сервера при ошибке запуска Chrome: после ожидаемого отказа браузера отдельный Node-процесс не завершался самостоятельно. Теперь DOM fixture очищает ресурсы и при ошибке подготовки, закрывает активные HTTP-соединения сразу, ограничивает ожидание WebSocket и завершения своего Chrome. Очистка идемпотентна; исходная ошибка не скрывается.

Добавлена регрессия, которая намеренно передаёт Node вместо Chrome, ловит отказ запуска и требует естественного завершения дочернего процесса. Исправленная регрессия и реальные CDP/DOM-сценарии прошли: 13 tests, 13 passed, 0 failed, 0 skipped. Повторный полный локальный прогон: 391 test, 384 passed, 0 failed, 7 skipped за 13.4 секунды. Эти проверки подтверждают исправление утечки; исходная ошибка запуска в удалённом CI отдельно этим локальным воспроизведением не установлена.

## Приложенные логи

- `TEST-RESULTS-0.4.1.txt`: полный прогон.
- `MCP-TEST-RESULTS-0.4.1.txt`: окончательная focused проверка подписок/stdio.
- `INSTALLER-TEST-RESULTS-0.4.1.txt`: installer staging/fencing.
