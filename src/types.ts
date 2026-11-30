// Shared types for AI Browser Control.

export const ACTION_TYPES = [
  'navigate',
  'click',
  'type',
  'press',
  'scroll',
  'back',
  'screenshot',
  'getState',
  'wait',
  'done',
] as const;

export type AIActionType = (typeof ACTION_TYPES)[number];

export interface AIAction {
  type: AIActionType;
  url?: string;
  selector?: string;
  text?: string;
  key?: string;
  ms?: number;
  /** Scroll direction for `scroll`. */
  direction?: 'up' | 'down';
  /** For `type`: clear the field before typing (default true). */
  clear?: boolean;
  /** Human-readable reason the AI wants this. */
  reason?: string;
}

export interface ActionResult {
  ok: boolean;
  /** Set when the action went through the human-confirmation gate. */
  requestId?: string;
  data?: any;
  error?: string;
  url?: string;
  title?: string;
}

export interface AIConfig {
  provider: 'openai' | 'openai-compatible' | 'ollama' | 'lm-studio';
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
}

export interface BrowserSession {
  id: string;
  tabId: string;
  url: string;
  title: string;
  aiManaged: boolean;
  createdAt: number;
}

export interface HostConfig {
  /** WebSocket port the Chrome extension connects to. */
  port: number;
  /** HTTP port of the human monitor dashboard. */
  monitorPort: number;
  /**
   * Origin allowed to open the extension WebSocket. Exact origin such as
   * `chrome-extension://<id>`, or `chrome-extension://*` for any extension.
   * Web pages (http/https origins) are always rejected.
   */
  allowedOrigin: string;
  /** URL patterns the AI may visit. `*` allows everything. */
  allowedUrls: string[];
  /** Action types that need human approval first. Also `submit`, `all`. */
  confirmActions: string[];
  /** Chrome remote-debugging HTTP endpoint (default http://127.0.0.1:9222). */
  cdpUrl?: string;
  /** Interface to bind the host + monitor to (default 127.0.0.1). */
  bindHost?: string;
  /** Milliseconds before an unanswered confirmation is denied (default 5 min). */
  confirmTimeoutMs?: number;
  /** Max steps for one AI task (default 25). */
  maxSteps?: number;
}

export interface PendingConfirmation {
  requestId: string;
  action: AIAction;
  timestamp: number;
}

export interface TaskStep {
  step: number;
  action: AIAction;
  result: ActionResult;
}

export interface TaskResult {
  ok: boolean;
  summary: string;
  steps: TaskStep[];
}

/** Element summary handed to the AI so it can pick reliable selectors. */
export interface InteractiveElement {
  selector: string;
  tag: string;
  role?: string;
  text: string;
}

export interface PageState {
  url: string;
  title: string;
  text: string;
  elements: InteractiveElement[];
}
