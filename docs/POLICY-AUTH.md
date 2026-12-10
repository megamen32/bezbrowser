# Политики, сессии и пользовательский вход

## Политика по умолчанию

BezBrowser сохраняет разрешающее поведение 0.3.3: без настройки policy доступны прежние команды, включая page JavaScript и raw CDP. Все действия со страницей по-прежнему требуют текущего lease конкретной вкладки.

`browser_policy` читает/меняет настройку **данного профиля расширения**. Настройка хранится в `chrome.storage.local` и сохраняется после перезапуска worker. Это конфигурация доверенного оператора/агента: клиент, которому разрешён вызов `browser_policy`, может её изменить. Она не создаёт независимую границу авторизации поверх уже выданного MCP bearer credential.

```json
{"action":"get"}
```

Пример: запрет одного origin и отключение upload:

```json
{
  "action":"set",
  "policy":{
    "defaultDecision":"allow",
    "rules":[{"origin":"https://restricted.example","decision":"deny"}],
    "operations":{"files.upload":"deny"}
  }
}
```

Origins задаются точно, с протоколом и необязательным нестандартным портом. `https://*.example.com` включает сам `example.com` и его поддомены. `*` охватывает все origins. Путь, query, credentials и fragment в origin-правиле запрещены. HTTP и HTTPS, а также разные нестандартные порты различаются. Все применимые deny имеют приоритет над allow; более узкий allow не перекрывает широкий deny.

Для allowlist используйте `defaultDecision:"deny"` и явные allow origins. Учтите origins CDN/API/iframe, которые нужны сайту. Исходная `about:blank` не имеет проверяемого HTTP(S) origin: при строгой политике создавайте вкладку сразу на разрешённый URL.

## Имена операций

Policy использует имена операций extension transport. Они отличаются от публичных названий MCP tools:

| Группа | Примеры |
| --- | --- |
| DOM | `dom.snapshot`, `dom.action`, `dom.wait`, `dom.frames` |
| Старые команды | `navigate`, `click`, `type`, `key`, `screenshot`, `snapshot`, `evaluate`, `cdp` |
| Навигация истории | `navigation.go` |
| Файлы | `files.arm`, `files.status`, `files.upload`, `files.download` |
| Чтение контента | `content.read`, `content.export`, `webmcp.discover`, `webmcp.invoke` |
| Буфер и события | `clipboard.read/write/paste`, `events.read`, `logs.read`, `dialogs.get/handle` |
| Профиль | `browser.history`, `browser.bookmarks`, `browser.windows`, `browser.groups`, `browser.sessions`, `browser.notifications`, `browser.audit` |
| Управление | `session.mark`, `session.takeover`, `session.resume`, `auth.manage`, `chat.*` |
| Специальные настройки | `network` для DNR, `rawCdp` для внешнего CDP |

Можно задать namespace (`files` или `files.*`) либо точную операцию. Правило origin может содержать `operations`, чтобы ограничить его применение конкретными командами. Названия отдельных browser actions вроде `bookmarks.remove` не становятся самостоятельными policy operations: они входят в `browser.bookmarks`.

Произвольные внешние `evaluate` и `cdp` отклоняются с `POLICY_UNSCOPED_AUTOMATION`, если включён `defaultDecision:"deny"` или присутствует хотя бы один origin deny. Надёжно определить адресат произвольного JavaScript/CDP нельзя. Внутренние CDP-вызовы semantic tools продолжают работать, проходя проверки вкладки и frame. При чистом запрете named operations без origin-ограничений остаётся простой контракт «эта команда отключена»; разрешённый arbitrary JavaScript сам по себе обладает широкими возможностями страницы.

## Как применяются правила

Executor проверяет текущую вкладку, явно переданные destinations и пользовательскую паузу. DOM layer дополнительно проверяет выбранный frame перед чтением/действием, в том числе при повторном использовании cached context. Back/forward проверяет адрес выбранной history entry. Неизвестный origin frame в ограничительном режиме отклоняется.

