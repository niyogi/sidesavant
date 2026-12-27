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
async function collectPage(tabId, maxChars, metaOnly) {
  let reply;
  try {
    reply = await chrome.tabs.sendMessage(tabId, {
      type: 'sidesavant:collect-page',
      payload: { maxChars, metaOnly: Boolean(metaOnly) },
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

function localAll() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(null, (got) => {
        void chrome.runtime.lastError;
        resolve(got || {});
      });
    } catch (_) {
      resolve({});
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
    // Whether the page context was excluded belongs to the conversation: a
    // recalled record that dropped it would silently re-include the page.
    excludePage: Boolean(record.excludePage),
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
    // was installed or reloaded). Inject on demand, then toggle. injectContent
    // uses the one CONTENT_FILES list, so a module added later cannot be
    // missing from this toolbar/command path.
  }
  const injected = await injectContent(tabId);
  // Restricted page (chrome://, the Web Store, a PDF viewer, ...). Nothing
  // useful to say in the toolbar; stay quiet.
  if (!injected.ok) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'sidesavant:toggle' });
  } catch (_) {
    /* the page went away between injection and toggle */
  }
}

// ── Catalog harvesting ───────────────────────────────────────────────────
//
// A harvest runs in its own inactive tab so the page the user is reading is
// never reloaded. The run record is keyed by the harvest tab id (content.js
// writes it); the panel watches sidesavant:catalog:* through
// storage.onChanged and can live in a different tab. Only tab ids recorded
// here are ever closed here, and a harvest tab's run record is kept after the
// tab closes until the panel has consumed its pages.

