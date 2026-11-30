// Find and start a Chrome / Chromium / Edge with remote debugging enabled,
// using a dedicated profile so the AI never touches your everyday browser data.

import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CDPClient } from './cdp-client.js';

export function findChrome(): string | null {
  const env = process.env.CHROME_PATH;
  if (env && fs.existsSync(env)) return env;

  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean) as string[];
    for (const r of roots) {
      candidates.push(
        path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(r, 'Chromium', 'Application', 'chrome.exe'),
        path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      for (const bin of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
        candidates.push(path.join(dir, bin));
      }
    }
  }
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

export function defaultProfileDir(): string {
  return path.join(os.homedir(), '.ai-browser-control', 'chrome-profile');
}

export interface LaunchedChrome {
  process: ChildProcess;
  endpoint: string;
  /** Close Chrome (gracefully, then forcibly); resolves once it has exited. */
  kill(): Promise<void>;
}

/** Launch Chrome and wait until its DevTools endpoint answers. */
export async function launchChrome(opts: { port: number; profileDir?: string; headless?: boolean; executable?: string }): Promise<LaunchedChrome> {
  const exe = opts.executable || findChrome();
  if (!exe) {
    throw new Error('Could not find Chrome, Chromium or Edge. Install one, or set CHROME_PATH to its executable.');
  }
  const profileDir = opts.profileDir || defaultProfileDir();
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    `--remote-debugging-port=${opts.port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    // Keep the AI window rendering (and screenshots fast) when it is covered.
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    ...(opts.headless ? ['--headless=new'] : []),
    // Ubuntu CI runners block Chrome's user-namespace sandbox.
    ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []),
    'about:blank',
  ];
  const child = spawn(exe, args, { stdio: 'ignore', detached: false });
  const endpoint = `http://127.0.0.1:${opts.port}`;

  const exited = new Promise<never>((_, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Chrome exited early (code ${code}). Is another Chrome already using ${profileDir}?`)));
  });
  const ready = (async () => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await isCdpReachable(endpoint)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Chrome did not open its debugging port ${opts.port} within 20s`);
  })();
  try {
    await Promise.race([ready, exited]);
  } catch (err) {
    child.kill();
    throw err;
  }
  exited.catch(() => {});
  return { process: child, endpoint, kill: () => stopChrome(child, endpoint) };
}

function isAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid: number | undefined, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isAlive(pid);
}

/** Close Chrome cleanly via CDP (flushes the profile), then force it if needed. */
async function stopChrome(child: ChildProcess, endpoint: string): Promise<void> {
  const pid = child.pid;
  if (!isAlive(pid)) {
    child.unref();
    return;
  }
  try {
    const cdp = new CDPClient(endpoint, 3000);
    await cdp.connect();
    await cdp.send('Browser.close').catch(() => {});
    cdp.close();
  } catch {
    // Endpoint already gone; fall through to the forced kill.
  }
  if (await waitForExit(pid, 3000)) return;
  if (process.platform === 'win32') {
    await new Promise<void>((r) => spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }).once('exit', () => r()).once('error', () => r()));
  } else {
    child.kill('SIGKILL');
  }
  await waitForExit(pid, 3000);
  // Don't let a lingering handle keep the caller's event loop alive.
  child.unref();
}

export async function isCdpReachable(endpoint: string): Promise<boolean> {
  if (/^wss?:\/\//i.test(endpoint)) return true;
  try {
    const res = await fetch(`${endpoint.replace(/\/+$/, '')}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}
