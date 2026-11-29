#!/usr/bin/env node
// AI Browser Control CLI.
// Usage:
//   npm run start            # start the local host (AI tab + extension WS + monitor)
//   npm run start -- --ai-config ./my-ai.json
//   npm run start -- --port 8765 --monitor-port 8766

import { HostServer } from './server.js';
import type { AIConfig, HostConfig } from './types.js';
import fs from 'fs';

function parseArgs(argv: string[]): { config: HostConfig; aiConfig?: AIConfig } {
  const config: HostConfig = {
    port: 8765,
    monitorPort: 8766,
    allowedOrigin: '*',
    allowedUrls: ['*'],
    confirmActions: ['submit', 'download'],
  };
  let aiConfigPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) { config.port = Number(argv[++i]); }
    else if (a === '--monitor-port' && argv[i + 1]) { config.monitorPort = Number(argv[++i]); }
    else if (a === '--allowed-origin' && argv[i + 1]) { config.allowedOrigin = argv[++i]; }
    else if (a === '--allowed-urls' && argv[i + 1]) { config.allowedUrls = argv[++i].split(','); }
    else if (a === '--confirm-actions' && argv[i + 1]) { config.confirmActions = argv[++i].split(','); }
    else if (a === '--ai-config' && argv[i + 1]) { aiConfigPath = argv[++i]; }
  }

  let aiConfig: AIConfig | undefined;
  if (aiConfigPath) {
    const raw = fs.readFileSync(aiConfigPath, 'utf8');
    aiConfig = JSON.parse(raw);
  } else {
    // Fall back to env vars.
    const provider = process.env.AI_PROVIDER || 'openai-compatible';
    if (provider && process.env.AI_BASE_URL && process.env.AI_API_KEY && process.env.AI_MODEL) {
      aiConfig = {
        provider: provider as any,
        baseUrl: process.env.AI_BASE_URL,
        apiKey: process.env.AI_API_KEY,
        model: process.env.AI_MODEL,
        temperature: process.env.AI_TEMPERATURE ? Number(process.env.AI_TEMPERATURE) : 0.2,
        maxTokens: process.env.AI_MAX_TOKENS ? Number(process.env.AI_MAX_TOKENS) : 400,
      };
    }
  }

  return { config, aiConfig };
}

async function main() {
  const { config, aiConfig } = parseArgs(process.argv.slice(2));
  const server = new HostServer(config);
  if (aiConfig) server.setAIConfig(aiConfig);

  await server.start();

  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  for (const sig of signals) {
    process.on(sig, async () => {
      console.log(`\n${sig} received, shutting down...`);
      await server.stop();
      process.exit(0);
    });
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
