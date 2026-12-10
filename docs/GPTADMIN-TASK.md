# Задание: проксирование подписок MCP в GPT Admin

**Дата:** 9 декабря 2026 года. **Статус:** задание на реализацию; новый relay подписок ещё нужно добавить. **Репозиторий:** [megamen32/gptadmin_opensource](https://github.com/megamen32/gptadmin_opensource). **Проверенная рабочая копия:** `/home/roomhacker/gptadmin`, HEAD `3cd44db94e77f742ad704e733a07b0a689f44644`.

## 1. Результат и границы ответственности

GPT Admin должен передавать уведомления об изменениях MCP-ресурсов от зарегистрированного child MCP-сервера авторизованным клиентам, которые на эти ресурсы подписались. Первое применение — очередь пользовательских сообщений BezBrowser; подписчик — существующий workflow runtime Agent Herder.

Решение должно быть универсальным по MCP-серверам: протокол, авторизация, соединения, reconnect, fan-out и контроль потока принадлежат GPT Admin. Workload, фильтрация пользовательских заданий, выбор агента, расписание и реакция на событие принадлежат Herder. Не добавлять в GPT Admin запуск webhook, правила бизнес-автоматизации, обработчик чата, разбор `browser_chat` или выбор workflow.

Herder инициирует подписку через своё существующее owner-bound подключение к GPT Admin. Он не подключается напрямую к BezBrowser и не хранит его credentials. BezBrowser не получает URL webhook.

**Этот этап — реализация, тесты и готовое изменение. Не выкатывать на рабочие машины, не включать автоматизации и не запускать обработку реальной очереди.** После готовности трёх компонентов владелец отдельно перейдёт к интеграции и выкатке.

## 2. Что подтверждено в текущем коде

Ниже — наблюдения по указанному HEAD рабочей копии. Совпадение этой копии с установленным бинарником не проверялось; перед изменениями сверить актуальное состояние.

| Участок | Сейчас | Что требуется |
| --- | --- | --- |
| `serverMCPEndpoint` в `go-hub/internal/hub/server.go` | Для modern `subscriptions/listen` у managed child connection возвращается `-32601`, `managed child connection supports tools and resources only` | Добавить разрешённый scoped маршрут подписки с полноценными проверками владельца и target |
| `agentMCPJSONRPC` | Managed allowlist разрешает `resources/list`, `resources/read`, но не подписку и не `resources/templates/list` | Согласовать allowlist, discovery и фактическую поддержку |
| `serveTaskSubscription` | Принимает `taskIds`, отдаёт SSE и ack; неподдержанные фильтры не подтверждает | Сохранить совместимость Tasks и добавить самостоятельную resource subscription реализацию |
| `task_subscriptions.go` | Внутри `time.NewTicker(time.Second)` перечитывает `mcpTaskGetForRequest` по каждому taskId и сравнивает fingerprint | Наличие SSE пока не означает отсутствие внутреннего polling |
| `task_subscriptions_test.go` | Есть тесты stream completion, unsupported filters, чужих receipts и child owner isolation | Использовать эти подходы как регрессионные ориентиры, не ослаблять авторизацию |

Новый resource relay должен получать **настоящие upstream notifications**, а не повторять описанный секундный polling за SSE-фасадом. Переделка существующего Tasks-механизма не является обязательной частью этого задания; не расширять scope без необходимости.

Подтверждённые места для работы:

- `go-hub/internal/hub/server.go`: modern routing, managed connection gate, `agentMCPJSONRPC`, `agentOwnerConnectionAllowed`, child resolution, `agentToolsListForRequest`.
- `go-hub/internal/hub/task_subscriptions.go` и `task_subscriptions_test.go`: существующая stream lifecycle и Tasks-совместимость.
- `go-hub/internal/hub/auth_admission_race_test.go`: проверка освобождения auth admission перед долгоживущим stream.
- `go-hub/internal/hub/browser_grepmesh.go` и соответствующие тесты: дополнительный modern MCP маршрут, который нельзя случайно сломать.
- Текущий child connection manager / Node relay / stdio transport: найти актуальные владельцы транспорта через `rg`, прежде чем выбирать место реализации. Не ограничиваться снятием запрета в `server.go`: это само по себе не создаёт upstream stream.

## 3. Согласованный внешний контракт для Herder

Использовать существующий managed child endpoint GPT Admin, привязанный к конкретному зарегистрированному target. Точные connection ref/endpoint разрешаются через существующий `discover` и owner binding. Если текущий discovery не возвращает достаточно сведений для подписчика, расширить его в рамках той же модели подключения и явно документировать результат для Herder. Не просить пользователя вручную вписывать новый webhook URL.

Herder отправляет к **GPT Admin**, а GPT Admin обслуживает/проксирует к child серверу стандартные методы:

- `resources/list`;
- `resources/templates/list`;
- `resources/read`;
- `subscriptions/listen` в MCP `2026-07-28`.

Запрос подписки:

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

HTTP: `Content-Type: application/json`, `Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method: subscriptions/listen`, существующая авторизация владельца. `BROWSER_ID` — конкретный зарегистрированный профиль, это пример-плейсхолдер. В `clientInfo.version` подставляется реальная версия сборки Herder; `0.0.0-example` выше — пример. Все три обязательных `_meta` поля следует сохранять и проверять согласно negotiated protocol.

Первое сообщение — `notifications/subscriptions/acknowledged` с фактически принятыми URI. При multiplex upstream и downstream request IDs могут отличаться: GPT Admin обязан сопоставлять их и ставить в downstream `_meta["io.modelcontextprotocol/subscriptionId"]` **ID соответствующего downstream listen-запроса**. Не передавать одному клиенту идентификатор чужого запроса.

Изменение ресурса:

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

`notifications/resources/list_changed` передаётся только клиентам с подтверждённым `resourcesListChanged`. Resource subscription не требует Tasks capability. Не делать `requireTasks` общим условием для любых listen-запросов.

Подписка — транспорт уведомлений, а не новый tool долгого ожидания. Её нельзя держать внутри обычного `tools/call` / `exec` job с 30-секундным дедлайном. Она не должна занимать единственный последовательный slot, нужный инструментам того же child server.

## 4. Контракт BezBrowser 0.4.1 для совместной проверки

BezBrowser реализуется отдельным агентом. Этот контракт описывает поставляемый кандидат, **не уже установленный live сервер**. GPT Admin не должен знать его бизнес-схему или жёстко кодировать префикс URI.

URI: `bezbrowser://chat/inbox/<browserId>`. `resources/list` перечисляет подключённые профили, `resources/templates/list` публикует шаблон. Точный корректный URI можно слушать при offline-профиле; `resources/read` в offline возвращает ошибку, а не пустую очередь.

JSON-текст в стандартном `contents` результата `resources/read`:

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

`mimeType` — `application/json`. `total === pending === requests.length`, максимум 100, pending-only, без пагинации. В ресурсе и уведомлениях нет текста пользователя, контекста страницы, изображений, URL, заголовка страницы, `claimedBy` или credentials. `queueId` сохранён; `revision` монотонен в рамках одного `queueId`. Смена `queueId` означает новую последовательность. `conversationId` устойчивее numeric `tabId`.

Архив исходных бесед сохраняется при закрытии вкладок/смене browser session, но кандидат не добавляет отдельный archive picker и автоматическую перепривязку к новой вкладке. Relay не должен переписывать conversationId или подменять его tabId.

BezBrowser сохраняет очередь в расширении, а после успешного сохранения посылает компактный `chat.changed` по **уже существующему outbound WebSocket**. На reconnect/welcome он заново объявляет текущее состояние, сервер выдаёт invalidation. GPT Admin получает это через MCP, не подключается отдельно к extension bridge и не опрашивает Chrome storage.

Полный контент Herder получает существующим `browser_chat` после claim под тем же доверенным principal. Для компактного режима у `poll` и `claim` добавлено `includeContent:false`. Herder вызывает poll с `limit:20`: максимальные 100 записей с длинным `claimedBy` и MCP-обёртками могут превышать его лимит 64 KiB. Новый `get` использует `offset` и `maxBytes` (по умолчанию и максимум 16 384); выдаёт `{messageId, contentId, encoding:"base64", mimeType:"application/json", offset, nextOffset, totalBytes, data}`. `contentId` имеет вид `queueId:messageId`, последний chunk — `nextOffset:null`. Сначала собираются байты, потом декодируется UTF-8/JSON. Все операции `browser_chat` короткие, синхронные и имеют `taskSupport:"forbidden"`: без автоматических MCP Tasks и LLM. Tasks capability для них не нужна. Это ordinary tool calls; relay не должен вмешиваться в chat claim/reply или собирать контент для уведомлений.

Claim TTL/автоматический reclaim отсутствуют. GPT Admin не делегирует владение claim из dispatcher principal произвольной child session. Stable `replyId` (строка 1–128 символов) нужен Herder для повторной отправки того же результата; передавать его без изменений по обычному tool path.

Claim от того же principal повторяем: дедупликацию разных worker с общей identity обеспечивает Herder через durable job admission/владение dispatcher. GPT Admin не должен сам становиться обработчиком или захватывать задания при подписке.

## 5. Реализация универсального resource relay

### 5.1. Capability discovery и честный ack

Переговорить/проверить фактическую версию и capabilities upstream. `resources.read` само по себе не означает поддержку подписок. Публиковать `resources.subscribe` / `listChanged` только там, где маршрут действительно их обслуживает.

Для modern MCP открыть upstream `subscriptions/listen`, проверить acknowledgement, подтвердить downstream только обслуживаемое пересечение фильтров. Сначала ack, потом события. Не синтезировать успешную подписку для URI, который upstream не подтвердил. Ошибки, empty ack, временный offline и отказ авторизации должны различаться.

Для legacy MCP допустим адаптер `resources/subscribe` + session notification channel, только если текущий transport умеет stateful subscriptions. Stateless legacy endpoint BezBrowser 0.4.1 поддерживает чтение, но не обещает push. Нельзя изображать legacy subscribe через вечный периодический read. Если соответствующего transport нет, вернуть явное unsupported; fallback на polling выбирает Herder.

### 5.2. Авторизация и разделение владельцев

Все существующие проверки connection owner, access profile, target binding, child identity и revision/generation сохраняются. Добавление метода в allowlist не должно расширить доступ к произвольным targets или URI.

Проверять доступ при создании подписки, при reconnect, при смене binding/профиля и перед выдачей данных согласно существующей модели отзыва доступа. Отзыв прав закрывает поток без утечки старого snapshot или наличия чужого ресурса. Не удерживать auth admission lock всё время жизни stream: сначала проверить/снять gate корректно, затем слушать с механизмом отзыва.

Ключ совместного upstream соединения должен учитывать **точный target/child identity, effective upstream principal/credential identity, owner/tenant scope, access-profile generation и совместимость фильтров**. Совпадение URI или названия сервера недостаточно. Два downstream клиента можно объединять только при эквивалентном доступе, не превращая credentials одного в общие для другого.

### 5.3. Fan-out, lifecycle и ограничения

Один upstream stream на совместимую группу, несколько downstream subscribers через reference counting. Объединение или разделение фильтров допускается, если каждый downstream получает только свои подтверждённые URI и корректный ack. Последний downstream ушёл — освободить upstream ref и все связанные таймеры/горутины.

Для каждого downstream задать bounded очередь и write deadline; медленный клиент не тормозит остальных и не накапливает неограниченную память. Для `resources/updated` допустимо coalescing по URI: событие означает «состояние могло измениться», а не отдельную команду. Если уведомления потеряны из-за лимита, закрыть/переоткрыть поток с обязательным downstream reconcile либо выдать явно задокументированный gap в отдельном служебном интерфейсе. Не вводить недокументированные обязательные поля стандартного notification.

Реализовать cancel/EOF, transport shutdown, upstream disconnect, replacement connection, host restart и auth revoke. Background reconnect — bounded exponential backoff с jitter и проверкой актуального binding. При невозможности восстановить подписку корректно закрыть downstream; он должен заново подписаться и перечитать ресурс. Не оставлять внешне «здоровый» stream после тихо потерянной upstream подписки.

Трафик keepalive не считается событием и не вызывает `resources/read` или модель. На здоровом idle-подключении не должно быть внутренних periodic `resources/read`, `browser_chat.poll` либо задач по одному poll на каждого consumer. Тестировать этот факт счётчиком upstream calls.

### 5.4. Отсутствие replay и взаимодействие с Herder

MCP notification stream не даёт durable replay сам по себе. GPT Admin не должен выдавать транспортные IDs за курсор очереди и обещать exactly-once. Если используемый транспорт поддерживает собственное replay, документировать его отдельно; корректность приложения всё равно опирается на текущее содержимое ресурса.

Herder обязан выполнять последовательность **register → подтверждённая subscription → initial resources/read**, а после reconnect — подписка и reconcile. BezBrowser отправляет начальную invalidation после ack; её нельзя отбрасывать как «не произошедшую после запуска». В период arm/read изменения должны оставаться наблюдаемыми; gateway не должен закрыть «пустую» подписку из-за пустой очереди.

Обеспечить такой managed connection resolution, чтобы Herder мог сделать short `resources/read` и long `subscriptions/listen` с одинаковыми правами и target binding через один GPT Admin. Обновить схему/документацию discovery при необходимости и дать агенту Herder точные примеры. API Herder `wait({kind:"mcpResource", ...})` реализуется в Herder, не в GPT Admin.

### 5.5. Диагностика

Нужны счётчики активных upstream/downstream, reconnect, coalesced/dropped notifications, auth termination, queue high-water mark и time-to-ack. Метрики и логи не должны содержать credentials, тексты сообщений, page context или произвольные resource payload. В диагностике различать protocol unsupported, URI denied, upstream offline и healthy idle. Проверки health не должны имитировать доступность реального подписанного target.

## 6. Приёмочные сценарии

| Сценарий | Проверяемый результат |
| --- | --- |
| Без Tasks capability, только resourceSubscriptions | Корректная resource подписка; Tasks не требуются |
| Совместный request taskIds + resources | Правильное подтверждение каждой поддержанной части; существующие Tasks не регрессируют |
| Unsupported URI/фильтр | Не подтверждён; понятная ошибка/empty ack, без ложного push |
| Два одинаковых authorized subscribers | При принятой multiplex политике один upstream; отдельные downstream IDs и refs |
| Два разных owners с одним URI | Нет межтенантного объединения/утечки, чужой target недоступен |
| Revoked owner/binding generation | Stream закрывается, старые events больше не доставляются |
| Сообщение до/во время initial read | Первичная invalidation и последующий read не теряются |
| Idle 60 секунд с mock clock | Ноль периодических upstream reads/polls; keepalive допустим |
| Поток >64 KiB за длительное время | Не ломается от общего лимита короткого tool response; каждый frame bounded |
| Открытый stream и обычный tool call | Tool call выполняется, stream не удерживает serial child queue |
| Медленный subscriber | Другие работают; память ограничена; gap/reconnect позволяет reconcile |
| Upstream disconnect/restart | Нет ложного healthy; refs восстановлены или downstream явно закрыт |
| Один consumer отменён, второй активен | Первый освобождён, второй продолжает получать события |
| Последний consumer отменён | Upstream и вспомогательные goroutines освобождены |
| URI браузера offline | Подписка возможна по контракту; read возвращает offline, не empty |
| `resources/templates/list` на managed route | Корректно проксируется с теми же правами |
| Legacy stateless BezBrowser | Reads доступны, unsupported subscribe не маскируется polling |
| Кадр с чужим subscriptionId/URI | Не попадает постороннему downstream |

Интеграционный тест должен пройти через реальный managed child route, а не вызывать внутренний callback напрямую. Нужен минимум один fixture MCP server, который считает calls и отправляет настоящие уведомления, и проверка соединения через тот transport, которым BezBrowser фактически регистрируется в GPT Admin (в том числе stdio/Node relay, если это используемый путь). Прямой HTTP тест, обходящий реальный child transport, недостаточен для утверждения готовности этого пути.

## 7. Что вернуть владельцу и агенту Herder

Готовый код в отдельной ветке, commit/diff, регрессионные и интеграционные тесты, обновлённые capabilities/discovery, точный owner-bound connection resolution и пример listen/read/cancel. Указать ограничения поддерживаемых transports и что ещё требует совместной проверки с Herder. Не требовать добавления webhook в BezBrowser или новую MCP-конфигурацию в Herder.

Разделить «реализовано в коде», «проверено fixture», «проверено совместно» и «установлено»: эта задача пока не включает production rollout.

## Источники и ориентиры

- [GPT Admin: managed routes на проверенном HEAD](https://github.com/megamen32/gptadmin_opensource/blob/3cd44db94e77f742ad704e733a07b0a689f44644/go-hub/internal/hub/server.go).
- [GPT Admin: текущий Tasks SSE, включая секундный ticker](https://github.com/megamen32/gptadmin_opensource/blob/3cd44db94e77f742ad704e733a07b0a689f44644/go-hub/internal/hub/task_subscriptions.go).
- [GPT Admin: существующие subscription tests](https://github.com/megamen32/gptadmin_opensource/blob/3cd44db94e77f742ad704e733a07b0a689f44644/go-hub/internal/hub/task_subscriptions_test.go).
- [Herder: текущий Relay и короткий mcp call](https://github.com/megamen32/agent-herder/blob/d5bb6ef5a611df4d09394fd6091b79974d95e239/crates/herder/src/application/fleet/relay.rs).
- [MCP 2026-07-28: subscriptions](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/patterns/subscriptions.mdx).
- [MCP 2026-07-28: resources](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/server/resources.mdx).
- Контракт BezBrowser: `docs/CHAT-SUBSCRIPTIONS.md`, `src/mcp-subscriptions.mjs`, `src/control-tools.mjs`, `extension/user-interface.js` из поставленного кандидата 0.4.1. Не ориентироваться на capabilities пока не обновлённого live сервера.
