// Pure helpers: URL allow-list, confirmation gate, key mapping, and parsing /
// validating actions proposed by a model. No I/O here, so it is unit-tested.

import { ACTION_TYPES, type AIAction, type AIActionType } from './types.js';

// ---------- URL allow-list ----------

/**
 * True when `url` may be visited under `patterns`.
 *
 * Only http(s) URLs are ever allowed (plus `about:blank`), so `javascript:`,
 * `file:`, `chrome:` and `data:` URLs are always refused. Pattern forms:
 * - `*`                         everything (http/https)
 * - `example.com`               that host and all of its subdomains
 * - `*.example.com`             subdomains of example.com only
 * - `https://example.com/docs`  same origin, path starting with `/docs`
 */
export function isUrlAllowed(url: string, patterns: string[]): boolean {
  if (url === 'about:blank') return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();

  return patterns.some((raw) => {
    const p = raw.trim();
    if (!p) return false;
    if (p === '*') return true;
    if (/^https?:\/\//i.test(p)) {
      try {
        const pu = new URL(p);
        if (pu.origin !== u.origin) return false;
        const prefix = pu.pathname.replace(/\/+$/, '');
        return prefix === '' || u.pathname === prefix || u.pathname.startsWith(prefix + '/');
      } catch {
        return false;
      }
    }
    const pattern = p.toLowerCase().replace(/\/.*$/, '');
    if (pattern.startsWith('*.')) {
      const base = pattern.slice(2);
      return host.endsWith('.' + base);
    }
    return host === pattern || host.endsWith('.' + pattern);
  });
}

// ---------- confirmation gate ----------

const SUBMIT_KEYS = new Set(['enter', 'numpadenter']);

/**
 * True when `action` must wait for a human. `confirmActions` lists action
 * types, plus two aliases: `all` (every page-changing action) and `submit`
 * (pressing Enter, or clicking an element `isSubmitControl` reports as a
 * submit button). Read-only actions are never gated.
 */
export function needsConfirmation(
  action: AIAction,
  confirmActions: string[],
  isSubmitControl = false,
): boolean {
  if (READ_ONLY.has(action.type)) return false;
  const set = new Set(confirmActions.map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (set.has('none')) return false;
  if (set.has('all')) return true;
  if (set.has(action.type.toLowerCase())) return true;
  if (set.has('submit')) {
    if (action.type === 'press' && SUBMIT_KEYS.has((action.key || '').toLowerCase())) return true;
    if (action.type === 'click' && isSubmitControl) return true;
  }
  return false;
}

export const READ_ONLY = new Set<AIActionType>(['screenshot', 'getState', 'wait', 'done']);

// ---------- keys ----------

export interface KeyDefinition {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED_KEYS: Record<string, KeyDefinition> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

/** Map a key name (`Enter`, `ArrowDown`, `a`, `7`) to CDP key-event fields. */
export function keyDefinition(name: string): KeyDefinition {
  const named = NAMED_KEYS[name.trim().toLowerCase()];
  if (named) return named;
  if ([...name].length === 1) {
    const ch = name;
    const upper = ch.toUpperCase();
    if (/[a-z]/i.test(ch)) return { key: ch, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: ch };
    if (/[0-9]/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch };
    return { key: ch, code: '', keyCode: 0, text: ch };
  }
  throw new Error(`Unknown key: ${name}`);
}

// ---------- action validation ----------

export type Validated = { ok: true; action: AIAction } | { ok: false; error: string };

/** Check that an untrusted object is a well-formed action. */
export function validateAction(input: unknown): Validated {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Action must be a JSON object' };
  }
  const o = input as Record<string, unknown>;
  const type = typeof o.type === 'string' ? o.type.trim() : '';
  if (!(ACTION_TYPES as readonly string[]).includes(type)) {
    return { ok: false, error: `Unknown action type "${type}". Valid: ${ACTION_TYPES.join(', ')}` };
  }
  const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : undefined);
  const action: AIAction = { type: type as AIActionType };
  if (str('reason')) action.reason = str('reason');

  switch (action.type) {
    case 'navigate': {
      let url = str('url')?.trim();
      if (!url) return { ok: false, error: 'navigate needs "url"' };
      if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
      action.url = url;
      break;
    }
    case 'click':
      if (!str('selector')?.trim()) return { ok: false, error: 'click needs "selector"' };
      action.selector = str('selector')!.trim();
      break;
    case 'type':
      if (!str('selector')?.trim()) return { ok: false, error: 'type needs "selector"' };
      if (typeof o.text !== 'string' && typeof o.text !== 'number') {
        return { ok: false, error: 'type needs "text"' };
      }
      action.selector = str('selector')!.trim();
      action.text = String(o.text);
      if (typeof o.clear === 'boolean') action.clear = o.clear;
      break;
    case 'press':
      if (!str('key')?.trim()) return { ok: false, error: 'press needs "key"' };
      try {
        keyDefinition(str('key')!);
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
      action.key = str('key')!;
      break;
    case 'scroll':
      action.direction = o.direction === 'up' ? 'up' : 'down';
      break;
    case 'wait': {
      const ms = Number(o.ms ?? 1000);
      if (!Number.isFinite(ms) || ms < 0) return { ok: false, error: 'wait needs a non-negative "ms"' };
      action.ms = Math.min(ms, 30_000);
      break;
    }
    case 'done':
      if (str('text')) action.text = str('text');
      break;
  }
  return { ok: true, action };
}

/** Find the first balanced `{…}` in free text, skipping braces inside strings. */
export function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/** Parse a model reply into a validated action. */
export function parseModelAction(content: string): Validated {
  const json = extractJsonObject(content);
  if (!json) return { ok: false, error: 'Reply contained no JSON object' };
  let parsed: any;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    return { ok: false, error: `Reply was not valid JSON: ${(err as Error).message}` };
  }
  if (parsed && typeof parsed === 'object' && parsed.action && typeof parsed.action === 'object') {
    parsed = { reason: parsed.reason, ...parsed.action };
  }
  return validateAction(parsed);
}

/** Short one-line description of an action, for logs and the dashboard. */
export function describeAction(a: AIAction): string {
  switch (a.type) {
    case 'navigate':
      return `navigate ${a.url}`;
    case 'click':
      return `click ${a.selector}`;
    case 'type':
      return `type ${JSON.stringify(a.text)} into ${a.selector}`;
    case 'press':
      return `press ${a.key}`;
    case 'scroll':
      return `scroll ${a.direction || 'down'}`;
    case 'wait':
      return `wait ${a.ms ?? 1000}ms`;
    case 'done':
      return `done${a.text ? `: ${a.text}` : ''}`;
    default:
      return a.type;
  }
}
