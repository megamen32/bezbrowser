# bezbrowser: самостоятельный браузерный MCP

## Fast browser extension management, 7 December 2026

Task owner: Codex. Target: macOS Chrome extension install and management without browser restart, with selector-based one-call profile fan-out. Current evidence: the SSH-triggered `agent-desktop` Accessibility denial is reproduced, the Aqua LaunchAgent boundary is covered by a focused test, and the full suite passes. Next proof: deploy the candidate to Mac M1 and run the requested Profile 4 live lifecycle while recording Chrome PID and wall-clock timings.

## Execution record, 7 December 2026

- RED reproduced on `dc6e16e`: concurrent connected `enable` calls with one principal and request ID sent two bridge commands, and the selector/retry fixtures exposed the nested-selector and compact-receipt regressions.
- GREEN: the focused manager, macOS UI, and selector checks pass with 39 tests. The full suite passes with 209 tests and 6 environment-gated skips.
- Implemented the durable connected-mutation ledger and query-only readback, target-scoped English/Russian AX labels for agent-desktop and Swift fallback, exact nested profile selectors, and compact receipts for completed retries.
- RED for this follow-up: the live Mac M1 SSH invocation of the granted agent-desktop binary returned `PERM_DENIED` for `AXFrontmost` with `delivery: not_delivered`.
- GREEN for this follow-up: every macOS agent-desktop call now runs the binary itself as `ProgramArguments[0]` in a unique Aqua LaunchAgent job. The plist/argv test and focused regression set pass, and the full suite passes with 210 tests and 6 environment-gated skips.
- Next evidence: commit and push this branch, install the candidate beside the previous Mac M1 release, and run the single requested Profile 4 permission/live check.

## Принятое решение, 12 ноября 2026

Пользователь поручил заменить браузерный транспорт собственным bezbrowser. Главная проверка результата: установленное расширение выполняет действия через chrome.debugger без повторного блокирующего разрешения remote debugging.

bezbrowser-server-mcp является обычным самостоятельным MCP. Он владеет подключениями, авторизацией, leases, очередями, Tasks, подписками и устойчивым состоянием. GPTAdmin Node только запускает или проксирует generic child. Новые browser-specific обязанности в GPTAdmin не добавляются.

Не вводить продуктовые запреты на удаление, отправку, raw CDP или административные действия. Авторизация пользователя и ограничения самой платформы сохраняются. Leases предотвращают случайные конфликты агентов; явная передача или принудительное получение аренды поддерживаются.

## Выполнение

1. Проверить текущие child definitions и места установки на доступных хостах.
2. Реализовать самостоятельный сервер, MV3 executor и installer с постоянным extension ID.
3. Проверить два независимых клиента, leases, reconnect, Tasks и отсутствие слепого повтора действий.
4. Установить на доступные целевые браузеры штатным способом и подтвердить живой browser call без повторного Allow.
5. Переключить соответствующие GPTAdmin children после подтверждения нового транспорта. Сохранить проверяемый откат.

## Владение

Root: bridge, lease manager, интеграция и выпуск.
Protocol agent: MCP HTTP/stdio, Tasks, task persistence и протокольные проверки.
Extension agent: MV3 executor и UI настроек.
Deployment agent: текущая инфраструктура, bootstrap и installer.

## Состояние

Создан самостоятельный проект `megamen32/bezbrowser`, canonical source на server-100: `/home/roomhacker/bezbrowser`. Browser transport, MCP/Tasks и installer реализованы. Пройдены проверки HTTP, stdio, WS, двух агентов, fencing, restart и реального Chromium с расширением.

Первый runtime установлен на `shell:mac-intel-node`, `/Users/nikitarozanov/.local/share/bezbrowser`. Работают standalone LaunchAgent, private Node 24.22.3 и ordinary stdio child `bezbrowser`. WSS публикует отдельный bezhook sidecar; это не новая обязанность GPTAdmin Node.

Общий FRP ingress передаёт HTTP/1.1 Upgrade/Connection. Исправление опубликовано отдельным Server Administration commit `43b7b329df9a8db3c46fbf69bbb1621404e3bbcf`; собственный публичный MCP и WSS использованы при живой приёмке.

Расширение установлено штатным Load unpacked через Nova в личный Chrome Mac Intel, профиль `Default` / «Никита». Extension ID: `gobhoocjlpfamhhjpnckaclmedbidoha`. Подключённый browserId: `7f335643-a76b-4a60-b397-01ee7d86852f`.

Приёмка через собственный публичный MCP завершилась `2026-11-12T11:20:51.997Z`. Два независимых клиента выполнили ввод и click в своих неактивных тестовых вкладках. Обращение другого principal и устаревшая аренда отклонены, одна реальная MCP Task завершена. Оба фоновых снимка получены: 233 и 189 мс, каждый 2400 × 1128. Обе созданные вкладки закрыты. Receipt на Intel: `/Users/nikitarozanov/.local/share/bezbrowser/state/acceptance/976484ec-5449-4f57-82f7-29bb75478411.json`.

