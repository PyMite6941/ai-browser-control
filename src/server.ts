// Local host server.
// Runs on the user's computer. Two listeners:
// 1) WebSocket (HOST_PORT) — the Chrome extension connects here to send/receive actions.
// 2) HTTP (MONITOR_PORT) — human monitoring dashboard (view state, screenshots, confirm/deny).
//
// No sign-in, no cloud account. The extension connects over localhost (or LAN)
// and is gated by ALLOWED_ORIGIN.

import http from 'http';
import fs from 'fs';
import path from 'path';
import WebSocket, { Server as WebSocketServer } from 'ws';
import { BrowserController } from './browser-controller.js';
import type {
  AIAction,
  ActionResult,
  AIConfig,
  HostConfig,
  PendingConfirmation,
} from './types.js';

const HTML_PATH = path.join(process.cwd(), 'docs', 'monitor.html');

export class HostServer {
  private config: HostConfig;
  private controller: BrowserController;
  private wss: WebSocketServer | null = null;
  private httpServer: http.Server | null = null;
  private extensionClients = new Set<WebSocket>();
  private confirmClients = new Set<WebSocket>();
  private pending = new Map<string, PendingConfirmation>();

  constructor(config: HostConfig) {
    this.config = config;
    this.controller = new BrowserController(`http://localhost:9222`, config);
    this.controller.on('status', (e) => this.handleControllerEvent({ kind: 'status', ...e }));
    this.controller.on('action', (e) => this.handleControllerEvent({ kind: 'action', ...e }));
    this.controller.on('screenshot', (e) => this.handleControllerEvent({ kind: 'screenshot', ...e }));
    this.controller.on('confirm', (e) => this.handleControllerEvent({ kind: 'confirm', ...e }));
    this.controller.on('error', (e) => this.handleControllerEvent({ kind: 'error', ...e }));
  }

