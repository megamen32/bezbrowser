# Снимки фоновых вкладок: проверенные границы

Проверено 12 ноября 2026 года на Linux, Chrome for Testing 153.0.8010.12, в отдельных временных профилях. Использовались headless и обычный Chrome под Xvfb. Эти результаты не доказывают наличие той же ошибки в других версиях Chrome или на macOS.

## Реализованное исправление

При первом `chrome.debugger.attach` executor включает `Emulation.setFocusEmulationEnabled` для конкретного target до ввода. Chrome продолжает отрисовку страницы; её JavaScript видит эмулированные `document.hasFocus()` и `visibilityState`. Активная вкладка и окно браузера этой командой не выбираются. Перед и после асинхронных шагов проверяются epoch и lease.

Это устранило воспроизводимый timeout первого снимка после цепочки `type → click → Runtime.evaluate` в фоновой вкладке. Полный интеграционный тест прошёл: две вкладки, параллельный ввод, screenshot, Tasks, перезапуск сервера и Chrome. Отдельная headed проверка также получила PNG без изменения активной вкладки. Unit tests проверяют передачу lease во время attach и инициализации focus.

## Оставшееся ограничение

В той же Linux/CfT конфигурации последовательный снимок другой фоновой вкладки воспроизводимо продолжал ждать ответ CDP дольше 18 секунд. Это наблюдалось и для обычного снимка, и для `fullPage`. Отдельный `fullPage` в свежем процессе работал. Повторное переключение focus emulation непосредственно перед capture проблему второй вкладки не устранило.

Поэтому стабильность серии фоновых снимков нескольких вкладок пока не подтверждена. При deadline сервер возвращает `OUTCOME_UNKNOWN` и сохраняет receipt; автоматического повтора нет.

Deadline, cancel и потеря WSS соединения прерывают ожидание native CDP. Executor вызывает `chrome.debugger.detach` для конкретного выполняющегося command и держит очередь до подтверждения detach. Следующая команда заново подключает debugger и проверяет актуальные epoch и lease. Поздний ответ старого native promise не продолжает старую цепочку действий. Другие вкладки имеют отдельные очереди.

Если сама Chrome API не подтверждает detach за 5 секунд, ожидание тоже завершается: receipt остаётся с неизвестным исходом, следующие команды этой вкладки получают `DEBUGGER_RECOVERY_PENDING`. После подтверждения detach вкладка снова доступна. Новый debugger session не создаётся поверх неподтверждённого старого; запоздалый cancel другой команды или epoch не отключает нового владельца.

`Page.bringToFront` и переключение активной вкладки не используются как скрытый fallback. Изменение device metrics способно получать снимок длинной страницы, но меняет viewport и responsive layout; такой обход в executor не добавлен.

## Причина и первичные источники

Исходник Chromium содержит отдельную альтернативу `CDPScreenshotNewSurface`: она меняет surface и запрашивает копирование без ожидания завершения `ForceRedraw`. Комментарий прямо связывает её с зависанием при отсутствии представленных кадров. В диагностическом запуске этот флаг устранял исходный воспроизводимый timeout; без перезапуска уже работающего Chrome расширение не меняет launch features.

- [Chromium 153: captureScreenshot и временные изменения viewport](https://github.com/chromium/chromium/blob/153.0.8010.12/content/browser/devtools/protocol/page_handler.cc).
- [Chromium 153: ForceRedraw и CDPScreenshotNewSurface](https://github.com/chromium/chromium/blob/153.0.8010.12/content/browser/renderer_host/render_widget_host_impl.cc).
- [Chromium 153: объявление feature](https://github.com/chromium/chromium/blob/153.0.8010.12/content/common/features.cc).
- [Chromium 153: debugger.detach завершает pending requests ошибкой detach](https://github.com/chromium/chromium/blob/153.0.8010.12/chrome/browser/extensions/api/debugger/debugger_api.cc).
- [Playwright: target focus emulation](https://github.com/microsoft/playwright/blob/bac1f9f67e9cff2a8e7ecbac25d56ec3bb1d15c6/packages/playwright-core/src/server/chromium/crPage.ts).
- [Playwright: CDPScreenshotNewSurface включён в launch switches](https://github.com/microsoft/playwright/blob/bac1f9f67e9cff2a8e7ecbac25d56ec3bb1d15c6/packages/playwright-core/src/server/chromium/chromiumSwitches.ts).
