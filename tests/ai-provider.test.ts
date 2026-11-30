import http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildStepPrompt, OpenAICompatibleProvider } from '../src/ai-provider.js';
import type { PageState } from '../src/types.js';

const state: PageState = {
  url: 'https://example.com/',
  title: 'Example',
  text: 'Hello world',
  elements: [{ selector: '[data-abc-id="1"]', tag: 'input:search', text: 'Search' }],
};

describe('buildStepPrompt', () => {
  it('includes the task, history, elements and text', () => {
    const p = buildStepPrompt({
      task: 'find stuff',
      state,
      history: [{ step: 1, action: { type: 'click', selector: '#x' }, result: { ok: false, error: 'nope' } }],
    });
    expect(p).toContain('Task: find stuff');
    expect(p).toContain('1. click #x -> FAILED: nope');
    expect(p).toContain('[data-abc-id="1"] | input:search | Search');
    expect(p).toContain('Hello world');
  });
});

describe('OpenAICompatibleProvider', () => {
  let server: http.Server;
  let baseUrl: string;
  const replies: string[] = [];
  const requests: any[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
        const content = replies.shift() ?? '';
        if (content === '!500') {
          res.writeHead(500);
          res.end('boom');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('posts to /chat/completions and parses the action', async () => {
    replies.push('{"type":"type","selector":"[data-abc-id=\\"1\\"]","text":"cats"}');
    const p = new OpenAICompatibleProvider({ provider: 'ollama', baseUrl, apiKey: 'k', model: 'm' });
    const action = await p.propose({ task: 't', state, history: [] });
    expect(action).toEqual({ type: 'type', selector: '[data-abc-id="1"]', text: 'cats' });
    const req = requests.at(-1);
    expect(req.url).toBe('/v1/chat/completions');
    expect(req.auth).toBe('Bearer k');
    expect(req.body.model).toBe('m');
    expect(req.body.messages[0].role).toBe('system');
  });

  it('retries once with the validation error, then succeeds', async () => {
    replies.push('I think I should click', '{"type":"done","text":"ok"}');
    const p = new OpenAICompatibleProvider({ provider: 'ollama', baseUrl, apiKey: '', model: 'm' });
    const action = await p.propose({ task: 't', state, history: [] });
    expect(action).toEqual({ type: 'done', text: 'ok' });
    const retry = requests.at(-1);
    expect(retry.auth).toBeUndefined();
    expect(retry.body.messages.at(-1).content).toMatch(/rejected/);
  });

  it('fails after two bad replies, and on HTTP errors', async () => {
    const p = new OpenAICompatibleProvider({ provider: 'ollama', baseUrl, apiKey: '', model: 'm' });
    replies.push('nope', 'still nope');
    await expect(p.propose({ task: 't', state, history: [] })).rejects.toThrow(/valid action/);
    replies.push('!500');
    await expect(p.propose({ task: 't', state, history: [] })).rejects.toThrow(/500/);
  });
});
