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

// Stack documents live in IndexedDB (panel/store.js owns the schema). The
// worker only needs enough of it to delete a closed tab's records; the names
// are the contract in devnotes/STACK.md.
const STACK_DB = 'sidesavant';
const STACK_STORE = 'documents';
const STACK_OWNER_INDEX = 'byOwner';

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

// Chrome's wording decides the recovery the panel offers: a tab with no
// content script can be loaded once site access is granted, while a forbidden
// page (chrome://, the Web Store, the PDF viewer) can never be read.
function classifyTabError(error) {
  const text = String((error && error.message) || error || '');
  if (/Receiving end does not exist|Could not establish connection/i.test(text)) return 'no-receiver';
  if (/Cannot access|extensions gallery|cannot be scripted/i.test(text)) return 'no-access';
  return 'no-reply';
}

// The content-script bundle in manifest order, for tabs that were open before
// the extension (re)loaded and therefore have no receiver.
const CONTENT_FILES = [
  'common/prefs.js',
  'common/ads.js',
  'common/actions.js',
  'common/context.js',
  'common/crawl.js',
  'content/content.js',
];

async function injectContent(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
    return { ok: true, tabId };
  } catch (error) {
    return {
      ok: false,
      tabId,
      error: classifyTabError(error),
      detail: String((error && error.message) || error),
    };
  }
}

// Ask a tab's content script for an extraction. A tab with no content script
// (chrome://, the Web Store, the PDF viewer, file:// without file access) makes
// sendMessage reject with a lastError; the panel turns that into a permission
// or injection offer. One tab failing never affects another.
async function collectPage(tabId, maxChars) {
  let reply;
  try {
    reply = await chrome.tabs.sendMessage(tabId, {
      type: 'sidesavant:collect-page',
      payload: { maxChars },
    });
  } catch (error) {
    void chrome.runtime.lastError;
    return { ok: false, tabId, error: classifyTabError(error) };
  }
  if (!reply || typeof reply !== 'object') {
    return { ok: false, tabId, error: 'no-reply' };
  }
  const meta = reply.meta || {};
  return {
    ok: true,
    tabId,
    meta: {
      url: String(meta.url || ''),
      title: String(meta.title || ''),
      domain: String(meta.domain || ''),
    },
    text: String(reply.text || ''),
    stats: reply.stats || null,
    error: null,
  };
}

// Delete the documents a closed tab owns. Opening the database without a
// version never upgrades it, and the databases() check keeps us from creating
// an empty one when the panel has never written anything. Everything is
// best-effort: a blocked or missing database must not hold up tab cleanup.
function purgeStackDocuments(tabId) {
  if (!self.indexedDB) return Promise.resolve(0);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (count) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(count);
    };
    const timer = setTimeout(() => finish(0), 3000);

    const open = (existingOnly) => {
      if (existingOnly && !indexedDB.databases) existingOnly = false;
      const proceed = () => {
        let req;
        try {
          req = indexedDB.open(STACK_DB);
        } catch (_) {
          finish(0);
          return;
        }
        req.onupgradeneeded = () => {
          // The database did not exist; abort instead of creating a schema
          // that panel/store.js owns.
          try { req.transaction.abort(); } catch (_) { /* already gone */ }
        };
        req.onblocked = () => finish(0);
        req.onerror = () => finish(0);
        req.onsuccess = () => {
          const db = req.result;
          let removed = 0;
          try {
            const tx = db.transaction(STACK_STORE, 'readwrite');
            const index = tx.objectStore(STACK_STORE).index(STACK_OWNER_INDEX);
            // ownerTab is written by store.js; accept number or string ids.
            const ranges = [IDBKeyRange.only(tabId), IDBKeyRange.only(String(tabId))];
            let pending = ranges.length;
            const tally = (request) => {
              const list = request && request.result;
              if (Array.isArray(list)) {
                for (const key of list) {
                  tx.objectStore(STACK_STORE).delete(key);
                  removed += 1;
                }
              }
              pending -= 1;
              if (pending === 0) finish(removed);
            };
            for (const range of ranges) {
              const keys = index.getAllKeys(range);
              keys.onsuccess = () => tally(keys);
              keys.onerror = () => tally(null);
            }
            tx.oncomplete = () => db.close();
            tx.onerror = () => db.close();
            tx.onabort = () => db.close();
          } catch (_) {
            try { db.close(); } catch (_) { /* already closed */ }
            finish(0);
          }
        };
      };

      if (!existingOnly) {
        proceed();
        return;
      }
      Promise.resolve(indexedDB.databases())
        .then((list) => {
          if (Array.isArray(list) && !list.some((db) => db && db.name === STACK_DB)) {
            finish(0);
            return;
          }
          proceed();
        })
        .catch(() => proceed());
    };

    open(true);
  });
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

// HISTORY_BYTES is a byte budget, but String.length counts UTF-16 code units:
// a title or message in a non-Latin script can look half its real size. Measure
// the UTF-8 encoding instead (TextEncoder exists in the worker).
function byteLength(text) {
  try {
    return new TextEncoder().encode(String(text)).length;
  } catch (_) {
    return String(text).length;
  }
}

