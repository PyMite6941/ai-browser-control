import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { parseCli } from '../src/config.js';

describe('parseCli', () => {
  it('uses safe defaults', () => {
    const o = parseCli([], {});
    expect(o.host).toMatchObject({
      port: 8765,
      monitorPort: 8766,
      bindHost: '127.0.0.1',
      cdpUrl: 'http://127.0.0.1:9222',
      allowedOrigin: 'chrome-extension://*',
      allowedUrls: ['*'],
      confirmActions: ['submit'],
      maxSteps: 25,
    });
    expect(o.ai).toBeUndefined();
    expect(o.launch).toBe('auto');
  });

  it('reads env vars, and flags override them', () => {
    const env = {
      HOST_PORT: '9000',
      MONITOR_PORT: '9001',
      ALLOWED_URLS: 'example.com, wikipedia.org',
      CONFIRM_ACTIONS: 'all',
      AI_BASE_URL: 'http://localhost:11434/v1',
      AI_MODEL: 'llama3.1',
    };
    const o = parseCli(['--port=9100', '--confirm-actions', 'click,type', '--no-launch'], env);
    expect(o.host.port).toBe(9100);
    expect(o.host.monitorPort).toBe(9001);
    expect(o.host.allowedUrls).toEqual(['example.com', 'wikipedia.org']);
    expect(o.host.confirmActions).toEqual(['click', 'type']);
    expect(o.ai).toMatchObject({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1', apiKey: '' });
    expect(o.launch).toBe('never');
  });

  it('loads --ai-config files', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'abc-')), 'ai.json');
    fs.writeFileSync(file, JSON.stringify({ baseUrl: 'http://x/v1', model: 'm', apiKey: 'k' }));
    expect(parseCli(['--ai-config', file], {}).ai).toMatchObject({ baseUrl: 'http://x/v1', model: 'm', apiKey: 'k' });
  });

  it('rejects bad input with clear errors', () => {
    expect(() => parseCli(['--port', 'abc'], {})).toThrow(/port number/);
    expect(() => parseCli(['--port', '8000', '--monitor-port', '8000'], {})).toThrow(/must differ/);
    expect(() => parseCli(['--bogus'], {})).toThrow(/Unknown option/);
    expect(() => parseCli(['--task'], {})).toThrow(/needs a value/);
    expect(() => parseCli(['--launch', '--no-launch'], {})).toThrow(/either/);
    expect(() => parseCli(['--ai-config', 'does-not-exist.json'], {})).toThrow(/Could not read/);
  });

  it('parses help/version flags', () => {
    expect(parseCli(['-h'], {}).help).toBe(true);
    expect(parseCli(['--version'], {}).version).toBe(true);
  });
});
