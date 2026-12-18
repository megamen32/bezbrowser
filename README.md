# BezBrowser

[Русский](README.ru.md) · [简体中文](README.zh.md)

Give an MCP client a dedicated Chrome tab. The extension connects to your server, which tracks which agent controls each tab. Use Node.js 22.13+ and Git.

```mermaid
flowchart LR
  A["MCP client"] --> B["BezBrowser"] --> C["Chrome extension"] --> D["Assigned tab"]
```

## Install

```sh
git clone https://github.com/megamen32/bezbrowser.git
cd bezbrowser
node scripts/install.mjs --prefix "$HOME/.local/share/bezbrowser" --browser-label workstation
```

## Updates

Chrome can keep the extension current by itself from GitHub Releases: see [docs/SELF-UPDATE.md](docs/SELF-UPDATE.md) for the policy on Linux, macOS and Windows.

## First use

This stages a release. Run the returned `activateCommand`, then follow the [extension setup](docs/INSTALL.md) using `extensionPath`. Configure the MCP client with the returned `child` settings.

Call `browser_status` with `{}`. Look for the connected profile before opening a tab. An empty list means no profile has connected yet.

[Profile setup](docs/native-profile-install.md) · [SDK](docs/SDK.md) · [Reference](docs/USAGE.md)
