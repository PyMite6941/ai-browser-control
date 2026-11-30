# AI Browser Control

Project site: [AI Browser Control](https://pymite6941.github.io/ai-browser-control/) · Guides: [Setup](https://pymite6941.github.io/ai-browser-control/setup.html) · [Usage](https://pymite6941.github.io/ai-browser-control/usage.html) · [Monitor](https://pymite6941.github.io/ai-browser-control/monitor.html)

AI Browser Control lets an AI drive a browser **on your computer, with you watching**. The AI gets its own Chrome window and operates it through the Chrome DevTools Protocol. It can navigate, click, type, press keys, scroll, go back, take screenshots and read the page. It works with any OpenAI-compatible model, including free local ones on Ollama or LM Studio.

You follow along in a live dashboard, approve or deny the actions you've marked as sensitive, and can stop a task at any time. A Chrome extension shows the same controls in your toolbar. Nothing needs an account or a cloud relay.

## Features

- **Dedicated AI window.** The AI works in a tab it creates in a separate window. It never touches your other tabs and closes its window when you stop the host.
- **Agent loop.** Give it a task in plain English. Each step, the model sees the page text plus a numbered list of interactive elements with exact selectors, and picks one action. The loop runs until the model answers `done`, the step budget runs out, or you press Stop.
- **Any model.** Any `/v1/chat/completions` endpoint works: OpenAI, Ollama, LM Studio, llama.cpp or vLLM. Replies that aren't valid actions are sent back to the model once for correction and are never guessed at.
- **Human in the loop.** You can require approval for any action type, or for `submit` (Enter and submit buttons). Pending actions show up in the monitor and the extension with Approve and Deny buttons, and are denied automatically after 5 minutes.
- **URL allow-list.** The allow-list is enforced at the network layer, so it covers links, redirects and form posts as well as typed URLs. `javascript:`, `file:`, `chrome:` and `data:` URLs are always refused.
- **Locked to your machine.** Both listeners bind to `127.0.0.1`. Web pages can't call the API: the server checks the Host header to block DNS rebinding, sends no CORS headers, requires a same-origin JSON POST, and rejects web origins on the WebSocket.
- **Starts Chrome for you.** If nothing is listening on the DevTools port, the CLI launches Chrome, Chromium or Edge with its own profile.

## Quick start

```bash
# 1. Install (Node 20+)
npm install -g @ai-clyde/ai-browser-control

# 2. Point it at a model. A free local option:
#    ollama pull llama3.1
export AI_BASE_URL=http://localhost:11434/v1 AI_MODEL=llama3.1

# 3. Start. Chrome opens in an AI-only window.
ai-browser-control

# 4. Open the monitor printed in the terminal, type a task, press Run.
#    http://127.0.0.1:8766/
```

To run a single task from the terminal and exit:

```bash
ai-browser-control --task "Search Wikipedia for the Chrome DevTools Protocol and summarise the first paragraph"
```

On PowerShell, set the variables with `$env:AI_BASE_URL="..."`, or put them in a `.env` file. See [.env.example](./.env.example).

## CLI

```text
ai-browser-control [options]

  --port <n>               Extension WebSocket port            (HOST_PORT, default 8765)
  --monitor-port <n>       Monitor dashboard port              (MONITOR_PORT, default 8766)
  --bind <host>            Interface to listen on              (BIND_HOST, default 127.0.0.1)
  --cdp <url>              Chrome DevTools endpoint            (CDP_URL, default http://127.0.0.1:9222)
  --launch | --no-launch   Always / never start Chrome         (default: only if --cdp is unreachable)
  --headless               Launch Chrome headless
  --profile <dir>          Chrome profile for launched Chrome  (CHROME_PROFILE_DIR)
  --allowed-origin <o>     Extension origin(s) allowed         (ALLOWED_ORIGIN, default chrome-extension://*)
  --allowed-urls <list>    URL allow-list                      (ALLOWED_URLS, default *)
  --confirm-actions <list> Actions needing approval            (CONFIRM_ACTIONS, default submit)
  --max-steps <n>          Step budget per AI task             (MAX_STEPS, default 25)
  --ai-config <file>       JSON with provider/baseUrl/apiKey/model
  --task "<text>"          Run one task, print the result, exit (code 0 on success)
```

A `.env` file in the current directory is loaded automatically.

To use a Chrome you started yourself, launch it with a separate profile (Chrome refuses remote debugging on your default profile):

```bash
chrome --remote-debugging-port=9222 --user-data-dir="$HOME/.ai-chrome"
```

## Actions

| type | fields | effect |
|------|--------|--------|
| `navigate` | `url` | Open a URL (allow-list checked; `https://` added if missing). |
| `click` | `selector` | Scroll the element into view and click its centre with real mouse events. |
| `type` | `selector`, `text`, `clear?` | Focus the field and insert text. Replaces the current value unless `clear: false`. |
| `press` | `key` | `Enter`, `Tab`, `Escape`, `Backspace`, `Delete`, arrows, `Home`, `End`, `PageUp`, `PageDown`, `Space`, or one character. |
| `scroll` | `direction` | `down` (default) or `up`, by most of a screen. |
| `back` | — | Go back in history. |
| `screenshot` | — | `data` is a base64 PNG. |
| `getState` | — | `data` is `{ url, title, text, elements[] }`. |
| `wait` | `ms` | Pause (at most 30 s). |
| `done` | `text` | Ends an AI task with an answer. |

Every action resolves to `{ ok, url, title, data?, error?, requestId? }`.

## Library

```ts
import { BrowserController, HostServer, launchChrome } from '@ai-clyde/ai-browser-control';

const chrome = await launchChrome({ port: 9222, headless: true });
const browser = new BrowserController(chrome.endpoint, {
  allowedUrls: ['wikipedia.org'],
  confirmActions: [],          // or ['submit'], ['all'], …
});
await browser.start();

await browser.execute({ type: 'navigate', url: 'https://en.wikipedia.org' });
const state = await browser.getPageState();   // text + elements with selectors
await browser.execute({ type: 'type', selector: 'input[name=search]', text: 'Ada Lovelace' });
await browser.execute({ type: 'press', key: 'Enter' });

// Let a model do it instead:
browser.setAIConfig({ provider: 'ollama', baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'llama3.1' });
const result = await browser.runTask('Find when Ada Lovelace was born');
console.log(result.ok, result.summary);

await browser.stop();
await chrome.kill();
```

Gated actions emit `confirm` (`{ requestId, action }`) and wait. Answer with `browser.respond(requestId, true | false)`. Other events are `status`, `action`, `frame` (live JPEG), `resolved` and `task`. You can plug in any model by passing an object with a `propose({ task, state, history })` method to `setProvider`.

`HostServer` wraps a controller with the monitor and extension endpoints. It is what the CLI runs:

```ts
const host = new HostServer({ port: 8765, monitorPort: 8766, allowedOrigin: 'chrome-extension://*', allowedUrls: ['*'], confirmActions: ['submit'] });
host.setAIConfig({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: process.env.OPENAI_API_KEY!, model: 'gpt-4o-mini' });
await host.start();
```

## HTTP API

The monitor uses these endpoints, and so can your scripts. POST bodies must be JSON with `Content-Type: application/json`.

| method | path | body / result |
|--------|------|---------------|
| GET | `/api/state` | running, session, pending approvals, AI status, policy |
| GET | `/api/events` | Server-Sent Events: `hello`, `status`, `action`, `frame`, `confirm`, `resolved`, `task` |
| GET | `/api/pending` | pending approvals |
| POST | `/api/action` | `{ action }` → action result (waits for approval if gated) |
| POST | `/api/confirm` | `{ requestId, approved }` |
| POST | `/api/task` | `{ task, maxSteps? }` → `202`; progress arrives as `task` events |
| POST | `/api/task/stop` | stop the running task |
| POST | `/api/propose` | `{ instruction }` → the model's next action, without running it |

The extension WebSocket accepts `{ id, kind }` messages with the same operations: `state`, `action`, `screenshot`, `task`, `stopTask`, `confirm`, `deny`, `propose` and `ping`. Each reply echoes `id`, and broadcasts arrive without one.

## Chrome extension

1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select the `extension/` folder. For a global npm install it's at `$(npm root -g)/@ai-clyde/ai-browser-control/extension`.
2. Start `ai-browser-control`. The popup shows a green dot once it connects, and the toolbar badge shows how many actions are waiting for approval.
3. Optional: lock the host to your copy of the extension with `ALLOWED_ORIGIN=chrome-extension://<id>`. The popup shows the ID.

The popup offers Approve and Deny, a live view of the AI tab, task Run and Stop, and manual actions. It talks only to `127.0.0.1`.

## Security

This is an automation tool, not a sandbox. Anything the AI can reach, it can click.

- Keep `ALLOWED_URLS` as narrow as the task allows, and keep banking, email and admin sites off it.
- Use `CONFIRM_ACTIONS=submit` (the default) or stricter, and read actions before you approve them.
- The launched Chrome uses its own profile, so it never sees your everyday cookies. If you sign in to something there, the AI can use that session.
- Page text goes to whichever model you configure. Use a local model for private pages.

See [SECURITY.md](./SECURITY.md).

## Development

```bash
git clone https://github.com/PyMite6941/ai-browser-control.git
cd ai-browser-control
npm install        # also builds
npm test           # unit tests + end-to-end tests against a real headless Chrome
npm run start
```

The end-to-end tests are skipped when no Chrome, Chromium or Edge is installed. Set `CHROME_PATH` to point at one. `npm run icons` regenerates the extension icons.

Publishing: bump `version` (`npm version patch`) and push to `master`. The `publish.yml` workflow builds, tests, and publishes with npm trusted publishing (OIDC), then creates a GitHub Release.

## License

[MIT](./LICENSE)