Живая приёмка личного профиля завершена. Обычный Reload через Nova в `11:26:49 UTC` сохранил browserId и восстановил WSS с новым bootId `70806e8b-d797-49f0-9190-0b653f10a1ba`, без диалога Allow. После reconnect вызов через GPTAdmin stdio child создал отдельную неактивную вкладку, выполнил evaluate и закрыл её.

## Дальнейшие проверки и обновления

В первоначальной приёмке полный перезапуск личного Chrome оставался отдельной проверкой. 13 ноября выполнены реальные перезапуски личных Chrome Intel/M1, Brave Intel и Edge M1. Результаты Reload расширения учитываются отдельно от перезапуска всего браузера.

Chrome сохранил физический путь `PREFIX/releases/0.1.0-97e4c5b01355-cbba1a44/extension`, хотя при установке выбирался `PREFIX/current/extension`. Переключение `current` и обычный Reload не обновляют загруженный extension release. Действующая установка прошла приёмку. Новый install-extension автоматизирует выбор физического каталога с сохранением того же extension ID. Прежние файлы остаются доступными для отката. Подробности: [INSTALL.md](INSTALL.md) и [DEPLOYMENT.md](DEPLOYMENT.md).

## Распространение по флоту, 13 ноября 2026

Пользователь поручил установить bezbrowser во все свои браузеры и использовать его по умолчанию. Работа ведётся в ветке `deploy/fleet-browser-default-20261113`; source/runtime остаются раздельными этапами. Исходный проверенный runtime: `16862bf1b01974019ad8ef6f6f4e49500d850acb`, archive SHA256 `844c4bfc253442662e926f881b4edcca516bdf62d21f51da338cdc0bcf06d27c`.

Целевые ноды: Mac Intel, Mac M1, Mac mini, server-100, server-44, server-88. Airlock VPS исключён из операций. Старые записи тех же компьютеров в GPTAdmin не считаются отдельными машинами. Установленные приложения, сохранённые профили и реально подключённые профили учитываются отдельно. Совместимость Safari и других движков не предполагается из наличия Chromium extension.

Один самостоятельный daemon bezbrowser на ноду обслуживает несколько browser identities. Для новых профилей готовятся отдельные физические каталоги `PREFIX/profiles/<app-profile>/extension` с уникальной меткой в bootstrap и общим ключом daemon; profile storage создаёт собственный browserId. Существующий проверенный профиль Mac Intel сохраняет свою identity. GPTAdmin получает обычный child; browser-specific обязанности в Node не добавляются.

Порядок работы:

1. Инвентаризация приложений, профилей, владельцев и поддерживаемых путей установки.
2. Подготовка проверенного архива, private Node при необходимости и per-profile extension files.
3. Получение project release lease, проверка текущего runtime и activation с expected-current CAS.
4. Установка расширений штатным способом, WSS к своей ноде, проверка реальной команды в собственных тестовых вкладках и очистка.
5. Переключение generic children и канонических harness defaults после живой приёмки; сохранение исходных definitions для отката.
6. Регистрация bezbrowser в project inventory, публикация результатов и точных непокрытых профилей.

Владение: root координирует выпуск и Mac Intel; browser_bases ведёт Mac M1/Mac mini; chrome_constraints ведёт Linux browsers; mcp_protocol ведёт canonical routing/defaults и project inventory.

Статус на начало: Mac Intel Default подключён и проверен ранее. Новые хосты и профили проходят инвентаризацию; успех установки и переключения по умолчанию пока не заявлен.

## Автоматическая постоянная установка, 13 ноября 2026

Исследование и живые проверки обнаружили, что одного `Extensions.loadUnpacked` недостаточно: флаг `INSTALLED_VIA_CDP` удаляет такую запись при следующем старте браузера. Обычный native reload создаёт постоянную запись. Этот путь проверен на Chrome 152 Linux, Chrome 157 Mac Intel/M1 и Brave 157 Mac Intel.

Добавлены factory native template, importer закрытого профиля и одна команда `scripts/install-extension.mjs`. Шаблон создаётся тем же установленным браузером в отдельном пустом профиле. Importer переносит только запись выбранного расширения, same-scope authenticators и Developer Mode. Агрегированные подписи и чужие настройки сохраняются. Проверены CAS при конкурентном изменении файла и откат отдельных stores.

Полный product workflow factory + importer выдержал два cold restart на Mac Intel и живую приёмку через публичный MCP: два независимых клиента, ввод и click, fencing, Task, два снимка, закрытие собственных тестовых вкладок. Реальный Brave Default также пережил обычный перезапуск без временного CDP-порта и прошёл ту же приёмку.

Canonical defaults доставлены на шесть хостов: 20 конфигураций harnesses, 14 старых Vibe entries выведены из default routing. Source: ServersAdministartion PR49, merge `402cb3daac22feb762099e06083d622b2a2d1ecd`. Новые сессии публичного GPTAdmin MCP получают тот же default в initialize instructions.

