# Первый runtime: Mac Intel

Дата подготовки: 12 ноября 2026.

## Адреса и владение

| Назначение | Адрес или путь |
| --- | --- |
| GitHub source | `https://github.com/megamen32/bezbrowser` |
| Canonical checkout | `server-100:/home/roomhacker/bezbrowser` |
| Runtime owner | `shell:mac-intel-node`, пользователь `nikitarozanov` |
| Runtime prefix | `/Users/nikitarozanov/.local/share/bezbrowser` |
| Собственный MCP | `https://bezbrowser-node-intel.t.gptadmin.bezrabotnyi.com/mcp` |
| Исходящий WSS расширения | `wss://bezbrowser-node-intel.t.gptadmin.bezrabotnyi.com/bridge` |
| Local listener | `127.0.0.1:17865` |
| GPTAdmin child ref | `bezbrowser` |
| Generic child endpoint | `https://node-intel.t.gptadmin.bezrabotnyi.com/server/bezbrowser/mcp` |
| Extension ID | `gobhoocjlpfamhhjpnckaclmedbidoha` |
| Папка для первоначальной загрузки | `/Users/nikitarozanov/.local/share/bezbrowser/current/extension` |

Собственный endpoint требует bearer credential из защищённой конфигурации. Generic child использует обычную авторизацию GPTAdmin. Ключи не входят в исходники, этот документ или архив release.

## Процессы

`com.bezrabotnyi.bezbrowser.914e3ceb2042` запускает `bezbrowser-server-mcp` как user LaunchAgent. Точный активный source digest, release path, Node path и параметры находятся в `PREFIX/current/install.json`.

Private runtime:

```text
/Users/nikitarozanov/.local/share/bezbrowser/runtimes/node-v24.22.3-darwin-x64/bin/node
```

`com.bezrabotnyi.bezbrowser.tunnel.mac-intel` запускает отдельный bezhook, который публикует весь local listener через существующий FRP ingress. Он использует защищённый `PREFIX/config/bezhook.toml`.

Bezhook собран из immutable source commit `38719b811429f6c4965c07e32db88a387fca7f84`, версия `0.2.0+g38719b811429`, SHA256 binary `84efff4a3d9b62b8f91509537ad359affba99494cc7d240a26e376f71163df61`. Статическая сборка `darwin/amd64` проверена штатным Go test; существующий старый dist не использован.

GPTAdmin хранит обычную stdio definition. Shim обращается к работающему daemon, а не создаёт вторую SQLite store. Стабильный namespace: `gptadmin-node-914e3ceb2042`.

## Проверяемая готовность

HTTP `/health` показывает состояние процесса. `tools/list` возвращает 21 инструмент. `browser_status` показывает реальные подключённые Chrome profiles. Пустой `browsers` означает, что расширение ещё не подключилось, даже когда daemon и child готовы.

Для первого подключения в личном Chrome открывается `chrome://extensions`, затем загружается указанная папка через Load unpacked. Локальный bootstrap уже содержит правильный WSS адрес и ключ, копировать секреты вручную не нужно.

Existing remote desktop: `https://macintel.bezrabotnyi.com/vnc.html`. Он использует штатный SSO и Apple Screen Sharing. Это возможный путь первоначальной установки, отдельный от рабочего browser transport.

## Общий ingress

Bezhook WSS требует сохранения WebSocket Upgrade на TLS reverse proxy. Исправление общего FRP ingress опубликовано в Server Administration commit `43b7b329df9a8db3c46fbf69bbb1621404e3bbcf`. Browser-specific routing в GPTAdmin Node не добавляется. `/server/bezbrowser/bridge` не используется: generic child endpoint предназначен для MCP.