const HARVEST_TABS_KEY = 'sidesavant:harvest-tabs';
const CATALOG_KEY = 'sidesavant:catalog:';
const CATALOG_STOP_KEY = 'sidesavant:catalog-stop:';
const CATALOG_PAUSE_KEY = 'sidesavant:catalog-pause:';
const HARVEST_READY_TIMEOUT_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sessionGet(key) {
  return new Promise((resolve) => {
    try {
      chrome.storage.session.get(key, (got) => {
        void chrome.runtime.lastError;
        resolve(got && got[key] != null ? got[key] : null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function sessionSet(key, value) {
  return new Promise((resolve) => {
    try {
      chrome.storage.session.set({ [key]: value }, () => resolve(!chrome.runtime.lastError));
    } catch (_) {
      resolve(false);
    }
  });
}

// A browser session id. storage.session is cleared when the browser exits, so
// a run record stamped with an older id cannot be adopted after a restart even
// if Chrome hands its tab id to a new tab.
const SESSION_STAMP_KEY = 'sidesavant:session';
let sessionIdPromise = null;

function newSessionId() {
  try {
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch (_) {
    /* fall through */
  }
  return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function currentSessionId() {
  if (!sessionIdPromise) {
    sessionIdPromise = (async () => {
      const existing = await sessionGet(SESSION_STAMP_KEY);
      if (typeof existing === 'string' && existing) return existing;
      const id = newSessionId();
      await sessionSet(SESSION_STAMP_KEY, id);
      return id;
    })();
  }
  return sessionIdPromise;
}

function localRemove(keys) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.remove(keys, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch (_) {
      resolve();
    }
  });
}

// The session map of harvest tab ids survives a suspended worker but not a
// browser restart. Writes are serialized so a start and a tab close cannot
// lose each other's entry.
let harvestTabsChain = Promise.resolve();

function withHarvestTabs(work) {
  const next = harvestTabsChain.then(work, work);
  harvestTabsChain = next.catch(() => {});
  return next;
}

async function readHarvestTabs() {
  const map = await sessionGet(HARVEST_TABS_KEY);
  return map && typeof map === 'object' ? map : {};
}

function updateHarvestTabs(mutate) {
  return withHarvestTabs(async () => {
    const map = await readHarvestTabs();
    const result = await mutate(map);
    await sessionSet(HARVEST_TABS_KEY, map);
    return result;
  });
}

function rememberHarvestTab(tabId, runId) {
  return updateHarvestTabs((map) => {
    map[String(tabId)] = { runId, at: Date.now() };
  });
}

function takeHarvestTab(tabId) {
  return updateHarvestTabs((map) => {
    const entry = map[String(tabId)] || null;
    delete map[String(tabId)];
    return entry;
  });
}

function isHarvestTab(tabId) {
  return withHarvestTabs(async () => {
    const map = await readHarvestTabs();
    return Boolean(map[String(tabId)]);
  });
}

// A tab id only means something within one browser session, while a run
// record outlives the session in storage.local. Trust a record when it carries
// this session's stamp; an unstamped record (written before stamps existed)
// only while its tab is still the harvest tab this session created for it.
async function runIsCurrent(tabId, run) {
  if (!run || typeof run !== 'object') return true;
  const sessionId = await currentSessionId();
  if (run.sessionId) return run.sessionId === sessionId;
  const map = await readHarvestTabs();
  const entry = map[String(tabId)];
  return Boolean(entry && entry.runId === run.runId);
}

async function closeHarvestTab(tabId, expectedRunId) {
  if (!(await isHarvestTab(tabId))) return false;
  // Never close a tab because of a run record from an earlier session: the
  // tab id may now belong to something else entirely.
  const run = await localGet(CATALOG_KEY + tabId);
  if (expectedRunId && (!run || run.runId !== expectedRunId)) return false;
  if (!(await runIsCurrent(tabId, run))) return false;
  try {
    await chrome.tabs.remove(tabId);
    return true;
  } catch (_) {
    // The tab is already gone. Leave the harvest-tabs entry for the
    // tabs.onRemoved cleanup so it can still recognize this run and keep its
    // catalog record for the panel to consume.
    return false;
  }
}

// A new harvest tab can reuse a tab id whose old run record still sits in
// local storage. Clear it (and its flags) so the new content script cannot
// resume or adopt the old run.
async function discardForeignRun(tabId, sessionId) {
  const run = await localGet(CATALOG_KEY + tabId);
  if (!run || run.sessionId === sessionId) return;
  await localRemove([CATALOG_KEY + tabId, CATALOG_STOP_KEY + tabId, CATALOG_PAUSE_KEY + tabId]);
}

// Stop/pause carry the run id (and optionally the harvest tab id). When the
// id is missing the run record itself is the index, so a panel that only saw
// a storage change can still control the run.
async function findHarvestTab(payload) {
  const requested = Number(payload && payload.tabId);
  const hasRequested = Number.isInteger(requested) && requested >= 0;
  const runId = String((payload && payload.runId) || '');
  const map = await readHarvestTabs();
  if (hasRequested && map[String(requested)]) return requested;
  for (const [id, entry] of Object.entries(map)) {
    const tabId = Number(id);
    if (!Number.isInteger(tabId)) continue;
    if (!runId || (entry && entry.runId === runId)) return tabId;
  }
  // The session map does not survive a browser restart. A panel that still
  // knows the harvest tab id can control its run from that id alone, but only
  // while the record there belongs to this session.
  if (hasRequested && !Object.keys(map).length) {
    const run = await localGet(CATALOG_KEY + requested);
    if (run && (await runIsCurrent(requested, run))) return requested;
  }
  if (!runId) return null;
  const all = await localAll();
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(CATALOG_KEY) || !value || value.runId !== runId) continue;
    const tabId = Number(key.slice(CATALOG_KEY.length));
    if (Number.isInteger(tabId) && (await runIsCurrent(tabId, value))) return tabId;
  }
  return null;
}

async function pingContentScript(tabId) {
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { type: 'sidesavant:ping' });
    return Boolean(reply && reply.ok);
  } catch (_) {
    return false;
  }
}

async function waitForContentScript(tabId) {
  const deadline = Date.now() + HARVEST_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await pingContentScript(tabId)) return true;
    await sleep(250);
  }
  return false;
}

async function startHarvest(payload, panelTabId) {
  const request = payload && typeof payload === 'object' ? payload : {};
  const url = String(request.startUrl || '');
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'bad-url' };
  let tab;
  try {
    tab = await chrome.tabs.create({ url, active: false });
  } catch (_) {
    return { ok: false, error: 'tab' };
  }
  if (!tab || tab.id == null) return { ok: false, error: 'tab' };
  // chrome.tabs.create always makes a new tab, but never drive the panel's own
  // tab if that ever changes.
  if (panelTabId != null && tab.id === panelTabId) return { ok: false, error: 'same-tab' };
  const runId = String(request.runId || ('h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)));
  const sessionId = await currentSessionId();
  await discardForeignRun(tab.id, sessionId);
  await rememberHarvestTab(tab.id, runId);
  if (!(await waitForContentScript(tab.id))) {
    await closeHarvestTab(tab.id);
    return { ok: false, error: 'no-content' };
  }
  // ownerTab is the panel's tab id: the run record is keyed by the harvest
  // tab, so the id travels with the run. Fall back to the sender's tab for a
  // panel that does not send it yet.
  const rawOwner = request.ownerTab == null || request.ownerTab === '' ? NaN : Number(request.ownerTab);
  const ownerTab = Number.isInteger(rawOwner) && rawOwner >= 0 ? rawOwner : panelTabId;
  // The owner tab can close while this tab is loading; do not start a run that
  // no panel can ever consume.
  if (ownerTab != null && !(await tabExists(Number(ownerTab)))) {
    await closeHarvestTab(tab.id);
    return { ok: false, error: 'owner-closed' };
  }
  // The loading tab may have resumed an old record before the stamp check in
  // content.js could see this session's id. Clear a foreign one once more
  // right before handing the new run over.
  await discardForeignRun(tab.id, sessionId);
  try {
    const result = await chrome.tabs.sendMessage(tab.id, {
      type: 'sidesavant:catalog-run',
      payload: { runId, mode: request.mode, maxPages: request.maxPages, ownerTab, sessionId },
    });
    if (!result || result.ok === false) {
      await closeHarvestTab(tab.id);
      return { ok: false, error: (result && result.reason) || 'start-failed' };
    }
    return { ok: true, runId, tabId: tab.id };
  } catch (_) {
    await closeHarvestTab(tab.id);
    return { ok: false, error: 'no-reply' };
  }
}

async function tabExists(tabId) {
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch (_) {
    return false;
  }
}

async function stopHarvest(payload) {
  const tabId = await findHarvestTab(payload);
  if (tabId == null) return { ok: false, error: 'no-run' };
  // A run record kept for the panel can outlive its tab; there is nothing
  // left to stop then, and no flag should be left behind.
  if (!(await tabExists(tabId))) return { ok: true, tabId, closed: true };
  const runId = String((payload && payload.runId) || '');
  await localSet(CATALOG_STOP_KEY + tabId, { runId, at: Date.now() });
  await localRemove(CATALOG_PAUSE_KEY + tabId);
  // Give the content script a moment to finish the page it is on and write
  // the stopped state itself; force it only when the tab no longer answers.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const run = await localGet(CATALOG_KEY + tabId);
    if (!run || run.status !== 'running') break;
    if (attempt === 11) {
      await forceStopRun(tabId, runId);
      break;
    }
    await sleep(100);
  }
  await closeHarvestTab(tabId);
  return { ok: true, tabId };
}

// The harvest tab owns the run record and can write a page between our read
// and our write. Re-read, and only force the stopped state when updatedAt
// still matches what we based the decision on; retry on a newer record.
async function forceStopRun(tabId, runId, reason = 'stopped') {
  const key = CATALOG_KEY + tabId;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const run = await localGet(key);
    if (!run || run.status !== 'running') return;
    if (runId && run.runId !== runId) return;
    const seenAt = Number(run.updatedAt) || 0;
    // Let an in-flight page write land before comparing again.
    await sleep(50);
    const current = await localGet(key);
    if (!current || current.status !== 'running') return;
    if (runId && current.runId !== runId) return;
    if ((Number(current.updatedAt) || 0) !== seenAt) continue;
    current.status = 'stopped';
    current.reason = reason;
    current.nextUrl = '';
    current.updatedAt = Date.now();
    await localSet(key, current);
    return;
  }
}