// One writer for the archive. The chain serializes the async read-merge-write
// so two panels saving at once cannot drop each other's records, and the
// delete handlers join the same chain so a deletion cannot race an upsert.
let historyChain = Promise.resolve();

function enqueueHistory(run) {
  const next = historyChain.then(run, run);
  historyChain = next;
  return next;
}

function upsertHistory(record) {
  return enqueueHistory(() => upsertHistoryNow(record));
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
  entry.bytes = byteLength(JSON.stringify(entry));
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

// Remove one archived conversation by its record id. An id that is not in the
// archive is a no-op: the caller wanted it gone and it is gone.
function deleteHistory(id) {
  return enqueueHistory(() => deleteHistoryNow(id));
}

async function deleteHistoryNow(id) {
  const stored = await localGet(HISTORY_KEY);
  if (!Array.isArray(stored)) return { ok: true };
  const list = stored.filter((item) => item && String(item.id) !== id);
  if (list.length === stored.length) return { ok: true };
  const ok = await localSet(HISTORY_KEY, list);
  return ok ? { ok: true } : { ok: false, error: 'write-failed' };
}

// Drop the whole archive. Only the history key is touched: per-tab session
// records, the Stack, and preferences are separate.
function clearHistory() {
  return enqueueHistory(() => clearHistoryNow());
}

async function clearHistoryNow() {
  const ok = await localSet(HISTORY_KEY, []);
  return ok ? { ok: true } : { ok: false, error: 'write-failed' };
}

async function openPanelOnTab(tabId) {
  if (tabId == null) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'sidesavant:toggle' });
    return;
  } catch (_) {
    // No content script yet (a tab that was already open when the extension
    // was installed or reloaded). Inject on demand, then toggle. Mirror the
    // manifest's content-script list so content.js always sees its modules.
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [
        'common/prefs.js',
        'common/ads.js',
        'common/actions.js',
        'common/context.js',
        'common/crawl.js',
        'content/content.js',
      ],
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

// ── Message guard ────────────────────────────────────────────────────────
//
// The worker exposes browser-level operations (read any tab, inject
// anywhere, open a tab, write the history archive) and spends the user's API
// key. Only this extension may ask for them. Chrome sets sender.id to the
// extension id for content scripts as well as extension pages, so it tells us
// who the sender belongs to, not whether it is the page.
function senderIsSelf(sender) {
  return Boolean(sender) && sender.id === chrome.runtime.id;
}

// The panel is the only intended caller of those operations. It is an
// extension page framed into the page, so its sender URL is on
// chrome-extension://<id>/ while a content script's is the page's own URL.
// sender.tab is not a usable test: Chrome fills it in for the panel iframe
// too (verified in Chrome 160), so a "no sender.tab" check would reject the
// panel itself.
function senderIsExtensionPage(sender) {
  if (!senderIsSelf(sender)) return false;
  // getURL('') is 'chrome-extension://<id>/'; derive the origin by string so
  // the check does not depend on how URL parses the extension scheme.
  const base = chrome.runtime.getURL('');
  const origin = base.replace(/\/$/, '');
  const url = String(sender.url || sender.origin || '');
  return url === origin || url.startsWith(base);
}

const PAGE_ONLY_MESSAGES = new Set([
  'sidesavant:tab-read',
  'sidesavant:tab-inject',
  'sidesavant:open-task-tab',
  'sidesavant:history-upsert',
  'sidesavant:history-delete',
  'sidesavant:history-clear',
]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return;

  // Refuse anything that is not this extension before a handler runs.
  if (!senderIsSelf(sender)) {
    sendResponse({ ok: false, error: 'forbidden' });
    return;
  }

  // Snap stays open to content scripts: page-load automation has no other way
  // to reach the network. The rest act on the browser on the panel's behalf.
  if (PAGE_ONLY_MESSAGES.has(message.type) && !senderIsExtensionPage(sender)) {
    sendResponse({ ok: false, error: 'forbidden' });
    return;
  }

  if (message.type === 'sidesavant:whoami') {
    sendResponse({
      tabId: sender.tab ? sender.tab.id : null,
      url: sender.tab ? sender.tab.url || '' : '',
    });
    return;
  }

  if (message.type === 'sidesavant:tabs-list') {
    // Without the `tabs` permission Chrome omits url/title, and with host
    // access granted it includes them again: pass through whatever is there
    // rather than dropping names the panel could show.
    chrome.tabs.query({})
      .then((tabs) => sendResponse({
        tabs: (tabs || [])
          .filter((tab) => tab && tab.id != null)
          .map((tab) => ({
            tabId: tab.id,
            windowId: tab.windowId,
            active: Boolean(tab.active),
            index: Number(tab.index) || 0,
            title: String(tab.title || ''),
            url: String(tab.url || ''),
          })),
      }))
      .catch(() => sendResponse({ tabs: [] }));
    return true;
  }

  if (message.type === 'sidesavant:tab-read') {
    const payload = message.payload || {};
    const tabId = Number(payload.tabId);
    if (!Number.isInteger(tabId) || tabId < 0) {
      sendResponse({ ok: false, tabId: null, error: 'no-access' });
      return;
    }
    const maxChars = Number(payload.maxChars) > 0 ? Number(payload.maxChars) : undefined;
    collectPage(tabId, maxChars)
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ ok: false, tabId, error: 'no-reply' }));
    return true;
  }

  if (message.type === 'sidesavant:tab-inject') {
    const tabId = Number((message.payload || {}).tabId);
    if (!Number.isInteger(tabId) || tabId < 0) {
      sendResponse({ ok: false, tabId: null, error: 'no-access' });
      return;
    }
    injectContent(tabId)
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ ok: false, tabId, error: 'no-reply' }));
    return true;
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

  if (message.type === 'sidesavant:history-delete') {
    const id = String((message.payload && message.payload.id) || '');
    if (!id) {
      sendResponse({ ok: false, error: 'missing-id' });
      return;
    }
    deleteHistory(id)
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ ok: false, error: 'storage-failed' }));
    return true;
  }

  if (message.type === 'sidesavant:history-clear') {
    clearHistory()
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ ok: false, error: 'storage-failed' }));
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
// The Stack manifest (session), catalog run and stop flag (local), and the
// tab's IndexedDB documents are per-tab too, so they go with the tab.
chrome.tabs.onRemoved.addListener((tabId) => {
  try {
    chrome.storage.session.remove([
      'sidesavant:chat:' + tabId,
      'sidesavant:draft:' + tabId,
      'sidesavant:stack:' + tabId,
    ]).catch(() => {});
    chrome.storage.local.remove([
      'sidesavant:attachments:' + tabId,
      'sidesavant:mount:' + tabId,
      'sidesavant:task:' + tabId,
      'sidesavant:catalog:' + tabId,
      'sidesavant:catalog-stop:' + tabId,
    ]).catch(() => {});
  } catch (_) {
    /* storage went away */
  }
  void purgeStackDocuments(tabId);
});

