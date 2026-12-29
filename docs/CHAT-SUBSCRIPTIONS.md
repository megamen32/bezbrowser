# BezBrowser 0.4.1: контракт подписок на чат

Статус: реализован в этом кандидате; production rollout и включение workflow отложены по указанию владельца. Поддержка gateway в GPT Admin и ожидания в Herder выполняется отдельными агентами по заданиям `HERDER-TASK.md` и `GPTADMIN-TASK.md`.

## Ответственность компонентов

BezBrowser хранит очередь и уведомляет об изменениях. GPT Admin обеспечивает авторизацию, подключение MCP, переподключение и доставку событий подписчикам. Herder владеет workload: условиями, workflow, расписанием, выбором агента, ограничениями параллельности и восстановлением заданий.

Подписку открывает клиент через GPT Admin. В BezBrowser нет URL webhook и токена Herder. В GPT Admin не требуется запуск workflow или отправка webhook. В Herder не требуется второй registry всех MCP-серверов.

## Транспорт и реальные гарантии

После успешного сохранения изменения agent-очереди расширение отправляет `chat.changed` с `{queueId,revision}` по своему существующему аутентифицированному outbound WebSocket. После каждого welcome/reconnect повторно отправляется актуальная revision. Server преобразует это в стандартное `notifications/resources/updated`; не передаёт содержимое сообщения в событии.

Постоянных `chat.poll`, `chat.inbox` или `resources/read` по таймеру новая реализация не делает. Уже существующие WebSocket heartbeat и SSE keepalive поддерживают соединения и не проверяют очередь. Чтение выполняется по явному запросу клиента после уведомления либо при восстановлении.

Подписки используют MCP **2026-07-28** и `subscriptions/listen`. HTTP response остаётся открытым SSE-потоком; stdio shim передаёт уведомления того же daemon. Listen не занимает последовательную очередь обычных tool calls. Legacy stateless HTTP поддерживает `resources/list`, `resources/templates/list`, `resources/read`, но не объявляет `resources.subscribe`/`listChanged`: долгоживущая legacy подписка в этом facade не реализована.

Уведомления являются invalidation — сигналом перечитать состояние. Это не журнал событий, не durable message delivery и не гарантия exactly-once исполнения. Повторные invalidation допустимы, промежуточные события могут объединяться. Источником истины остаётся сохранённая очередь расширения.

## Discovery и URI

Современные server capabilities включают:

```json
{"resources":{"subscribe":true,"listChanged":true}}
```

`resources/list` перечисляет подключённые профили страницами до 100 ресурсов; при наличии следующей страницы возвращается `nextCursor`. `resources/templates/list` возвращает шаблон:

```text
bezbrowser://chat/inbox/{browserId}
```

Фактический URI имеет вид `bezbrowser://chat/inbox/<browserId>`. ID соответствует `^[\w.-]{1,128}$`; query, fragment, escape-последовательности и дополнительные сегменты недопустимы. URI нужно получать из discovery или точной известной browser identity, не из имени вкладки. Один ресурс относится к одному профилю, не к вкладке и не к сессии агента.

Подписаться на точный корректный URI можно до подключения браузера. `resources/read` при offline возвращает ошибку с `data.code:"BROWSER_OFFLINE"`, не пустой inbox. При подключении/отключении профиля обновляются список ресурсов и соответствующий inbox URI. Старое расширение без `chat.inbox` вернёт ошибку операции; сервер и расширение нужно обновить вместе.

## Открытие подписки

Ниже — пример с условным `BROWSER_ID`, который надо заменить реальным ID. Версия clientInfo принадлежит клиенту.

```json
{
  "jsonrpc":"2.0",
  "id":"chat-watch-1",
  "method":"subscriptions/listen",
  "params":{
    "_meta":{
      "io.modelcontextprotocol/protocolVersion":"2026-07-28",
      "io.modelcontextprotocol/clientInfo":{"name":"agent-herder","version":"1.0.0"},
      "io.modelcontextprotocol/clientCapabilities":{}
    },
    "notifications":{
      "resourceSubscriptions":["bezbrowser://chat/inbox/BROWSER_ID"]
    }
  }
}
```

HTTP headers: `Content-Type: application/json`, `Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2026-07-28`, `Mcp-Method: subscriptions/listen`, действующая авторизация. Для `resources/read` modern transport также передаёт `Mcp-Name` с точным URI. SDK формирует протокольные метаданные автоматически; секреты не помещаются в JSON примера или workflow source.

Сначала приходит подтверждение фактически принятых фильтров:

```json
{
  "jsonrpc":"2.0",
  "method":"notifications/subscriptions/acknowledged",
  "params":{
    "notifications":{"resourceSubscriptions":["bezbrowser://chat/inbox/BROWSER_ID"]},
    "_meta":{"io.modelcontextprotocol/subscriptionId":"chat-watch-1"}
  }
}
```

Затем сервер отправляет начальную invalidation для каждого подтверждённого inbox URI и последующие обновления:

