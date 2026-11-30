// Minimal Chrome DevTools Protocol client.
//
// Connects to the browser-level WebSocket of a Chrome started with
// --remote-debugging-port and speaks CDP with flat sessions: every command can
// carry a `sessionId`, so one socket drives the browser and any attached tab.

import WebSocket from 'ws';

export type CDPEventListener = (method: string, params: any, sessionId?: string) => void;

interface PendingCommand {
  resolve: (result: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Resolve a CDP endpoint to its browser WebSocket URL.
 * Accepts `ws://…` (used as is) or an HTTP endpoint such as
 * `http://127.0.0.1:9222`, which is queried at `/json/version`.
 */
export async function resolveBrowserWsUrl(endpoint: string): Promise<string> {
  if (/^wss?:\/\//i.test(endpoint)) return endpoint;
  const base = endpoint.replace(/\/+$/, '');
  let res: Response;
  try {
    res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(5000) });
  } catch (err) {
    throw new Error(
      `Cannot reach Chrome at ${base}. Start Chrome with --remote-debugging-port ` +
        `(and a separate --user-data-dir), or run the CLI with --launch. ` +
        `(${(err as Error).message})`,
    );
  }
  if (!res.ok) throw new Error(`Chrome endpoint ${base}/json/version answered ${res.status}`);
  const info = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!info.webSocketDebuggerUrl) {
    throw new Error(`Chrome endpoint ${base} did not report a webSocketDebuggerUrl`);
  }
  return info.webSocketDebuggerUrl;
}

export class CDPClient {
  private ws: WebSocket | null = null;
  private listeners = new Set<CDPEventListener>();
  private closeListeners = new Set<() => void>();
  private pending = new Map<number, PendingCommand>();
  private nextId = 1;

  /** @param endpoint `http://127.0.0.1:9222` or a browser `ws://` URL. */
  constructor(private endpoint: string, private timeoutMs = DEFAULT_TIMEOUT_MS) {}

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    const url = await resolveBrowserWsUrl(this.endpoint);
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
      ws.once('open', () => {
        this.ws = ws;
        resolve();
      });
      ws.once('error', reject);
      ws.on('message', (raw) => this.onMessage(raw.toString()));
      ws.on('close', () => {
        this.ws = null;
        this.failAll(new Error('CDP connection closed'));
        for (const fn of this.closeListeners) fn();
      });
    });
  }

  private onMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.id === undefined) {
      if (msg.method) {
        for (const fn of this.listeners) {
          try {
            fn(msg.method, msg.params, msg.sessionId);
          } catch {
            // A faulty listener must not break the protocol loop.
          }
        }
      }
      return;
    }

    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error) {
      pending.reject(new Error(`${pending.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
    } else {
      pending.resolve(msg.result ?? {});
    }
  }

  private failAll(err: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  on(listener: CDPEventListener): void {
    this.listeners.add(listener);
  }

  off(listener: CDPEventListener): void {
    this.listeners.delete(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.add(listener);
  }

  /** Send a CDP command. Pass `sessionId` to target an attached tab. */
  send<T = any>(method: string, params: Record<string, any> = {}, sessionId?: string): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP not connected'));
    }
    const id = this.nextId++;
    const payload: Record<string, any> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws!.send(JSON.stringify(payload), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  /** Resolve on the next matching event, or reject after `timeoutMs`. */
  waitForEvent(
    method: string,
    sessionId: string | undefined,
    timeoutMs: number,
    predicate: (params: any) => boolean = () => true,
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const listener: CDPEventListener = (m, params, sid) => {
        if (m !== method || (sessionId && sid !== sessionId) || !predicate(params)) return;
        clearTimeout(timer);
        this.off(listener);
        resolve(params);
      };
      const timer = setTimeout(() => {
        this.off(listener);
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      this.on(listener);
    });
  }

  close(): void {
    this.failAll(new Error('CDP client closed'));
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
