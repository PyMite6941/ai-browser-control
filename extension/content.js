// Content script injected into pages the AI controls.
// Exposes an in-page API the page / extension popup can use to request actions,
// and relays AI-driven actions back to the host via the background script.

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.kind) return false;

  if (msg.kind === 'getState') {
    sendResponse({
      url: location.href,
      title: document.title,
      text: (document.body ? document.body.innerText : '').slice(0, 20000),
    });
    return true;
  }

  if (msg.kind === 'screenshot') {
    // Screenshot is handled by the host via CDP, not the content script.
    sendResponse({ ok: false, error: 'Use host /api/action for screenshots' });
    return true;
  }

  return false;
});

// Report page visibility changes to the host so the monitor stays accurate.
document.addEventListener('visibilitychange', () => {
  chrome.runtime.sendMessage({
    kind: 'pageEvent',
    pageEvent: document.hidden ? 'hidden' : 'visible',
    url: location.href,
    title: document.title,
  }).catch(() => {});
});
