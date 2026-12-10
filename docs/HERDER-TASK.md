# Задание: подписки MCP в существующих workflow Agent Herder

**Дата:** 9 декабря 2026 года. **Статус:** задание на реализацию; описанный ниже новый API ещё нужно добавить. **Репозиторий:** [megamen32/agent-herder](https://github.com/megamen32/agent-herder). **Проверенная рабочая копия:** `/home/roomhacker/agents-projects/agent-herder`, HEAD `d5bb6ef5a611df4d09394fd6091b79974d95e239`.

## 1. Результат, который нужен владельцу

Пользователь пишет сообщение в панели BezBrowser. Существующий workflow Herder получает сигнал о появившейся работе через GPT Admin, забирает запрос, выполняет заданный владельцем сценарий и возвращает ответ в ту же беседу. При пустой очереди модель не вызывается, постоянного опроса `browser_chat` нет.

Вся настройка workload остаётся в **существующих workflow, блоках, автоматизациях и расписаниях Herder**: какой источник слушать, какие запросы обрабатывать, какого агента запускать, ограничения параллельности, повторные попытки, расписание и место ответа. Не создавать второй раздел Automations и отдельную систему правил.

GPT Admin уже отвечает за доступ к MCP-серверам. Herder использует своё подключение к GPT Admin; не заводит прямые подключения, токены и драйверы для BezBrowser и других MCP-серверов. Подписку инициирует Herder. GPT Admin не запускает webhook и не выбирает workflow.

**Текущий этап — код, тесты и готовое изменение. Выкатку на рабочие машины, включение постоянного потребителя очереди и расписания пока не выполнять.** Владелец отдельно перейдёт к выкатке после подготовки трёх компонентов.

## 2. Что подтверждено в текущей реализации

Проверять актуальное состояние перед изменениями: приведённые наблюдения относятся к указанной рабочей копии и отдельно прочитанному live `workflow_get({name:"example.api"})`, а не доказывают совпадение бинарника с HEAD.

| Участок | Сейчас | Следствие для задачи |
| --- | --- | --- |
| `workflow_get("example.api")` | Вызовы журналируются по позиции; после перезапуска выполненные шаги воспроизводятся из журнала | Ожидание события должно стать устойчивым шагом этого же механизма |
| `wait(...)` в workflow | Поддерживает только `{kind:"timer", delayMs}` | Session-level `wait` не заменяет недостающую возможность workflow |
| `mcp(target, tool, args)` | Идёт через GPT Admin binding владельца; 30 секунд и 64 KiB на результат | Нельзя реализовать бесконечный SSE как обычный вызов инструмента |
| `Relay::rpc()` | В просмотренной версии отправляет MCP `2025-11-25`; SSE разбирает ради ответа с нужным `id`, уведомления не доставляет подписчикам | Нужен отдельный путь чтения долгоживущего потока внутри существующего Relay |
| `WorkflowTrigger` | Есть `webhook` и `cron` | Расширить существующий тип/парсер; не создавать отдельную платформу |
| Дедупликация запуска | Одинаковые имя workflow и аргументы возвращают существующий run | Для следующего события/сообщения нужен устойчивый отдельный ключ |
| Отмена run | Не останавливает уже запущенную child session | Отписка и отмена ожидания должны быть реализованы явно; отмену агента не обещать автоматически |

Подтверждённые места для работы:

- `crates/herder/src/workflows.rs`: `WorkflowHost`, `WorkflowApplication`, `execute_immediate`, обработка `StepResult::Suspended`, `spawn_advance`, `workflow_triggers_from_source`, декларации sandbox API, JS-фасад `__c`.
- `crates/herder/src/application/fleet/relay.rs`: существующий tenant GPTAdmin transport и `Relay::call`.
- `crates/herder/src/mcp/catalog.rs`: `WorkflowTrigger`, публичные схемы workflow и каталог.
- `crates/herder/src/bin/herder_native_stdio/owner_launch.rs`: сборка `WorkflowHost` с `Relay::configured()`.
- Существующие job/journal, cancellation и automation lifecycle: использовать их записи и проверку владельца, уточнив актуальные типы в репозитории.

## 3. Общий контракт трёх компонентов

Этот раздел совпадает по смыслу с заданием для GPT Admin. Реализация BezBrowser поставляется отдельно в кандидате **0.4.1**. Не считать её уже установленной на сервере.

### MCP transport

Для нового потока используется MCP **2026-07-28**. На управляемом endpoint GPT Admin, привязанном к конкретному child target, Herder отправляет:

```json
{
  "jsonrpc": "2.0",
  "id": "chat-watch-1",
  "method": "subscriptions/listen",
  "params": {
    "notifications": {
      "resourceSubscriptions": ["bezbrowser://chat/inbox/BROWSER_ID"]
    },
    "_meta": {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": {"name": "agent-herder", "version": "0.0.0-example"},
      "io.modelcontextprotocol/clientCapabilities": {}
    }
  }
}
```

HTTP-запрос использует `Content-Type: application/json`, `Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method: subscriptions/listen` и существующую авторизацию владельца. В `clientInfo.version` подставляется реальная версия сборки Herder; `0.0.0-example` выше — пример. Точный target и управляемое подключение разрешаются через GPT Admin; URL нельзя строить из произвольного пользовательского адреса.

Первым сообщением потока должно быть `notifications/subscriptions/acknowledged` с **фактически принятыми** URI в `params.notifications.resourceSubscriptions`. Все уведомления содержат `_meta["io.modelcontextprotocol/subscriptionId"]`, равный ID текущего listen-запроса. Пустой ack не означает работающую подписку.

Уведомление изменения имеет стандартный вид:

```json
{
  "jsonrpc": "2.0",
  "method": "notifications/resources/updated",
  "params": {
    "uri": "bezbrowser://chat/inbox/BROWSER_ID",
    "_meta": {"io.modelcontextprotocol/subscriptionId": "chat-watch-1"}
  }
}
```

Уведомление — сигнал перечитать состояние. В нём нет текста пользователя, снимка страницы, изображения, API key или полного задания. Поток MCP не является журналом задач и не обещает воспроизведение пропущенных уведомлений после reconnect.

### Ресурс BezBrowser

URI: `bezbrowser://chat/inbox/<browserId>`. `browserId` берётся из фактической конфигурации/каталога, а не из примера. `resources/list` перечисляет подключённые профили; шаблон URI публикуется через `resources/templates/list`. На точный корректный URI можно подписаться, пока браузер offline; `resources/read` для offline-профиля возвращает ошибку, а не пустую очередь.

`resources/read({uri})` возвращает стандартный MCP `contents` с JSON-текстом и `mimeType: "application/json"`. Содержимое:

```json
{
  "schemaVersion": 1,
  "browserId": "BROWSER_ID",
  "queueId": "PERSISTED_QUEUE_UUID",
  "revision": 42,
  "pending": 1,
  "total": 1,
  "requests": [
    {
      "messageId": "MESSAGE_UUID",
      "conversationId": "CONVERSATION_UUID",
      "tabId": 123,
      "status": "pending",
      "createdAt": 1796832000000
    }
  ]
}
```

Здесь `total === pending === requests.length`: это весь компактный список ожидающих agent-запросов, максимум 100, без пагинации. Claimed-запросов в общем inbox нет. Поля `text`, `context`, `title`, `url`, `claimedBy` в этот ресурс не входят.

`queueId` — сохранённая идентичность очереди; `revision` монотонен в пределах одного `queueId`. При смене `queueId` старый revision неприменим. `conversationId` — сохранённая идентичность беседы, `tabId` — текущая/исходная привязка к вкладке, а не ключ диалога или сессии агента. После закрытия вкладки/новой browser session старые задания и ответы остаются связаны с исходной беседой.

Ограничение кандидата: архив старых бесед сохраняется, но отдельного UI выбора архивной беседы или автоматической перепривязки к новой вкладке пока нет. После browser session reset нельзя обещать показ позднего ответа в новой вкладке с тем же номером. При первой миграции с 0.4.0 сохраняются текущие bindings; уже произошедшее до миграции переиспользование tabId восстановить достоверно невозможно.

### Получение и обработка задания

В 0.4.1 к `browser_chat` добавляются:

- `poll` с `includeContent:false, limit:20`: компактный список pending и **собственных** claimed-запросов. Старое поведение с содержимым сохраняется по умолчанию. Не повышать `limit` до 100 для workflow с лимитом 64 KiB: собственный `claimedBy` и MCP-обёртки могут переполнить результат; восстановление известных jobs опирается на durable registry, а не только на одну страницу poll.
- `claim` с `includeContent:false`: атомарное закрепление задания, компактный результат. Для полного контента использовать `get`.
- `get`: доступ к неизменяемому содержимому после claim под тем же доверенным principal. Аргументы: `browserId`, `messageId`, `offset` (по умолчанию 0), `maxBytes` (по умолчанию и максимум 16 384).

Ответ `get`:

```json
{
  "messageId": "MESSAGE_UUID",
  "contentId": "PERSISTED_QUEUE_UUID:MESSAGE_UUID",
  "encoding": "base64",
  "mimeType": "application/json",
  "offset": 0,
  "nextOffset": 16384,
  "totalBytes": 90000,
  "data": "BASE64_CHUNK"
}
```

Последний chunk имеет `nextOffset:null`. Конкатенировать декодированные **байты**, затем один раз декодировать UTF-8 и JSON; граница chunk может проходить внутри UTF-8 символа. Не смешивать разные `contentId`, не принимать неожиданный offset/размер/преждевременный конец.

Полный JSON содержит `{messageId, conversationId, tabId, title, url, text, context, mode, createdAt}`. Картинки и контекст могут превышать лимит одного workflow-вызова. Их следует собирать в защищённый артефакт на host-стороне и передавать агенту ссылку/поддерживаемое вложение; не дублировать все base64 chunks в событиях и общедоступном журнале.

Все операции `browser_chat` в 0.4.1 короткие и синхронные (`taskSupport:"forbidden"`): они не создают MCP Tasks и не запускают LLM. Tasks capability для них не нужна.

Владелец claim определяется аутентифицированным контекстом сервера. Передача `agentId` из workflow не делегирует право. Диспетчер, который сделал claim, получает контент и отправляет reply **под тем же principal**. Child session возвращает результат диспетчеру; нельзя ожидать, что произвольный child сможет сам ответить на чужой claim.

Claim TTL, fencing, автоматическое освобождение чужого claim и автоматический takeover **не входят в 0.4.1**. Восстановление возможно через собственный durable job и `poll`, возвращающий свои claimed-запросы. Browser tab lease — отдельный механизм, не приобретается вместе с chat claim.

Повторный claim от **того же principal** допустим. Два worker Herder с одинаковым principal могут оба получить успешный ответ: chat claim не является блокировкой между такими worker. Herder обязан обеспечить общий уникальный admission durable job или одного активного dispatcher на очередь через существующий механизм владения/lease; локального `Set` в памяти одного процесса недостаточно.

## 4. Что реализовать в Herder

### 4.1. Один generic resource adapter через GPT Admin

Расширить существующий `Relay` операциями чтения ресурса и подписки на ресурс через управляемое GPT Admin подключение. Не добавлять registry MCP-серверов в Herder, локальные конфиги для каждого сервера или прямые исходящие подключения к их endpoint.

Согласованный внешний контракт между агентами — стандартные `resources/read`, `resources/list`, `resources/templates/list` и `subscriptions/listen` на scoped child endpoint GPT Admin. Способ выдачи этого endpoint/connection ref должен использовать существующий discover/binding механизм GPT Admin; произвольные URL и credentials из workflow не принимаются. Если для resolution не хватает одной операции, согласовать и документировать её в рамках GPT Admin binding, а не создавать обходной путь.

Поток обслуживается host-runtime, независимо от коротких `mcp()` вызовов. Ни 30-секундный дедлайн обычного tool call, ни очередь исполнения tool calls не должны удерживать/обрывать подписку. Проверять ack, event method, subscription ID, URI, лимиты кадров, закрытие соединения и отзыв доступа.

### 4.2. Устойчивый шаг ожидания и существующие triggers

Добавить generic ожидание ресурса в существующий механизм journal. Предлагаемое имя — `wait({kind:"mcpResource", target, uri, ...})`; оно **не существует сейчас**. Допускается другое имя в стиле проекта, если поведение и generated `example.api` совпадают.

Минимальная семантика:

1. Owner-bound запись ожидания сохраняется до признания шага armed: run ID, journal position, target, URI, deadline, состояние подписки и последний обработанный cursor/fingerprint.
2. При первом запуске и восстановлении сначала зарегистрировать слушателя, дождаться подтверждения нужного URI, затем прочитать актуальный ресурс. Нельзя делать `read → subscribe`: это теряет изменение между шагами.
3. Изменения во время initial read ставятся в bounded pending/coalesced состояние. После чтения сравнить наблюдённое состояние и повторно прочитать при необходимости. Ожидание нельзя завершить/усыпить, оставив непросмотренное изменение.
4. В журнал записывается компактный результат пробуждения. После перезапуска того же шага он возвращается из журнала; новая child session не создаётся повторно только из-за replay.
5. Generic cursor принадлежит Herder и конкретному owner/target/URI. Не выдавать его за SSE `Last-Event-ID` или гарантию replay сервера. Конкретный блок BezBrowser дополнительно сравнивает `(queueId, revision)`.
6. Timeout, cancel, pause, deletion, auth revoke и shutdown освобождают ref подписки; восстановление заново сверяет очередь. `offline`/`unauthorized`/`unsupported`/`empty` — разные состояния.
7. Продолжение run захватывается существующим атомарным механизмом `spawn_advance`; несколько одновременных уведомлений не должны параллельно продолжить один шаг.

Расширить существующий `WorkflowTrigger`/metadata parser ресурсным источником. Постоянно armed подписка живёт в runtime; отдельные обработки запускаются как конечные workflow-run. Не оставлять бесконечный JS-loop с накоплением journal. Schedule/cron может включать окно обработки или запускать reconcile; эти решения настраивает Herder.

### 4.3. Сохранённые блоки и обработчик BezBrowser

Добавить/обновить переиспользуемый блок ожидания ресурса и блок для BezBrowser в существующем block store. Уже сохранённый `bezbrowser.waitChat` — ограниченный polling-блок, а не готовая подписка; проверить его актуальный исходник перед заменой. Не включать новый блок/trigger на рабочей очереди автоматически.

Порядок одного обработчика:

1. Reconcile компактного inbox и своих незавершённых durable jobs. При старте проверить собственные claimed-запросы через `poll(includeContent:false, limit:20)`; дополнительно восстановить все известные jobs по durable registry.
2. Создать durable job по ключу `(owner binding, target, browserId, queueId, messageId)`. Зафиксировать его до запуска модели.
3. Сделать `claim(includeContent:false)`; при `CHAT_REQUEST_CLAIMED` корректно закончить конкурирующую обработку. При неизвестном результате claim сначала сверить состояние, а не создавать новую работу.
4. Получить контент частями под тем же principal, проверить привязку, передать агенту реальное задание. Пустой inbox не вызывает модель.
5. Если нужны браузерные действия, отдельно приобрести актуальный tab lease по правилам BezBrowser. Исходный `tabId` не означает право и существование вкладки.
6. Сохранить результат child session и затем отправить `reply` от диспетчера. При потерянном ответе транспорта использовать устойчивый `replyId` (строка 1–128 символов) из durable job, а не новую случайную попытку с новым текстом. Повторять тот же результат с тем же ключом.
7. Обозначить результат durable job; хранить связь с conversationId. Ограничения параллельности задавать отдельно для очереди и беседы.

Не заявлять exactly-once для внешних действий агента. Дедупликация сообщения и replay-safe dispatch уменьшают повторы, но падение между реальным действием и подтверждением требует сверки результата.

### 4.4. Совместимость и нагрузка

Для server/version без подтверждённой подписки допустим **явно включённый** bounded polling fallback: существующий блок, metadata-only результаты, разумный интервал, backoff/jitter при offline, без LLM. Не делать скрытый fallback при 401/403, неверном target или ошибке протокола. Рабочий режим должен быть видим: `push`, `polling`, `offline`, `unsupported`, `unauthorized`.

На здоровом idle-подключении не должно быть периодических `browser_chat.poll` или `resources/read` на каждую ожидающую задачу. Reconcile нужен после подключения, обнаруженного пропуска/переполнения и явного recovery. Keepalive соединения — отдельный служебный трафик.

## 5. Приёмочные сценарии

| Сценарий | Проверяемый результат |
| --- | --- |
| Пустая очередь, здоровый stream | Нет запусков модели и повторяющихся MCP reads; только служебный keepalive |
| Сообщение до старта Herder | Initial reconcile находит его без ожидания нового сообщения |
| Сообщение между subscribe ack и initial read | Обработано; lost wakeup отсутствует |
| Три одинаковых уведомления | Один durable job на messageId; один логический dispatch |
| Два сообщения одной беседы | Порядок/параллельность соответствуют настройке workflow |
| Два owner/tenant | Чужие URI, события, контент и cursors недоступны |
| Два worker с одним principal | Общий job admission/dispatcher lease предотвращает двойной запуск модели |
| Перезапуск Herder при armed wait | Подписка восстанавливается, состояние перечитывается |
| Перезапуск после claim | Свой claimed-запрос найден, child/result восстановлены по journal; чужой claim не украден |
| Падение GPT Admin / reconnect браузера | Reconnect и reconcile; отсутствие replay событий не приводит к потере задания |
| Смена queueId | Старый revision сброшен; новый источник не смешан с прежним |
| Закрытие вкладки/переиспользование tabId | Маршрутизация по conversationId; ответ не попадает в чужую беседу |
| Контекст с картинкой больше 64 KiB | Части собраны побайтно, артефакт передан без переполнения workflow output |
| Потерян reply receipt | Повтор не создаёт второе сообщение при одинаковом replyId |
| Cancel/pause/delete | Подписка освобождена; дальнейшие уведомления не продолжают отменённый run |
| Медленный consumer/много событий | Память ограничена; coalescing или явный gap ведёт к reconcile |
| Неподдерживаемый/пустой ack | Нет ложного статуса push; fallback только по настройке |

Тесты должны проходить через настоящий parser/Relay и workflow persistence, а не только через мок функции, повторяющий её реализацию. Для интеграции допустим локальный fixture GPT Admin + BezBrowser, без production токенов и данных.

## 6. Что вернуть владельцу

Изменение в собственной ветке, обновлённый `example.api`, схемы/документацию, готовый сохраняемый блок и пример выключенного workflow. Приложить результаты тестов, точные commit/diff и описание восстановления/ограничений. Отдельно указать, какие проверки выполнены на fixture и какие требуют совместной интеграции с GPT Admin. Не отмечать задачу законченной по одному успешному HTTP 200 или unit test.

## Источники и ориентиры

- [Herder: workflows.rs на проверенном HEAD](https://github.com/megamen32/agent-herder/blob/d5bb6ef5a611df4d09394fd6091b79974d95e239/crates/herder/src/workflows.rs).
- [Herder: существующий GPTAdmin Relay](https://github.com/megamen32/agent-herder/blob/d5bb6ef5a611df4d09394fd6091b79974d95e239/crates/herder/src/application/fleet/relay.rs).
- [Herder: каталог и WorkflowTrigger](https://github.com/megamen32/agent-herder/blob/d5bb6ef5a611df4d09394fd6091b79974d95e239/crates/herder/src/mcp/catalog.rs).
- Live API прочитан через `workflow_get({name:"example.api"})` 9 декабря 2026 года; перед реализацией перечитать его.
- [MCP 2026-07-28: subscriptions](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/patterns/subscriptions.mdx).
- [MCP 2026-07-28: resources](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/server/resources.mdx).
- Контракт BezBrowser проверять по `docs/CHAT-SUBSCRIPTIONS.md`, `src/mcp-subscriptions.mjs`, `src/control-tools.mjs` и `extension/user-interface.js` из поставленного кандидата 0.4.1; live 0.4.0/0.3.x может его ещё не поддерживать.
