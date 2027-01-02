<!-- owner-rule:functional-style:2026-12-10:begin -->
## ПРАВИЛО ВЛАДЕЛЬЦА: функциональный стиль (functional core, imperative shell)
Действует для всех агентов и воркеров и для нового кода. в bezbrowser это прежде всего src/*.mjs и extension/*.js
1. Решения (повтор, маршрут, fallback, парсинг, классификация ошибок, состояние, выбор следующего шага) принимают чистые функции: данные на входе, значение-решение на выходе. Без I/O, без чтения часов и окружения, без случайности внутри. Время (now), конфигурация и наблюдения передаются аргументами.
2. Эффекты (процессы, сеть, файлы, БД, браузер, время, случайность, логи) живут только на краях в тонких адаптерах: прочитать -> вызвать чистую функцию -> применить результат. Адаптер не содержит ветвлений бизнес-логики.
3. Каждая чистая функция покрыта юнит-тестом без I/O: таблица входов и ожидаемых результатов, без tempdir, сети, процессов, sleep и фейковых таймеров.
4. Интеграционные тесты с настоящими процессами, сетью или файлами минимальны, по одному на сквозной путь. Каждый использует свой уникальный временный каталог (никаких общих путей), не зависит от порядка и не опирается на таймауты как на синхронизацию.
5. Правя старый код со смешанной логикой, сначала вынеси решение в чистую функцию за прежним интерфейсом, зафиксируй текущее поведение тестом, затем меняй. Одно правило за изменение.
6. Новый код, нарушающий это правило, не мержим. Исполнитель обязан передать это правило каждому своему воркеру в брифе.
<!-- owner-rule:functional-style:2026-12-10:end -->

## Which server to edit

Before editing, identify the implementation to develop separately from the actually shipped or running version. New server work goes to `rust-server/src/` (Cargo manifest `rust-server/Cargo.toml`, integration branch `main`). Verify a release and its entry point before claiming deployment: Node still ships via `src/cli.mjs`, Rust production acceptance and rollback remain separate. [CI marks](ci-marks.toml) freeze the exact retiring Node files; an exception must be explicit, reviewed, and follow the shared CI-mark protocol. The shared SDK, extension, and catalog are not retired; [migration plan](docs/RUST_SERVER_MIGRATION.md).

## Требования владельца — в дереве пастуха

Услышал требование владельца об этом проекте — в том же ходу заведи дело в общем списке пастуха (agent-herder): `goal_set` с `topic: "bezbrowser"`, `parent`, если у темы есть цель, и `gain: "owner"`; первая строка `text` — его слова с датой и ссылкой. Отложенному всегда ставь срок `due`. Свои предложения заводи так же, без `gain`. Отдельного файла с пожеланиями больше нет, из дерева строится и roadmap. В публичный репозиторий не пиши секреты, адреса и личное.

Неудобен или сломан BezBrowser — почини его сам, а не обходи и не отдавай проверку владельцу.
