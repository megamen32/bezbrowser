# BezBrowser

[English](README.md) · [Русский](README.ru.md)

为 MCP 客户端分配一个 Chrome 标签页。扩展连接到你的服务器，服务器记录每个标签页由哪个代理控制。需要 Node.js 22.13+ 和 Git。

```mermaid
flowchart LR
  A["MCP 客户端"] --> B["BezBrowser"] --> C["Chrome 扩展"] --> D["已分配的标签页"]
```

## 安装

```sh
git clone https://github.com/megamen32/bezbrowser.git
cd bezbrowser
node scripts/install.mjs --prefix "$HOME/.local/share/bezbrowser" --browser-label workstation
```

## 首次使用

命令只准备发布文件。运行返回的 `activateCommand`，然后按照[安装指南](docs/INSTALL.md)从 `extensionPath` 安装扩展。使用返回的 `child` 设置配置 MCP 客户端。

用 `{}` 调用 `browser_status`。打开标签页前先确认目标配置文件已连接。空列表表示尚无配置文件连接。

[配置文件设置](docs/native-profile-install.md) · [SDK](docs/SDK.md) · [参考手册](docs/USAGE.md)
