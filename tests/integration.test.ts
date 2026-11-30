// End-to-end tests against a real headless Chrome. Skipped when no Chrome,
// Chromium or Edge is installed (set CHROME_PATH to point at one).

import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AIProvider } from '../src/ai-provider.js';
import { BrowserController } from '../src/browser-controller.js';
import { findChrome, launchChrome, type LaunchedChrome } from '../src/chrome-launcher.js';
import { HostServer } from '../src/server.js';
import type { AIAction } from '../src/types.js';

const chromePath = findChrome();

const PAGES: Record<string, string> = {
  '/': `<!doctype html><title>Home</title>
    <form action="/search"><input id="q" name="q" placeholder="Search"><button type="submit">Go</button></form>
    <a id="next" href="/next">Next page</a>
    <a id="away" href="__AWAY__">Elsewhere</a>
    <button id="counter" type="button" onclick="this.textContent = 'clicked ' + (++window.n)">count</button>
    <script>window.n = 0;</script>`,
  '/next': '<!doctype html><title>Next</title><p>You reached the next page</p>',
};

function fixtureServer(): Promise<{ server: http.Server; base: string }> {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    const port = (server.address() as AddressInfo).port;
    if (u.pathname === '/search') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><title>Results</title><h1>Results for ${u.searchParams.get('q')?.replace(/</g, '&lt;')}</h1>`);
      return;
    }
    const page = PAGES[u.pathname];
    res.writeHead(page ? 200 : 404, { 'Content-Type': 'text/html' });
    res.end((page || 'not found').replace('__AWAY__', `http://localhost:${port}/next`));
  });
  return new Promise((r) =>
    server.listen(0, '127.0.0.1', () => r({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })),
  );
}

class ScriptedProvider implements AIProvider {
  calls = 0;
  constructor(private script: AIAction[]) {}
  async propose(): Promise<AIAction> {
    return this.script[this.calls++] ?? { type: 'done', text: 'script exhausted' };
  }
}

const nextEvent = (emitter: BrowserController, name: string) =>
  new Promise<any>((r) => emitter.once(name, r));

