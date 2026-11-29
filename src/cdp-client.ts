// Chrome DevTools Protocol client over WebSocket.
//
// Connects to a Chrome instance launched with --remote-debugging-port and
// exposes a small, typed command surface: create an AI-managed tab, navigate,
// click, type, press keys, screenshot, and read page state.

import WebSocket from 'ws';
import type { AIAction, ActionResult } from './types.js';

export type CDPEventListener = (method: string, params: any) => void;

interface PendingCommand {
  resolve: (result: any) => void;
  reject: (err: Error) => void;
}

export class CDPClient {
  private ws: WebSocket | null = null;
  private url: string;
  private listeners = new Set<CDPEventListener>();
  private pending = new Map<number, PendingCommand>();
  private nextId = 1;
  private connected = false;
  private connectResolve?: (value: void) => void;
  private connectReject?: (err: Error) => void;

  constructor(wsUrl: string) {
    this.url = wsUrl;
  }

  connect(): Promise<void> {
    if (this.connected && this.ws) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
      this.ws = new WebSocket(this.url);
      this.ws.on('open', () => {
        this.connected = true;
        this.connectResolve?.();
      });
      this.ws.on('message', (raw) => this.onMessage(raw as Buffer));
      this.ws.on('error', (err) => {
        this.connectReject?.(err);
      });
      this.ws.on('close', () => {
        this.connected = false;
        this.ws = null;
      });
    });
  }

  private onMessage(raw: Buffer): void {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    // Incoming event (no id) -> fan out to listeners.
    if (msg.id === undefined && msg.method) {
      for (const fn of this.listeners) fn(msg.method, msg.params);
      return;
    }

    // Response to a command we sent.
    const id = msg.id;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (msg.error) {
      pending.reject(new Error(msg.error.message || String(msg.error)));
    } else {
      pending.resolve(msg.result);
    }
  }

  on(eventListener: CDPEventListener): void {
    this.listeners.add(eventListener);
  }

  off(eventListener: CDPEventListener): void {
    this.listeners.delete(eventListener);
  }

  private send(method: string, params: any = {}): Promise<any> {
    if (!this.connected || !this.ws) {
      return Promise.reject(new Error('CDP not connected'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws!.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  close(): void {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.connected = false;
  }

  // ---------- typed CDP surface ----------

  async getTargets(): Promise<any[]> {
    const result = await this.send('Target.getTargets');
    return result.targetInfos || [];
  }

  async createTab(url: string = 'about:blank'): Promise<{ targetId: string }> {
    return this.send('Target.createTarget', { url, newWindow: false });
  }

  async attachToTarget(targetId: string): Promise<{ sessionId: string }> {
    return this.send('Target.attachToTarget', { targetId, flatten: true });
  }

  async activateTarget(targetId: string): Promise<void> {
    await this.send('Target.activateTarget', { targetId });
  }

  async closeTarget(targetId: string): Promise<void> {
    await this.send('Target.closeTarget', { targetId });
  }

  // Session-scoped commands (require a sessionId from attachToTarget).
  async sendSession(sessionId: string, method: string, params: any = {}): Promise<any> {
    return this.send('Target.dispatchMessageToSession', { sessionId, message: JSON.stringify({ id: 0, method, params }) });
  }

  async navigate(sessionId: string, url: string): Promise<any> {
    return this.sendSession(sessionId, 'Page.navigate', { url });
  }

  async getFrameTree(sessionId: string): Promise<any> {
    return this.sendSession(sessionId, 'Page.getFrameTree');
  }

  async click(sessionId: string, selector: string): Promise<any> {
    // Resolve selector to a DOM node, then dispatch click.
    const node = await this.resolveSelector(sessionId, selector);
    if (!node) throw new Error(`Selector not found: ${selector}`);
    const { backendNodeId } = node;
    const box = await this.sendSession(sessionId, 'DOM.getContentQuads', { backendNodeId });
    const quads = box.quads || [];
    if (quads.length === 0) throw new Error(`No layout quads for ${selector}`);
    const q = quads[0];
    const cx = (q[0] + q[2] + q[4] + q[6]) / 4;
    const cy = (q[1] + q[3] + q[5] + q[7]) / 4;
    await this.sendSession(sessionId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: cx,
      y: cy,
      button: 'left',
      clickCount: 1,
    });
    await this.sendSession(sessionId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: cx,
      y: cy,
      button: 'left',
      clickCount: 1,
    });
    return { x: cx, y: cy };
  }

  async typeText(sessionId: string, selector: string, text: string): Promise<any> {
    const node = await this.resolveSelector(sessionId, selector);
    if (!node) throw new Error(`Selector not found: ${selector}`);
    await this.sendSession(sessionId, 'DOM.focus', { nodeId: node.nodeId });
    await this.sendSession(sessionId, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      windowsVirtualKeyCode: 0,
      nativeVirtualKeyCode: 0,
      text,
      unmodifiedText: text,
    });
    for (let i = 0; i < text.length; i++) {
      await this.sendSession(sessionId, 'Input.dispatchKeyEvent', {
        type: 'char',
        windowsVirtualKeyCode: 0,
        nativeVirtualKeyCode: 0,
        text: text[i],
        unmodifiedText: text[i],
      });
    }
    return { text };
  }

  async pressKey(sessionId: string, key: string): Promise<any> {
    await this.sendSession(sessionId, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      windowsVirtualKeyCode: 0,
      nativeVirtualKeyCode: 0,
      key,
      unmodifiedText: key.length === 1 ? key : '',
    });
    await this.sendSession(sessionId, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      windowsVirtualKeyCode: 0,
      nativeVirtualKeyCode: 0,
      key,
      unmodifiedText: key.length === 1 ? key : '',
    });
    return { key };
  }

  async screenshot(sessionId: string): Promise<string> {
    const result = await this.sendSession(sessionId, 'Page.captureScreenshot', {
      format: 'png',
      quality: 80,
    });
    return result.data as string;
  }

  async getState(sessionId: string): Promise<{ url: string; title: string; text: string }> {
    const [page, tree] = await Promise.all([
      this.sendSession(sessionId, 'Page.getNavigationHistory'),
      this.sendSession(sessionId, 'DOM.getDocument', { depth: -1, pierce: true }),
    ]);
    let title = '';
    let url = '';
    try {
      const entries = (page.entries || []) as any[];
      const current = entries.find((e: any) => e.current) || entries[entries.length - 1];
      url = current?.url || '';
      title = current?.title || '';
    } catch {}
    const root = tree.root || {};
    const text = this.extractText(root) || '';
    return { url, title, text: text.slice(0, 20000) };
  }

  private async resolveSelector(sessionId: string, selector: string): Promise<any> {
    const doc = await this.sendSession(sessionId, 'DOM.getDocument', {
      depth: 0,
      pierce: false,
    });
    const root = doc.root || doc;
    if (!root) return null;
    const res = await this.sendSession(sessionId, 'DOM.querySelector', {
      nodeId: root.nodeId,
      selector,
    });
    return res.node || null;
  }

  private extractText(node: any, out: string[] = []): string {
    if (!node) return '';
    if (node.nodeType === 3 && node.nodeValue) out.push(node.nodeValue);
    if (node.nodeType === 1 && node.localName === 'BR') out.push('\n');
    if (node.children) {
      for (const child of node.children) this.extractText(child, out);
    }
    return out.join('').replace(/\s+/g, ' ').trim();
  }
}
