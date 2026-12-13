# BezBrowser

[English](README.md) · [简体中文](README.zh.md)

Выделите MCP-клиенту вкладку Chrome. Расширение подключается к вашему серверу, который отслеживает, какой агент управляет каждой вкладкой. Нужны Node.js 22.13+ и Git.

```mermaid
flowchart LR
  A["MCP-клиент"] --> B["BezBrowser"] --> C["Расширение Chrome"] --> D["Выделенная вкладка"]
```

## Установка

```sh
git clone https://github.com/megamen32/bezbrowser.git
cd bezbrowser
node scripts/install.mjs --prefix "$HOME/.local/share/bezbrowser" --browser-label workstation
```

## Первый запуск

Команда подготавливает версию. Выполните `activateCommand` из результата, затем [установите расширение](docs/INSTALL.md) из `extensionPath`. В MCP-клиент перенесите настройки `child`.

Вызовите `browser_status` с `{}`. До открытия вкладки найдите подключённый профиль. Пустой список означает, что профили ещё не подключены.

[Настройка профиля](docs/native-profile-install.md) · [SDK](docs/SDK.md) · [Справочник](docs/USAGE.md)