CI browser fixture сохраняет точный список разрешённых extensions и включает проверенный CDP screenshot surface mode. Реальные bezbrowser и Vibe acceptance пройдены; AgentHerder PR65 merged `b371e9a0e57f12f44bf069ef5277e71afb81991f`. Отдельный общий five-harness run не дошёл до моделей из-за отсутствующего pinned runtime manifest, без созданных browser fixtures; успех этого запуска не заявлен.

Native templates применены к Intel Chrome Profile8/9 и M1 Chrome Profile2..6/Edge Default. Primary Chrome server100 также переведён в постоянную регистрацию. На Intel подтверждены пять подключений и native flags38; на M1 все восемь профилей прошли полный acceptance. Отдельные экземпляры managed44, managed88 и CI получают расширение из постоянного launcher. Подробные результаты и границы проверок сохраняются в deployment receipts.

## Исправление восстановления нескольких профилей

PR3, merge `e478e09b4e7250bfeabff631d0e6d94e96e79733`, меняет порядок запуска: несколько ранее активных профилей восстанавливаются одним первым процессом без `--profile-directory`. Собственная локальная страница закрывается сама и позволяет пройти обычный startup без profile picker. Дополнительно открываются только выбранные профили вне native restore set. Один профиль запускается напрямую.

На настоящем headed Chrome152 Linux две независимые сессии сохранили browserId и исходные HTTP-вкладки после вызова самой команды установки. Новый процесс работал без CDP listener, marker закрылся, native flags38 сохранились. Все шесть целевых unit tests прошли. Mac fixture с двумя профилями завершился до вызова wrapper из-за недоступности обеих свежих identities; этот запуск не считается успешной проверкой восстановления сессии.

При распространении на Intel и M1 часть вкладок пришлось открыть повторно из сохранённых списков и нативных Session backups. Полное восстановление истории и раскладки окон не заявляется. На Intel итоговые HTTP(S)-URL совпали; разница осталась в двух options pages другого расширения. На M1 все шесть восстановительных create и release подтверждены; позднейшие два изменения набора URL зафиксированы без приписывания причины и без принудительного изменения текущей сессии.

Исправленный installer artifact `c992dedd5c866389a35af235b2f5316fec589330` установлен на всех шести машинах. Команда `~/.local/bin/bezbrowser-install-extension` прошла `--help` и `--list-profiles` на каждой. Runtime daemon от этой поставки не перезапускался.

## Миграция профиля Chrome119

Два дополнительных настоящих профиля на server88 обнаружены в conventional Chrome user-data-dir: Default и Profile4. Установленный Chrome119 был ниже minimum_chrome_version 125 расширения. Подготовлены полная резервная копия закрытого user-data-dir и восстановимый старый пакет, затем установлен официальный Chrome157.0.8103.78-1 с проверкой подписи репозитория и хеша пакета. Штатный первый запуск нового Chrome выполнил миграцию профилей.

После этой миграции Chrome оставил в прежнем Secure Preferences authenticators без самих защищённых значений. PR4, merge 9bbded5a12ede7d3e3255309a61072771f2fcffd, исправляет ложный PREF_STORE_CONFLICT: наличие значения в другом store остаётся конфликтом, один оставшийся authenticator не считается preference. Другой store не меняется. Проверены 30 focused cases и 72 независимых комбинации обоих направлений store, ordinary/account scope, absent/null/false/true/{}/0. Реальный Default dry-run прошёл с неизменными хешами обоих файлов.

Матрица 21 установок, доказательства, ограничения восстановления вкладок и итоговые receipts собраны в [FLEET-20261113.md](FLEET-20261113.md).

Финальный native installer artifact 044d29633bd2c17c1d830b2c8c1fe3dc02df8628 доставлен на все 6 hosts. PR5 merge 40448c5c10eade0310a410eafd8fb84389886c4b добавляет Linux user-service launch, независимый от lifetime вызывающей задачи; оба профиля реального canary сохранили IDs и URL. Генератор новых generic child definitions приведён к доставленному default без принудительного общего client ID, с сохранённым явным opt-in для устойчивого namespace Tasks.


## Подписки очереди, 9 декабря 2026 — кандидат 0.4.1

Пользователь поручил подготовить отдельные задания для Herder и GPT Admin и доработать BezBrowser до выкатки. Изолированная поставка основана на готовом архиве 0.4.0; live runtime и пользовательские профили не меняются. Корневой агент отвечает за MCP resources/list/read, HTTP/stdio subscriptions, интеграцию и архив; отдельный агент — за durable queue metadata, conversation UUID и события расширения; независимая проверка — за протокол, bounds и reconnect. Общий wire-контракт: [CHAT-SUBSCRIPTIONS](CHAT-SUBSCRIPTIONS.md).

Этапы: реализация и проверка → согласованные задания для двух других компонентов → новый архив. Выкатка и активация расписаний отложены по явному указанию пользователя.
