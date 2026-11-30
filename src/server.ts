// Local host server. Runs on your computer and exposes:
//   1) WebSocket on `port` (default 8765) for the Chrome extension.
//   2) HTTP on `monitorPort` (default 8766): the human monitor dashboard, a
//      JSON API, and a Server-Sent Events stream of live updates.
//
// No accounts and no cloud relay. Both listeners bind to 127.0.0.1 by default.
// Web pages you visit cannot use them: requests must carry a loopback Host
// header (blocks DNS rebinding), the API sends no CORS headers, writes need
// `Content-Type: application/json` plus a same-origin (or absent) Origin, and
// the WebSocket refuses http(s) origins.

import fs from 'fs';
import http from 'http';
import path from 'path';
import WebSocket, { WebSocketServer } from 'ws';
import { BrowserController } from './browser-controller.js';
import { describeAction } from './policy.js';
import type { AIAction, AIConfig, HostConfig } from './types.js';

const MONITOR_HTML = path.join(__dirname, '..', 'monitor', 'index.html');
const MAX_BODY = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

type Broadcast = { kind: string; [k: string]: any };

export class HostServer {
  readonly config: HostConfig;
  readonly controller: BrowserController;
  private wss: WebSocketServer | null = null;
  private httpServer: http.Server | null = null;
  private wsClients = new Set<WebSocket>();
  private sseClients = new Set<http.ServerResponse>();
  private log: Broadcast[] = [];
  private lastTask: Broadcast | null = null;

  constructor(config: HostConfig, controller?: BrowserController) {
    this.config = {
      ...config,
      cdpUrl: config.cdpUrl || 'http://127.0.0.1:9222',
      bindHost: config.bindHost || '127.0.0.1',
    };
    this.controller = controller ?? new BrowserController(this.config.cdpUrl, this.config);

    const c = this.controller;
    c.on('status', (e) => this.broadcast({ kind: 'status', ...e }, true));
    c.on('action', (e) => {
      // Keep screenshots and page dumps out of the log; short answers stay.
      const { data, ...rest } = e.result;
      const small = typeof data === 'string' && data.length <= 2000;
      this.broadcast({ kind: 'action', action: e.action, result: small ? e.result : rest }, true);
    });
    c.on('frame', (e) => this.broadcast({ kind: 'frame', ...e }));
    c.on('confirm', (e) => this.broadcast({ kind: 'confirm', ...e }, true));
    c.on('resolved', (e) => this.broadcast({ kind: 'resolved', ...e }, true));
    c.on('task', (e) => {
      const msg = { kind: 'task', ...e };
      this.lastTask = msg;
      this.broadcast(msg, ['started', 'step', 'done', 'failed'].includes(e.state));
    });
  }

  setAIConfig(aiConfig: AIConfig): void {
    this.controller.setAIConfig(aiConfig);
  }

  get monitorUrl(): string {
    const host = this.config.bindHost === '0.0.0.0' ? '127.0.0.1' : this.config.bindHost;
    return `http://${host}:${this.config.monitorPort}/`;
  }

