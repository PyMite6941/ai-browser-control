// Public entry point for the npm package.

export { BrowserController } from './browser-controller.js';
export type { ControllerOptions } from './browser-controller.js';
export { HostServer } from './server.js';
export { CDPClient, resolveBrowserWsUrl } from './cdp-client.js';
export { OpenAICompatibleProvider, createProvider } from './ai-provider.js';
export type { AIProvider, ProposeInput } from './ai-provider.js';
export { launchChrome, findChrome, isCdpReachable } from './chrome-launcher.js';
export { isUrlAllowed, needsConfirmation, validateAction, parseModelAction, describeAction } from './policy.js';
export { ACTION_TYPES } from './types.js';
export type {
  AIAction,
  AIActionType,
  ActionResult,
  AIConfig,
  BrowserSession,
  HostConfig,
  InteractiveElement,
  PageState,
  PendingConfirmation,
  TaskResult,
  TaskStep,
} from './types.js';