// Refresh a running harvest's updatedAt without clobbering a newer page write
// from the harvest tab (compare-and-retry, like forceStopRun).
async function touchRun(tabId, runId) {
  const key = CATALOG_KEY + tabId;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const run = await localGet(key);
    if (!run || run.status !== 'running') return;
    if (runId && run.runId !== runId) return;
    const seenAt = Number(run.updatedAt) || 0;
    await sleep(20);
    const current = await localGet(key);
    if (!current || current.status !== 'running') return;
    if (runId && current.runId !== runId) return;
    if ((Number(current.updatedAt) || 0) !== seenAt) continue;
    current.updatedAt = Date.now();
    await localSet(key, current);
    return;
  }
}

async function pauseHarvest(payload) {
  const tabId = await findHarvestTab(payload);
  if (tabId == null) return { ok: false, error: 'no-run' };
  if (!(await tabExists(tabId))) return { ok: false, error: 'no-tab' };
  const request = payload || {};
  const paused = request.paused !== false && request.resume !== true && request.action !== 'resume';
  if (paused) {
    await localSet(CATALOG_PAUSE_KEY + tabId, { runId: String(request.runId || ''), at: Date.now() });
  } else {
    // Refresh the run timestamp before waking the paused content script so a
    // pause longer than CATALOG_RESUME_MAX_MS is still a valid resume.
    await touchRun(tabId, String(request.runId || ''));
    await localRemove(CATALOG_PAUSE_KEY + tabId);
  }
  return { ok: true, tabId, paused };
}

