# Kettu 浏览器连接器（Kettu Browser Connector）

[English](./README.md) · **简体中文**

Kettu 官方 Manifest V3 浏览器扩展，支持 Chrome、Microsoft Edge、Brave、Arc、Vivaldi 与 Chromium，通过本机 Native Messaging（`sh.kettu.browser`）将桌面浏览器安全连接到本机运行的 Kettu 桌面应用。

## 核心特性

- **零宽泛站点权限（不申请 `<all_urls>`）**：仅声明 `debugger`、`tabs`、`tabGroups`、`nativeMessaging`、`storage`、`alarms` 最小权限集。
- **橙色 `Kettu` 标签组**：智能体新建的标签页自动归入橙色 `Kettu` 标签组，视觉边界一目了然。
- **默认标签隐私隔离**：你的其他私人标签默认对智能体完全不可见，仅在扩展弹窗或 Kettu 侧边栏点击共享后才可访问。
- **点击即刻接管**：在受控标签页中点击或按键，立即暂停智能体并将控制权交还给你。
- **768 KiB 分片传输**：自动对超长截图与无障碍树快照分片重组，透明突破 Chrome Native Messaging 1 MiB 单条消息上限。

## 本地开发与加载

```bash
pnpm install
pnpm test
pnpm typecheck
pnpm build:dev
```

在 `chrome://extensions`（或 `edge://extensions`）开启**开发者模式**，点击**加载已解压的扩展程序**并选择生成的 `dist/` 目录。开发构建内置固定公钥，解包加载后扩展 ID 恒定为 `icabonnjfbldjdjdlidaagfclkhgakhe`，可与 Kettu 桌面端自动握手连接。

## 双商店打包

```bash
pnpm build:store
```

输出剔除开发 `key` 字段的商店安装包：
- `dist-store/kettu-browser-connector-<version>-chrome.zip`（Chrome Web Store）
- `dist-store/kettu-browser-connector-<version>-edge.zip`（Microsoft Edge Add-ons）

## 社区与反馈

- **问题与建议**：欢迎用任意语言提交 [Issue](https://github.com/KettuAI/browser-extension/issues/new)。
- **用户交流群**：加入 [Discord（`kettu.sh/discord`）](https://kettu.sh/discord)、[Telegram 群（`@KettuAI`）](https://t.me/KettuAI)，或访问 [kettu.sh/zh-CN/community](https://www.kettu.sh/zh-CN/community/) 获取最新微信交流群二维码。

## 隐私与协议

所有通信仅限本机 Native Messaging 与用户独享本地 IPC（`0600`），不经过云端中转、不收集任何浏览遥测数据。详见 [PRIVACY.md](./PRIVACY.md)。

许可证：AGPL-3.0-only
