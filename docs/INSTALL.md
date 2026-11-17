# Установка bezbrowser

`bezbrowser-server-mcp` работает отдельным процессом. Он владеет `/mcp`, `/bridge`, авторизацией, арендами вкладок и устойчивым состоянием Tasks. GPTAdmin запускает обычный stdio child либо проксирует HTTP MCP. Расширение подключается непосредственно к своему bezbrowser server.

## Требования

- Node.js 22.13 или новее, включая встроенный `node:sqlite`.
- npm и доступ к registry при подготовке release. Используется `npm ci --omit=dev --ignore-scripts` из зафиксированного lockfile.
- Chrome с поддержкой MV3 и `chrome.debugger`.
- Установку user service выполняет тот же пользователь ОС, в чьём профиле работает Chrome.

Новый сервер по умолчанию слушает `127.0.0.1:17865`. Существующие браузерные сервисы и профили installer не меняет.

## 1. Подготовить архив

Из завершённого checkout:

```bash
node scripts/package.mjs
```

Скрипт создаёт `dist/bezbrowser-<version>-<source-digest>.tar.gz` и печатает SHA256 архива. В архив входят исходники, public key расширения и `package-lock.json`. `node_modules`, `extension/bootstrap.json`, данные и приватная конфигурация исключены. Перед переносом сверяйте напечатанный SHA256.

После распаковки запускайте установщик из каталога `bezbrowser`. Используйте отдельный prefix вне исходного checkout.

## 2. При необходимости подготовить отдельный Node.js

Если системный Node старее 22.13, можно установить private runtime без замены системного Node:

```bash
/usr/local/bin/node scripts/bootstrap-node.mjs \
  --prefix /Users/nikitarozanov/.local/share/bezbrowser
```

