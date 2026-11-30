// Service worker: keeps one WebSocket to the local AI Browser Control host,
// answers popup requests, caches the latest state for instant popup loads,
// and shows the number of actions waiting for approval on the toolbar badge.

const DEFAULT_PORT = 8765;
const ACTION_TIMEOUT_MS = 6 * 60 * 1000; // gated actions wait for a human
const REQUEST_TIMEOUT_MS = 20 * 1000;

let socket = null;
let connecting = null;
let reconnectTimer = null;
let reconnectDelay = 1000;
let keepAlive = null;
let nextId = 1;
const waiting = new Map();

const cache = {
  connected: false,
  error: '',
  snapshot: null,
  pending: {},
  frame: null,
  task: null,
  log: [],
};

async function getPort() {
  const { hostPort } = await chrome.storage.local.get({ hostPort: DEFAULT_PORT });
  const n = Number(hostPort);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
}

function toPopup(msg) {
  chrome.runtime.sendMessage({ from: 'host', msg }).catch(() => {});
}

function updateBadge() {
  const n = Object.keys(cache.pending).length;
  chrome.action.setBadgeText({ text: n ? String(n) : cache.connected ? '' : '!' });
  chrome.action.setBadgeBackgroundColor({ color: n ? '#fbbf24' : '#64748b' });
}

function setConnected(on, error = '') {
  cache.connected = on;
  cache.error = error;
  updateBadge();
  toPopup({ kind: '_connection', connected: on, error });
}

function remember(msg) {
  switch (msg.kind) {
    case 'hello':
    case 'state':
      cache.snapshot = msg;
      cache.pending = Object.fromEntries((msg.pending || []).map((p) => [p.requestId, p]));
      if (msg.task) cache.task = msg.task;
      break;
    case 'confirm':
      cache.pending[msg.requestId] = { requestId: msg.requestId, action: msg.action, timestamp: Date.now() };
      break;
    case 'resolved':
      delete cache.pending[msg.requestId];
      break;
    case 'frame':
      cache.frame = msg;
      break;
    case 'task':
      cache.task = msg;
      break;
  }
  if (['status', 'action', 'confirm', 'resolved'].includes(msg.kind) ||
      (msg.kind === 'task' && ['started', 'done', 'failed'].includes(msg.state))) {
    cache.log.push({ ...msg, t: Date.now() });
    if (cache.log.length > 50) cache.log.shift();
  }
  updateBadge();
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => connect().catch(() => {}), reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 30000);
}

function connect() {
  if (socket && socket.readyState === WebSocket.OPEN) return Promise.resolve();
  if (connecting) return connecting;
  connecting = (async () => {
    const port = await getPort();
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      let opened = false;
      ws.onopen = () => {
        opened = true;
        socket = ws;
        reconnectDelay = 1000;
        setConnected(true);
        clearInterval(keepAlive);
        // Regular traffic keeps the MV3 service worker (and the socket) alive.
        keepAlive = setInterval(() => send({ kind: 'ping' }).catch(() => {}), 20000);
        resolve();
      };
      ws.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg.id && waiting.has(msg.id)) {
          const w = waiting.get(msg.id);
          waiting.delete(msg.id);
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
        remember(msg);
        toPopup(msg);
      };
      ws.onclose = (event) => {
        if (socket === ws) socket = null;
        clearInterval(keepAlive);
        for (const [id, w] of waiting) {
          clearTimeout(w.timer);
          w.resolve({ kind: 'error', error: 'Disconnected from host' });
          waiting.delete(id);
        }
        const reason = event.code === 1008
          ? 'Host refused this extension. Set ALLOWED_ORIGIN=chrome-extension://' + chrome.runtime.id
          : `No host on port ${port}. Is ai-browser-control running?`;
        setConnected(false, reason);
        if (!opened) reject(new Error(reason));
        scheduleReconnect();
      };
      ws.onerror = () => {};
    });
  })().finally(() => {
    connecting = null;
  });
  return connecting;
}

async function send(body, timeoutMs = REQUEST_TIMEOUT_MS) {
  await connect();
  const id = nextId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve({ kind: 'error', error: 'Host did not answer in time' });
    }, timeoutMs);
    waiting.set(id, { resolve, timer });
    socket.send(JSON.stringify({ ...body, id }));
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.to !== 'background') return false;
  (async () => {
    try {
      if (msg.op === 'cache') {
        if (!cache.connected) await connect().catch(() => {});
        return { ...cache, port: await getPort() };
      }
      if (msg.op === 'setPort') {
        await chrome.storage.local.set({ hostPort: msg.port });
        if (socket) socket.close();
        reconnectDelay = 1000;
        await connect().catch(() => {});
        return { ok: cache.connected, error: cache.error };
      }
      if (msg.op === 'request') {
        const timeout = msg.body.kind === 'action' ? ACTION_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
        return await send(msg.body, timeout);
      }
      return { kind: 'error', error: 'Unknown op' };
    } catch (err) {
      return { kind: 'error', error: err && err.message ? err.message : String(err) };
    }
  })().then(sendResponse);
  return true; // async response
});

chrome.runtime.onStartup.addListener(() => connect().catch(() => {}));
chrome.runtime.onInstalled.addListener(() => connect().catch(() => {}));
connect().catch(() => {});
