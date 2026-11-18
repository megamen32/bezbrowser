# Обнаруженные дефекты

## 2026-11-18 — stale child catalog на server-44

- Симптом — live `bezbrowser` runtime на server-44 содержит `fleet_update`, но GPTAdmin child ref `bezbrowser` отклоняет его с `-32602` и перечисляет старый enum действий без `fleet_update`.
- Расположение — кэш каталога GPTAdmin ShellMCP на server-44 и связанный `gptadmin-node` control plane. Canonical runtime находится в `/var/lib/bezbrowser/roomhacker/current`.
- Воспроизведение — через target `shell:server-44` вызвать `mcp_call` с ref `bezbrowser`, name `browser_extensions`, action `fleet_update`. Прямой импорт установленного `src/browser.mjs` показывает новый enum.
- Контекст — браузер `managed44` остаётся подключённым, leases отсутствуют. Обновление runtime и child restart не обновили cached schema. До устранения каталог блокирует fleet-level вызов через этот control-plane маршрут.
- Исправление и проверка — после перезапуска user-unit bezbrowser и обновления daemon schema, live `fleet_update` для `managed44` завершился `complete:true` с `verification.live=verified`.

## 2026-11-18 — M1 Profile 2 native connect не подтверждает WSS

- Симптом — `browser_profiles action:probe` видит в Profile 2 persistent enabled bezbrowser с тем же ID и путём, а `browser_status` подтверждает только Profile 1. Native `connect` завершает запуск окна и сохраняет квитанцию, но live-подключение Profile 2 не появляется.
- Расположение — Mac M1, Chrome user-data-dir `/Users/user/Library/Application Support/Google/Chrome`, каталог `Profile 2`, профиль `chrome-profile-2`.
- Воспроизведение — через `shell:macbook-m1-node` вызвать `browser_extensions` с `action:"connect"`, точным `profileId:"chrome-profile-2"`, extension ID `gobhoocjlpfamhhjpnckaclmedbidoha` и новым requestId. Native receipt показывает `launchVia:"LaunchServices"`, PID 38657 и `liveExtensionCheck` как ожидаемую последующую проверку, но browser status остаётся только с browserId Profile 1.
- Контекст — попытка `fleet_update` с `autoConnect:true` отдельно завершилась ошибкой `NATIVE_WORKER_FAILED` на фазе `creating-native-template`, потому что общий Chrome singleton уже жив. Нативная запись Profile 2 не повреждена и не отключена. Требуется отдельная UI/Chrome проверка service worker Profile 2, не перезапуск активного пользовательского Profile 1.

## 2026-11-18 — M1 Profile 2 stale packaged bootstrap

- Симптом — зарегистрированный Profile 2 использовал старый `bootstrapRevision` и отдельный старый каталог расширения, тогда как текущий daemon уже был раскатан с новой ревизией.
- Расположение — `/Users/user/.local/share/bezbrowser/profiles/chrome-profile-2/extension/bootstrap.json` на Mac M1.
- Воспроизведение — read-only сравнение Profile 2, Profile 1 и `current/extension/bootstrap.json` показывает старую ревизию Profile 2 при совпадающем device key. До новой версии worker отдельной операции для atomic bootstrap sync не было.
- Контекст — в текущем исходнике добавлен durable `bootstrap` action, а fleet reconnect вызывает его перед `connect`. После восстановления маршрута отдельный bootstrap receipt для Profile 2 завершился с ревизией `cd891d6a5c368c9326b3d36154e731bbb9b2b48428761973a0880acfc091e0c8`. Последующий `connect` честно вернул `verification.live=pending`, потому что браузерный профиль всё ещё не сообщил WSS-подключение.

## 2026-11-18 — M1 shared Chrome process does not select the requested profile

