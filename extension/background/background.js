// SideSavant service worker.
//
// The worker is deliberately small: the panel is a page-side extension frame,
// so most work happens in the content script and the panel itself. This file
// only owns the browser-level entry points (toolbar action, keyboard command,
// first-run onboarding) and answers the one question the content script needs:
// which tab am I in?

const ONBOARDING_PATH = 'onboarding/onboarding.html';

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
      files: ['content/content.js'],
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
});

// Per-tab storage keys would otherwise outlive their tab until the browser
// session ends, eating the quota that conversation and attachment saves need.
chrome.tabs.onRemoved.addListener((tabId) => {
  try {
    chrome.storage.session.remove([
      'sidesavant:chat:' + tabId,
      'sidesavant:draft:' + tabId,
    ]).catch(() => {});
    chrome.storage.local.remove('sidesavant:attachments:' + tabId).catch(() => {});
  } catch (_) {
    /* storage went away */
  }
});
