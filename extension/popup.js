// Popup UI. Everything goes through the background service worker, which
// owns the WebSocket to the local host.

const $ = (id) => document.getElementById(id);
const ui = { connected: false, pending: {}, hasAI: false, running: false, taskRunning: false, monitorPort: 8766 };

function describe(a) {
  if (!a) return '';
  switch (a.type) {
    case 'navigate': return 'navigate ' + a.url;
    case 'click': return 'click ' + a.selector;
    case 'type': return 'type ' + JSON.stringify(a.text) + ' into ' + a.selector;
    case 'press': return 'press ' + a.key;
    case 'scroll': return 'scroll ' + (a.direction || 'down');
    case 'wait': return 'wait ' + (a.ms ?? 1000) + 'ms';
    case 'done': return 'done' + (a.text ? ': ' + a.text : '');
    default: return a.type;
  }
}

function request(body) {
  return chrome.runtime.sendMessage({ to: 'background', op: 'request', body })
    .catch((err) => ({ kind: 'error', error: String(err) }));
}

// ---------- rendering ----------

function renderConnection(connected, error) {
  ui.connected = connected;
  $('dot').className = 'dot' + (connected ? ' on' : '');
  $('connText').textContent = connected ? (ui.running ? 'connected' : 'host up, no tab') : 'offline';
  $('offline').hidden = connected;
  $('offlineText').textContent = error || 'Not connected to the local host.';
  for (const id of ['taskBox', 'manualBox', 'footer']) $(id).hidden = !connected;
  if (!connected) $('approvalsBox').hidden = true;
  renderTask(null);
}

function renderApprovals() {
  const list = Object.values(ui.pending);
  $('approvalsBox').hidden = !ui.connected || list.length === 0;
  const box = $('approvals');
  box.replaceChildren();
  for (const p of list) {
    const card = document.createElement('div');
    card.className = 'approval';
    const what = document.createElement('div');
    what.className = 'what';
    what.textContent = describe(p.action);
    card.append(what);
    if (p.action.reason) {
      const why = document.createElement('div');
      why.className = 'why';
      why.textContent = p.action.reason;
      card.append(why);
    }
    const row = document.createElement('div');
    row.className = 'row';
    const yes = Object.assign(document.createElement('button'), { className: 'approve', type: 'button', textContent: 'Approve' });
    const no = Object.assign(document.createElement('button'), { className: 'deny', type: 'button', textContent: 'Deny' });
    const answer = async (approve) => {
      yes.disabled = no.disabled = true;
      const r = await request({ kind: approve ? 'confirm' : 'deny', requestId: p.requestId });
      if (!r.ok) {
        delete ui.pending[p.requestId];
        renderApprovals();
      }
    };
    yes.onclick = () => answer(true);
    no.onclick = () => answer(false);
    row.append(yes, no);
    card.append(row);
    box.append(card);
  }
}

function renderFrame(f) {
  if (!f || !f.data) return;
  $('shot').src = 'data:' + (f.mime || 'image/jpeg') + ';base64,' + f.data;
  $('page').textContent = f.title ? f.title + ' — ' + f.url : f.url || '';
  $('viewBox').hidden = !ui.connected;
}

function renderTask(m) {
  const st = $('taskStatus');
  if (m) {
    if (m.state === 'started') st.textContent = 'Started…';
    else if (m.state === 'thinking') st.textContent = 'Step ' + m.step + ': thinking…';
    else if (m.state === 'acting') st.textContent = 'Step ' + m.step + ': ' + describe(m.action);
    else if (m.state === 'step') st.textContent = 'Step ' + m.step + ': ' + describe(m.action) + (m.result.ok ? ' ✓' : ' ✗ ' + m.result.error);
    else if (m.state === 'done') st.textContent = '✓ ' + m.summary;
    else if (m.state === 'failed') st.textContent = '✗ ' + m.summary;
    st.style.color = m.state === 'done' ? 'var(--ok)' : m.state === 'failed' ? 'var(--bad)' : '';
    ui.taskRunning = !['done', 'failed'].includes(m.state);
  }
  if (ui.connected && !ui.hasAI) {
    st.textContent = 'No AI model configured on the host (AI_BASE_URL, AI_MODEL). Manual actions still work.';
    st.style.color = '';
  }
  $('btnRun').disabled = !ui.connected || !ui.hasAI || !ui.running || ui.taskRunning;
  $('btnStop').disabled = !ui.taskRunning;
}