// ── Boot sweep ───────────────────────────────────────────────────────────
//
// The onRemoved cleanup only runs while the worker is awake: a tab closed
// during a worker sleep (or a browser crash) leaves its keys behind, and a
// catalog run abandoned mid-harvest keeps a whole run record. Sweep both
// storage areas once per worker boot. A key whose suffix is a tab id that
// chrome.tabs.query({}) no longer knows is orphaned; a catalog record older
// than a day is stale even when its tab is still open (a run is capped at ten
// minutes). Global keys (history, epoch, apiKey, preferences) carry no tab id
// and are never touched.

const PER_TAB_PREFIXES = [
  'sidesavant:chat:',
  'sidesavant:draft:',
  'sidesavant:stack:',
  'sidesavant:attachments:',
  'sidesavant:mount:',
  'sidesavant:task:',
  'sidesavant:catalog:',
  'sidesavant:catalog-stop:',
];
const CATALOG_PREFIXES = ['sidesavant:catalog:', 'sidesavant:catalog-stop:'];
const CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function perTabKey(key) {
  for (const prefix of PER_TAB_PREFIXES) {
    if (!key.startsWith(prefix)) continue;
    const suffix = key.slice(prefix.length);
    const tabId = Number(suffix);
    return {
      tabId,
      // Fallback ids ('m<token>', used when the background was unreachable)
      // are not tab ids and are left to their panel.
      numeric: Number.isInteger(tabId) && tabId >= 0,
      catalog: CATALOG_PREFIXES.some((catalogPrefix) => key.startsWith(catalogPrefix)),
    };
  }
  return null;
}

function recordTime(value) {
  if (!value || typeof value !== 'object') return 0;
  return Number(value.updatedAt) || Number(value.startedAt) || Number(value.at) || 0;
}

async function sweepPerTabKeys() {
  let live;
  try {
    const tabs = await chrome.tabs.query({});
    live = new Set((tabs || [])
      .filter((tab) => tab && tab.id != null)
      .map((tab) => String(tab.id)));
  } catch (_) {
    return; // Without the tab list, nothing can be called stale safely.
  }
  const now = Date.now();
  for (const areaName of ['session', 'local']) {
    try {
      const area = chrome.storage[areaName];
      if (!area) continue;
      const all = await area.get(null);
      const stale = [];
      for (const [key, value] of Object.entries(all || {})) {
        const entry = perTabKey(key);
        if (!entry) continue;
        const dead = entry.numeric && !live.has(String(entry.tabId));
        const at = recordTime(value);
        const expired = entry.catalog && at > 0 && now - at > CATALOG_MAX_AGE_MS;
        if (dead || expired) stale.push(key);
      }
      if (stale.length) await area.remove(stale);
    } catch (_) {
      /* storage went away; the next boot retries */
    }
  }
}

void sweepPerTabKeys();
