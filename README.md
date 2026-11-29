# AI Browser Control

Project site: [AI Browser Control](https://pymite6941.github.io/ai-browser-control/)

Detailed guides: [Setup](https://pymite6941.github.io/ai-browser-control/setup.html) · [Usage](https://pymite6941.github.io/ai-browser-control/usage.html) · [Monitor](https://pymite6941.github.io/ai-browser-control/monitor.html)

AI Browser Control lets an AI drive a browser tab **securely, locally, and without signing in to anything**. It runs a single AI-managed Chrome tab through the Chrome DevTools Protocol — navigate, click, type, press keys, screenshot, and read page state — and works with any OpenAI-compatible endpoint, including local models on Ollama or LM Studio for zero API cost.

A human monitoring dashboard reviews screenshots and page state in real time and can approve or deny actions before they run. A Chrome extension connects directly to the local host on your computer, so you can control your own browser with no accounts, no OAuth, and no cloud relay.

## Features

- **AI-managed tab** — one Chrome tab fully controlled via CDP.
- **Any AI model** — OpenAI or any OpenAI-compatible endpoint (Ollama, LM Studio, etc.).
- **Human in the loop** — monitor dashboard with live screenshots and approve/deny gates.
- **Chrome extension, no sign-in** — connects to the local host on your machine only.
- **URL allow-list** — restrict the AI to domains you trust.
- **npm package** — install `ai-browser-control` as a CLI, library, or host server.

## Quick start

```bash
# 1. Install
npm install -g @ai-clyde/ai-browser-control

# 2. Launch Chrome with remote debugging
chrome --remote-debugging-port=9222 --user-data-dir=/tmp/ai-chrome-profile

# 3. Configure your AI provider (copy .env.example to .env)
# AI_PROVIDER=ollama
# AI_BASE_URL=http://localhost:11434/v1
# AI_API_KEY=ollama
# AI_MODEL=llama3.1

# 4. Start the host
ai-browser-control

# 5. Open the human monitor
open http://localhost:8766
```

## Table of contents

- [Setup](#setup)
- [CLI](#cli)
- [Library API](#library-api)
- [Host server](#host-server)
- [Action types](#action-types)
- [Human confirmation](#human-confirmation)
- [Local models](#local-models)
- [Chrome extension](#chrome-extension)
- [Security](#security)
- [Publishing to npm](#publishing-to-npm)
- [Development](#development)
- [License](#license)

## Setup

See the full [setup guide](https://pymite6941.github.io/ai-browser-control/setup.html) for Chrome flags, AI provider config (cloud or local), the URL allow-list, confirmation gates, and loading the Chrome extension.

## CLI

```bash
ai-browser-control
ai-browser-control --port 8765
ai-browser-control --monitor-port 8766
ai-browser-control --allowed-origin chrome-extension://<id>
ai-browser-control --ai-config ./my-ai.json
```

## Library API

```ts
import { BrowserController } from 'ai-browser-control';

const controller = new BrowserController('http://localhost:9222', {
  port: 8765,
  monitorPort: 8766,
  allowedOrigin: '*',
  allowedUrls: ['*'],
  confirmActions: [],
});
await controller.start();

await controller.execute({ type: 'navigate', url: 'https://example.com' });
await controller.execute({ type: 'click', selector: 'button.submit' });
await controller.execute({ type: 'screenshot' });

await controller.stop();
```

The package also exports `HostServer` (for the Chrome extension) and `CDPClient` (raw Chrome DevTools Protocol client).

## Host server

The host server runs on your computer and exposes:
- WebSocket on `HOST_PORT` (default 8765) — the Chrome extension connects here.
- HTTP on `MONITOR_PORT` (default 8766) — the human monitoring dashboard.

```ts
import { HostServer } from 'ai-browser-control';

const server = new HostServer({
  port: 8765,
  monitorPort: 8766,
  allowedOrigin: 'chrome-extension://YOUR_EXTENSION_ID',
  allowedUrls: ['https://example.com'],
  confirmActions: ['submit', 'download'],
});

server.setAIConfig({
  provider: 'openai-compatible',
  baseUrl: 'http://localhost:11434/v1',
  apiKey: 'ollama',
  model: 'llama3.1',
});

await server.start();
```

## Action types

| type | fields | description |
|------|--------|-------------|
| `navigate` | `url` | Open a URL (allow-list checked). |
| `click` | `selector` | Click a CSS selector. |
| `type` | `selector`, `text` | Focus an element and type text. |
| `press` | `key` | Press a key (Enter, Tab, Escape, …). |
| `screenshot` | — | Capture the tab as base64 PNG. |
| `getState` | — | Return URL, title, visible text. |
| `wait` | `ms` | Pause before the next action. |

## Human confirmation

When `CONFIRM_ACTIONS` includes an action type, the controller pauses and emits a `confirm` event. The monitor dashboard and Chrome extension show the pending action with Approve / Deny. Approved actions are re-submitted and run; denied ones are discarded. Confirmations time out after five minutes.

## Local models

Any OpenAI-compatible endpoint works, including local models with zero API cost:

- Ollama: `http://localhost:11434/v1`, model `llama3.1`
- LM Studio: `http://localhost:1234/v1`, any loaded model

Small local models may struggle to emit valid JSON actions; on parse failure the controller falls back to `getState` rather than acting blindly.

## Chrome extension

The extension (`extension/`) connects to the local host over `localhost` only. Load it unpacked in Chrome, copy its extension ID, and set `ALLOWED_ORIGIN=chrome-extension://<id>` in `.env`. No account or sign-in is required; it does not phone home.

## Security

- This is an automation tool, not a security boundary.
- Restrict the AI with `ALLOWED_URLS`.
- Require human approval for sensitive actions via `CONFIRM_ACTIONS`.
- Keep sensitive sites off the allow-list.
- Treat AI-proposed actions as suggestions you can deny.

See [SECURITY.md](./SECURITY.md).

## Publishing to npm

This package publishes to npm via GitHub Actions. Bump the version (`npm version patch`), push to `master`, and the `publish.yml` workflow publishes using OIDC trusted publishing (no `NPM_TOKEN` needed) and creates a GitHub Release.

## Development

```bash
git clone https://github.com/PyMite6941/ai-browser-control.git
cd ai-browser-control
npm install
npm run build      # tsc
npm test           # vitest
npm run start      # local host
```

## License

[MIT](./LICENSE)
