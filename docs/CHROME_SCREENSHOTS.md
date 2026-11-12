# Снимки фоновых вкладок: проверенные границы

12 ноября 2026 года проверены две конфигурации: личный Chrome 157 на Mac Intel и Chrome for Testing 153.0.8010.12 на Linux в отдельных временных профилях. На Linux использовались headless и обычный Chrome под Xvfb. Результаты ниже относятся к указанным конфигурациям.

## Личный Chrome на Mac Intel

Расширение `gobhoocjlpfamhhjpnckaclmedbidoha` установлено через Nova в профиль `Default` / «Никита». Browser ID: `7f335643-a76b-4a60-b397-01ee7d86852f`. Приёмка через собственный публичный MCP завершилась `2026-11-12T11:20:51.997Z`.

Два независимых клиента выполнили ввод и click в двух собственных неактивных вкладках. Оба фоновых screenshot получены:

| Вкладка | Время capture | Размер изображения |
| --- | --- | --- |
| Первая тестовая вкладка | 233 мс | 2400 × 1128 |
| Вторая тестовая вкладка | 189 мс | 2400 × 1128 |

В том же прогоне отклонены обращения другого principal и команды с устаревшей арендой, завершена одна реальная MCP Task. Обе тестовые вкладки затем закрыты. Receipt на Intel:

```text
/Users/nikitarozanov/.local/share/bezbrowser/state/acceptance/976484ec-5449-4f57-82f7-29bb75478411.json
```

User agent в receipt сокращён до Chrome 157 и не подтверждает точную patch version. Этот прогон подтверждает два фоновых снимка в установленном личном профиле. В `11:26:49 UTC` отдельно проверены обычный Reload расширения, сохранение browserId, WSS reconnect без диалога Allow и последующий evaluate через GPTAdmin stdio child; созданная для этой проверки вкладка закрыта.

## Реализованное исправление

При первом `chrome.debugger.attach` executor включает `Emulation.setFocusEmulationEnabled` для конкретного target до ввода. Chrome продолжает отрисовку страницы; её JavaScript видит эмулированные `document.hasFocus()` и `visibilityState`. Активная вкладка и окно браузера этой командой не выбираются. Перед и после асинхронных шагов проверяются epoch и lease.

На Linux/CfT 153 это устранило воспроизводимый timeout первого снимка после цепочки `type → click → Runtime.evaluate` в фоновой вкладке. Интеграционные проверки охватили две вкладки, параллельный ввод, первый screenshot, Tasks, перезапуск сервера и тестового Chrome. Отдельная headed проверка также получила PNG без изменения активной вкладки. Unit tests проверяют передачу lease во время attach и инициализации focus.

## Ограничение Linux / Chrome for Testing 153

В той же Linux/CfT конфигурации последовательный снимок другой фоновой вкладки воспроизводимо продолжал ждать ответ CDP дольше 18 секунд. Это наблюдалось и для обычного снимка, и для `fullPage`. Отдельный `fullPage` в свежем процессе работал. Повторное переключение focus emulation непосредственно перед capture проблему второй вкладки не устранило.

В этой Linux/CfT 153 конфигурации стабильность серии фоновых снимков нескольких вкладок пока не подтверждена. При deadline сервер возвращает `OUTCOME_UNKNOWN` и сохраняет receipt; автоматического повтора нет.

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
