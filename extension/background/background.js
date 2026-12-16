// SideSavant service worker.
//
// The worker is deliberately small: the panel is a page-side extension frame,
// so most work happens in the content script and the panel itself. This file
// owns the browser-level entry points (toolbar action, keyboard command,
// first-run onboarding), answers which tab the content script is in, and is
// the only place a content script's Snap request can reach the network.

// The content script cannot call api.subq.ai directly (MV3 content-script
// fetches use the page's CORS origin), so page-load automation asks the worker
// to make the decision call. api.js attaches SubQ to globalThis, which is the
// worker global here and window in the panel.
importScripts(chrome.runtime.getURL('panel/api.js'));

const ONBOARDING_PATH = 'onboarding/onboarding.html';
const HISTORY_KEY = 'sidesavant:history';
const HISTORY_MAX = 30;
const HISTORY_BYTES = 3 * 1024 * 1024;

// The uninstall page lives outside the extension: once SideSavant is removed,
// Chrome can no longer open a chrome-extension:// URL. Host site/uninstall.html
// somewhere static, then put that https URL here. Empty means no uninstall URL.
const UNINSTALL_URL = '';

if (UNINSTALL_URL) {
  try {
    const pending = chrome.runtime.setUninstallURL(UNINSTALL_URL);
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch (_) {
    /* older Chrome or a malformed URL */
  }
}

function localGet(key) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(key, (got) => {
        void chrome.runtime.lastError;
        resolve(got && got[key] != null ? got[key] : null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function localSet(key, value) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set({ [key]: value }, () => resolve(!chrome.runtime.lastError));
    } catch (_) {
      resolve(false);
    }
  });
}

// One writer for the archive. The chain serializes the async read-merge-write
// so two panels saving at once cannot drop each other's records.
let historyChain = Promise.resolve();

function upsertHistory(record) {
  const run = () => upsertHistoryNow(record);
  historyChain = historyChain.then(run, run);
  return historyChain;
}

async function upsertHistoryNow(record) {
  if (!record || !record.id || !Array.isArray(record.messages)) return { ok: false, list: [] };
  const stored = await localGet(HISTORY_KEY);
  let list = Array.isArray(stored) ? stored.filter((item) => item && item.id !== record.id) : [];
  const entry = {
    id: String(record.id),
    title: String(record.title || 'Untitled conversation').slice(0, 120),
    url: String(record.url || ''),
    domain: String(record.domain || ''),
    messages: record.messages.slice(-40),
    createdAt: Number(record.createdAt) || Date.now(),
    updatedAt: Number(record.updatedAt) || Date.now(),
  };
  entry.bytes = JSON.stringify(entry).length;
  list.unshift(entry);
  list.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  list = list.slice(0, HISTORY_MAX);
  let total = list.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0);
  while (list.length > 1 && total > HISTORY_BYTES) {
    total -= Number(list.pop().bytes) || 0;
  }
  const ok = await localSet(HISTORY_KEY, list);
  return { ok, list };
}

async function openPanelOnTab(tabId) {
  if (tabId == null) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'sidesavant:toggle' });
    return;
  } catch (_) {
    // No content script yet (a tab that was already open when the extension
    // was installed or reloaded). Inject on demand, then toggle.
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['common/prefs.js', 'common/ads.js', 'content/content.js'],
    });
    await chrome.tabs.sendMessage(tabId, { type: 'sidesavant:toggle' });
  } catch (_) {
    // Restricted page (chrome://, the Web Store, a PDF viewer, ...). Nothing
    // useful to say in the toolbar; stay quiet.
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== 'install') return;
  void chrome.tabs.create({ url: chrome.runtime.getURL(ONBOARDING_PATH) });
});

chrome.action.onClicked.addListener((tab) => {
  void openPanelOnTab(tab.id);
});

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'toggle-panel') return;
  (async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab) await openPanelOnTab(tab.id);
  })().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return;

  if (message.type === 'sidesavant:whoami') {
    sendResponse({
      tabId: sender.tab ? sender.tab.id : null,
      url: sender.tab ? sender.tab.url || '' : '',
    });
    return;
  }

  if (message.type === 'sidesavant:open-onboarding') {
    void chrome.tabs.create({ url: chrome.runtime.getURL(ONBOARDING_PATH) });
    sendResponse({ ok: true });
    return;
  }

  if (message.type === 'sidesavant:open-task-tab') {
    const url = String((message.payload && message.payload.url) || '');
    if (!/^https?:\/\//i.test(url)) {
      sendResponse({ tabId: null });
      return;
    }
    chrome.tabs.create({ url, active: true })
      .then((tab) => sendResponse({ tabId: tab && tab.id != null ? tab.id : null }))
      .catch(() => sendResponse({ tabId: null }));
    return true;
  }

  if (message.type === 'sidesavant:history-upsert') {
    upsertHistory(message.payload || {})
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ ok: false, list: [] }));
    return true;
  }

  if (message.type === 'sidesavant:snap') {
    const payload = message.payload || {};
    const timeout = Number(payload.timeoutMs) > 0 ? Number(payload.timeoutMs) : 60000;
    SubQ.snap({
      state: payload.state,
      questions: payload.questions,
      signal: AbortSignal.timeout(timeout),
    })
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({
        ok: false,
        error: { message: error.message || 'Snap failed', status: error.status || 0 },
      }));
    return true;
  }
});

// Per-tab storage keys would otherwise outlive their tab until the browser
// session ends, eating the quota that conversation and attachment saves need.
chrome.tabs.onRemoved.addListener((tabId) => {
  try {
    chrome.storage.session.remove([
      'sidesavant:chat:' + tabId,
      'sidesavant:draft:' + tabId,
    ]).catch(() => {});
    chrome.storage.local.remove([
      'sidesavant:attachments:' + tabId,
      'sidesavant:mount:' + tabId,
      'sidesavant:task:' + tabId,
    ]).catch(() => {});
  } catch (_) {
    /* storage went away */
  }
});
