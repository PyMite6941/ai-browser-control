// Shared types for AI Browser Control.

export type AIActionType =
  | 'navigate'
  | 'click'
  | 'type'
  | 'press'
  | 'screenshot'
  | 'getState'
  | 'wait'
  | 'confirm'
  | 'deny';

export interface AIAction {
  type: AIActionType;
  url?: string;
  selector?: string;
  text?: string;
  key?: string;
  ms?: number;
  reason?: string; // human-readable why the AI wants this
  requestId?: string; // for confirm/deny round-trips
}

export interface ActionResult {
  ok: boolean;
  requestId?: string;
  data?: any;
  error?: string;
  screenshot?: string; // base64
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
  port: number;
  monitorPort: number;
  allowedOrigin: string;
  allowedUrls: string[];
  confirmActions: string[];
}

export interface PendingConfirmation {
  requestId: string;
  action: AIAction;
  timestamp: number;
  resolved: boolean;
  result?: ActionResult;
}