describe.skipIf(!chromePath)('with a real Chrome', () => {
  let chrome: LaunchedChrome;
  let fixture: { server: http.Server; base: string };
  let profile: string;

  beforeAll(async () => {
    fixture = await fixtureServer();
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abc-chrome-'));
    chrome = await launchChrome({ port: 9400 + Math.floor(Math.random() * 400), profileDir: profile, headless: true });
  }, 30_000);

  afterAll(async () => {
    await chrome?.kill();
    fixture.server.closeAllConnections();
    await new Promise<void>((r) => fixture.server.close(() => r()));
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows can hold Chrome's profile files briefly; the OS temp cleaner gets it.
    }
  }, 20_000);

  describe('BrowserController', () => {
    let c: BrowserController;
    beforeAll(async () => {
      c = new BrowserController(chrome.endpoint, { allowedUrls: ['127.0.0.1'], confirmActions: ['submit'], confirmTimeoutMs: 2000 });
      await c.start();
    }, 20_000);
    afterAll(() => c.stop());

    it('navigates and reads page state with usable selectors', async () => {
      const r = await c.execute({ type: 'navigate', url: fixture.base + '/' });
      expect(r).toMatchObject({ ok: true, title: 'Home', url: fixture.base + '/' });
      const s = await c.getPageState();
      expect(s.text).toContain('Next page');
      const input = s.elements.find((e) => e.tag === 'input');
      expect(input?.text).toContain('Search');
      expect(input?.selector).toMatch(/^\[data-abc-id="\d+"\]$/);
    });

    it('clicks elements and types text', async () => {
      expect((await c.execute({ type: 'click', selector: '#counter' })).ok).toBe(true);
      expect((await c.execute({ type: 'click', selector: '#counter' })).ok).toBe(true);
      expect((await c.getPageState()).text).toContain('clicked 2');

      await c.execute({ type: 'type', selector: '#q', text: 'first' });
      await c.execute({ type: 'type', selector: '#q', text: 'cats & dogs' });
      const s = await c.getPageState();
      const r = await c.execute({ type: 'getState' });
      expect(r.ok).toBe(true);
      // `type` replaces the previous value rather than appending.
      const value = await (c as any).evaluate('document.querySelector("#q").value');
      expect(value).toBe('cats & dogs');
      expect(s.url).toContain('/');
    });

    it('reports missing elements and bad selectors', async () => {
      expect(await c.execute({ type: 'click', selector: '#nope' })).toMatchObject({ ok: false, error: expect.stringMatching(/No element/) });
      expect(await c.execute({ type: 'click', selector: '##' })).toMatchObject({ ok: false, error: expect.stringMatching(/Invalid selector/) });
    });

    it('gates Enter behind approval and submits once approved', async () => {
      const confirm = nextEvent(c, 'confirm');
      const pending = c.execute({ type: 'press', key: 'Enter' });
      const { requestId } = await confirm;
      expect(c.getPending().map((p) => p.requestId)).toEqual([requestId]);
      expect(c.respond(requestId, true)).toBe(true);
      const r = await pending;
      expect(r).toMatchObject({ ok: true, requestId, title: 'Results' });
      expect((await c.getPageState()).text).toContain('Results for cats & dogs');
    });

    it('denies and times out gated actions', async () => {
      await c.execute({ type: 'navigate', url: fixture.base + '/' });
      const confirm = nextEvent(c, 'confirm');
      const pending = c.execute({ type: 'click', selector: 'button[type=submit]' });
      c.respond((await confirm).requestId, false);
      expect(await pending).toMatchObject({ ok: false, error: 'Denied by human' });

      const timedOut = await c.execute({ type: 'press', key: 'Enter' });
      expect(timedOut).toMatchObject({ ok: false, error: 'Confirmation timed out' });
      expect(c.getPending()).toEqual([]);
      expect((await c.getPageState()).title).toBe('Home');
    }, 10_000);

    it('enforces the URL allow-list for navigate and for clicked links', async () => {
      expect(await c.execute({ type: 'navigate', url: 'https://example.com' })).toMatchObject({ ok: false, error: expect.stringMatching(/not allowed/) });
      expect(await c.execute({ type: 'navigate', url: 'javascript:alert(1)' })).toMatchObject({ ok: false });
      await c.execute({ type: 'click', selector: '#away' }); // localhost != 127.0.0.1
      const s = await c.getPageState();
      expect(s.url).not.toContain('localhost');
      expect(s.text).not.toContain('You reached the next page');
    });

    it('goes back, scrolls, presses keys and screenshots', async () => {
      await c.execute({ type: 'navigate', url: fixture.base + '/' });
      await c.execute({ type: 'click', selector: '#next' });
      expect((await c.getPageState()).title).toBe('Next');
      expect((await c.execute({ type: 'back' })).title).toBe('Home');
      expect((await c.execute({ type: 'scroll', direction: 'down' })).ok).toBe(true);
      expect((await c.execute({ type: 'press', key: 'Tab' })).ok).toBe(true);
      const shot = await c.execute({ type: 'screenshot' });
      expect(shot.ok).toBe(true);
      expect(Buffer.from(shot.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
    });

    it('runs an AI task loop to completion', async () => {
      c.setProvider(new ScriptedProvider([
        { type: 'navigate', url: fixture.base + '/' },
        { type: 'type', selector: '#q', text: 'robots' },
        { type: 'click', selector: '#next' },
        { type: 'done', text: 'finished' },
      ]));
      const states: string[] = [];
      const onTask = (e: any) => states.push(e.state);
      c.on('task', onTask);
      const result = await c.runTask('do the thing');
      c.off('task', onTask);
      expect(result).toMatchObject({ ok: true, summary: 'finished' });
      expect(result.steps).toHaveLength(4);
      expect(states[0]).toBe('started');
      expect(states.at(-1)).toBe('done');
      expect((await c.getPageState()).title).toBe('Next');
    }, 20_000);

    it('stops a task that is waiting for approval', async () => {
      c.setProvider(new ScriptedProvider([{ type: 'press', key: 'Enter' }]));
      const confirm = nextEvent(c, 'confirm');
      const run = c.runTask('submit it');
      await confirm;
      expect(c.stopTask()).toBe(true);
      expect(await run).toMatchObject({ ok: false, summary: 'Stopped by human' });
      expect(c.isTaskRunning()).toBe(false);
    });

    it('enforces the step budget', async () => {
      c.setProvider(new ScriptedProvider(Array(10).fill({ type: 'scroll', direction: 'down' })));
      const r = await c.runTask('scroll forever', { maxSteps: 3 });
      expect(r).toMatchObject({ ok: false, summary: expect.stringMatching(/3 steps/) });
    });
  });

  describe('HostServer', () => {
    let host: HostServer;
    let api: string;
    let wsUrl: string;

    beforeAll(async () => {
      const port = 18000 + Math.floor(Math.random() * 1000);
      host = new HostServer({
        port,
        monitorPort: port + 1,
        cdpUrl: chrome.endpoint,
        allowedOrigin: 'chrome-extension://abcdefghijklmnop',
        allowedUrls: ['*'],
        confirmActions: ['navigate'],
      });
      await host.start();
      api = `http://127.0.0.1:${port + 1}`;
      wsUrl = `ws://127.0.0.1:${port}`;
    }, 20_000);
    afterAll(() => host.stop());

    const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(api + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

    it('serves the monitor and state', async () => {
      const html = await (await fetch(api + '/')).text();
      expect(html).toContain('AI Browser Control');
      const state = await (await fetch(api + '/api/state')).json();
      expect(state).toMatchObject({ running: true, hasAI: false, pending: [] });
    });

    it('refuses cross-site and DNS-rebinding requests', async () => {
      expect((await post('/api/action', { action: { type: 'getState' } }, { Origin: 'https://evil.test' })).status).toBe(403);
      const plain = await fetch(api + '/api/action', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
      expect(plain.status).toBe(415);
      const rebound = await new Promise<number>((resolve) => {
        http.get(api + '/api/state', { headers: { Host: 'evil.test:' + new URL(api).port } }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        });
      });
      expect(rebound).toBe(403);
      expect((await fetch(api + '/api/state')).headers.get('access-control-allow-origin')).toBeNull();
    });

    it('runs actions, gates them, and lets the API approve', async () => {
      const events: any[] = [];
      const es = await fetch(api + '/api/events');
      const reader = es.body!.getReader();
      (async () => {
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          buf += dec.decode(value);
          let i;
          while ((i = buf.indexOf('\n\n')) !== -1) {
            const chunk = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const line = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (line) events.push(JSON.parse(line.slice(6)));
          }
        }
      })().catch(() => {});

      const action = post('/api/action', { action: { type: 'navigate', url: fixture.base + '/next' } });
      let pending: any[] = [];
      for (let i = 0; i < 50 && !pending.length; i++) {
        await new Promise((r) => setTimeout(r, 100));
        pending = await (await fetch(api + '/api/pending')).json();
      }
      expect(pending).toHaveLength(1);
      expect((await post('/api/confirm', { requestId: 'nope', approved: true })).status).toBe(404);
      expect((await post('/api/confirm', { requestId: pending[0].requestId, approved: true })).status).toBe(200);
      expect(await (await action).json()).toMatchObject({ ok: true, title: 'Next' });

      await new Promise((r) => setTimeout(r, 1000));
      reader.cancel();
      const kinds = events.map((e) => e.kind);
      expect(kinds[0]).toBe('hello');
      expect(kinds).toContain('confirm');
      expect(kinds).toContain('resolved');
      expect(kinds).toContain('frame');
    }, 15_000);

    it('reports a task without an AI model as an error', async () => {
      const r = await post('/api/task', { task: 'anything' });
      expect(r.status).toBe(409);
      expect((await r.json()).error).toMatch(/No AI provider/);
    });

    it('accepts the extension origin over WebSocket and rejects web pages', async () => {
      const rejected = await new Promise<number>((resolve) => {
        const ws = new WebSocket(wsUrl, { origin: 'https://evil.test' });
        ws.on('close', (code) => resolve(code));
        ws.on('error', () => {});
      });
      expect(rejected).toBe(1008);

      const otherExt = await new Promise<number>((resolve) => {
        const ws = new WebSocket(wsUrl, { origin: 'chrome-extension://someoneelse' });
        ws.on('close', (code) => resolve(code));
        ws.on('error', () => {});
      });
      expect(otherExt).toBe(1008);

      const ws = new WebSocket(wsUrl, { origin: 'chrome-extension://abcdefghijklmnop' });
      const messages: any[] = [];
      ws.on('message', (m) => messages.push(JSON.parse(m.toString())));
      await new Promise((r) => ws.once('open', r));
      ws.send(JSON.stringify({ id: 7, kind: 'action', action: { type: 'getState' } }));
      for (let i = 0; i < 50 && !messages.some((m) => m.id === 7); i++) await new Promise((r) => setTimeout(r, 100));
      ws.close();
      expect(messages[0]).toMatchObject({ kind: 'hello', running: true });
      expect(messages.find((m) => m.id === 7)).toMatchObject({ kind: 'result', result: { ok: true, title: 'Next' } });
    });
  });
});
