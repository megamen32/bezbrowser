# Первый runtime: Mac Intel

Дата подготовки: 12 ноября 2026.

## Адреса и владение

| Назначение | Адрес или путь |
| --- | --- |
| GitHub source | `https://github.com/megamen32/bezbrowser` |
| Canonical checkout | `server-100:/home/roomhacker/bezbrowser` |
| Активная runtime source revision | `16862bf1b01974019ad8ef6f6f4e49500d850acb` |
| Runtime owner | `shell:mac-intel-node`, пользователь `nikitarozanov` |
| Runtime prefix | `/Users/nikitarozanov/.local/share/bezbrowser` |
| Собственный MCP | `https://bezbrowser-node-intel.t.gptadmin.bezrabotnyi.com/mcp` |
| Исходящий WSS расширения | `wss://bezbrowser-node-intel.t.gptadmin.bezrabotnyi.com/bridge` |
| Local listener | `127.0.0.1:17865` |
| GPTAdmin child ref | `bezbrowser` |
| Generic child endpoint | `https://node-intel.t.gptadmin.bezrabotnyi.com/server/bezbrowser/mcp` |
| Extension ID | `gobhoocjlpfamhhjpnckaclmedbidoha` |
| Chrome profile | `Default` / «Никита» |
| Browser ID | `7f335643-a76b-4a60-b397-01ee7d86852f` |
| Путь, выбранный при первоначальной загрузке | `/Users/nikitarozanov/.local/share/bezbrowser/current/extension` |
| Фактический путь, сохранённый Chrome | `/Users/nikitarozanov/.local/share/bezbrowser/releases/0.1.0-97e4c5b01355-cbba1a44/extension` |

Собственный endpoint требует bearer credential из защищённой конфигурации. Generic child использует обычную авторизацию GPTAdmin. Ключи не входят в исходники, этот документ или архив release.

## Процессы

`com.bezrabotnyi.bezbrowser.914e3ceb2042` запускает `bezbrowser-server-mcp` как user LaunchAgent. Точный активный source digest, release path, Node path и параметры находятся в `PREFIX/current/install.json`.

Private runtime:

```text
/Users/nikitarozanov/.local/share/bezbrowser/runtimes/node-v24.22.3-darwin-x64/bin/node
```

`com.bezrabotnyi.bezbrowser.tunnel.mac-intel` запускает отдельный bezhook, который публикует весь local listener через существующий FRP ingress. Он использует защищённый `PREFIX/config/bezhook.toml`.

Bezhook собран из immutable source commit `38719b811429f6c4965c07e32db88a387fca7f84`, версия `0.2.0+g38719b811429`, SHA256 binary `84efff4a3d9b62b8f91509537ad359affba99494cc7d240a26e376f71163df61`. Статическая сборка `darwin/amd64` проверена штатным Go test; существующий старый dist не использован.

GPTAdmin хранит обычную stdio definition. Shim обращается к работающему daemon и его SQLite store. По умолчанию каждый процесс получает собственный client ID. Для продолжения Tasks одного логического клиента после перезапуска можно явно задать его стабильный `--client-id`; общий ID для независимых клиентов не генерируется.

## Приёмка личного Chrome

HTTP `/health` показывает состояние процесса. `tools/list` возвращает 21 инструмент. `browser_status` показывает реальные подключённые Chrome profiles. Пустой `browsers` означает, что расширение ещё не подключилось, даже когда daemon и child готовы.

12 ноября 2026 расширение загружено в личный профиль штатным Load unpacked через Nova и нативный диалог выбора папки. Использован локальный bootstrap с подготовленными WSS адресом и ключом. Nova управляет первоначальной установкой; рабочие browser calls идут через собственные MCP и WSS bezbrowser.

Проверка собственного публичного MCP завершилась `2026-11-12T11:20:51.997Z`. Receipt хранится на Intel:

```text
/Users/nikitarozanov/.local/share/bezbrowser/state/acceptance/976484ec-5449-4f57-82f7-29bb75478411.json
```

| Проверка | Результат |
| --- | --- |
| Два независимых клиента и две собственные неактивные вкладки | Независимые ввод и click выполнены |
| Обращение другого principal к аренде | Отклонено |
| Команда с устаревшей арендой | Отклонена |
| Одна реальная MCP Task | Завершена |
| Фоновый screenshot первой вкладки | 233 мс, 2400 × 1128 |
| Фоновый screenshot второй вкладки | 189 мс, 2400 × 1128 |
| Очистка | Обе созданные тестовые вкладки закрыты |

Проверялся Chrome 157 на Mac Intel. Сокращённый user agent в receipt не является точным номером patch build.

Отмена Task в личном профиле в этом прогоне не повторялась; её проверили ранее регрессионные тесты с реальным Chrome.

В `11:26:49 UTC` обычный Reload на карточке bezbrowser через Nova успешно восстановил подключение без диалога Allow. BrowserId сохранился; новый bootId `70806e8b-d797-49f0-9190-0b653f10a1ba`, epoch `4d32ede1-3c1e-4f2b-a70c-27db77767762`. После reconnect GPTAdmin stdio child создал собственную неактивную тестовую вкладку; evaluate вернул title `bezbrowser reload check`, результат `ready` и состояние документа `complete`. Вкладка закрыта. Полный перезапуск личного Chrome отдельно не подтверждён.

Existing remote desktop: `https://macintel.bezrabotnyi.com/vnc.html`. Он использует штатный SSO и Apple Screen Sharing. Это возможный путь первоначальной установки, отдельный от рабочего browser transport.

Итоговая квитанция установки и reconnect: `PREFIX/state/acceptance/installation-complete-20261112.json`. Квитанция выпуска на server-100, `/home/roomhacker/.local/share/bezbrowser-deploy/mac-intel/deployment-receipt.json`, обновлена: личный Chrome подключён, приёмка завершена.

## Путь расширения при обновлении

Read-only проверка единственной записи `extensions.settings.gobhoocjlpfamhhjpnckaclmedbidoha` в `Default/Secure Preferences` показала физический release path из таблицы выше, `location=4`, `from_webstore=false`. Preferences не изменялись.

Chrome разрешил `current` в конкретный каталог. После следующего переключения `current` обычный Reload продолжит читать сохранённый старый каталог. До штатного выбора нового release через Load unpacked текущий каталог расширения нужно сохранять. Проверяйте фактический путь, extension ID, browserId и живой browser call после обновления. При откате требуется также выбрать каталог расширения предыдущего release.

Постоянный физический каталог расширения с отдельной подготовкой, backup и восстановлением при rollback пока не реализован. Действующий release прошёл приёмку; это ограничение процедуры следующих обновлений.

## Общий ingress

Bezhook WSS требует сохранения WebSocket Upgrade на TLS reverse proxy. Исправление общего FRP ingress опубликовано в Server Administration commit `43b7b329df9a8db3c46fbf69bbb1621404e3bbcf`. Browser-specific routing в GPTAdmin Node не добавляется. `/server/bezbrowser/bridge` не используется: generic child endpoint предназначен для MCP.
