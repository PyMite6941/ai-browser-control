// High-level browser controller.
// Owns one AI-managed Chrome tab and translates AI intents into CDP actions.
// Emits events the local host server and monitor can subscribe to.

import { EventEmitter } from 'events';
import { CDPClient } from './cdp-client.js';
import type {
  AIAction,
  ActionResult,
  AIConfig,
  BrowserSession,
  HostConfig,
} from './types.js';

export type ControllerEvent =
  | { kind: 'status'; text: string }
  | { kind: 'action'; action: AIAction; result: ActionResult }
  | { kind: 'screenshot'; data: string; url: string; title: string }
  | { kind: 'confirm'; requestId: string; action: AIAction }
  | { kind: 'error'; error: string };

export class BrowserController extends EventEmitter {
  private cdp: CDPClient | null = null;
  private sessionId: string | null = null;
  private tabId: string | null = null;
  private session: BrowserSession | null = null;
  private wsUrl: string;
  private config: HostConfig;
  private aiConfig: AIConfig | null = null;
  private aiProvider: any = null;

  constructor(wsUrl: string, config: HostConfig) {
    super();
    this.wsUrl = wsUrl;
    this.config = config;
  }

  setAIConfig(aiConfig: AIConfig): void {
    this.aiConfig = aiConfig;
    this.aiProvider = this.buildProvider(aiConfig);
  }

  private buildProvider(aiConfig: AIConfig): any {
    switch (aiConfig.provider) {
      case 'openai':
      case 'openai-compatible':
      case 'ollama':
      case 'lm-studio':
        return new OpenAICompatibleProvider(aiConfig);
      default:
        return new OpenAICompatibleProvider(aiConfig);
    }
  }

  async start(): Promise<void> {
    this.emit('status', { text: 'Connecting to Chrome CDP...' });
    this.cdp = new CDPClient(this.wsUrl);
    await this.cdp.connect();

    // Listen for page events (loads, navigations) so the monitor stays current.
    this.cdp.on((method, params) => {
      if (method === 'Page.loadEventFired' || method === 'Page.navigatedWithinDocument') {
        this.refreshState().catch(() => {});
      }
    });

    const targets = await this.cdp.getTargets();
    const existing = targets.find(
      (t: any) => t.type === 'page' && t.url !== 'chrome://newtab/'
    );
    let targetId: string;
    if (existing) {
      targetId = existing.targetId;
    } else {
      const created = await this.cdp.createTab('about:blank');
      targetId = created.targetId;
    }

    await this.cdp.activateTarget(targetId);
    const attached = await this.cdp.attachToTarget(targetId);
    this.sessionId = attached.sessionId;
    this.tabId = targetId;

    const state = await this.getState();
    this.session = {
      id: targetId,
      tabId: targetId,
      url: state.url,
      title: state.title,
      aiManaged: true,
      createdAt: Date.now(),
    };

    this.emit('status', { text: `AI-managed tab ready: ${state.url}` });
    this.emit('screenshot', {
      data: await this.takeScreenshot(),
      url: state.url,
      title: state.title,
    });
  }

  async stop(): Promise<void> {
    if (this.cdp) {
      if (this.sessionId && this.tabId) {
        try {
          await this.cdp.closeTarget(this.tabId);
        } catch {}
      }
      this.cdp.close();
    }
    this.cdp = null;
    this.sessionId = null;
    this.tabId = null;
    this.session = null;
    this.emit('status', { text: 'Stopped.' });
  }

  isRunning(): boolean {
    return this.cdp != null && this.sessionId != null;
  }

  getSession(): BrowserSession | null {
    return this.session;
  }