  async start(): Promise<void> {
    const host = this.config.bindHost!;

    this.httpServer = http.createServer((req, res) => {
      this.handleHTTP(req, res).catch((err) => {
        if (!res.headersSent) this.json(res, 500, { ok: false, error: String(err?.message || err) });
        else res.end();
      });
    });
    await listen(this.httpServer, this.config.monitorPort, host);

    this.wss = new WebSocketServer({ port: this.config.port, host, maxPayload: MAX_BODY });
    await new Promise<void>((resolve, reject) => {
      this.wss!.once('listening', resolve);
      this.wss!.once('error', (err) => reject(portError(err, this.config.port, 'host')));
    });
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));

    try {
      await this.controller.start();
    } catch (err) {
      await this.closeListeners();
      throw err;
    }
    this.log.push({ kind: 'status', text: 'Host started', t: Date.now() });
  }

  async stop(): Promise<void> {
    await this.controller.stop();
    await this.closeListeners();
  }

  private async closeListeners(): Promise<void> {
    for (const ws of this.wsClients) ws.terminate();
    for (const res of this.sseClients) res.end();
    this.wsClients.clear();
    this.sseClients.clear();
    await new Promise<void>((r) => (this.wss ? this.wss.close(() => r()) : r()));
    await new Promise<void>((r) => {
      if (!this.httpServer) return r();
      this.httpServer.closeAllConnections?.();
      this.httpServer.close(() => r());
    });
    this.wss = null;
    this.httpServer = null;
  }

  // ---------- access checks ----------

  /** Host header must name a loopback address (or the bind host) on our port. */
  private isAllowedHost(hostHeader: string | undefined, port: number): boolean {
    if (!hostHeader) return false;
    const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hostHeader.toLowerCase());
    if (!m) return false;
    if (m[2] && Number(m[2]) !== port) return false;
    return LOOPBACK_HOSTS.has(m[1]) || m[1] === this.config.bindHost;
  }

  /** Extension WebSocket origin check. Web pages are never accepted. */
  isAllowedWsOrigin(origin: string | undefined): boolean {
    if (!origin) return true; // Non-browser local client (scripts, tests).
    if (/^https?:/i.test(origin)) return false;
    const allowed = (this.config.allowedOrigin || 'chrome-extension://*').trim();
    if (allowed === '*' || allowed === 'chrome-extension://*') return origin.startsWith('chrome-extension://');
    return allowed.split(',').map((s) => s.trim()).includes(origin);
  }

  // ---------- WebSocket (extension) ----------

  private onConnection(ws: WebSocket, req: http.IncomingMessage): void {
    if (!this.isAllowedHost(req.headers.host, this.config.port) || !this.isAllowedWsOrigin(req.headers.origin)) {
      ws.close(1008, 'Origin not allowed');
      return;
    }
    this.wsClients.add(ws);
    ws.on('message', (raw) => this.onWsMessage(ws, raw.toString()));
    ws.on('close', () => this.wsClients.delete(ws));
    ws.on('error', () => this.wsClients.delete(ws));
    this.sendWs(ws, { kind: 'hello', ...this.snapshot() });
    const frame = this.controller.getLastFrame();
    if (frame) this.sendWs(ws, { kind: 'frame', ...frame });
  }

  private async onWsMessage(ws: WebSocket, raw: string): Promise<void> {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return this.sendWs(ws, { kind: 'error', error: 'Invalid JSON' });
    }
    const id = msg?.id;
    const reply = (body: object) => this.sendWs(ws, { id, ...body });
    try {
      switch (msg?.kind) {
        case 'ping':
          return reply({ kind: 'pong' });
        case 'state':
          return reply({ kind: 'state', ...this.snapshot() });
        case 'action':
          return reply({ kind: 'result', result: await this.controller.execute(msg.action as AIAction) });
        case 'screenshot': {
          const result = await this.controller.execute({ type: 'screenshot' });
          return reply({ kind: 'screenshot', ok: result.ok, data: result.data, mime: 'image/png', error: result.error });
        }
        case 'propose':
          return reply({ kind: 'proposal', action: await this.controller.proposeAction(String(msg.instruction || '')) });
        case 'task':
          this.startTask(String(msg.task || ''), msg.maxSteps);
          return reply({ kind: 'ack', ok: true });
        case 'stopTask':
          return reply({ kind: 'ack', ok: this.controller.stopTask() });
        case 'confirm':
        case 'deny':
          return reply({ kind: 'ack', ok: this.controller.respond(String(msg.requestId), msg.kind === 'confirm') });
        default:
          return reply({ kind: 'error', error: `Unknown kind: ${msg?.kind}` });
      }
    } catch (err) {
      reply({ kind: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  }

  private sendWs(ws: WebSocket, msg: object): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg), () => {});
  }

  // ---------- shared ----------

  private snapshot() {
    return {
      running: this.controller.isRunning(),
      session: this.controller.getSession(),
      pending: this.controller.getPending(),
      hasAI: this.controller.hasProvider(),
      taskRunning: this.controller.isTaskRunning(),
      task: this.lastTask,
      config: {
        monitorPort: this.config.monitorPort,
        allowedUrls: this.controller.config.allowedUrls,
        confirmActions: this.controller.config.confirmActions,
        maxSteps: this.controller.config.maxSteps,
        confirmTimeoutMs: this.controller.config.confirmTimeoutMs,
      },
    };
  }

  /** Start an AI task in the background; progress is broadcast as `task` events. */
  private startTask(task: string, maxSteps?: unknown): void {
    if (!task.trim()) throw new Error('Task is empty');
    if (this.controller.isTaskRunning()) throw new Error('A task is already running');
    if (!this.controller.hasProvider()) {
      throw new Error('No AI provider configured. Set AI_BASE_URL, AI_API_KEY and AI_MODEL (see .env.example).');
    }
    const n = Number(maxSteps);
    this.controller.runTask(task, Number.isInteger(n) && n > 0 ? { maxSteps: Math.min(n, 200) } : {}).catch(() => {});
  }

  private broadcast(msg: Broadcast, keep = false): void {
    if (keep) {
      this.log.push({ ...msg, t: Date.now() });
      if (this.log.length > 200) this.log.splice(0, this.log.length - 200);
      this.printLog(msg);
    }
    const text = JSON.stringify(msg);
    for (const ws of this.wsClients) if (ws.readyState === WebSocket.OPEN) ws.send(text, () => {});
    for (const res of this.sseClients) res.write(`data: ${text}\n\n`);
  }

  private printLog(msg: Broadcast): void {
    const p = '[ai-browser-control]';
    if (msg.kind === 'status') console.log(`${p} ${msg.text}`);
    else if (msg.kind === 'action') {
      console.log(`${p} ${describeAction(msg.action)} -> ${msg.result.ok ? 'ok' : msg.result.error}`);
    } else if (msg.kind === 'confirm') console.log(`${p} waiting for approval: ${describeAction(msg.action)}`);
    else if (msg.kind === 'task' && msg.state === 'started') console.log(`${p} task started: ${msg.task}`);
    else if (msg.kind === 'task' && (msg.state === 'done' || msg.state === 'failed')) {
      console.log(`${p} task ${msg.state}: ${msg.summary}`);
    }
  }

  // ---------- HTTP ----------

  private async handleHTTP(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    if (!this.isAllowedHost(req.headers.host, this.config.monitorPort)) {
      return this.json(res, 403, { ok: false, error: 'Forbidden host' });
    }
    const { pathname } = new URL(req.url || '/', 'http://localhost');
    const method = req.method || 'GET';

    if (method === 'GET' && (pathname === '/' || pathname === '/monitor' || pathname === '/index.html')) {
      let html: string;
      try {
        html = fs.readFileSync(MONITOR_HTML, 'utf8');
      } catch {
        html = '<!doctype html><title>AI Browser Control</title><p>Monitor UI missing from this install.</p>';
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy',
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
      res.writeHead(200);
      res.end(html);
      return;
    }

    if (method === 'GET' && pathname === '/api/state') return this.json(res, 200, this.snapshot());
    if (method === 'GET' && pathname === '/api/pending') return this.json(res, 200, this.controller.getPending());
    if (method === 'GET' && pathname === '/api/log') return this.json(res, 200, this.log);
    if (method === 'GET' && pathname === '/api/events') return this.openEvents(res);

    if (method === 'POST' && pathname.startsWith('/api/')) {
      const origin = req.headers.origin;
      const self = `http://${req.headers.host}`;
      if (origin && origin !== self) return this.json(res, 403, { ok: false, error: 'Cross-origin request refused' });
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
        return this.json(res, 415, { ok: false, error: 'Content-Type must be application/json' });
      }
      let body: any;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (err) {
        return this.json(res, 400, { ok: false, error: (err as Error).message || 'Invalid JSON body' });
      }

      switch (pathname) {
        case '/api/action':
          return this.json(res, 200, await this.controller.execute(body.action as AIAction));
        case '/api/confirm': {
          const ok = this.controller.respond(String(body.requestId), body.approved === true);
          return this.json(res, ok ? 200 : 404, ok ? { ok } : { ok, error: 'No such pending action' });
        }
        case '/api/propose':
          try {
            return this.json(res, 200, { ok: true, action: await this.controller.proposeAction(String(body.instruction || '')) });
          } catch (err) {
            return this.json(res, 400, { ok: false, error: (err as Error).message });
          }
        case '/api/task':
          try {
            this.startTask(String(body.task || ''), body.maxSteps);
            return this.json(res, 202, { ok: true });
          } catch (err) {
            return this.json(res, 409, { ok: false, error: (err as Error).message });
          }
        case '/api/task/stop':
          return this.json(res, 200, { ok: this.controller.stopTask() });
      }
    }

    this.json(res, 404, { ok: false, error: 'Not found' });
  }

  private openEvents(res: http.ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.write(`retry: 2000\n\ndata: ${JSON.stringify({ kind: 'hello', ...this.snapshot(), log: this.log.slice(-50) })}\n\n`);
    const frame = this.controller.getLastFrame();
    if (frame) res.write(`data: ${JSON.stringify({ kind: 'frame', ...frame })}\n\n`);
    this.sseClients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    res.on('close', () => {
      clearInterval(ping);
      this.sseClients.delete(res);
    });
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('Request body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function listen(server: http.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', (err) => reject(portError(err, port, 'monitor')));
    server.listen(port, host, () => resolve());
  });
}

function portError(err: any, port: number, what: string): Error {
  if (err?.code === 'EADDRINUSE') {
    return new Error(`Port ${port} (${what}) is already in use. Pick another with --${what === 'host' ? 'port' : 'monitor-port'}.`);
  }
  return err;
}
