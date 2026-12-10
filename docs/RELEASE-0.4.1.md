# BezBrowser 0.4.1 — подписки очереди чата

Кандидат от 9 декабря 2026 года, основан на переданном архиве 0.4.0. Содержит сервер, готовую папку расширения, тесты, lockfile, общий протокольный контракт и два задания для других проектов. Выкатка и активация расписаний пока не выполняются по указанию владельца.

## Изменения

Очередь чата публикует MCP resource `bezbrowser://chat/inbox/<browserId>`. В нём только ожидающие message IDs и метаданные, без страниц и изображений. Расширение уведомляет server по существующему outbound WebSocket после успешного сохранения, server отправляет стандартный MCP `notifications/resources/updated` подписчикам. Постоянного опроса очереди нет.

Сохранённые queueId/revision и conversationId позволяют восстановить наблюдение после reconnect и не привязать поздний ответ к другой вкладке с переиспользованным номером. Регистрация слушателя до ack и начальная invalidation закрывают окно потери события между подпиской и первым чтением. Имена диалогов/страниц и содержимое не попадают в уведомления.

Для `browser_chat` добавлены `get`, `includeContent:false` у poll/claim и публичный `replyId`. Get читает неизменяемое содержимое частями до 16 KiB raw bytes; JSON/base64 с полной MCP-обёрткой укладывается в лимит 64 KiB workflow Herder. Все chat операции короткие синхронные, taskSupport запрещён; read-only poll/get не создают command receipts с контентом. Остальные browser Tasks продолжают работать.

Modern HTTP/stdio поддерживают resource subscriptions совместно с Tasks. Resource-only stream не требует Tasks capability. Legacy stateless facade честно поддерживает чтение без обещания подписок. У медленных subscribers ограничен буфер; при разрыве клиент восстанавливает подписку и перечитывает текущую очередь.

## Совместимость и границы

Обновлять server и extension вместе. Extension ID и private config не меняются. Старый chat storage key сохраняется, существующие записи мигрируют. Default poll/claim с полным содержимым сохранён; для нового workflow рекомендуется metadata-only режим. Явное legacy task augmentation для browser_chat теперь отклоняется, так как операции не требуют долгоживущих Tasks.

Исправления native installer из предыдущей поставки сохранены: macOS UI install только при explicit lifecycle:"ui", local file update с extension-only reload, прежние CAS/receipt/rollback проверки. README приведён в соответствие с уже существовавшим кодом installer.

Chat claim по-прежнему не имеет TTL или автоматического takeover. Повтор одного principal допустим; Herder обязан удерживать durable job admission и передавать claim/get/reply через того же dispatcher. Архив старых бесед хранится, но archive picker и автоматическая перепривязка к новой вкладке в эту версию не включены. Новые поля не превращают MCP notifications в durable event log или exactly-once выполнение агента.

Протокольная часть BezBrowser готова отдельно от ещё не выполненных доработок GPT Admin/Herder. Их готовность и совместная приёмка должны быть проверены до включения постоянной автоматизации.

## Документы

- [CHAT-SUBSCRIPTIONS](CHAT-SUBSCRIPTIONS.md): точный общий контракт, примеры, ограничения и recovery.
- [HERDER-TASK](HERDER-TASK.md): самостоятельное задание агенту Herder.
- [GPTADMIN-TASK](GPTADMIN-TASK.md): самостоятельное задание агенту GPT Admin.
- [VERIFICATION-0.4.1](VERIFICATION-0.4.1.md): фактически выполненные проверки и непроверенные live сценарии.