- Симптом — native `connect` для `chrome-profile-2` сохраняет корректную квитанцию и открывает дополнительное окно, но `browser_status` остаётся с пустым списком. Chrome работает одним процессом для общего `userDataDir`, поэтому переданные macOS аргументы `--profile-directory=Profile 2` не доказывают, что открыто именно это окно профиля.
- Расположение — Mac M1, общий Chrome user-data-dir `/Users/user/Library/Application Support/Google/Chrome`, native worker `scripts/extension-worker.mjs`, функция `connectProfile`.
- Воспроизведение — после успешного `connect` с requestId `m1-connect-profile2-live-8b22643-retry2` в течение 12 секунд live verification вернула `BROWSER_NOT_CONNECTED`; read-only `browser_profiles probe` продолжил видеть общий PID 38657 для Profile 1 и Profile 2.
- Контекст — Profile 1 bootstrap атомарно синхронизирован до ревизии `cd891d6a5c368c9326b3d36154e731bbb9b2b48428761973a0880acfc091e0c`. Для подтверждения конкретного профиля требуется штатный UI profile selection или другой реальный Chrome-механизм выбора профиля, без перезапуска активного пользовательского окна.
- Исправление и проверка — native `connect` теперь выбирает профиль через меню Chrome `Профили` в интерактивном macOS GUI worker. Request `m1-connect-profile2-menu-e79c1280` завершился с `verification.live=verified`, browserId `7a1ae1ef-e61d-4b10-bdff-f55f1cfffcaf`, extensionVersion `0.2.0`; durable journal содержит `profileSelection.method=macOS-profile-menu`, directory `Profile 2`, profileName `рабочий2`.

## 2026-11-18 — fleet control-plane stale while local browser remains live

- Симптом — локальный bezbrowser daemon на server-88 отвечает `browser_status` с подключённым browserId `9906e04b-8cf4-4378-b5d8-4bed398fb098` и `extensionVersion=0.2.0`, но GPTAdmin child route периодически возвращает `502 node peer delivery failed` или помечает node offline.
- Расположение — GPTAdmin membership/control plane и heartbeat ноды, не локальный `/var/lib/bezbrowser/roomhacker/current`.
- Воспроизведение — `gptadmin discover detail=full` показывает server-88 offline, а `journalctl -u gptadmin-node@roomhacker-server-88.service` фиксирует `membership heartbeat failed ... status 409 ... join and membership writes require the membership writer`. Прямой read-only MCP через `127.0.0.1:17865` остаётся live.
- Контекст — это ограничивает проверку через центральный маршрут и не доказывает отсутствие браузера. Аналогично Mac M1 сейчас недоступен для финального live-readback, потому что reverse SSH `127.0.0.1:2222` и GPTAdmin node stale. Последняя подтверждённая M1 live-проверка после exact macOS profile-menu selection остаётся в записи выше.
- Дополнительная проверка — после авторизованного heartbeat server-88 в текущий membership writer `quorum44-node` revision `1006` child route снова стал доступен. Два последовательных вызова `browser_status` через GPTAdmin вернули browserId `9906e04b-8cf4-4378-b5d8-4bed398fb098`, `extensionVersion=0.2.0`, `status=connected`, leases отсутствуют. Автоматический heartbeat самой ноды всё ещё пишет `409` на старый публичный seed `mcp.bezrabotnyi.com`, поэтому устойчивое исправление membership-маршрута остаётся отдельным инфраструктурным дефектом.

## 2026-11-18 — M1 reconnect and final bootstrap correction

- Симптом — после восстановления Mac M1 GPTAdmin и bezbrowser снова стали `online`, но read-only проверка обнаружила старую ревизию `e79c1280…` в Profile 2, хотя установленное расширение уже имело версию `0.2.0`.
- Исправление и проверка — через прямой локальный MCP на M1 выполнен atomic `bootstrap` для подключённых `chrome-default` и `chrome-profile-2` с ревизией `d0eccf7d…`. Оба native receipt завершились `verification.live=verified`. Повторный `browser_status` показал browserId `12141e5a-36ab-4919-a8bf-7c1620f4f7c6` и `7a1ae1ef-e61d-4b10-bdff-f55f1cfffcaf`, оба `extensionVersion=0.2.0`, leases отсутствуют. Profile 2 probe подтвердил точный каталог `Profile 2`, persistent extension ID `gobhoocjlpfamhhjpnckaclmedbidoha`, путь `/Users/user/.local/share/bezbrowser/profiles/chrome-profile-2/extension` и browser PID `38657`.
