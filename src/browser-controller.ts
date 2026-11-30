// High-level browser controller.
//
// Owns one dedicated, AI-managed Chrome tab and turns actions into CDP input.
// Every page-changing action passes the URL allow-list and, when configured,
// waits for a human to approve it. Events (for the host server / monitor):
//   status   { text }
//   action   { action, result }
//   frame    { data, mime, url, title }   live JPEG of the tab
//   confirm  { requestId, action }        an action is waiting for approval
//   resolved { requestId, approved }      a pending approval was answered
//   task     { state, task?, step?, action?, result?, summary? }

import { EventEmitter } from 'events';
import { createProvider, type AIProvider } from './ai-provider.js';
import { CDPClient } from './cdp-client.js';
import { isUrlAllowed, keyDefinition, needsConfirmation, validateAction } from './policy.js';
import type {
  AIAction,
  ActionResult,
  AIConfig,
  BrowserSession,
  HostConfig,
  PageState,
  PendingConfirmation,
  TaskResult,
  TaskStep,
} from './types.js';

export type ControllerOptions = Partial<HostConfig>;

const STAMP_ATTR = 'data-abc-id';

interface Waiter {
  pending: PendingConfirmation;
  resolve: (approved: boolean | 'timeout') => void;
  timer: NodeJS.Timeout;
}

export class BrowserController extends EventEmitter {
  private cdp: CDPClient | null = null;
  private sessionId: string | null = null;
  private session: BrowserSession | null = null;
  private provider: AIProvider | null = null;
  private waiters = new Map<string, Waiter>();
  private queue: Promise<unknown> = Promise.resolve();
  private taskAbort: AbortController | null = null;
  private frameTimer: NodeJS.Timeout | null = null;
  private capturing = false;
  private lastFrame: { data: string; mime: string; url: string; title: string } | null = null;
  readonly config: Required<Pick<HostConfig, 'allowedUrls' | 'confirmActions' | 'confirmTimeoutMs' | 'maxSteps'>>;

  constructor(private cdpUrl = 'http://127.0.0.1:9222', options: ControllerOptions = {}) {
    super();
    this.config = {
      allowedUrls: options.allowedUrls?.length ? options.allowedUrls : ['*'],
      confirmActions: options.confirmActions ?? [],
      confirmTimeoutMs: options.confirmTimeoutMs ?? 5 * 60_000,
      maxSteps: options.maxSteps ?? 25,
    };
  }

  // ---------- lifecycle ----------

  setAIConfig(aiConfig: AIConfig): void {
    this.provider = createProvider(aiConfig);
  }

  /** Use a custom provider (handy for tests or non-OpenAI backends). */
  setProvider(provider: AIProvider | null): void {
    this.provider = provider;
  }

  hasProvider(): boolean {
    return this.provider !== null;
  }