Network policy компилируется в `declarativeNetRequest` session rules **только для tabs с действующими leases**. Они покрывают main frame, subframes и остальные заданные resource types. Изменения сериализованы; startup удаляет устаревшие rules предыдущего worker. Release, expiry, close, replacement и disconnect снимают принадлежность вкладки. Chrome применяет сетевые правила к будущим запросам: они не удаляют уже загруженный DOM и не отменяют уже состоявшиеся внешние действия.

Ответ `browser_policy` показывает `networkEnforcement` и `networkScope`. Ошибка применения поддерживаемого DNR останавливает последующие команды до исправления policy; `policy set` остаётся доступен для восстановления. DNR не заменяет проверки сайта, backend permissions и безопасность модели/agent harness. Подробный контракт Chrome: [declarativeNetRequest](https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest/).

Прямой `browser_files_download(action:"start")` выполняется Chrome от имени расширения, поэтому его redirects не привязаны к leased-tab DNR. При ограничениях origins такой старт отклоняется с `POLICY_UNSCOPED_DOWNLOAD`; используйте download, начатый самой арендованной страницей. В исходной разрешающей политике прямые downloads доступны.

## Pause, takeover и финализация

Кнопка **Приостановить** в панели сохраняет локальную паузу, отменяет ожидающие chat requests и прерывает текущую автоматизацию. Эта пауза проверяется executor при исполнении, включая очередной native dispatch. Секреты не применяются при паузе. Агент не снимает пользовательскую паузу через `browser_resume`: сначала пользователь нажимает **Продолжить управление**.

`browser_takeover` ставит handoff pause, выводит вкладку пользователю и освобождает lease. `browser_tab_mark` только помечает вкладку; `deliverable` сохраняет результат, `handoff` сохраняет страницу для продолжения. `browser_session_finalize({sessionId})` действует лишь на записи этой сессии и этого principal: созданные ею временные tabs закрываются, пользовательские/deliverable освобождаются, handoff сохраняются без активного lease. Даже пометка исходной пользовательской вкладки как temporary не меняет её происхождение и не разрешает финализатору закрыть её.

Принятый сайтом click/submit не отменяется задним числом. Отмена после dispatch может вернуть `OUTCOME_UNKNOWN`; продолжение требует осмотра текущего состояния, а не повторения действия.

## Credential handoff

```json
{
  "tabId":123,
  "action":"request",
  "label":"Вход в рабочий сервис",
  "usernameSelector":"input[type=email]",
  "passwordSelector":"input[type=password]"
}
```

`browser_auth` открывает собственный popup расширения. В нём виден точный origin; пользователь вводит login/password локально. Агент получает `credentialId`, nonsecret status и input URL. После ввода статус становится `ready`:

```json
{"tabId":123,"action":"status","credentialId":"ID_ИЗ_REQUEST"}
```

Однократное применение:

```json
{"tabId":123,"action":"apply","credentialId":"ID_ИЗ_REQUEST","submit":false}
```

`submit:true` вызывает `requestSubmit` найденной формы. При необходимости пользователь отзывает ввод кнопкой popup или агент вызывает `action:"cancel"`.

Запрос ограничен пятью минутами, текущими tab/connection/epoch/lease/fence и origin/frame/loader/document identity. При переходе, смене владельца или истечении секрет стирается. Заполнение привязано к системно уникальному execution context исходного документа; смена фокуса не направляет пароль в другой документ. Применение после ошибки не повторяется: для следующей попытки нужен новый ввод.

Поддерживаются обычные видимые login/password поля **главного документа**, HTTPS или loopback HTTP. Iframe/shadow-root формы, OTP, SSO и passkeys могут потребовать обычного пользовательского takeover. Сайт видит заполненное значение своего поля, как при обычном вводе; это не защита от кода самого сайта. Гарантия нового auth flow — секрет не проходит через ответ агента, command args сервера или постоянное хранилище расширения. Разрешённый raw CDP в открытой политике остаётся привилегированным.

Существующий `browser_login` с Chrome autofill/внешним secret broker сохранён; новый `browser_auth` даёт самостоятельный локальный flow без зависимости от этого broker.
