// Popup UI for the AI Browser Control Chrome extension.
// Sends actions to the local host WebSocket via the background service worker.

const dot = document.getElementById('dot');
const status = document.getElementById('status');
const hostPort = document.getElementById('hostPort');
const actType = document.getElementById('actType');
const actValue = document.getElementById('actValue');
const btnSend = document.getElementById('btnSend');
const btnRefresh = document.getElementById('btnRefresh');
const result = document.getElementById('result');
const confirmBox = document.getElementById('confirm');
const confirmAct = document.getElementById('confirmAct');
const btnApprove = document.getElementById('btnApprove');
const btnDeny = document.getElementById('btnDeny');
const shot = document.getElementById('shot');

let pendingRequestId = null;

function setConnected(on) {
  dot.className = 'dot ' + (on ? 'on' : '');
  status.textContent = on ? 'Connected to host' : 'Not connected';
  status.style.color = on ? 'var(--accent)' : 'var(--muted)';
}

async function sendToHost(msg) {
  try {
    const res = await chrome.runtime.sendMessage(msg);
    return res;
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

async function savePort() {
  const p = hostPort.value.trim() || '8765';
  await chrome.storage.local.set({ hostPort: p });
}

async function sendAction() {
  const type = actType.value;
  const value = actValue.value.trim();
  const action = { type };
  if (type === 'navigate') action.url = value;
  if (type === 'click') action.selector = value;
  if (type === 'type') action.text = value;
  if (type === 'press') action.key = value;

  result.textContent = 'Sending…';
  const res = await sendToHost({ kind: 'action', action });
  if (res && res.ok) {
    result.textContent = 'Sent. Result: ' + JSON.stringify(res.result || {});
  } else {
    result.textContent = 'Failed: ' + (res && res.error ? res.error : 'unknown');
  }
}

async function refresh() {
  result.textContent = 'Refreshing…';
  const res = await sendToHost({ kind: 'state' });
  if (res && res.session) {
    result.textContent = res.session.url || '—';
    shot.src = '';
    shot.classList.add('hidden');
  } else {
    result.textContent = res && res.error ? res.error : 'No state';
  }
}

async function screenshot() {
  result.textContent = 'Capturing…';
  const res = await sendToHost({ kind: 'screenshot' });
  if (res && res.data) {
    shot.src = 'data:image/png;base64,' + res.data;
    shot.classList.remove('hidden');
    result.textContent = 'Screenshot captured';
  } else {
    result.textContent = res && res.error ? res.error : 'No screenshot';
  }
}

// Listen for messages from the background (host updates / confirmations).
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.kind === 'connected') setConnected(true);
  if (msg.kind === 'confirm') {
    pendingRequestId = msg.requestId;
    confirmAct.textContent = msg.action.type + ' ' +
      (msg.action.url || msg.action.selector || msg.action.text || msg.action.key || '');
    confirmBox.classList.remove('hidden');
    result.textContent = 'Awaiting your approval…';
  }
  if (msg.kind === 'confirmResult') {
    confirmBox.classList.add('hidden');
    pendingRequestId = null;
    result.textContent = msg.approved ? 'Approved.' : 'Denied.';
    if (msg.result && msg.result.data) {
      shot.src = 'data:image/png;base64,' + msg.result.data;
      shot.classList.remove('hidden');
    }
  }
  if (msg.kind === 'screenshot') {
    shot.src = 'data:image/png;base64,' + msg.data;
    shot.classList.remove('hidden');
  }
});

btnSend.addEventListener('click', async () => {
  await savePort();
  if (actType.value === 'screenshot') { screenshot(); return; }
  sendAction();
});
btnRefresh.addEventListener('click', refresh);
btnApprove.addEventListener('click', async () => {
  await sendToHost({ kind: 'confirm', requestId: pendingRequestId });
});
btnDeny.addEventListener('click', async () => {
  await sendToHost({ kind: 'deny', requestId: pendingRequestId });
});

// Persist port on change.
hostPort.addEventListener('change', savePort);

// Initial state.
savePort();
setConnected(false);
refresh();
