import { describe, expect, it } from 'vitest';
import {
  extractJsonObject,
  isUrlAllowed,
  keyDefinition,
  needsConfirmation,
  parseModelAction,
  validateAction,
} from '../src/policy.js';

describe('isUrlAllowed', () => {
  it('allows everything http(s) with *', () => {
    expect(isUrlAllowed('https://anything.test/x', ['*'])).toBe(true);
    expect(isUrlAllowed('http://anything.test', ['*'])).toBe(true);
  });

  it('always refuses dangerous schemes, even with *', () => {
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings', 'data:text/html,hi']) {
      expect(isUrlAllowed(url, ['*'])).toBe(false);
    }
  });

  it('always allows about:blank', () => {
    expect(isUrlAllowed('about:blank', ['example.com'])).toBe(true);
  });

  it('matches bare domains and their subdomains', () => {
    expect(isUrlAllowed('https://example.com/a', ['example.com'])).toBe(true);
    expect(isUrlAllowed('https://www.example.com/a', ['example.com'])).toBe(true);
    expect(isUrlAllowed('https://notexample.com', ['example.com'])).toBe(false);
    expect(isUrlAllowed('https://example.com.evil.test', ['example.com'])).toBe(false);
  });

  it('matches *.domain to subdomains only', () => {
    expect(isUrlAllowed('https://a.example.com', ['*.example.com'])).toBe(true);
    expect(isUrlAllowed('https://example.com', ['*.example.com'])).toBe(false);
  });

  it('matches full-URL patterns by origin and path prefix', () => {
    const p = ['https://example.com/docs'];
    expect(isUrlAllowed('https://example.com/docs', p)).toBe(true);
    expect(isUrlAllowed('https://example.com/docs/intro?x=1', p)).toBe(true);
    expect(isUrlAllowed('https://example.com/docsevil', p)).toBe(false);
    expect(isUrlAllowed('http://example.com/docs', p)).toBe(false);
    expect(isUrlAllowed('https://example.com/', p)).toBe(false);
  });

  it('refuses garbage', () => {
    expect(isUrlAllowed('not a url', ['*'])).toBe(false);
    expect(isUrlAllowed('https://x.test', [])).toBe(false);
  });
});

describe('needsConfirmation', () => {
  it('never gates read-only actions', () => {
    expect(needsConfirmation({ type: 'screenshot' }, ['all'])).toBe(false);
    expect(needsConfirmation({ type: 'getState' }, ['all'])).toBe(false);
  });

  it('gates listed types, all, and nothing with none', () => {
    expect(needsConfirmation({ type: 'click', selector: 'a' }, ['click'])).toBe(true);
    expect(needsConfirmation({ type: 'click', selector: 'a' }, ['navigate'])).toBe(false);
    expect(needsConfirmation({ type: 'scroll' }, ['all'])).toBe(true);
    expect(needsConfirmation({ type: 'click', selector: 'a' }, ['all', 'none'])).toBe(false);
  });

  it('treats submit as Enter or a click on a submit control', () => {
    expect(needsConfirmation({ type: 'press', key: 'Enter' }, ['submit'])).toBe(true);
    expect(needsConfirmation({ type: 'press', key: 'Tab' }, ['submit'])).toBe(false);
    expect(needsConfirmation({ type: 'click', selector: 'b' }, ['submit'], true)).toBe(true);
    expect(needsConfirmation({ type: 'click', selector: 'b' }, ['submit'], false)).toBe(false);
  });
});

describe('keyDefinition', () => {
  it('maps named keys', () => {
    expect(keyDefinition('Enter')).toMatchObject({ key: 'Enter', keyCode: 13, text: '\r' });
    expect(keyDefinition('arrowdown')).toMatchObject({ key: 'ArrowDown', keyCode: 40 });
  });
  it('maps single characters', () => {
    expect(keyDefinition('a')).toMatchObject({ key: 'a', code: 'KeyA', keyCode: 65, text: 'a' });
    expect(keyDefinition('7')).toMatchObject({ code: 'Digit7', text: '7' });
  });
  it('rejects unknown names', () => {
    expect(() => keyDefinition('Hyper')).toThrow(/Unknown key/);
  });
});

describe('validateAction', () => {
  it('requires the right fields per type', () => {
    expect(validateAction({ type: 'click' }).ok).toBe(false);
    expect(validateAction({ type: 'type', selector: '#q' }).ok).toBe(false);
    expect(validateAction({ type: 'press', key: 'NotAKey' }).ok).toBe(false);
    expect(validateAction({ type: 'explode' }).ok).toBe(false);
    expect(validateAction(null).ok).toBe(false);
    expect(validateAction([1]).ok).toBe(false);
  });

  it('normalises values', () => {
    const nav = validateAction({ type: 'navigate', url: 'example.com' });
    expect(nav).toEqual({ ok: true, action: { type: 'navigate', url: 'https://example.com' } });
    const wait = validateAction({ type: 'wait', ms: 999999 });
    expect(wait.ok && wait.action.ms).toBe(30000);
    const typ = validateAction({ type: 'type', selector: '#n', text: 42, extra: 'dropped' });
    expect(typ).toEqual({ ok: true, action: { type: 'type', selector: '#n', text: '42' } });
  });
});

describe('parseModelAction', () => {
  it('finds JSON inside prose and code fences', () => {
    const r = parseModelAction('Sure!\n```json\n{"type":"click","selector":"a[href=\\"/x\\"]","reason":"go {there}"}\n```');
    expect(r).toEqual({ ok: true, action: { type: 'click', selector: 'a[href="/x"]', reason: 'go {there}' } });
  });

  it('unwraps {"action": {...}}', () => {
    const r = parseModelAction('{"action":{"type":"press","key":"Enter"},"reason":"submit"}');
    expect(r).toEqual({ ok: true, action: { type: 'press', key: 'Enter', reason: 'submit' } });
  });

  it('reports bad replies instead of guessing', () => {
    expect(parseModelAction('I will click the button').ok).toBe(false);
    expect(parseModelAction('{"type": "click", }').ok).toBe(false);
  });

  it('extractJsonObject handles nested objects', () => {
    expect(extractJsonObject('x {"a":{"b":1}} y {"c":2}')).toBe('{"a":{"b":1}}');
    expect(extractJsonObject('{"unterminated": ')).toBeNull();
  });
});
