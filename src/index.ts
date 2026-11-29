// Index: public entry point for the npm package.

export { BrowserController } from './browser-controller.js';
export { HostServer } from './server.js';
export { CDPClient } from './cdp-client.js';
export type { AIProvider } from './browser-controller.js';
export type {
  AIAction,
  ActionResult,
  AIConfig,
  BrowserSession,
  HostConfig,
  PendingConfirmation,
} from './types.js';
