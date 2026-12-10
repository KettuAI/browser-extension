# Kettu Browser Connector

**English** · [简体中文](./README.zh-CN.md)

Official Manifest V3 browser extension for Chrome, Microsoft Edge, Brave, Arc, Vivaldi, and Chromium that connects your desktop browser to the local Kettu desktop app over Native Messaging (`sh.kettu.browser`).

## Highlights

- **Zero host permissions (`<all_urls>` not requested)**: only declares `debugger`, `tabs`, `tabGroups`, `nativeMessaging`, `storage`, and `alarms`.
- **Orange `Kettu` tab groups**: tabs created by Kettu agents are automatically organized into an orange `Kettu` tab group.
- **Per-session tab isolation**: private tabs remain hidden from agents unless you explicitly share a tab from the extension popup or Kettu's side panel.
- **Instant user takeover**: clicking or typing in a controlled tab immediately pauses the agent and hands control back to you.
- **768 KiB message chunking**: transparently splits large screenshots and accessibility trees across Chrome's 1 MiB Native Messaging frame cap.

## Development

```bash
pnpm install
pnpm test
pnpm typecheck
pnpm build:dev
```

Load the generated `dist/` folder via `chrome://extensions` (or `edge://extensions`) with **Developer mode** enabled. The dev build uses a fixed public key so unpacked installs always keep extension ID `icabonnjfbldjdjdlidaagfclkhgakhe`, which Kettu desktop registers automatically.

## Store Packaging

```bash
pnpm build:store
```

Outputs `dist-store/kettu-browser-connector-<version>-chrome.zip` and `dist-store/kettu-browser-connector-<version>-edge.zip` without the development `"key"` field.

## Community & Support

- **Issues & feedback**: Open an [issue](https://github.com/KettuAI/browser-extension/issues/new).
- **Community**: Join [Discord (`kettu.sh/discord`)](https://kettu.sh/discord), the [Telegram group (`@KettuAI`)](https://t.me/KettuAI), or get the latest WeChat group QR code at [kettu.sh/community](https://www.kettu.sh/community/).

## License

AGPL-3.0-only
