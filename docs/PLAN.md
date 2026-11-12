# bezbrowser: самостоятельный браузерный MCP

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

Зависимость live WSS: общий FRP ingress должен передавать HTTP/1.1 Upgrade/Connection. Исправление принадлежит Server Administration; в этой задаче изменяются только нужные proxy headers, с отдельным source commit и проверкой реального WSS.

Оставшийся приёмочный переход: загрузить расширение в личный Chrome Mac Intel, проверить его browser identity и живой вызов. До появления этого подключения готовность daemon не считается завершённой заменой личного браузерного транспорта. Существующий noVNC доступен через SSO, но активная сессия установки ещё не авторизована.
