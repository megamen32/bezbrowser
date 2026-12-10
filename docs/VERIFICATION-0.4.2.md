# Проверка BezBrowser 0.4.2

Дата: 10 декабря 2026 года.

| Проверка | Результат |
| --- | --- |
| Полный локальный `npm test` с headless Chromium | 403 tests, 396 passed, 0 failed, 7 skipped; 13.3 секунды |
| Pipe transport и существующий native template contract | 12 passed; 1 real-browser test пропущен в локальном focused запуске по env |
| macOS extension UI / GUI owner regression | 15 passed, 0 failed |
| Отдельная реальная factory acceptance | Google Chrome 148.0.7778.215 на Linux: успешна |
| Версии package / lockfile / manifest / MCP server info | 0.4.2 |
| Extension public key и ID | Сохранены |

## Что проверяет новый набор

Восемь behavioral tests охватывают корреляцию ответов в обратном порядке, фрагментацию UTF-8, объединённые кадры, события между ответами, ошибку отдельного CDP метода, тайм-аут и поздний ответ, EOF, некорректный JSON, превышение лимита кадра, ошибку записи и повторное закрытие. Лимит применяется к каждому кадру, а не к размеру одного чтения из pipe.

Четыре новые регрессии macOS выполняют сам JXA script с контролируемой моделью приложений: один GUI-владелец среди двух OS-кандидатов разрешён; два GUI-процесса, чужой PID и неверный bundle отклоняются; смена или неоднозначность GUI после capture блокирует attach, navigate и cleanup. Существующие проверки не позволяют закрывать старые вкладки или вкладки, куда пользователь уже перешёл сам.

На реальном Mac независимо прочитаны NSWorkspace и WindowServer: единственный Chrome GUI PID совпал с владельцем окон, дополнительный дочерний процесс GUI-приложением не зарегистрирован. Это диагностическое подтверждение выбора resolver; оно не означает, что весь native UI reload или разрешения Automation/Accessibility на машине уже прошли приёмку.

Полный набор запущен на Node 24.22.3 с headless Chromium 158. Семь пропусков соответствуют сценариям с внешней/платформенной инфраструктурой, перечисленным в [VERIFICATION-0.4.1](VERIFICATION-0.4.1.md). Один из них — реальный native template — дополнительно проверен отдельным запуском на установленном Chrome 148; это не меняет счётчики локального test runner.

В двух промежуточных CI-прогонах Chrome не успел объявить DevTools endpoint за 15 секунд; DOM assertions ещё не выполнялись. Ожидание первоначального запуска увеличено до ограниченных 30 секунд, а ошибка теперь включает выбранный executable и фактическое время. CDP/DOM deadlines, все assertions и cleanup сохранены; тест не пропускается и не повторяет запуск автоматически. Сообщения D-Bus в stderr не считаются установленной причиной задержки.

## Реальный Chrome 148

Точная изменённая factory запущена из отдельной staging-копии, со своей временной user-data directory и private output. `Extensions.loadUnpacked` и последующий native reload успешно завершились. Получены stable extension ID `gobhoocjlpfamhhjpnckaclmedbidoha`, `location=4` и `creation_flags=38`: временный CDP installation flag снят.

Выходной шаблон имеет mode `0600`. Собственный Chrome завершился с кодом 0, процесс отсутствует, временный профиль удалён. Побайтные SHA-256 пользовательских Preferences, Secure Preferences и Local State до/после совпали. Работающая установка daemon не изменялась этим тестом.

Эта проверка подтверждает создание шаблона настоящим Chrome. Результат установки в пользовательский профиль, reconnect расширения и прикладная браузерная приёмка фиксируются отдельно при развёртывании. Отсутствие такой приёмки нельзя подменять успешным health check сервера.

## Воспроизведение

```bash
node --test test/native-cdp-pipe.test.mjs test/native-profile-template.test.mjs
node --test test/extension-macos-reload.test.mjs
BEZBROWSER_PRODUCT_CHROME=/path/to/chromium BEZBROWSER_FEATURES_CDP_CHROME=/path/to/chromium npm test
BEZBROWSER_TEMPLATE_BROWSER=/path/to/chrome node --test test/native-profile-template.test.mjs
```

Полный локальный лог приложен как `TEST-RESULTS-0.4.2.txt`.
