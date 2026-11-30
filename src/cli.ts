#!/usr/bin/env node
// AI Browser Control CLI. Run with --help for options.

import 'dotenv/config';
import { isCdpReachable, launchChrome, type LaunchedChrome } from './chrome-launcher.js';
import { HELP, parseCli } from './config.js';
import { HostServer } from './server.js';

async function main(): Promise<number> {
  let opts;
  try {
    opts = parseCli(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    return 2;
  }
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  if (opts.version) {
    console.log(require('../package.json').version);
    return 0;
  }

  let chrome: LaunchedChrome | undefined;
  const cdpUrl = opts.host.cdpUrl!;
  const needLaunch = opts.launch === 'always' || (opts.launch === 'auto' && !(await isCdpReachable(cdpUrl)));
  if (needLaunch) {
    let debugPort = 9222;
    try {
      debugPort = Number(new URL(cdpUrl).port) || 9222;
    } catch {}
    console.log(`[ai-browser-control] launching Chrome with remote debugging on port ${debugPort}…`);
    chrome = await launchChrome({ port: debugPort, profileDir: opts.profileDir, headless: opts.headless });
    opts.host.cdpUrl = chrome.endpoint;
  }

  const server = new HostServer(opts.host);
  if (opts.ai) server.setAIConfig(opts.ai);

  let stopping = false;
  const shutdown = async (code: number) => {
    if (stopping) return;
    stopping = true;
    await server.stop().catch(() => {});
    await chrome?.kill();
    process.exit(code);
  };
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  chrome?.process.once('exit', () => {
    if (!stopping) {
      console.log('[ai-browser-control] Chrome exited; shutting down.');
      shutdown(0);
    }
  });

  try {
    await server.start();
  } catch (err) {
    await chrome?.kill();
    throw err;
  }

  const c = opts.host;
  console.log(`[ai-browser-control] monitor:   ${server.monitorUrl}`);
  console.log(`[ai-browser-control] extension: ws://${c.bindHost === '0.0.0.0' ? '127.0.0.1' : c.bindHost}:${c.port}`);
  console.log(`[ai-browser-control] AI model:  ${opts.ai ? `${opts.ai.model} @ ${opts.ai.baseUrl}` : 'not configured (manual actions only)'}`);
  console.log(`[ai-browser-control] allowed URLs: ${c.allowedUrls.join(', ')} | approval needed for: ${c.confirmActions.join(', ') || 'nothing'}`);

  if (opts.task) {
    if (!opts.ai) {
      console.error('Error: --task needs an AI provider (set AI_BASE_URL and AI_MODEL, or pass --ai-config).');
      await shutdown(2);
      return 2;
    }
    if (c.confirmActions.length && !c.confirmActions.includes('none')) {
      console.log(`[ai-browser-control] approve gated actions at ${server.monitorUrl}`);
    }
    const result = await server.controller.runTask(opts.task);
    console.log(`\n${result.ok ? 'DONE' : 'FAILED'} after ${result.steps.length} step(s): ${result.summary}`);
    await shutdown(result.ok ? 0 : 1);
  } else {
    console.log('[ai-browser-control] ready. Press Ctrl+C to stop.');
  }
  return -1; // keep running
}

main().then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
