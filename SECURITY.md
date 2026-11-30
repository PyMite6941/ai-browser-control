# Security

## Supported versions

| Version | Supported |
|---------|-----------|
| 1.x     | :white_check_mark: |

## Reporting a vulnerability

Please report security issues privately through GitHub's **Report a vulnerability** button (Security tab) rather than a public issue. Do not post credentials, API keys, or captured browser data in issues.

## Security model

AI Browser Control automates a browser on **your** machine. It is not a sandbox: anything the AI can reach, it can click. The defences are:

- **Separate browser.** When the CLI launches Chrome, it uses a dedicated profile (`~/.ai-browser-control/chrome-profile`), so your everyday cookies and passwords are not available. The AI works in a tab it creates in its own window and never touches other tabs.
- **URL allow-list (`ALLOWED_URLS`).** Typed URLs are checked first. When the list is anything other than `*`, every top-level and frame document request is also checked at the network layer (CDP `Fetch`), which covers links, redirects and form posts. `javascript:`, `file:`, `chrome:` and `data:` URLs are always refused.
- **Human approval (`CONFIRM_ACTIONS`).** Gated actions do not run until someone approves them. They are denied when a task is stopped, and denied automatically after 5 minutes.
- **Local-only control surface.** The monitor (HTTP) and extension (WebSocket) listeners bind to `127.0.0.1` by default. Requests must carry a loopback `Host` header, which blocks DNS rebinding. The API sends no CORS headers. State-changing requests must be `application/json` POSTs from the same origin or from no origin (local scripts). The WebSocket rejects every `http(s)` origin and accepts only the configured extension origin(s).
- **No telemetry.** Nothing leaves your machine except requests to the AI endpoint you configure. Those requests contain the task, the page's visible text and the list of interactive elements.

## Things that remain your responsibility

- Binding to another interface (`--bind 0.0.0.0`) exposes the control API to your network. Don't do it on untrusted networks.
- Chrome's DevTools port (`9222`) gives full control of that browser to any local process. Run Chrome with a dedicated `--user-data-dir`.
- Pages can contain text written to manipulate the model (prompt injection). Keep approvals on for anything that submits, buys, sends or deletes.