  async start(): Promise<void> {
    await this.controller.start();

    // WebSocket for the extension.
    this.wss = new WebSocketServer({ port: this.config.port });
    this.wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
      const origin = req.headers.origin || '';
      if (!this.isAllowedOrigin(origin)) {
        ws.close(1008, 'Origin not allowed');
        return;
      }
      this.extensionClients.add(ws);
      ws.on('message', (raw: Buffer) => this.onExtensionMessage(ws, raw));
      ws.on('close', () => this.extensionClients.delete(ws));
      ws.on('error', () => this.extensionClients.delete(ws));
      this.send(ws, { kind: 'hello', role: 'extension', running: this.controller.isRunning() });
    });

    // HTTP monitor + confirmation endpoint.
    this.httpServer = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => this.handleHTTP(req, res));
    await new Promise<void>((resolve, reject) => {
      this.httpServer!.listen(this.config.monitorPort, () => {
        resolve();
      });
    });

    console.log(`[ai-browser-control] host WS on :${this.config.port}`);
    console.log(`[ai-browser-control] monitor HTTP on :${this.config.monitorPort}`);
    console.log(`[ai-browser-control] AI-managed tab: ${this.controller.getSession()?.url || 'starting...'}`);
  }

  async stop(): Promise<void> {
    await this.controller.stop();
    this.wss?.close();
    this.httpServer?.close();
  }

  setAIConfig(aiConfig: AIConfig): void {
    this.controller.setAIConfig(aiConfig);
  }

  private isAllowedOrigin(origin: string): boolean {
    if (!this.config.allowedOrigin) return true;
    if (this.config.allowedOrigin === '*') return true;
    return origin === this.config.allowedOrigin || origin.startsWith('chrome-extension://');
  }

  private onExtensionMessage(ws: WebSocket, raw: Buffer): void {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      this.send(ws, { kind: 'error', error: 'Invalid JSON' });
      return;
    }

    switch (msg.kind) {
      case 'action': {
        const action = msg.action as AIAction;
        this.controller.execute(action).then((result) => {
          this.send(ws, { kind: 'result', requestId: msg.requestId, result });
        }).catch((err) => {
          this.send(ws, { kind: 'error', requestId: msg.requestId, error: String(err) });
        });
        break;
      }
      case 'propose': {
        this.controller.proposeAction(msg.instruction || '').then((action) => {
          this.send(ws, { kind: 'proposal', requestId: msg.requestId, action });
        }).catch((err) => {
          this.send(ws, { kind: 'error', requestId: msg.requestId, error: String(err) });
        });
        break;
      }
      case 'confirm':
        this.onConfirm(msg.requestId, true);
        break;
      case 'deny':
        this.onConfirm(msg.requestId, false);
        break;
      case 'state':
        this.send(ws, {
          kind: 'state',
          session: this.controller.getSession(),
          running: this.controller.isRunning(),
        });
        break;
      case 'screenshot':
        this.controller.execute({ type: 'screenshot' }).then((result) => {
          this.send(ws, { kind: 'screenshot', data: result.data });
        });
        break;
      default:
        this.send(ws, { kind: 'error', error: `Unknown kind: ${msg.kind}` });
    }
  }

  private async onConfirm(requestId: string, approved: boolean): Promise<void> {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    pending.resolved = true;

    if (approved) {
      // Re-submit the original action so it actually runs now.
      const result = await this.controller.execute(pending.action);
      pending.result = result;
      this.broadcastConfirm({ kind: 'confirmResult', requestId, approved, result });
    } else {
      pending.result = { ok: false, error: 'Denied by human' };
      this.broadcastConfirm({ kind: 'confirmResult', requestId, approved: false, result: pending.result });
    }

    this.pending.delete(requestId);
    // Notify extension clients waiting on this request.
    for (const ws of this.extensionClients) {
      this.send(ws, { kind: 'confirmResult', requestId, approved, result: pending.result });
    }
  }

  private handleControllerEvent(event: any): void {
    switch (event.kind) {
      case 'status':
        console.log(`[browser] ${event.text}`);
        break;
      case 'action':
        console.log(`[browser] ${event.action.type} -> ${event.result.ok ? 'ok' : event.result.error}`);
        break;
      case 'confirm': {
        const pending: PendingConfirmation = {
          requestId: event.requestId,
          action: event.action,
          timestamp: Date.now(),
          resolved: false,
        };
        this.pending.set(event.requestId, pending);
        // Auto-expire after 5 minutes.
        setTimeout(() => {
          if (!pending.resolved) {
            pending.resolved = true;
            pending.result = { ok: false, error: 'Confirmation timed out' };
            this.pending.delete(event.requestId);
            this.broadcastConfirm({
              kind: 'confirmResult',
              requestId: event.requestId,
              approved: false,
              result: pending.result,
            });
          }
        }, 5 * 60 * 1000);
        this.broadcastConfirm({ kind: 'confirm', requestId: event.requestId, action: event.action });
        break;
      }
      case 'screenshot':
        for (const ws of this.extensionClients) {
          this.send(ws, { kind: 'screenshot', data: event.data, url: event.url, title: event.title });
        }
        for (const ws of this.confirmClients) {
          this.send(ws, { kind: 'screenshot', data: event.data, url: event.url, title: event.title });
        }
        break;
      case 'error':
        console.error(`[browser] error: ${event.error}`);
        break;
    }
  }

  private broadcastConfirm(msg: any): void {
    const text = JSON.stringify(msg);
    for (const ws of this.confirmClients) this.send(ws, text);
    for (const ws of this.extensionClients) this.send(ws, text);
  }

  private send(ws: WebSocket, msg: any): void {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(msg));
      } catch {}
    }
  }

  // ---------- HTTP monitor ----------

  private async handleHTTP(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '', `http://localhost:${this.config.monitorPort}`);
    const pathname = url.pathname;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Serve the monitor UI.
    if (pathname === '/' || pathname === '/monitor') {
      res.setHeader('Content-Type', 'text/html');
      let html: string;
      try {
        html = fs.readFileSync(HTML_PATH, 'utf8');
      } catch {
        html = this.fallbackMonitorHTML();
      }
      // Inject the monitor port + host port into the page.
      html = html.replace('__MONITOR_PORT__', String(this.config.monitorPort))
        .replace('__HOST_PORT__', String(this.config.port));
      res.writeHead(200);
      res.end(html);
      return;
    }

    // JSON API endpoints.
    if (pathname === '/api/state') {
      res.setHeader('Content-Type', 'application/json');
      res.writeHead(200);
      res.end(JSON.stringify({
        running: this.controller.isRunning(),
        session: this.controller.getSession(),
      }));
      return;
    }

    if (pathname === '/api/pending') {
      res.setHeader('Content-Type', 'application/json');
      res.writeHead(200);
      res.end(JSON.stringify(Array.from(this.pending.entries()).map(([id, p]) => ({
        id,
        action: p.action,
        timestamp: p.timestamp,
      }))));
      return;
    }

    if (pathname === '/api/confirm' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req as any) body += chunk;
      let parsed: any;
      try { parsed = JSON.parse(body); } catch { parsed = {}; }
      const approved = parsed.approved === true;
      await this.onConfirm(parsed.requestId, approved);
      res.setHeader('Content-Type', 'application/json');
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (pathname === '/api/action' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req as any) body += chunk;
      let parsed: any;
      try { parsed = JSON.parse(body); } catch { parsed = {}; }
      const action = parsed.action as AIAction;
      this.controller.execute(action).then((result) => {
        res.setHeader('Content-Type', 'application/json');
        res.writeHead(200);
        res.end(JSON.stringify(result));
      }).catch((err) => {
        res.setHeader('Content-Type', 'application/json');
        res.writeHead(500);
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      });
      return;
    }

    res.writeHead(404);
    res.end('not found');
  }

  private fallbackMonitorHTML(): string {
    return `<!doctype html><html><head><meta charset="utf-8"><title>AI Browser Control Monitor</title></head>
<body style="font-family:sans-serif;background:#101827;color:#edf2f7;padding:24px">
<h1>AI Browser Control Monitor</h1>
<div id="status">Loading...</div>
<img id="shot" style="max-width:100%;border:1px solid #28374c;margin-top:12px" />
<script>
const MONITOR_PORT = __MONITOR_PORT__;
async function load(){
  const s = document.getElementById('status');
  const shot = document.getElementById('shot');
  try{
    const r = await fetch('http://localhost:'+MONITOR_PORT+'/api/state');
    const j = await r.json();
    s.textContent = 'Running: '+j.running+' | '+ (j.session?.url||'—');
  }catch(e){ s.textContent = 'Monitor unavailable'; }
  setTimeout(load, 2000);
}
load();
</script></body></html>`;
  }
}
