// Background service worker.
// Bridges the popup and content scripts to the local host WebSocket.
// Connects to ws://localhost:HOST_PORT and relays messages.

const HOST_PORT = chrome.runtime.getConfig ? null : null;
// The port is injected via storage or a default. We read it from storage.
let socket = null;
let reconnectTimer = null;
const defaultPort = 8765;

async function getPort() {
  const result = await chrome.storage.local.get({ hostPort: defaultPort });
  return result.hostPort || defaultPort;
}

function wsUrl(port) {
  return `ws://localhost:${port}/extension`;
}

function connect() {
  if (socket && socket.readyState === WebSocket.OPEN) return;
  getPort().then((port) => {
    socket = new WebSocket(wsUrl(port));
    socket.onopen = () => {
      console.log('[AI Browser Control extension] connected to host');
      chrome.runtime.sendMessage({ kind: 'connected' }).catch(() => {});
    };
    socket.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        // Forward relevant messages to the popup and/or content script.
        chrome.runtime.sendMessage(msg).catch(() => {});
        // Broadcast to all tabs' content scripts.
        chrome.tabs.query({}, (tabs) => {
          for (const tab of tabs) {
            chrome.tabs.sendMessage(tab.id, msg).catch(() => {});
          }
        });
      } catch (e) {
        console.warn('[AI Browser Control extension] bad message', e);
      }
    };
    socket.onerror = (err) => {
      console.warn('[AI Browser Control extension] socket error', err);
    };
    socket.onclose = () => {
      socket = null;
      console.log('[AI Browser Control extension] disconnected, retrying...');
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, 3000);
    };
  }).catch((err) => {
    console.warn('[AI Browser Control extension] connect failed', err);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 3000);
  });
}

connect();

// Listen for messages from popup / content script -> forward to host.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.kind) return false;
  if (msg.kind === 'getPort') {
    getPort().then((p) => sendResponse({ port: p }));
    return true;
  }
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(msg));
    sendResponse({ ok: true });
    return true;
  }
  // Not connected yet; try connecting then queue.
  connect();
  sendResponse({ ok: false, error: 'Not connected to host' });
  return true;
});
