# Privacy Policy — Kettu Browser Connector

Kettu Browser Connector communicates **exclusively** with the Kettu desktop application installed on your own computer via Chrome/Edge Native Messaging (`sh.kettu.browser`) over a local user-only socket (`0600`).

- **No cloud relay or telemetry**: the extension never sends URLs, page contents, screenshots, cookies, or browsing history to any remote server.
- **No broad host permissions**: the extension does not request `<all_urls>` or background page reading permissions.
- **Tab isolation by default**: agents only see tabs created in the Kettu tab group and tabs you explicitly share.
- **Local storage only**: `chrome.storage.local` stores only a random profile UUID and your optional profile display label.