// The content script owns the run record; when it says the run is no longer
// running, the harvest tab has done its job. Only a recorded harvest tab is
// ever closed, and its record stays for the panel.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const [key, change] of Object.entries(changes || {})) {
    if (!key.startsWith(CATALOG_KEY)) continue;
    const tabId = Number(key.slice(CATALOG_KEY.length));
    if (!Number.isInteger(tabId)) continue;
    const value = change && change.newValue;
    if (!value || !value.status || value.status === 'running') continue;
    void closeHarvestTab(tabId);
  }
});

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
  'sidesavant:tabs-list',
  'sidesavant:tab-read',
  'sidesavant:tab-inject',
  'sidesavant:open-task-tab',
  'sidesavant:history-upsert',
  'sidesavant:history-delete',
  'sidesavant:history-clear',
  'sidesavant:harvest-start',
  'sidesavant:harvest-stop',
  'sidesavant:harvest-pause',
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

  if (message.type === 'sidesavant:harvest-start') {
    const panelTabId = sender.tab ? sender.tab.id : null;
    startHarvest(message.payload, panelTabId)
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ ok: false, error: 'failed' }));
    return true;
  }

  if (message.type === 'sidesavant:harvest-stop') {
    stopHarvest(message.payload)
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ ok: false, error: 'failed' }));
    return true;
  }

  if (message.type === 'sidesavant:harvest-pause') {
    pauseHarvest(message.payload)
      .then((result) => sendResponse(result))
      .catch(() => sendResponse({ ok: false, error: 'failed' }));
    return true;
  }

  if (message.type === 'sidesavant:whoami') {
    const tab = sender.tab || null;
    currentSessionId()
      .then((sessionId) => sendResponse({
        tabId: tab ? tab.id : null,
        url: tab ? tab.url || '' : '',
        sessionId,
      }))
      .catch(() => sendResponse({
        tabId: tab ? tab.id : null,
        url: tab ? tab.url || '' : '',
        sessionId: null,
      }));
    return true;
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
    collectPage(tabId, maxChars, Boolean(payload.metaOnly))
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
  void cleanupClosedTab(tabId);
});

// A catalog run is owned by the panel tab that started it, but the record is
// keyed by the harvest tab. When the owner closes, nothing will ever consume
// the run again: stop it, close the harvest tab, and delete its run records.
async function releaseOwnedRuns(ownerTabId) {
  const all = await localAll();
  for (const [key, run] of Object.entries(all)) {
    if (!key.startsWith(CATALOG_KEY) || !run || typeof run !== 'object') continue;
    if (run.ownerTab == null || run.ownerTab === '' || Number(run.ownerTab) !== ownerTabId) continue;
    const harvestTabId = Number(key.slice(CATALOG_KEY.length));
    if (!Number.isInteger(harvestTabId) || harvestTabId === ownerTabId) continue;
    // A record from an older session may share the reused owner id; leave it
    // to the boot sweep instead of overwriting whatever now lives at its key.
    if (!(await runIsCurrent(harvestTabId, run))) continue;
    if (!run.status || run.status === 'running') {
      // The harvest tab can write a page while we decide; only stop the run
      // that was read, never a newer one that took over the same tab id.
      await forceStopRun(harvestTabId, run.runId, 'owner-closed');
    }
    const live = await localGet(CATALOG_KEY + harvestTabId);
    if (live && live.runId !== run.runId) continue;
    await closeHarvestTab(harvestTabId, run.runId);
    const liveAfter = await localGet(CATALOG_KEY + harvestTabId);
    if (liveAfter && liveAfter.runId !== run.runId) continue;
    // Nothing remains to consume this run: do not retain harvested page text in
    // local storage after the owner tab is gone.
    await localRemove([
      CATALOG_KEY + harvestTabId,
      CATALOG_STOP_KEY + harvestTabId,
      CATALOG_PAUSE_KEY + harvestTabId,
    ]);
  }
}

