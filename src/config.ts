// Turns CLI flags + environment variables into host and AI config.
// Flags win over env vars; env vars win over defaults.

import fs from 'fs';
import type { AIConfig, HostConfig } from './types.js';

export interface CliOptions {
  host: HostConfig;
  ai?: AIConfig;
  launch: 'auto' | 'always' | 'never';
  headless: boolean;
  profileDir?: string;
  task?: string;
  help: boolean;
  version: boolean;
}

export const HELP = `ai-browser-control — let an AI drive a dedicated Chrome tab, with a human in the loop.

Usage: ai-browser-control [options]

Options:
  --port <n>               Extension WebSocket port            (HOST_PORT, default 8765)
  --monitor-port <n>       Monitor dashboard port              (MONITOR_PORT, default 8766)
  --bind <host>            Interface to listen on              (BIND_HOST, default 127.0.0.1)
  --cdp <url>              Chrome DevTools endpoint            (CDP_URL, default http://127.0.0.1:9222)
  --launch                 Always launch a new Chrome
  --no-launch              Never launch Chrome; fail if --cdp is unreachable
                           (default: launch only when nothing answers at --cdp)
  --headless               Launch Chrome headless
  --profile <dir>          Chrome profile dir for --launch     (CHROME_PROFILE_DIR)
  --allowed-origin <o>     Extension origin(s) allowed         (ALLOWED_ORIGIN, default chrome-extension://*)
  --allowed-urls <list>    Comma-separated URL patterns        (ALLOWED_URLS, default *)
  --confirm-actions <list> Actions needing approval            (CONFIRM_ACTIONS, default submit)
                           navigate, click, type, press, scroll, back, submit, all, none
  --max-steps <n>          Step budget for one AI task         (MAX_STEPS, default 25)
  --ai-config <file>       JSON file with provider/baseUrl/apiKey/model
  --task "<text>"          Run one AI task, print the result, and exit
  -h, --help               Show this help
  -v, --version            Show the version

AI provider (env): AI_PROVIDER, AI_BASE_URL, AI_API_KEY, AI_MODEL, AI_TEMPERATURE, AI_MAX_TOKENS.
A .env file in the current directory is loaded automatically.`;

function list(v: string | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

function port(v: string | undefined, name: string, fallback: number): number {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} must be a port number (1-65535), got "${v}"`);
  return n;
}

export function parseCli(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const flags: Record<string, string> = {};
  const bools = new Set<string>();
  const VALUE_FLAGS = new Set([
    'port', 'monitor-port', 'bind', 'cdp', 'profile', 'allowed-origin', 'allowed-urls',
    'confirm-actions', 'max-steps', 'ai-config', 'task',
  ]);
  const BOOL_FLAGS = new Set(['launch', 'no-launch', 'headless', 'help', 'version']);

  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === '-h') a = '--help';
    if (a === '-v') a = '--version';
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`);
    let name = a.slice(2);
    let value: string | undefined;
    const eq = name.indexOf('=');
    if (eq !== -1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (BOOL_FLAGS.has(name)) {
      bools.add(name);
    } else if (VALUE_FLAGS.has(name)) {
      if (value === undefined) {
        value = argv[++i];
        if (value === undefined) throw new Error(`--${name} needs a value`);
      }
      flags[name] = value;
    } else {
      throw new Error(`Unknown option: --${name} (see --help)`);
    }
  }

  const maxSteps = Number(flags['max-steps'] ?? env.MAX_STEPS ?? 25);
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new Error('--max-steps must be a positive integer');

  const host: HostConfig = {
    port: port(flags.port ?? env.HOST_PORT, '--port', 8765),
    monitorPort: port(flags['monitor-port'] ?? env.MONITOR_PORT, '--monitor-port', 8766),
    bindHost: flags.bind ?? env.BIND_HOST ?? '127.0.0.1',
    cdpUrl: flags.cdp ?? env.CDP_URL ?? 'http://127.0.0.1:9222',
    allowedOrigin: flags['allowed-origin'] ?? env.ALLOWED_ORIGIN ?? 'chrome-extension://*',
    allowedUrls: list(flags['allowed-urls'] ?? env.ALLOWED_URLS) ?? ['*'],
    confirmActions: list(flags['confirm-actions'] ?? env.CONFIRM_ACTIONS) ?? ['submit'],
    maxSteps,
  };
  if (host.port === host.monitorPort) throw new Error('--port and --monitor-port must differ');
  if (!host.allowedUrls.length) host.allowedUrls = ['*'];

  let ai: AIConfig | undefined;
  if (flags['ai-config']) {
    let parsed: any;
    try {
      parsed = JSON.parse(fs.readFileSync(flags['ai-config'], 'utf8'));
    } catch (err) {
      throw new Error(`Could not read --ai-config ${flags['ai-config']}: ${(err as Error).message}`);
    }
    if (!parsed?.baseUrl || !parsed?.model) throw new Error('--ai-config file needs at least "baseUrl" and "model"');
    ai = { provider: 'openai-compatible', apiKey: '', ...parsed };
  } else if (env.AI_BASE_URL && env.AI_MODEL) {
    ai = {
      provider: (env.AI_PROVIDER as AIConfig['provider']) || 'openai-compatible',
      baseUrl: env.AI_BASE_URL,
      apiKey: env.AI_API_KEY || '',
      model: env.AI_MODEL,
      temperature: env.AI_TEMPERATURE ? Number(env.AI_TEMPERATURE) : undefined,
      maxTokens: env.AI_MAX_TOKENS ? Number(env.AI_MAX_TOKENS) : undefined,
    };
  }

  const launch = bools.has('launch') ? 'always' : bools.has('no-launch') ? 'never' : 'auto';
  if (bools.has('launch') && bools.has('no-launch')) throw new Error('Use either --launch or --no-launch, not both');

  return {
    host,
    ai,
    launch,
    headless: bools.has('headless'),
    profileDir: flags.profile ?? env.CHROME_PROFILE_DIR,
    task: flags.task,
    help: bools.has('help'),
    version: bools.has('version'),
  };
}