  async start(): Promise<void> {
    if (this.isRunning()) return;
    this.emitStatus('Connecting to Chrome…');
    const cdp = new CDPClient(this.cdpUrl);
    await cdp.connect();
    this.cdp = cdp;
    cdp.on((method, params, sid) => this.onCdpEvent(method, params, sid));
    cdp.onClose(() => {
      if (this.cdp !== cdp) return;
      this.markStopped('Chrome connection closed.');
    });

    // A fresh tab in its own window: we never hijack (or later close) the
    // user's tabs, and it stays the painted tab of its window, so screenshots
    // keep working while the user browses elsewhere.
    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', newWindow: true });
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    this.sessionId = sessionId;
    await this.cmd('Page.enable');
    if (!this.config.allowedUrls.includes('*')) {
      // Enforce the allow-list at the network layer so links, redirects and
      // form posts can't escape it either.
      await this.cmd('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] });
    }
    await cdp.send('Target.activateTarget', { targetId }).catch(() => {});

    this.session = { id: sessionId, tabId: targetId, url: 'about:blank', title: '', aiManaged: true, createdAt: Date.now() };
    this.emitStatus('AI-managed tab ready.');
    this.scheduleFrame(0);
  }

  async stop(): Promise<void> {
    this.stopTask();
    const cdp = this.cdp;
    const tabId = this.session?.tabId;
    this.markStopped('Stopped.');
    if (cdp) {
      if (tabId) await cdp.send('Target.closeTarget', { targetId: tabId }).catch(() => {});
      cdp.close();
    }
  }

  private markStopped(text: string): void {
    for (const id of [...this.waiters.keys()]) this.finishWaiter(id, false);
    if (this.frameTimer) clearTimeout(this.frameTimer);
    this.frameTimer = null;
    const wasRunning = this.cdp !== null;
    this.cdp = null;
    this.sessionId = null;
    this.session = null;
    if (wasRunning) this.emitStatus(text);
  }

  isRunning(): boolean {
    return this.cdp !== null && this.cdp.connected && this.sessionId !== null;
  }

  getSession(): BrowserSession | null {
    return this.session ? { ...this.session } : null;
  }

  getPending(): PendingConfirmation[] {
    return [...this.waiters.values()].map((w) => w.pending);
  }

  getLastFrame() {
    return this.lastFrame;
  }

  isTaskRunning(): boolean {
    return this.taskAbort !== null;
  }

  // ---------- actions ----------

  /**
   * Validate, gate and run one action. Resolves once the action has run, was
   * denied, or the confirmation timed out.
   */
  async execute(input: AIAction): Promise<ActionResult> {
    const v = validateAction(input);
    if (!v.ok) return { ok: false, error: v.error };
    const action = v.action;
    if (!this.isRunning()) return { ok: false, error: 'Browser controller is not running' };

    if (action.type === 'navigate' && !isUrlAllowed(action.url!, this.config.allowedUrls)) {
      return this.finish(action, { ok: false, error: `URL not allowed by ALLOWED_URLS: ${action.url}` });
    }

    let requestId: string | undefined;
    const isSubmit = action.type === 'click' && this.config.confirmActions.includes('submit')
      ? await this.isSubmitControl(action.selector!).catch(() => false)
      : false;
    if (needsConfirmation(action, this.config.confirmActions, isSubmit)) {
      requestId = `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const decision = await this.awaitConfirmation(requestId, action);
      if (decision !== true) {
        const error = decision === 'timeout' ? 'Confirmation timed out' : 'Denied by human';
        return this.finish(action, { ok: false, requestId, error });
      }
    }

    const result = await this.serialize(() => this.run(action));
    if (requestId) result.requestId = requestId;
    return this.finish(action, result);
  }

  private finish(action: AIAction, result: ActionResult): ActionResult {
    this.emit('action', { action, result });
    return result;
  }

  /** Approve or deny a pending action. Returns false if it no longer exists. */
  respond(requestId: string, approved: boolean): boolean {
    return this.finishWaiter(requestId, approved);
  }

  private awaitConfirmation(requestId: string, action: AIAction): Promise<boolean | 'timeout'> {
    return new Promise((resolve) => {
      const pending: PendingConfirmation = { requestId, action, timestamp: Date.now() };
      const timer = setTimeout(() => this.finishWaiter(requestId, 'timeout'), this.config.confirmTimeoutMs);
      this.waiters.set(requestId, { pending, resolve, timer });
      this.emit('confirm', { requestId, action });
    });
  }

  private finishWaiter(requestId: string, decision: boolean | 'timeout'): boolean {
    const w = this.waiters.get(requestId);
    if (!w) return false;
    this.waiters.delete(requestId);
    clearTimeout(w.timer);
    w.resolve(decision);
    this.emit('resolved', { requestId, approved: decision === true });
    return true;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  private async run(action: AIAction): Promise<ActionResult> {
    if (!this.isRunning()) return { ok: false, error: 'Browser controller is not running' };
    try {
      let data: any;
      switch (action.type) {
        case 'navigate':
          await this.navigate(action.url!);
          break;
        case 'click':
          data = await this.click(action.selector!);
          await this.settle();
          break;
        case 'type':
          await this.type(action.selector!, action.text ?? '', action.clear !== false);
          break;
        case 'press':
          await this.press(action.key!);
          await this.settle();
          break;
        case 'scroll':
          await this.evaluate(`window.scrollBy(0, ${action.direction === 'up' ? -1 : 1} * Math.round(innerHeight * 0.8))`);
          break;
        case 'back':
          await this.back();
          break;
        case 'screenshot':
          data = await this.screenshot('png');
          break;
        case 'getState':
          data = await this.getPageState();
          break;
        case 'wait':
          await sleep(action.ms ?? 1000);
          break;
        case 'done':
          data = action.text;
          break;
      }
      const { url, title } = await this.pageInfo();
      if (this.session) Object.assign(this.session, { url, title });
      if (!['screenshot', 'getState', 'done'].includes(action.type)) this.scheduleFrame(0);
      return { ok: true, url, title, ...(data !== undefined ? { data } : {}) };
    } catch (err) {
      this.scheduleFrame(0);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async navigate(url: string): Promise<void> {
    const loaded = this.cdp!.waitForEvent('Page.loadEventFired', this.sessionId!, 20_000);
    loaded.catch(() => {});
    const res = await this.cmd('Page.navigate', { url });
    if (res.errorText) {
      throw new Error(res.errorText === 'net::ERR_BLOCKED_BY_CLIENT'
        ? `URL not allowed by ALLOWED_URLS: ${url}`
        : `Navigation failed: ${res.errorText}`);
    }
    // Same-document navigations (e.g. #hash) report no loaderId and fire no load event.
    if (res.loaderId) await loaded.catch(() => {});
  }

  private async back(): Promise<void> {
    const h = await this.cmd('Page.getNavigationHistory');
    if (h.currentIndex <= 0) throw new Error('No previous page in history');
    await this.cmd('Page.navigateToHistoryEntry', { entryId: h.entries[h.currentIndex - 1].id });
    await this.settle();
  }

  private async click(selector: string): Promise<void> {
    const box = await this.callOnSelector<{ x: number; y: number }>(selector, `function (el) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) throw new Error('Element is not visible');
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }`);
    const base = { x: box.x, y: box.y, button: 'left', clickCount: 1 };
    await this.cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await this.cmd('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await this.cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
  }

  private async type(selector: string, text: string, clear: boolean): Promise<void> {
    await this.callOnSelector(selector, `function (el, clear) {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      el.focus();
      if (document.activeElement !== el && !el.contains(document.activeElement)) {
        throw new Error('Element cannot be focused');
      }
      if (clear) {
        if (typeof el.select === 'function') el.select();
        else document.execCommand('selectAll');
      }
      return true;
    }`, [clear]);
    if (text) {
      await this.cmd('Input.insertText', { text });
    } else if (clear) {
      await this.press('Backspace');
    }
  }

  private async press(name: string): Promise<void> {
    const k = keyDefinition(name);
    const common = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode };
    await this.cmd('Input.dispatchKeyEvent', {
      type: k.text ? 'keyDown' : 'rawKeyDown',
      ...common,
      ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}),
    });
    await this.cmd('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
  }

  private isSubmitControl(selector: string): Promise<boolean> {
    return this.callOnSelector<boolean>(selector, `function (el) {
      const c = el.closest('button, input');
      if (!c) return false;
      const type = (c.getAttribute('type') || (c.tagName === 'BUTTON' ? 'submit' : '')).toLowerCase();
      return (type === 'submit' || type === 'image') && !!c.form;
    }`);
  }

  /** Wait briefly for any navigation triggered by the last input to finish. */
  private async settle(maxMs = 8000): Promise<void> {
    await sleep(250);
    const until = Date.now() + maxMs;
    while (Date.now() < until) {
      try {
        if ((await this.evaluate('document.readyState')) === 'complete') return;
      } catch {
        // Execution context destroyed mid-navigation; retry.
      }
      await sleep(150);
    }
  }

  // ---------- page inspection ----------

  /**
   * Capture the tab. Chrome only paints the visible tab of each window, so if
   * someone opens another tab on top of the AI tab this fails fast with a
   * clear message instead of hanging.
   */
  async screenshot(format: 'png' | 'jpeg' = 'png', quality = 70, timeoutMs = 10_000): Promise<string> {
    const params: Record<string, any> = { format };
    if (format === 'jpeg') Object.assign(params, { quality, optimizeForSpeed: true });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(
        'Screenshot timed out: the AI tab is probably hidden behind another tab in its window. Switch back to it.',
      )), timeoutMs);
    });
    try {
      const res = await Promise.race([this.cmd('Page.captureScreenshot', params), timeout]);
      return res.data as string;
    } finally {
      clearTimeout(timer);
    }
  }

  /** URL, title, visible text and a numbered list of interactive elements. */
  async getPageState(): Promise<PageState> {
    if (!this.isRunning()) return { url: '', title: '', text: '', elements: [] };
    return this.evaluate(`(() => {
      const ATTR = ${JSON.stringify(STAMP_ATTR)};
      document.querySelectorAll('[' + ATTR + ']').forEach((n) => n.removeAttribute(ATTR));
      const sel = 'a[href], button, input:not([type=hidden]), textarea, select, summary, [role=button], [role=link], ' +
        '[role=textbox], [role=searchbox], [role=combobox], [role=checkbox], [role=tab], [role=menuitem], [contenteditable=""], [contenteditable=true]';
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) return false;
        const s = getComputedStyle(el);
        return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
      };
      const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      const all = [...document.querySelectorAll(sel)].filter(visible);
      const inView = (el) => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; };
      all.sort((a, b) => Number(inView(b)) - Number(inView(a)));
      const elements = all.slice(0, 80).map((el, i) => {
        el.setAttribute(ATTR, String(i + 1));
        const tag = el.tagName.toLowerCase();
        const type = el.getAttribute('type');
        let text = clean(el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') ||
          el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('name'));
        if ((tag === 'input' || tag === 'textarea') && el.getAttribute('placeholder') && !text.includes(el.getAttribute('placeholder'))) {
          text = clean(text + ' (placeholder: ' + el.getAttribute('placeholder') + ')');
        }
        if (tag === 'a') text = clean(text + ' -> ' + el.getAttribute('href'));
        return {
          selector: '[' + ATTR + '="' + (i + 1) + '"]',
          tag: type ? tag + ':' + type : tag,
          role: el.getAttribute('role') || undefined,
          text,
        };
      });
      const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 20000);
      return { url: location.href, title: document.title, text, elements };
    })()`);
  }

  private async pageInfo(): Promise<{ url: string; title: string }> {
    try {
      const t = await this.cdp!.send('Target.getTargetInfo', { targetId: this.session!.tabId });
      return { url: t.targetInfo.url, title: t.targetInfo.title };
    } catch {
      return { url: this.session?.url ?? '', title: this.session?.title ?? '' };
    }
  }

  // ---------- AI ----------

  /** Ask the configured model for the next single action toward `instruction`. */
  async proposeAction(instruction: string, history: TaskStep[] = [], signal?: AbortSignal): Promise<AIAction> {
    if (!this.provider) throw new Error('No AI provider configured. Set AI_BASE_URL, AI_API_KEY and AI_MODEL.');
    if (!this.isRunning()) throw new Error('Browser controller is not running');
    const state = await this.getPageState();
    return this.provider.propose({ task: instruction, state, history, signal });
  }

  /**
   * Let the model work on `task` step by step until it answers `done`, the
   * step budget runs out, or `stopTask()` is called. Gated actions wait for
   * the human; a denial is reported back to the model as a failed step.
   */
  async runTask(task: string, opts: { maxSteps?: number } = {}): Promise<TaskResult> {
    if (!task.trim()) throw new Error('Task is empty');
    if (this.taskAbort) throw new Error('A task is already running');
    if (!this.provider) throw new Error('No AI provider configured. Set AI_BASE_URL, AI_API_KEY and AI_MODEL.');
    const abort = new AbortController();
    this.taskAbort = abort;
    const maxSteps = opts.maxSteps ?? this.config.maxSteps;
    const steps: TaskStep[] = [];
    this.emit('task', { state: 'started', task });

    const end = (ok: boolean, summary: string): TaskResult => {
      this.taskAbort = null;
      this.emit('task', { state: ok ? 'done' : 'failed', task, summary });
      return { ok, summary, steps };
    };

    try {
      for (let step = 1; step <= maxSteps; step++) {
        if (abort.signal.aborted) return end(false, 'Stopped by human');
        this.emit('task', { state: 'thinking', task, step });
        const action = await this.proposeAction(task, steps, abort.signal);
        if (abort.signal.aborted) return end(false, 'Stopped by human');
        this.emit('task', { state: 'acting', task, step, action });
        if (action.type === 'done') {
          steps.push({ step, action, result: { ok: true, data: action.text } });
          return end(true, action.text || 'Task complete');
        }
        const result = await this.execute(action);
        steps.push({ step, action, result: stripBulk(result) });
        this.emit('task', { state: 'step', task, step, action, result: stripBulk(result) });
        if (abort.signal.aborted) return end(false, 'Stopped by human');
        if (!this.isRunning()) return end(false, 'Browser closed');
      }
      return end(false, `Stopped after ${maxSteps} steps without finishing`);
    } catch (err) {
      if (abort.signal.aborted) return end(false, 'Stopped by human');
      return end(false, err instanceof Error ? err.message : String(err));
    }
  }

  /** Stop the running task; anything it is waiting on is denied. */
  stopTask(): boolean {
    if (!this.taskAbort) return false;
    this.taskAbort.abort();
    for (const id of [...this.waiters.keys()]) this.finishWaiter(id, false);
    return true;
  }

  // ---------- CDP plumbing ----------

  private cmd(method: string, params: Record<string, any> = {}): Promise<any> {
    if (!this.cdp || !this.sessionId) return Promise.reject(new Error('Browser controller is not running'));
    return this.cdp.send(method, params, this.sessionId);
  }

  private async evaluate<T = any>(expression: string): Promise<T> {
    const res = await this.cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(exceptionMessage(res.exceptionDetails));
    return res.result.value as T;
  }

  /** Find `selector` in the page and call `fn(el, ...args)` on it. */
  private async callOnSelector<T = any>(selector: string, fn: string, args: any[] = []): Promise<T> {
    const doc = await this.cmd('Runtime.evaluate', {
      expression: `(() => { try { return document.querySelector(${JSON.stringify(selector)}); } catch (e) { throw new Error('Invalid selector: ' + ${JSON.stringify(selector)}); } })()`,
    });
    if (doc.exceptionDetails) throw new Error(exceptionMessage(doc.exceptionDetails));
    const objectId = doc.result?.objectId;
    if (!objectId) throw new Error(`No element matches selector: ${selector}`);
    try {
      const res = await this.cmd('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: fn,
        arguments: [{ objectId }, ...args.map((value) => ({ value }))],
        returnByValue: true,
        awaitPromise: true,
      });
      if (res.exceptionDetails) throw new Error(exceptionMessage(res.exceptionDetails));
      return res.result.value as T;
    } finally {
      this.cmd('Runtime.releaseObject', { objectId }).catch(() => {});
    }
  }

  private onCdpEvent(method: string, params: any, sid?: string): void {
    if (method === 'Target.detachedFromTarget' && params.sessionId === this.sessionId) {
      this.cdp?.close();
      this.markStopped('The AI-managed tab was closed.');
      return;
    }
    if (sid !== this.sessionId) return;
    if (method === 'Fetch.requestPaused') {
      const allowed = isUrlAllowed(params.request.url, this.config.allowedUrls);
      if (!allowed) this.emitStatus(`Blocked navigation to ${params.request.url} (not in ALLOWED_URLS)`);
      this.cmd(allowed ? 'Fetch.continueRequest' : 'Fetch.failRequest', allowed
        ? { requestId: params.requestId }
        : { requestId: params.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    } else if (method === 'Page.loadEventFired' || method === 'Page.navigatedWithinDocument' || method === 'Page.frameNavigated') {
      this.scheduleFrame(300);
    }
  }

  /** Debounced live frame for the monitor. */
  private scheduleFrame(delay: number): void {
    if (this.frameTimer) clearTimeout(this.frameTimer);
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
      this.captureFrame().catch(() => {});
    }, delay);
  }

  async captureFrame(): Promise<void> {
    if (!this.isRunning() || this.capturing) return;
    this.capturing = true;
    try {
      const [data, info] = await Promise.all([this.screenshot('jpeg', 70, 5000), this.pageInfo()]);
      if (this.session) Object.assign(this.session, info);
      this.lastFrame = { data, mime: 'image/jpeg', ...info };
      this.emit('frame', this.lastFrame);
    } finally {
      this.capturing = false;
    }
  }

  private emitStatus(text: string): void {
    this.emit('status', { text });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function exceptionMessage(d: any): string {
  const desc: string = d?.exception?.description || d?.text || 'Page script error';
  return desc.split('\n')[0].replace(/^(Uncaught )?Error: /, '');
}

/** Drop screenshots / page dumps from results kept in task history. */
function stripBulk(r: ActionResult): ActionResult {
  const { data, ...rest } = r;
  return typeof data === 'string' && data.length <= 500 ? r : rest;
}
