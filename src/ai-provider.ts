// OpenAI-compatible chat-completions provider. Works with OpenAI and with
// local servers that expose /v1/chat/completions (Ollama, LM Studio,
// llama.cpp, vLLM, text-generation-webui).

import { describeAction, parseModelAction } from './policy.js';
import type { AIAction, AIConfig, PageState, TaskStep } from './types.js';

export interface ProposeInput {
  task: string;
  state: PageState;
  history: TaskStep[];
  signal?: AbortSignal;
}

export interface AIProvider {
  propose(input: ProposeInput): Promise<AIAction>;
}

export const SYSTEM_PROMPT = `You control one web browser tab to complete the user's task.
Each turn you get the task, the steps taken so far, and the current page.
Reply with exactly ONE JSON object and nothing else. Valid actions:
{"type":"navigate","url":"https://example.com","reason":"..."}
{"type":"click","selector":"<css selector>","reason":"..."}
{"type":"type","selector":"<css selector>","text":"text to enter","reason":"..."}
{"type":"press","key":"Enter","reason":"..."}   (Enter, Tab, Escape, ArrowDown, ArrowUp, Backspace, PageDown, or one character)
{"type":"scroll","direction":"down","reason":"..."}
{"type":"back","reason":"..."}
{"type":"wait","ms":1000,"reason":"..."}
{"type":"done","text":"<answer or summary for the user>","reason":"..."}
Rules:
- Prefer selectors from the "Interactive elements" list; they are exact.
- "type" replaces the field's current value. Press Enter afterwards to submit a search.
- When the task is complete, or impossible, reply with "done" and explain in "text".
- Never enter passwords, payment details or personal data unless the task explicitly provides them.`;

/** Render the per-step user message. Exported for tests. */
export function buildStepPrompt(input: ProposeInput, maxTextChars = 6000): string {
  const { task, state, history } = input;
  const lines: string[] = [`Task: ${task}`, ''];
  if (history.length) {
    lines.push('Steps so far:');
    for (const s of history.slice(-12)) {
      const outcome = s.result.ok ? 'ok' : `FAILED: ${s.result.error}`;
      lines.push(`${s.step}. ${describeAction(s.action)} -> ${outcome}`);
    }
    lines.push('');
  }
  lines.push(`Current page: ${state.url || 'about:blank'}`);
  lines.push(`Title: ${state.title || '(none)'}`);
  if (state.elements.length) {
    lines.push('', 'Interactive elements (selector | tag | text):');
    for (const el of state.elements) {
      lines.push(`${el.selector} | ${el.tag}${el.role ? `[${el.role}]` : ''} | ${el.text}`);
    }
  }
  const text = state.text.length > maxTextChars ? `${state.text.slice(0, maxTextChars)} …` : state.text;
  lines.push('', 'Visible text:', text || '(empty page)', '', 'Reply with one JSON action.');
  return lines.join('\n');
}

export class OpenAICompatibleProvider implements AIProvider {
  constructor(private config: AIConfig, private timeoutMs = 120_000) {
    if (!config.baseUrl) throw new Error('AI config needs baseUrl');
    if (!config.model) throw new Error('AI config needs model');
  }

  async propose(input: ProposeInput): Promise<AIAction> {
    const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildStepPrompt(input) },
    ];

    // One retry: show the model its malformed reply and the validation error.
    for (let attempt = 0; attempt < 2; attempt++) {
      const content = await this.complete(messages, input.signal);
      const parsed = parseModelAction(content);
      if (parsed.ok) return parsed.action;
      messages.push({ role: 'assistant', content });
      messages.push({
        role: 'user',
        content: `That reply was rejected: ${parsed.error}. Reply with exactly one valid JSON action object.`,
      });
      if (attempt === 1) throw new Error(`Model did not return a valid action: ${parsed.error}`);
    }
    throw new Error('unreachable');
  }

  private async complete(messages: object[], signal?: AbortSignal): Promise<string> {
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: this.config.model,
        temperature: this.config.temperature ?? 0.2,
        max_tokens: this.config.maxTokens ?? 400,
        messages,
      }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`AI provider error ${res.status}: ${body.slice(0, 500)}`);
    }
    const json: any = await res.json();
    const content = json?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('AI provider returned no message content');
    return content;
  }
}

export function createProvider(config: AIConfig): AIProvider {
  // Every supported provider speaks the OpenAI chat-completions protocol.
  return new OpenAICompatibleProvider(config);
}