```json
{
  "jsonrpc":"2.0",
  "method":"notifications/resources/updated",
  "params":{
    "uri":"bezbrowser://chat/inbox/BROWSER_ID",
    "_meta":{"io.modelcontextprotocol/subscriptionId":"chat-watch-1"}
  }
}
```

Слушатель устанавливается до ack; изменения до/во время ack объединяются с начальной invalidation. Resource-only подписка не требует Tasks capability. В смешанной подписке непустой `taskIds` требует Tasks capability и владения каждым task. `taskIds:[]` этого требования не создаёт. Неподдержанные фильтры не подтверждаются. Некорректный inbox URI отклоняется до ack.

Лимиты: до 256 resource URI на listen, до 1000 task IDs, до 1024 открытых подписок на daemon. Состояние очереди уведомлений объединяется по URI/task. SSE output ограничен 256 KiB на поток; при переполнении медленный подписчик отключается и должен переподписаться с reconcile. Отдельное уведомление свыше 128 KiB также завершает поток — большой Tasks result следует читать через `tasks/get`. Подписка не хранит неограниченную историю.

Stdio shim учитывает backpressure stdout: при остановившемся читателе перестаёт читать SSE, а не накапливает уведомления бесконечно. Общий объём записанных и ожидающих вывода данных ограничен 64 MiB плюс перевод строки; число ожидающих операций — 1024. Отмена конкретного запроса освобождает его ожидание без необходимости дождаться `drain`. Превышение общего лимита завершает shim; клиент восстанавливает подключение и делает reconcile. Независимые обычные запросы продолжают отправляться, пока их собственный вывод не упирается в тот же физический stdout.

## Содержимое ресурса

`resources/read({uri})` возвращает стандартный MCP `contents` с `mimeType:"application/json"` и JSON в `text`:

```json
{
  "schemaVersion":1,
  "browserId":"BROWSER_ID",
  "queueId":"f193b60b-a470-47bc-b295-57d27490e529",
  "revision":42,
  "pending":1,
  "total":1,
  "requests":[{
    "messageId":"264631b1-7057-4e8c-ae09-85b0a7f84449",
    "conversationId":"ea02c4b8-b958-4c79-91a5-d31ec62f9620",
    "tabId":123,
    "status":"pending",
    "createdAt":1796832000000
  }]
}
```

`pending === total === requests.length`: весь список ожидающих agent-запросов, максимум 100, без пагинации внутри inbox. Direct-provider сообщения, claimed, answered и cancelled сюда не входят. Общая revision может меняться и при переходах claimed → answered/cancelled, поэтому новая revision не обязана означать появление нового pending задания.

`text`, `context`, картинки, `title`, `url` и `claimedBy` отсутствуют. Сервер проверяет схему и проецирует разрешённые поля, даже если расширение прислало лишние. JSON ресурса ограничен 48 KiB; некорректный snapshot возвращает ошибку `INVALID_CHAT_INBOX`, не ложную пустую очередь.

Очередь принадлежит расширению/профилю и хранится в `chrome.storage.local` под прежним ключом `bezbrowser.chat.v1`. `queueId` сохраняется вместе с очередью; `revision` — неотрицательное safe integer, монотонное в пределах queueId. Повреждённая revision восстанавливается с новым queueId, а не с откатом счётчика под прежним ID. Исчерпание `Number.MAX_SAFE_INTEGER` завершается ошибкой без wraparound.

`conversationId` — UUID диалога. `tabId` — исходная/текущая привязка к вкладке, не долговечная идентичность диалога. Перезапуск service worker сохраняет привязки; закрытие/замена вкладки и новая browser session архивируют прежние. Поздний ответ попадает в свой исходный диалог, даже если Chrome уже переиспользовал числовой tabId. Отдельный archive picker в UI пока не добавлен. При первой миграции из 0.4.0 сохранены текущие bindings; восстановить уже произошедшее до миграции переиспользование tabId достоверно невозможно.

## Claim, содержимое и ответ

Инструмент `browser_chat` выполняет короткие синхронные операции и объявляет `taskSupport:"forbidden"`. Он не создаёт Tasks на каждый poll/chunk/claim. Обычные Tasks остальных browser tools сохраняются. Явное legacy task augmentation для `browser_chat` отклоняется.

Для захвата:

```json
{"browserId":"BROWSER_ID","action":"claim","messageId":"MESSAGE_UUID","includeContent":false}
```

Захват атомарен. Другой principal получает `CHAT_REQUEST_CLAIMED`. Повторный claim от того же principal допустим: два worker с общей identity всё ещё требуют общей durable дедупликации/dispatcher lease в Herder. Chat claim не создаёт browser tab lease и не делегирует доступ дочерней сессии.

Для чтения:

```json
{"browserId":"BROWSER_ID","action":"get","messageId":"MESSAGE_UUID","offset":0,"maxBytes":16384}
```

`get` доступен только principal, захватившему agent-запрос; незахваченное/чужое сообщение возвращает `CHAT_REQUEST_NOT_OWNED`. Содержимое можно дочитать после ответа/отмены, пока запись ещё хранится и ownership сохранён. Оно неизменно и не включает изменяемые status/claim поля.

