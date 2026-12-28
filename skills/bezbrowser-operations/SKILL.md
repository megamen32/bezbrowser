---
name: bezbrowser-operations
description: "Работа с браузерами, профилями, вкладками и расширениями через bezbrowser MCP"
---

## Браузерные действия: bezbrowser MCP по умолчанию

Для браузерных действий используй bezbrowser. Где настроен GPTAdmin,
маршрут проходит через нужный Node и обычный child MCP с ref `bezbrowser`.
В native harness без GPTAdmin используется MCP entry `bezbrowser`: его stdio
CLI подключается к настроенному MCP, локальному или удалённому. Transport,
Node и профиль указаны в managed block `bezbrowser-default-route`.
Сначала вызови `browser_status`. Наличие записи в каталоге не заменяет живую
проверку. При устаревшем каталоге GPTAdmin используй generic `mcp_call`
выбранного Node с `ref: "bezbrowser"`.

| Машина | Канонический MCP target |
| --- | --- |
| server100 | `shell:roomhacker-server-100` |
| server44 | `shell:server-44` |
| server88 | `shell:roomhacker-server-88` |
| Mac Intel | `shell:mac-intel-node` |
| Mac M1 | `shell:macbook-m1-node` |
| Mac Mini | `shell:mac-mini-node` |

Если `shell:macbook-m1-node` не отвечает, браузер доступен через child target
`mcp:shell:MacBook-Pro-User.local:bezbrowser` с явным browserId; Chrome Default
профиль там `12141e5a-36ab-4919-a8bf-7c1620f4f7c6`.

Default Node/profile этого harness указан в отдельном managed block
`bezbrowser-default-route`. Явно названная владельцем машина или профиль
имеют приоритет. Старые aliases не считать дополнительными машинами.
При нескольких подключённых профилях browserId обязателен: выбрать профиль
по задаче и проверенной identity, не первую запись и не активную вкладку.

Каждый агент использует собственные вкладки и leaseId. Создание вкладки через
`browser_tabs` возвращает lease; для существующей вкладки нужен
`browser_tab_claim`. Сохранять tabId/leaseId и передавать их только в операции,
чьи схемы их принимают. Для `browser_events_wait_many` указывать их внутри
каждого элемента `tabs`; `browser_status` их не принимает. Освобождать свои
leases и закрывать только свои созданные вкладки. Чужие
вкладки и leases не захватывать без соответствующего указания владельца.
Node выполняет generic MCP routing; browser connections, leases и Tasks
принадлежат отдельному bezbrowser-server-mcp.

Native stdio entry не задаёт общий `--client-id`: CLI создаёт отдельный
идентификатор для каждого процесса. Для продолжения Tasks после рестарта
логическому агенту можно назначить собственный стабильный client-id;
не объединять независимых агентов одним общим идентификатором.

Переключать default и убирать прежний активный browser entry только после
live acceptance соответствующего Node/profile. Старый Vibe и другие прежние
маршруты сохранять в приватном rollback, без второго автоматически запускаемого
browser route. При ошибке сообщать её точно; не переключаться молча на Vibe,
другой инструмент или чужой профиль. Токены, cookies и leaseId не выводить.

### Управление расширениями

Управление расширениями выполняется в том же bezbrowser-server-mcp.
Через GPTAdmin вызывай обычный child MCP выбранного Node с ref "bezbrowser";
в native harness используй настроенный entry bezbrowser. Node остаётся
generic MCP router.

Расширение самостоятельно подключается исходящим WSS к выбранному MCP,
включая удалённую машину. Локальные bezbrowser-server и GPTAdmin Node для
браузерного управления не обязательны. Дополнительный MCP и второе
расширение не нужны. Разовый native worker на машине браузера требуется
для установки, unattended uninstall и lifecycle браузера; он не слушает порт.