function applySnapshot(s) {
  if (!s) return;
  ui.hasAI = !!s.hasAI;
  ui.running = !!s.running;
  ui.taskRunning = !!s.taskRunning;
  if (s.config && s.config.monitorPort) ui.monitorPort = s.config.monitorPort;
  ui.pending = Object.fromEntries((s.pending || []).map((p) => [p.requestId, p]));
  renderConnection(ui.connected, '');
  renderApprovals();
  renderTask(s.taskRunning ? s.task : null);
}

// ---------- host events relayed by the background ----------

chrome.runtime.onMessage.addListener((envelope) => {
  if (!envelope || envelope.from !== 'host') return;
  const m = envelope.msg;
  switch (m.kind) {
    case '_connection':
      renderConnection(m.connected, m.error);
      if (m.connected) request({ kind: 'state' }).then(applySnapshot);
      break;
    case 'hello':
    case 'state':
      applySnapshot(m);
      break;
    case 'confirm':
      ui.pending[m.requestId] = { requestId: m.requestId, action: m.action };
      renderApprovals();
      break;
    case 'resolved':
      delete ui.pending[m.requestId];
      renderApprovals();
      break;
    case 'frame':
      renderFrame(m);
      break;
    case 'task':
      renderTask(m);
      break;
    case 'status':
      request({ kind: 'state' }).then(applySnapshot);
      break;
  }
});

// ---------- controls ----------

$('btnRun').onclick = async () => {
  const task = $('taskText').value.trim();
  if (!task) return $('taskText').focus();
  $('btnRun').disabled = true;
  const r = await request({ kind: 'task', task });
  if (r.kind === 'error') {
    $('taskStatus').textContent = r.error;
    $('taskStatus').style.color = 'var(--bad)';
    renderTask(null);
  }
};
$('btnStop').onclick = () => request({ kind: 'stopTask' });

const FIELDS = {
  navigate: ['url', 'https://example.com'],
  click: ['selector', 'CSS selector'],
  type: ['selector', 'CSS selector of the field', 'text', 'Text to type'],
  press: ['key', 'Enter, Tab, Escape, ArrowDown…'],
  scroll: ['direction', 'down or up'],
  back: [],
};
function syncFields() {
  const f = FIELDS[$('actType').value];
  $('actA').hidden = !f[0]; $('actA').placeholder = f[1] || ''; $('actA').setAttribute('aria-label', f[0] || '');
  $('actB').hidden = !f[2]; $('actB').placeholder = f[3] || ''; $('actB').setAttribute('aria-label', f[2] || '');
}
$('actType').onchange = syncFields;
syncFields();

$('btnSend').onclick = async () => {
  const type = $('actType').value;
  const f = FIELDS[type];
  const action = { type };
  if (f[0]) action[f[0]] = $('actA').value.trim();
  if (f[2]) action[f[2]] = $('actB').value;
  $('result').textContent = 'Running ' + describe(action) + '…';
  const r = await request({ kind: 'action', action });
  if (r.kind === 'error') $('result').textContent = 'Error: ' + r.error;
  else $('result').textContent = r.result.ok ? 'OK' + (r.result.url ? ' — ' + r.result.url : '') : 'Error: ' + r.result.error;
};

function openMonitor(e) {
  e.preventDefault();
  chrome.tabs.create({ url: 'http://127.0.0.1:' + ui.monitorPort + '/' });
}
$('openMonitor').onclick = openMonitor;
$('shot').onclick = openMonitor;

$('btnPort').onclick = async () => {
  $('connText').textContent = 'connecting…';
  const r = await chrome.runtime.sendMessage({ to: 'background', op: 'setPort', port: Number($('hostPort').value) });
  if (!r.ok) renderConnection(false, r.error);
};

// ---------- initial load from the background cache ----------

(async () => {
  $('extId').textContent = 'chrome-extension://' + chrome.runtime.id;
  const c = await chrome.runtime.sendMessage({ to: 'background', op: 'cache' });
  $('hostPort').value = c.port;
  renderConnection(c.connected, c.error);
  applySnapshot(c.snapshot);
  ui.pending = c.pending || {};
  renderApprovals();
  renderFrame(c.frame);
  if (c.task && c.snapshot && c.snapshot.taskRunning) renderTask(c.task);
  if (c.connected) request({ kind: 'state' }).then(applySnapshot);
})();