```json
{
  "messageId":"MESSAGE_UUID",
  "contentId":"QUEUE_UUID:MESSAGE_UUID",
  "encoding":"base64",
  "mimeType":"application/json",
  "offset":0,
  "nextOffset":16384,
  "totalBytes":90000,
  "data":"BASE64_CHUNK"
}
```

Максимум и значение по умолчанию — 16 384 исходных байта. Последняя часть имеет `nextOffset:null`. Конкатенировать декодированные байты, затем декодировать UTF-8/JSON: граница может проходить внутри Unicode символа. Проверять одинаковый contentId, ожидаемый offset, totalBytes и завершение. Полный JSON содержит `{messageId,conversationId,tabId,title,url,text,context,mode,createdAt}`. Chunk вместе с обеими MCP формами результата (text и structuredContent) укладывается в 64 KiB; большие страницы и изображения не попадают в один workflow result.

Для recovery или явного fallback:

```json
{"browserId":"BROWSER_ID","action":"poll","includeContent":false,"limit":20}
```

Клиенту, который не умеет подписку на ресурсы, хватает одного длинного вызова: `{"action":"wait"}` без browserId. Он отвечает, как только в любом подключённом браузере появилось сообщение (только метаданные, старые первыми), или пустым списком через `waitMs` (до 25 секунд). Внутри это та же подписка на события расширения, а не опрос; остальные вызовы того же клиента он не задерживает.

Poll возвращает pending и собственные claimed, включая queueId/revision. Это по-прежнему явный вызов; подписка его не вызывает. `includeContent:true` остаётся прежним default для poll/claim. Для Herder использовать false и limit20: limit100 с длинным claimedBy и дублирующей MCP-обёрткой не гарантирует 64 KiB. Read-only poll/get не записывают содержимое в command receipts daemon.

Для ответа:

```json
{"browserId":"BROWSER_ID","action":"reply","messageId":"MESSAGE_UUID","replyId":"STABLE_RESPONSE_ID","text":"Ответ"}
```

Reply выполняется под principal захватившего dispatcher. `replyId` — строка 1–128 символов; повтор с тем же логическим ID возвращает прежний responseId без второй записи. Idempotency key самого транспорта `requestId` имеет другую роль: фиксирует конкретный вызов/receipt. Не использовать один requestId для разных действий или аргументов. Дочерний агент возвращает результат dispatcher, а тот делает reply с прежней identity.

## Восстановление в потребителе

1. Создать durable ожидание/trigger в Herder, разрешить owner-bound GPT Admin target и зарегистрировать listener.
2. Открыть listen, проверить ack нужного URI и subscriptionId.
3. Прочитать актуальный ресурс. События во время чтения помечают snapshot как потенциально устаревший; выполнить дополнительный read до перехода в idle.
4. Сравнить queueId/revision, выполнить durable admission по `(target identity,browserId,queueId,messageId)`, затем claim. На пустой inbox модель не вызывать.
5. Сохранить результат claim и состояние job до запуска child. После сбоя продолжить существующую job; не запускать модель заново на каждый replay notification.
6. После transport reconnect, смены queueId или потери cursor выполнить subscribe → read → reconcile. При offline сохранить ожидание и различать offline/empty/unauthorized/unsupported.
7. Отмена/удаление ожидания закрывает его stream/reference; чужие consumers остаются активны. На отказ доступа перепроверяется binding, не используется чужая identity.

В 0.4.1 нет TTL/fencing/автоматического освобождения chat claim. Восстановление выполняет прежний principal по своей durable job; чужой claim нельзя автоматически «украсть». Отмена Herder run сама по себе не доказывает остановку уже запущенной child session. Нельзя обещать exactly-once внешних действий агента. Эти ограничения явно отражены в заданиях двум другим агентам.

## Реализация и проверка

- `extension/user-interface.js`: durable revision/conversation, inbox/get, committed-change observer.
- `extension/transport.js`: authenticated event send и welcome callback.
- `src/chat-resources.mjs`: discovery, строгие URI, bounded projection/read, bridge event listener.
- `src/mcp.mjs`, `src/mcp-http.mjs`, `src/mcp-subscriptions.mjs`: protocol handlers/capabilities, ACK ordering, multiplexed Tasks/resources, cleanup и ограниченный SSE output.
- `src/mcp-stdio.mjs`: forwarding/cancellation современного listen без блокировки обычных tools.
- `test/chat-resources.test.mjs`, `test/chat-pipeline.test.mjs`, `test/product-ui.test.mjs`, `test/extension-transport.test.mjs`: полный локальный путь, два principal, reconnect, malformed data, размеры, Unicode, duplicate reply, cleanup.

Смысл protocol operations сверялся с [MCP 2026-07-28 subscriptions](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/patterns/subscriptions.mdx) и [resources](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/server/resources.mdx), а реализация проверяется с зафиксированными MCP SDK 2.4.0 из lockfile. Версии старых клиентов проверяются отдельно; имя метода не заменяет capability negotiation.