Bootstrap работает и на существующем Node 22.8. Он загружает зафиксированный Node **24.22.3 LTS** с `nodejs.org`, сверяет встроенный SHA256 и распаковывает его в `PREFIX/runtimes`. Поддержаны macOS/Linux, x64/arm64. Источник checksum: [официальный SHASUMS256.txt](https://nodejs.org/dist/v24.22.3/SHASUMS256.txt).

На Intel Mac результатом будет:

```text
/Users/nikitarozanov/.local/share/bezbrowser/runtimes/node-v24.22.3-darwin-x64/bin/node
```

Следующие команды нужно выполнять именно этим абсолютным `bin/node`. Его путь сохраняется в service definition. Обновление private runtime является отдельной подготовкой release, а не изменением `/usr/local/bin/node`.

## 3. Подготовить сервер и расширение

Пример для Mac Intel:

```bash
/Users/nikitarozanov/.local/share/bezbrowser/runtimes/node-v24.22.3-darwin-x64/bin/node \
  scripts/install.mjs \
  --prefix /Users/nikitarozanov/.local/share/bezbrowser \
  --browser-label mac-intel
```

По умолчанию это **подготовка candidate**. Скрипт устанавливает production dependencies, создаёт приватную конфигурацию и bootstrap расширения. Он не переключает `current`, не запускает сервис и не управляет Chrome.

Результат печатается как JSON: `release`, `configPath`, `extensionPath`, `extensionId`, `nodePath`, `sourceSha256`, `activateCommand` и готовая конфигурация stdio child. Секреты в вывод не попадают.

Каталог установки:

```text
PREFIX/config/server.json             конфигурация сервера, mode 0600
PREFIX/state/                        постоянное состояние, mode 0700
PREFIX/releases/<release-id>/         подготовленный сервер и зависимости
PREFIX/releases/<release-id>/extension/bootstrap.json
PREFIX/runtimes/                     необязательный private Node
PREFIX/logs/                         журналы user service
PREFIX/current                       указатель, создаётся при activation
```

`server.json` содержит случайные `deviceKey` и `bearerToken`, bind host/port и абсолютный `stateDir`. При повторной установке существующие ключи сохраняются. Generated `extension/bootstrap.json` содержит `serverUrl`, `deviceKey`, `browserLabel` и `bootstrapRevision`, равный digest исходного release. Он остаётся только в защищённом локальном release и не должен попадать в Git или общий архив.

Расширение версии 0.2.0 перечитывает этот bootstrap при запуске service worker и на каждом reconnect alarm. Оно повторно применяет endpoint, ключ и label из упакованного файла, сохраняя прежний `browserId`. Поэтому после подготовки нового release достаточно повторить штатную native update для выбранного профиля или вызвать fleet update для всех настроенных профилей. Ручные настройки из options page действуют до следующего refresh bootstrap.

`browserId` создаёт само расширение в `chrome.storage.local`. Reload расширения сохраняет его; удаление расширения или очистка его storage создаёт новый identity. Сам public key в manifest постоянный и обеспечивает стабильный extension ID.

### Отдельный адрес WSS

Для подключения расширения к собственному серверу через HTTPS ingress:

```bash
node scripts/install.mjs \
  --prefix /path/to/bezbrowser \
  --server-url wss://browser-node.example.com/bridge \
  --browser-label workstation
```

HTTPS ingress должен передавать WebSocket upgrade для `/bridge` в этот bezbrowser server. Центральный GPTAdmin Hub не нужен для данного соединения. `ws://` принимается только для loopback. `--host` и `--port` задают bind нового server config; при существующей конфигурации installer сохраняет её и сообщает о несовпадении явных аргументов.

При первом создании config installer сохраняет адрес ingress как `publicUrl`. Чтобы сменить ingress существующей установки, сначала обновите `publicUrl` в защищённом `server.json` в рамках выпуска и перезапустите сервер, затем подготовьте bootstrap с соответствующим `--server-url`. Одно изменение bootstrap не меняет allowlist входящего Host на сервере. Installer сообщает о несовпадении и не переписывает live config.

Параметры `--config-dir` и `--state-dir` позволяют расположить защищённые данные отдельно от releases.

## 4. Активировать проверенный candidate

При первом запуске передайте путь `release` из результата установки:

```bash
node /path/to/release/scripts/service.mjs activate \
  --prefix /path/to/bezbrowser \
  --release /path/to/bezbrowser/releases/RELEASE_ID \
  --expected-current none
```

`node` здесь также должен быть выбранным runtime версии 22.13 или новее. Можно объединить подготовку и activation, добавив к `install.mjs` параметры `--activate --expected-current none`.

Для обновления `--expected-current` обязан содержать абсолютный путь текущего release. Проверка защищает от переключения поверх более нового результата. Installer использует отдельную activation lock и атомарную замену symlink. При работе на общем runtime выполняйте этот шаг в рамках принятого project release lease; локальная lock не заменяет общую координацию выпуска.

На macOS создаётся user LaunchAgent в `~/Library/LaunchAgents`. На Linux создаётся user systemd unit. Имя включает hash prefix, поэтому разные установки имеют разные service labels. Service читает config по пути; токены в argv или environment не помещаются.

Activation выполняет bounded `GET /health`. Это подтверждает запуск daemon, но не подключение расширения. Если запуск или health check не удался, скрипт пытается восстановить предыдущий `current` и service definition. Файл config и постоянное состояние при откате сохраняются.

`--service none` переключает только `current`. Для ручного запуска:

```bash
node /path/to/bezbrowser/current/src/cli.mjs serve \
  --config /path/to/bezbrowser/config/server.json
```

Если процесс установки был прерван, проверьте владельца `PREFIX/.activation-lock/owner.json` и фактический `current`, прежде чем повторять activation. Скрипт не присваивает чужую lock автоматически.

## 5. Установить расширение в нужный профиль

Постоянная установка выполняется одной командой:

```bash
node scripts/install-extension.mjs \
  --browser chrome \
  --profile "Default" \
  --extension /absolute/final/extension \
  --restart
```

Вместо `chrome` поддерживаются `brave`, `edge` и `chromium` на macOS и Linux. Для нестандартного расположения передайте `--browser-executable` и `--user-data-dir`. Команда работает с любым корректным unpacked extension, включая расширение без ключа в manifest.

```bash
node scripts/install-extension.mjs --browser chrome --list-profiles
node scripts/install-extension.mjs --browser chrome --profile "Profile 8" \
  --extension /absolute/my-extension --restart
```

Установщик запускает тот же браузер в отдельном временном профиле. Штатные API браузера создают постоянную запись и необходимые данные проверки целостности. После завершения временного процесса установщик добавляет записи выбранного расширения в целевой закрытый профиль. На Mac подписи остаются привязаны к исходным путям настроек. Ключи не пересчитываются.

`--restart` разрешает штатное завершение выбранного браузера и восстановление активных профилей с сессией. Рабочие процессы проверяются по владельцу и user-data-dir. Для браузера под управлением supervisor используйте его обычный stop/start. Параметр `--launch-arg=ARG` сохраняет необходимые пользовательские параметры запуска. Без `--restart` целевой браузер должен быть закрыт.

Для нескольких активных профилей первый запуск восстанавливает общую сессию браузера. Профили, уже входящие в неё, повторно не запускаются. Установщик добавляет собственную локальную страницу, которая закрывается сама; это позволяет начать восстановление без окна выбора профиля. Для одного активного профиля используется прямой запуск этого профиля.

На Linux при доступном пользовательском systemd manager новый браузер запускается в отдельной временной службе с `Restart=no`. Сохраняется необходимая графическая среда, поэтому helpers продолжают работать после завершения вызывающей MCP-задачи. Имя службы записывается в receipt до запуска; неопределённый результат submission не приводит к повторному запуску. Если user manager недоступен, используется прежний direct backend с записанной причиной. macOS использует LaunchServices.

Файл шаблона и квитанции имеют права `0600`; перед изменением preferences сохраняются исходные файлы. Изменяются запись выбранного расширения, соответствующие данные проверки целостности и Developer Mode. Остальные расширения, account data, cookies и агрегированные подписи остаются прежними.

Личный профиль не получает временный CDP listener для установки. Исходящий WS/WSS и рабочие команды затем обслуживает само расширение через `chrome.debugger`. Для bezbrowser после запуска проверьте ожидаемый browserId и выполните живую приёмку:

```bash
node scripts/accept-profile.mjs --config /absolute/private/server.json \
  --browser-id EXPLICIT_BROWSER_UUID --url https://node.example/mcp
```

### Почему одного CDP load недостаточно

`Extensions.loadUnpacked` создаёт временную запись с флагом `INSTALLED_VIA_CDP`. Chrome удаляет такую запись при следующем запуске. Обычный `chrome.developerPrivate.reload` пересоздаёт её через native unpacked installer без этого флага. Factory использует именно этот путь и читает preferences после подтверждённого завершения процесса.

На Linux регистрация обычно находится в JSON `Preferences`, на Mac в `Secure Preferences`. Это отдельные записи от extension storage. Пользовательский browserId хранится в `chrome.storage.local` и сохраняется при установке того же ID поверх существующего расширения.

Низкоуровневый двухэтапный интерфейс, ограничения областей Developer Mode и проверенные сценарии описаны в [native-profile-install.md](native-profile-install.md) и [factory-native-install.md](factory-native-install.md).

### Обновление расширения

Chrome сохраняет физический путь к каталогу расширения. Переключение `PREFIX/current` у daemon не переносит установленное расширение на новый release.

Для нового каталога повторите установку с тем же public key и новым `--extension`. Затем проверьте ID, browserId, физический путь и живой browser call. Предыдущий каталог сохраняйте до подтверждения перехода. Для отката той же командой выберите предыдущий каталог.

## 6. Подключить обычный GPTAdmin child

В результате installer уже есть объект `child` с `transport: "stdio"`, абсолютным `command` и аргументами:

```json
{
  "transport": "stdio",
  "command": "/path/to/pinned/node",
  "args": [
    "/path/to/bezbrowser/current/src/cli.mjs",
    "stdio",
    "--config",
    "/path/to/bezbrowser/config/server.json"
  ]
}
```

Stdio adapter подключается к уже работающему daemon и использует его SQLite store. По умолчанию каждый процесс adapter создаёт собственный client ID. Если одному логическому клиенту нужен доступ к своему namespace Tasks после перезапуска, ему можно явно задать `--client-id stable-agent-id`; разные независимые клиенты должны использовать разные значения. При переходе от прежнего fixed ID доступ к его Tasks сохраняется через явное использование того же ID. Client ID задаёт пространство координации; авторизация доступа к daemon выполняется отдельно. GPTAdmin хранит обычную child definition, browser-specific логика остаётся в bezbrowser.

Переключайте существующий Browser child после живой проверки нового подключения. Сохраните исходную child definition для обратимого переключения.

## Приёмка и откат

До переключения основного child проверьте: `/health`, появление правильного browser identity, два клиента с разными вкладками, отказ команды с устаревшей арендой, reconnect без повторного исполнения команды и реальный browser call в установленном профиле. Отдельно проверьте поведение после перезапуска Chrome.

Для отката daemon используйте `service.mjs activate` с предыдущим release и `--expected-current`, равным текущему release. Для отката расширения повторите install-extension с предыдущим каталогом и проверьте browser identity и живой вызов. Один Reload не меняет сохранённый Chrome путь. Откат кода предполагает совместимость формата постоянного состояния. Данные и config автоматически не удаляются. Если child definition уже менялась, восстановите её сохранённое значение.
