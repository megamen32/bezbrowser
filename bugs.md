# Обнаруженные дефекты

## 2026-11-18 — stale child catalog на server-44

- Симптом — live `bezbrowser` runtime на server-44 содержит `fleet_update`, но GPTAdmin child ref `bezbrowser` отклоняет его с `-32602` и перечисляет старый enum действий без `fleet_update`.
- Расположение — кэш каталога GPTAdmin ShellMCP на server-44 и связанный `gptadmin-node` control plane. Canonical runtime находится в `/var/lib/bezbrowser/roomhacker/current`.
- Воспроизведение — через target `shell:server-44` вызвать `mcp_call` с ref `bezbrowser`, name `browser_extensions`, action `fleet_update`. Прямой импорт установленного `src/browser.mjs` показывает новый enum.
- Контекст — браузер `managed44` остаётся подключённым, leases отсутствуют. Обновление runtime и child restart не обновили cached schema. До устранения каталог блокирует fleet-level вызов через этот control-plane маршрут.
- Исправление и проверка — после перезапуска user-unit bezbrowser и обновления daemon schema, live `fleet_update` для `managed44` завершился `complete:true` с `verification.live=verified`.