async function cleanupClosedTab(tabId) {
  let harvest = await takeHarvestTab(tabId);
  if (!harvest) {
    // A finished harvest tab whose map entry was already dropped still has
    // its run record for the panel; only the current session's record is kept.
    const run = await localGet(CATALOG_KEY + tabId);
    if (run && (await runIsCurrent(tabId, run))) harvest = { runId: run.runId };
  }
  try {
    chrome.storage.session.remove([
      'sidesavant:chat:' + tabId,
      'sidesavant:draft:' + tabId,
      'sidesavant:stack:' + tabId,
      'sidesavant:harvestSeen:' + tabId,
    ]).catch(() => {});
  } catch (_) {
    /* storage went away */
  }
  const localKeys = [
    'sidesavant:attachments:' + tabId,
    'sidesavant:mount:' + tabId,
    'sidesavant:task:' + tabId,
    'sidesavant:catalog-stop:' + tabId,
    'sidesavant:catalog-pause:' + tabId,
  ];
  if (harvest) {
    // The panel is in another tab and still has to consume the pages: keep the
    // run record (the boot sweep expires it after a day). A run whose tab
    // vanished while it was still going is closed honestly instead.
    try {
      const key = 'sidesavant:catalog:' + tabId;
      const run = await localGet(key);
      if (run && run.status === 'running') {
        run.status = 'stopped';
        run.reason = 'tab-closed';
        run.nextUrl = '';
        run.updatedAt = Date.now();
        await localSet(key, run);
      }
    } catch (_) {
      /* no record */
    }
  } else {
    localKeys.push('sidesavant:catalog:' + tabId);
  }
  try {
    chrome.storage.local.remove(localKeys).catch(() => {});
  } catch (_) {
    /* storage went away */
  }
  await pruneStagedValues(tabId);
  await releaseOwnedRuns(tabId);
  void purgeStackDocuments(tabId);
}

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
  'sidesavant:harvestSeen:',
  'sidesavant:catalog:',
  'sidesavant:catalog-stop:',
  'sidesavant:catalog-pause:',
];
const CATALOG_PREFIXES = ['sidesavant:catalog:', 'sidesavant:catalog-stop:', 'sidesavant:catalog-pause:'];
const CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ACTVALUE_PREFIX = 'sidesavant:actvalue:';
const ACTVALUE_MAX_AGE_MS = 60 * 1000;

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
      catalogRecord: key.startsWith('sidesavant:catalog:'),
    };
  }
  return null;
}

function recordTime(value) {
  if (!value || typeof value !== 'object') return 0;
  return Number(value.updatedAt) || Number(value.startedAt) || Number(value.at) || 0;
}

async function pruneStagedValues(closedTabId) {
  const all = await localAll();
  const now = Date.now();
  const stale = [];
  for (const [key, value] of Object.entries(all || {})) {
    if (!key.startsWith(ACTVALUE_PREFIX)) continue;
    const at = Number(value && value.at) || 0;
    const owner = value && value.tabId != null ? String(value.tabId) : '';
    const ownerClosed = closedTabId != null && owner && owner === String(closedTabId);
    if (ownerClosed || !at || now - at > ACTVALUE_MAX_AGE_MS) stale.push(key);
  }
  if (stale.length) await localRemove(stale);
}

async function sweepPerTabKeys() {
  await pruneStagedValues();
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
        const run = entry.catalogRecord && value && typeof value === 'object' ? value : null;
        const running = Boolean(run && run.status === 'running');
        const holdsPages = running && Array.isArray(run.pages) && run.pages.length > 0;
        // A running record that still holds pages is never deleted here: the
        // harvest tab may be gone, but the panel in another tab still has to
        // consume them. End the run honestly instead and keep the record; the
        // day-old expiry is the backstop once it is no longer running.
        if (holdsPages && (dead || expired)) {
          if (dead) {
            run.status = 'stopped';
            run.reason = 'tab-closed';
            run.nextUrl = '';
            run.updatedAt = Date.now();
            await area.set({ [key]: run });
          } else {
            // The tab is still open and may be writing a page: re-read and
            // compare updatedAt instead of overwriting its last save.
            await forceStopRun(entry.tabId, run.runId);
          }
          continue;
        }
        // A finished run record from a closed harvest tab is kept until the
        // panel consumes its pages; the day-old expiry is the backstop.
        const keepForPanel = run && run.status && run.status !== 'running';
        if ((dead && !keepForPanel) || expired) stale.push(key);
      }
      if (stale.length) await area.remove(stale);
    } catch (_) {
      /* storage went away; the next boot retries */
    }
  }
}

void sweepPerTabKeys();