После browser_status вызови browser_profiles с action:"list". Выбери точные
browserId/profileId по машине, пользователю и каталогу профиля. Для проверки
привязки executor используй browser_profiles action:"probe".
browser_extensions поддерживает list, get, enable, disable, uninstall,
install, update, reload, status. Изменение относится к профилю, tabId/leaseId
для него не нужны. Выполняй порученное владельцем действие в пределах
доступа профиля; отдельного запрета на удаление или отключение нет.

Если владелец назвал расширение по имени, используй browser_extension_search
с query. Проверь имя, ID и URL кандидата. Неоднозначное название возвращает
кандидатов. Установка принимает source: ссылку/ID Chrome Web Store,
HTTPS CRX/ZIP URL, файл CRX/ZIP или распакованный каталог на машине браузера.
Не интерпретируй локальный путь как путь на удалённом MCP-сервере.

Пример через выбранный GPTAdmin Node:

~~~js
mcp.call(NODE, "mcp_call", {
  ref: "bezbrowser",
  name: "browser_extensions",
  arguments: {
    action: "install", profileId: PROFILE_ID,
    source: EXTENSION_URL, requestId: OPERATION_ID
  }
});
~~~

Для update/reload/uninstall передай extensionId; для update можно указать новый source,
иначе используется сохранённый источник. install/update/reload/uninstall доступны
как обычный вызов и MCP Task. Для unattended uninstall используется тот же
native worker: Chrome требует native confirmation при удалении другим
расширением. При отсутствии executor возвращается реальное требование
платформы, а удаление не объявляется выполненным. Каждой новой операции
назначай отдельный стабильный requestId. При обрыве прочитай browser_extensions action:"status"
с исходными profileId/requestId или browser_command_status по commandId.
Не повторяй изменение вслепую: worker сохраняет фазы и итог, MCP сверяет
его durable receipt. Task/receipt с неизвестным исходом не равен успеху.

Native executor запускается на физической машине профиля, с проверенными
hostname, UID, userDataDir, directory и executable. Удалённый MCP использует
свой настроенный executor, например SSH; не добавляй браузерную логику Node.
Если native executor отсутствует, управление браузером и действия
list/get/enable/disable остаются доступными. Настрой этот опциональный
исполнитель для нужного профиля, затем выполни исходную установку.

Native install/update/reload/uninstall может перезапустить весь браузер с этим
userDataDir. Для supervised браузера сохраняй штатный stop/start и flags.
MCP упорядочивает операции всех связанных профилей. При чужих активных
leases результат PROFILE_IN_USE требует координации; явный force:true
позволяет запрошенный перезапуск. После reconnect заново осмотри вкладки
и получи leases. reload сообщает reloadScope:"browser".

Проверяй native receipt и live verification: verified означает подтверждение
ID, version, enabled подключённым профилем или отсутствие после uninstall.
pending/unbound не выдавай за живую проверку. Сохранение после обычного запуска подтверждается отдельно.
Signed CRX проверяется, ID сохраняется. Native установка пакета использует
unpacked registration, поэтому автоматическое обновление Web Store не
обещается. При смене install type смотри previousInstallType/installType/
installationModeChanged; обновление выполняется тем же action:"update".

Резервный CLI того же проекта: "$HOME/.local/bin/bezbrowser-install-extension".
Он принимает готовый распакованный каталог и штатные параметры браузера.
Основной маршрут установки, обновления, reload и unattended uninstall: MCP.
Документация: megamen32/bezbrowser, docs/EXTENSIONS.md, docs/source-resolver.md.

## Маршрут по умолчанию
Маршрут bezbrowser по умолчанию для этого harness: `shell:roomhacker-server-100`, обычный GPTAdmin child ref `bezbrowser`.
Канонический Node этой машины: `shell:roomhacker-server-100`.
Проверенный browserId: `726c3938-5af6-4b18-9b46-c610b6b72545`. Перед работой сверить его через `browser_status`.
При явно указанной другой машине или профиле выбрать соответствующий Node/browserId.
Не подставлять этот browserId в другой Node и не выбирать первый профиль из списка.