  // Execute one AI action. Returns the result and emits events.
  async execute(action: AIAction): Promise<ActionResult> {
    if (!this.isRunning()) {
      return { ok: false, error: 'Browser controller not running' };
    }

    // Confirmation gate: some actions need human OK first.
    const needsConfirm = this.config.confirmActions.includes(action.type) ||
      this.config.confirmActions.includes('all');
    if (needsConfirm && !action.requestId) {
      const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      this.emit('confirm', { requestId, action });
      return {
        ok: false,
        requestId,
        error: 'Awaiting human confirmation',
      };
    }

    let result: ActionResult;
    try {
      switch (action.type) {
        case 'navigate':
          result = await this.doNavigate(action.url!);
          break;
        case 'click':
          result = await this.doClick(action.selector!);
          break;
        case 'type':
          result = await this.doType(action.selector!, action.text!);
          break;
        case 'press':
          result = await this.doPress(action.key!);
          break;
        case 'screenshot':
          result = await this.doScreenshot();
          break;
        case 'getState':
          result = await this.doGetState();
          break;
        case 'wait':
          await new Promise((r) => setTimeout(r, action.ms || 500));
          result = { ok: true };
          break;
        case 'confirm':
        case 'deny':
          result = { ok: true };
          break;
        default:
          result = { ok: false, error: `Unknown action: ${action.type}` };
      }
    } catch (err) {
      result = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    result.requestId = action.requestId;
    this.emit('action', { action, result });

    // After any mutating action, refresh and emit updated screenshot/state.
    if (['navigate', 'click', 'type', 'press'].includes(action.type)) {
      await this.refreshState();
    }

    return result;
  }

  // Respond to a human confirm/deny for a pending action.
  async respond(requestId: string, approved: boolean): Promise<ActionResult> {
    // The caller (server) re-submits the original action with requestId set
    // and confirm flag stripped. Here we just record resolution.
    return { ok: approved };
  }

  private async doNavigate(url: string): Promise<ActionResult> {
    // URL allow-list check.
    if (!this.isAllowed(url)) {
      return { ok: false, error: `URL not allowed: ${url}` };
    }
    if (!this.sessionId) throw new Error('No CDP session');
    await this.cdp!.navigate(this.sessionId, url);
    // Wait a tick for navigation to commit.
    await new Promise((r) => setTimeout(r, 1500));
    const state = await this.getState();
    if (this.session) {
      this.session.url = state.url;
      this.session.title = state.title;
    }
    return {
      ok: true,
      url: state.url,
      title: state.title,
      data: await this.takeScreenshot(),
    };
  }

  private async doClick(selector: string): Promise<ActionResult> {
    if (!this.sessionId) throw new Error('No CDP session');
    await this.cdp!.click(this.sessionId, selector);
    await new Promise((r) => setTimeout(r, 600));
    const state = await this.getState();
    return { ok: true, url: state.url, title: state.title, data: await this.takeScreenshot() };
  }

  private async doType(selector: string, text: string): Promise<ActionResult> {
    if (!this.sessionId) throw new Error('No CDP session');
    await this.cdp!.typeText(this.sessionId, selector, text);
    await new Promise((r) => setTimeout(r, 400));
    const state = await this.getState();
    return { ok: true, url: state.url, title: state.title, data: await this.takeScreenshot() };
  }

  private async doPress(key: string): Promise<ActionResult> {
    if (!this.sessionId) throw new Error('No CDP session');
    await this.cdp!.pressKey(this.sessionId, key);
    await new Promise((r) => setTimeout(r, 400));
    const state = await this.getState();
    return { ok: true, url: state.url, title: state.title, data: await this.takeScreenshot() };
  }

  private async doScreenshot(): Promise<ActionResult> {
    if (!this.sessionId) throw new Error('No CDP session');
    const data = await this.cdp!.screenshot(this.sessionId);
    const state = await this.getState();
    return { ok: true, url: state.url, title: state.title, data };
  }

  private async doGetState(): Promise<ActionResult> {
    const state = await this.getState();
    return { ok: true, url: state.url, title: state.title, data: state.text };
  }

  private async takeScreenshot(): Promise<string> {
    if (!this.sessionId) return '';
    return this.cdp!.screenshot(this.sessionId);
  }

  private async refreshState(): Promise<void> {
    if (!this.sessionId) return;
    const state = await this.getState();
    if (this.session) {
      this.session.url = state.url;
      this.session.title = state.title;
    }
    const data = await this.takeScreenshot();
    this.emit('screenshot', {
      data,
      url: state.url,
      title: state.title,
    });
  }

  private async getState() {
    if (!this.sessionId) return { url: '', title: '', text: '' };
    return this.cdp!.getState(this.sessionId);
  }

  private isAllowed(url: string): boolean {
    const { allowedUrls } = this.config;
    if (allowedUrls.includes('*')) return true;
    try {
      const u = new URL(url);
      return allowedUrls.some((p) => {
        if (p === '*') return true;
        try {
          const pu = new URL(p);
          return u.hostname === pu.hostname;
        } catch {
          return url.startsWith(p);
        }
      });
    } catch {
      return false;
    }
  }

  // Ask the AI provider to propose the next action given the current state.
  async proposeAction(instruction: string): Promise<AIAction> {
    if (!this.aiProvider) {
      return { type: 'getState', reason: 'No AI provider configured' };
    }
    const state = await this.getState();
    return this.aiProvider.propose(instruction, state, this.session);
  }
}

// ---------- AI provider abstraction ----------

export interface AIProvider {
  propose(instruction: string, state: any, session: BrowserSession | null): Promise<AIAction>;
}

class OpenAICompatibleProvider implements AIProvider {
  private config: AIConfig;

  constructor(config: AIConfig) {
    this.config = config;
  }

  async propose(instruction: string, state: any, session: BrowserSession | null): Promise<AIAction> {
    const system = `You are a browser-controlling AI. You operate a single AI-managed tab.
Current page: ${state.url || 'about:blank'} | ${state.title || ''}
Visible text (truncated): ${(state.text || '').slice(0, 4000)}

You MUST reply with exactly one JSON action object and nothing else. Valid actions:
- { "type": "navigate", "url": "https://..." }
- { "type": "click", "selector": "css selector" }
- { "type": "type", "selector": "css selector", "text": "text to type" }
- { "type": "press", "key": "Enter" }  (keys: Enter, Tab, Escape, ArrowDown, etc.)
- { "type": "screenshot" }
- { "type": "wait", "ms": 1000 }
- { "type": "getState" }

Be conservative. Only click visible, sensible elements. Prefer getting state before acting if unsure.
User instruction: ${instruction}`;

    const res = await fetch(`${this.config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify({
        model: this.config.model,
        temperature: this.config.temperature ?? 0.2,
        max_tokens: this.config.maxTokens ?? 400,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: instruction },
        ],
      }),
    });

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`AI provider error ${res.status}: ${txt}`);
    }

    const json = await res.json();
    const content = json.choices?.[0]?.message?.content || '';
    const action = this.parseAction(content);
    if (session) action.requestId = undefined;
    return action;
  }

  private parseAction(content: string): AIAction {
    // Extract first JSON object found in the response.
    const start = content.indexOf('{');
    const end = content.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) {
      return { type: 'getState', reason: 'Could not parse AI response' };
    }
    try {
      const parsed = JSON.parse(content.slice(start, end + 1));
      return {
        type: parsed.type || 'getState',
        url: parsed.url,
        selector: parsed.selector,
        text: parsed.text,
        key: parsed.key,
        ms: parsed.ms,
        reason: parsed.reason || 'AI-proposed action',
      };
    } catch {
      return { type: 'getState', reason: 'AI response was not valid JSON' };
    }
  }
}
