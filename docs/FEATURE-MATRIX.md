# Карта реализации по сравнению с Codex Chrome

Сравнение относилось к Codex Chrome 1.26.1130.10935 и старому BezBrowser. Релиз 0.4.0 основан на более новом предоставленном BezBrowser 0.3.3, чтобы сохранить его курсор. Таблица сопоставляет обнаруженные практические пробелы с оригинальной реализацией BezBrowser.

| Пункт сравнения | Реализация 0.4.0 | Граница |
| --- | --- | --- |
| Role/name/text/label/placeholder/testId и композиция | `browser_locator`, SDK `getBy*`, chain/filter/and/or/nth | Самостоятельный semantic engine; не весь ARIA/Playwright |
| Snapshot → ref → действие | `browser_dom_snapshot`, document/lease-bound refs, frozen pagination | Stale ref отклоняется, поиск нового похожего узла не подменяет ref |
| Автоожидания и actionability | `browser_wait`, strict matching, visibility/enabled/editable/stability/hit tests | Повтор поиска возможен только до input; действие после dispatch не повторяется |
| Готовые действия | click/dblclick/fill/type/press/sequential/select/check/hover/drag/scroll | Native select; drag требует доступных источника и назначения |
| Iframes и shadow DOM | Nested paths, OOPIF flat sessions, преобразование координат | Open shadows; axis-aligned iframe transforms |
| Upload/download/media | `browser_files_arm/status/upload/download`, SDK filechooser/downloadMedia | Paths на browser host; inline bytes ограничены; `blob:` media не обещаны |
| Виртуальный clipboard | Session-scoped MIME items, page copy/paste | Системный clipboard не изменяется |
| Dialogs, logs, events | События с cursor/loss markers, console/network, get/handle | Dialog control работает параллельно заблокированному действию; bounded journal |
| Screenshot clip/CSS scale | `browser_screenshot({clip,scale})` | Форматы PNG/JPEG/WebP, ограничения Chrome capture |
| Постоянная JS-среда агента | `browser-sdk.mjs`, `bezbrowser-console`, top-level await | Доверенный локальный Node.js; не remote eval на сервере и не JS sandbox |
| Боковой чат и контекст | Sidepanel, Ask BezBrowser, выделение/страница/`@`tabs, история | Для browser actions нужен MCP agent; прямой provider — ответы по контексту |
| Media permissions в чате | Camera preview/snapshot, browser SpeechRecognition | Реальные browser permissions; доступность диктовки зависит от Chrome |
| Docs/Sheets/Slides/PDF/YouTube | `browser_content`, `browser_export`, native page sessions | Экспорт/чтение; PDF до 32 MiB; captions при наличии; не редактор документов |
| Deliverable/handoff/finalize/takeover | `browser_tab_mark`, `browser_session_finalize`, `browser_takeover/resume`, UI pause | Закрываются созданные сессией временные tabs; пользовательские остаются |
| History/bookmarks/windows/groups/recent/top sites/notifications | Семь профильных API + `browser_audit` | Профильные изменения проверяют конфликты leases; audit ограничен, без auto-undo |
| Origin/operation/network policies | `browser_policy`, lease-scoped declarative network rules | Default allow; ограничительный режим блокирует unscoped raw JS/CDP |
| Специализированная авторизация | `browser_auth` + локальный auth popup | Один origin/document/lease, одно применение; не копия OpenAI Auth/SSO/passkeys |
| WebMCP consumer | Discover/invoke native/legacy/CDP, generation checks | Требует доступного API и регистрации tools сайтом |

## Сохранено из BezBrowser

Authenticated outbound WS/WSS, HTTP/stdio MCP, несколько profiles/agents, tab leases и durable fencing, receipts и Tasks, явный `force` takeover, группировка tabs, native extension installation/update, background screenshots, raw CDP в разрешающей политике и виртуальный курсор 0.3.3.

## Что не было подтверждённым требованием паритета

В исходном сравнении экспериментальный AX/WASM путь и отдельные недоказанно активные методы bundle не считались доказанным преимуществом Codex. Они не копировались. Закрытые ChatGPT backend, OpenAI Library, Sign in with ChatGPT и облачный browserAuth нельзя воспроизвести заменой Chrome extension; вместо них есть собственный UI/provider/MCP queue, экспорт байтов и локальный credential handoff.

«Реализовано» в этой таблице означает наличие подключённого к серверу и расширению кода, схем и проверок. Это не заявление о полном эксплуатационном acceptance каждого сайта и каждого Chrome profile. Какие проверки действительно выполнены, указано в [VERIFICATION-0.4.0.md](VERIFICATION-0.4.0.md).
