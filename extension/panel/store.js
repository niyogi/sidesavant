// SideSavant Stack storage.
//
// Two layers, deliberately split:
//   • IndexedDB  → the source text itself (db 'sidesavant' v1, store
//                  'documents', keyPath 'key', indexes byOwner and byStack).
//                  IDB survives a browser restart, so stale text is swept by
//                  epoch (below) instead of being kept forever.
//   • chrome.storage.session → the small per-tab manifest
//                  ('sidesavant:stack:<tabId>'). Session storage is cleared
//                  when the browser exits, which is exactly the lifetime the
//                  manifest should have.
//
// Epoch: 'sidesavant:epoch' is a uuid in session storage. On boot (panel.js
// calls boot() only after the mount token is verified) the store reads it,
// creating one when it is missing, and deletes documents that do not belong to
// the current epoch. After a restart the epoch is gone, so old IDB records are
// removed on the first boot; within one browser session the epoch is stable and
// nothing is swept.
//
// Everything degrades quietly: no indexedDB or no storage.session means the
// helpers resolve to null / [] / 0 / false instead of throwing.

(() => {
  'use strict';

  const DB_NAME = 'sidesavant';
  const DB_VERSION = 1;
  const STORE_NAME = 'documents';
  const INDEX_OWNER = 'byOwner';
  const INDEX_STACK = 'byStack';

  const EPOCH_KEY = 'sidesavant:epoch';
  const MANIFEST_PREFIX = 'sidesavant:stack:';

  // ── Small utilities ───────────────────────────────────────────────────────

  function uuid() {
    try {
      if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
    } catch (_) { /* fall through */ }
    return 'u' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  const asText = (value) => (value == null ? '' : String(value));

  function resolveKey(ref) {
    if (ref && typeof ref === 'object') {
      if (ref.key) return asText(ref.key);
      if (ref.stackId && ref.sourceId) return asText(ref.stackId) + ':' + asText(ref.sourceId);
      return '';
    }
    return ref == null ? '' : asText(ref);
  }

  // ── chrome.storage.session (manifest + epoch) ────────────────────────────
  //
  // The panel is an extension page, so session storage is available there.
  // When it is not (or a test has no chrome stub) every helper resolves to a
  // harmless empty value.

  function sessionArea() {
    try {
      return chrome && chrome.storage && chrome.storage.session ? chrome.storage.session : null;
    } catch (_) {
      return null;
    }
  }

  function storageGet(key) {
    return new Promise((resolve) => {
      const area = sessionArea();
      if (!area) return resolve(null);
      try {
        area.get(key, (got) => {
          try { void chrome.runtime.lastError; } catch (_) {}
          resolve(got && got[key] != null ? got[key] : null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function storageGetAll() {
    return new Promise((resolve) => {
      const area = sessionArea();
      if (!area) return resolve(null);
      try {
        area.get(null, (got) => {
          try { void chrome.runtime.lastError; } catch (_) {}
          resolve(got || null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  // Chrome reports a failed storage write through chrome.runtime.lastError
  // instead of rejecting, and only inside the callback. Read it defensively:
  // outside an extension (tests) there is no runtime object at all.
  function storageError() {
    try {
      return chrome.runtime.lastError || null;
    } catch (_) {
      return null;
    }
  }

  // Resolves true only when the write actually landed. A quota or closed
  // context failure resolves false instead of pretending to have saved.
  function storageSet(key, value) {
    return new Promise((resolve) => {
      const area = sessionArea();
      if (!area) return resolve(false);
      try {
        area.set({ [key]: value }, () => {
          resolve(!storageError());
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  // Same contract as storageSet: true only when the key was removed.
  function storageRemove(key) {
    return new Promise((resolve) => {
      const area = sessionArea();
      if (!area) return resolve(false);
      try {
        area.remove(key, () => {
          resolve(!storageError());
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  // ── IndexedDB ────────────────────────────────────────────────────────────

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      let request;
      try {
        if (typeof indexedDB === 'undefined' || !indexedDB) {
          resolve(null);
          return;
        }
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (_) {
        resolve(null);
        return;
      }
      request.onupgradeneeded = () => {
        try {
          const db = request.result;
          const store = db.objectStoreNames.contains(STORE_NAME)
            ? request.transaction.objectStore(STORE_NAME)
            : db.createObjectStore(STORE_NAME, { keyPath: 'key' });
          if (!store.indexNames.contains(INDEX_OWNER)) {
            store.createIndex(INDEX_OWNER, 'ownerTab', { unique: false });
          }
          if (!store.indexNames.contains(INDEX_STACK)) {
            store.createIndex(INDEX_STACK, 'stackId', { unique: false });
          }
        } catch (_) {
          /* the open/transaction will report the failure below */
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          try { db.close(); } catch (_) {}
          dbPromise = null;
        };
        db.onclose = () => { dbPromise = null; };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
      request.onblocked = () => {
        /* another tab holds an older version; wait for onsuccess/onerror */
      };
    });
    return dbPromise;
  }

  // One document, normalized to the shape in devnotes/STACK.md. ownerTab and
  // stackId are strings so an index lookup cannot miss because one caller
  // passed a number tab id and another a string.
  function normalizeDocument(input) {
    if (!input || typeof input !== 'object') return null;
    const text = input.text == null ? '' : String(input.text);
    const stackId = asText(input.stackId);
    const sourceId = asText(input.sourceId);
    const key = resolveKey(input) || (stackId && sourceId ? stackId + ':' + sourceId : uuid());
    const chars = Number(input.chars);
    return {
      key,
      stackId,
      sourceId,
      ownerTab: input.ownerTab == null || input.ownerTab === '' ? null : asText(input.ownerTab),
      url: asText(input.url),
      title: asText(input.title),
      text,
      chars: Number.isFinite(chars) && chars >= 0 ? chars : text.length,
      capturedAt: Number(input.capturedAt) || Date.now(),
    };
  }

  // ── Document CRUD ────────────────────────────────────────────────────────

  function putDocuments(documents) {
    const list = (Array.isArray(documents) ? documents : [documents])
      .map(normalizeDocument)
      .filter(Boolean);
    if (!list.length) return Promise.resolve([]);
    return openDb().then((db) => {
      if (!db) return [];
      return new Promise((resolve) => {
        const written = [];
        try {
          const transaction = db.transaction(STORE_NAME, 'readwrite');
          const store = transaction.objectStore(STORE_NAME);
          for (const document of list) {
            const request = store.put(document);
            request.onsuccess = () => written.push(document.key);
          }
          transaction.oncomplete = () => resolve(written);
          // An aborted transaction commits nothing (quota, closed db, …).
          transaction.onerror = () => resolve([]);
          transaction.onabort = () => resolve([]);
        } catch (_) {
          resolve([]);
        }
      });
    });
  }

  // Every document of one stack. withText:false is for callers that only need
  // to know which sources are still stored (panel.js marks manifest entries
  // whose text vanished). IDB cannot project fields: reading a record through a
  // cursor deserializes its whole text, so that path reads the byStack index
  // keys instead (keys are 'stackId:sourceId') and reports identity metadata
  // only. URL, title and chars come from the manifest, not from here.
  function listByStack(stackId, options) {
    const id = asText(stackId);
    if (!id) return Promise.resolve([]);
    const withText = !options || options.withText !== false;
    return openDb().then((db) => {
      if (!db) return [];
      return new Promise((resolve) => {
        const out = [];
        try {
          const transaction = db.transaction(STORE_NAME, 'readonly');
          const index = transaction.objectStore(STORE_NAME).index(INDEX_STACK);
          if (!withText) {
            const request = index.getAllKeys(id);
            request.onsuccess = () => {
              for (const rawKey of request.result || []) {
                const key = asText(rawKey);
                const split = key.indexOf(':');
                out.push({
                  key,
                  stackId: split < 0 ? key : key.slice(0, split),
                  sourceId: split < 0 ? '' : key.slice(split + 1),
                });
              }
            };
            request.onerror = () => {};
            transaction.oncomplete = () => resolve(out);
            transaction.onerror = () => resolve(out);
            transaction.onabort = () => resolve(out);
            return;
          }
          const request = index.openCursor(id);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            out.push(cursor.value);
            cursor.continue();
          };
          request.onerror = () => {};
          transaction.oncomplete = () => resolve(out);
          transaction.onerror = () => resolve(out);
          transaction.onabort = () => resolve(out);
        } catch (_) {
          resolve([]);
        }
      });
    });
  }

  function getText(ref) {
    const key = resolveKey(ref);
    if (!key) return Promise.resolve(null);
    return openDb().then((db) => {
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const transaction = db.transaction(STORE_NAME, 'readonly');
          const request = transaction.objectStore(STORE_NAME).get(key);
          request.onsuccess = () => {
            const record = request.result;
            resolve(record && typeof record.text === 'string' ? record.text : null);
          };
          request.onerror = () => resolve(null);
          transaction.onabort = () => resolve(null);
        } catch (_) {
          resolve(null);
        }
      });
    });
  }

  function deleteByOwner(ownerTab) {
    if (ownerTab == null || ownerTab === '') return Promise.resolve(0);
    const owner = asText(ownerTab);
    return openDb().then((db) => {
      if (!db) return 0;
      return new Promise((resolve) => {
        let removed = 0;
        try {
          const transaction = db.transaction(STORE_NAME, 'readwrite');
          const index = transaction.objectStore(STORE_NAME).index(INDEX_OWNER);
          const request = index.openCursor(owner);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            cursor.delete();
            removed += 1;
            cursor.continue();
          };
          request.onerror = () => {};
          transaction.oncomplete = () => resolve(removed);
          transaction.onerror = () => resolve(removed);
          transaction.onabort = () => resolve(removed);
        } catch (_) {
          resolve(0);
        }
      });
    });
  }

  // Internal companion to deleteByOwner: a stack can outlive the tab id it was
  // created under (duplicated tab), so pruning also removes by stack id.
  function deleteByStack(stackId) {
    const id = asText(stackId);
    if (!id) return Promise.resolve(0);
    return openDb().then((db) => {
      if (!db) return 0;
      return new Promise((resolve) => {
        let removed = 0;
        try {
          const transaction = db.transaction(STORE_NAME, 'readwrite');
          const index = transaction.objectStore(STORE_NAME).index(INDEX_STACK);
          const request = index.openCursor(id);
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            cursor.delete();
            removed += 1;
            cursor.continue();
          };
          request.onerror = () => {};
          transaction.oncomplete = () => resolve(removed);
          transaction.onerror = () => resolve(removed);
          transaction.onabort = () => resolve(removed);
        } catch (_) {
          resolve(0);
        }
      });
    });
  }

  // ── Manifests ────────────────────────────────────────────────────────────

  function readManifest(tabId) {
    if (tabId == null || tabId === '') return Promise.resolve(null);
    return storageGet(MANIFEST_PREFIX + asText(tabId)).then((value) => (
      value && typeof value === 'object' ? value : null
    ));
  }

  // Persists the manifest under 'sidesavant:stack:<tabId>'. The store owns
  // updatedAt and totalChars (recomputed from sources); epoch defaults to the
  // current session epoch so a manifest always belongs to one epoch.
  // Resolves the honest storage result: true only when the manifest was
  // written. Callers must not treat a false write as a saved stack (the
  // in-memory stack is still usable, it just will not survive a remount).
  function writeManifest(tabId, manifest) {
    if (tabId == null || tabId === '' || !manifest || typeof manifest !== 'object') {
      return Promise.resolve(false);
    }
    return ensureEpoch().then(({ epoch }) => {
      const now = Date.now();
      const sources = Array.isArray(manifest.sources) ? manifest.sources : [];
      const totalChars = sources.reduce((sum, source) => sum + (Number(source && source.chars) || 0), 0);
      const record = {
        id: asText(manifest.id) || uuid(),
        epoch: asText(manifest.epoch) || epoch || '',
        createdAt: Number(manifest.createdAt) || now,
        updatedAt: now,
        totalChars,
        sources,
      };
      return storageSet(MANIFEST_PREFIX + asText(tabId), record);
    });
  }

  function removeManifest(tabId) {
    if (tabId == null || tabId === '') return Promise.resolve(false);
    return storageRemove(MANIFEST_PREFIX + asText(tabId));
  }

  // ── Epoch sweep ──────────────────────────────────────────────────────────
  //
  // The epoch lives in session storage, so it disappears when the browser
  // exits while IndexedDB does not. A manifest carries the epoch it was
  // written under; a document belongs to its owner tab's manifest.

  async function createEpoch() {
    const existing = await storageGet(EPOCH_KEY);
    if (typeof existing === 'string' && existing) return { epoch: existing, fresh: false };
    const candidate = uuid();
    if (!(await storageSet(EPOCH_KEY, candidate))) return { epoch: '', fresh: false };
    // Two panels can boot at once. Whoever's value survives the read-back is
    // the epoch; only that one treats the session as fresh and sweeps.
    const settled = await storageGet(EPOCH_KEY);
    if (typeof settled !== 'string' || !settled) return { epoch: '', fresh: false };
    return { epoch: settled, fresh: settled === candidate };
  }

  async function ensureEpoch() {
    // Serialize the read/create/read-back across panels so two panels booting
    // together cannot both claim a different fresh epoch.
    const locks = typeof navigator !== 'undefined' && navigator && navigator.locks;
    if (locks && typeof locks.request === 'function') {
      try {
        return await locks.request('sidesavant:epoch-init', createEpoch);
      } catch (_) {
        /* fall through to the unlocked path */
      }
    }
    return createEpoch();
  }

  async function sweepEpoch() {
    const sweepStart = Date.now();
    const { epoch, fresh } = await ensureEpoch();
    if (!epoch) return { epoch: '', fresh: false, removed: 0 };

    // Keep manifests for the current epoch, drop the rest. Owners whose
    // manifest was stale are remembered so their documents go too.
    const all = await storageGetAll();
    const liveOwners = new Map();
    const staleOwners = new Set();
    if (all) {
      for (const [key, value] of Object.entries(all)) {
        if (!key.startsWith(MANIFEST_PREFIX)) continue;
        const owner = key.slice(MANIFEST_PREFIX.length);
        if (value && typeof value === 'object' && value.epoch === epoch) {
          liveOwners.set(owner, value);
        } else if (value && typeof value === 'object' && (Number(value.createdAt) || 0) >= sweepStart) {
          // A panel that booted concurrently may have written this manifest
          // under its own candidate epoch. Adopt it instead of deleting it.
          const adopted = { ...value, epoch };
          liveOwners.set(owner, adopted);
          await storageSet(MANIFEST_PREFIX + owner, adopted);
        } else {
          staleOwners.add(owner);
          await storageRemove(key);
        }
      }
    }

    // Nothing can be purged when this is not a fresh epoch and every manifest
    // belongs to it: the scan would open a readwrite cursor over every
    // document, deserializing each source's full text, only to keep them all.
    if (!fresh && staleOwners.size === 0) return { epoch, fresh, removed: 0 };

    const removed = await scanDocuments((document) => {
      const owner = asText(document.ownerTab);
      if (liveOwners.has(owner)) return false;
      if (staleOwners.has(owner)) return true;
      // No manifest. On a fresh epoch every older document is stale (its
      // manifest died with the previous session); a document written during
      // this boot is newer than sweepStart and is kept.
      if (!fresh) return false;
      const capturedAt = Number(document.capturedAt) || 0;
      return capturedAt < sweepStart;
    });

    return { epoch, fresh, removed };
  }

  // Cursor over every document; visit returns true to delete.
  function scanDocuments(visit) {
    return openDb().then((db) => {
      if (!db) return 0;
      return new Promise((resolve) => {
        let removed = 0;
        try {
          const transaction = db.transaction(STORE_NAME, 'readwrite');
          const request = transaction.objectStore(STORE_NAME).openCursor();
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            try {
              if (visit(cursor.value)) {
                cursor.delete();
                removed += 1;
              }
            } catch (_) { /* keep the record rather than losing it */ }
            cursor.continue();
          };
          request.onerror = () => {};
          transaction.oncomplete = () => resolve(removed);
          transaction.onerror = () => resolve(removed);
          transaction.onabort = () => resolve(removed);
        } catch (_) {
          resolve(0);
        }
      });
    });
  }

  let booted = null;

  // Boot runs the epoch sweep once per panel page. sweepEpoch is idempotent,
  // so callers can await boot() as well; it never rejects.
  function boot() {
    if (!booted) booted = sweepEpoch().catch(() => ({ epoch: '', fresh: false, removed: 0 }));
    return booted;
  }

  // ── Stack lifecycle ─────────────────────────────────────────────────────

  // Drop a stack completely: its documents (by owner and by stack id) and the
  // session manifest. Used when the user clears the Stack; tab-close cleanup
  // belongs to background.js, which removes the per-tab keys directly.
  async function pruneStack(tabId) {
    const manifest = await readManifest(tabId);
    const byOwner = await deleteByOwner(tabId);
    const byStack = manifest && manifest.id ? await deleteByStack(manifest.id) : 0;
    const cleared = await removeManifest(tabId);
    return { documents: byOwner + byStack, manifest: cleared };
  }

  // ── Public API ──────────────────────────────────────────────────────────

  const api = {
    DB_NAME,
    DB_VERSION,
    STORE_NAME,
    EPOCH_KEY,
    MANIFEST_PREFIX,
    openDb,
    boot,
    ensureEpoch,
    sweepEpoch,
    putDocuments,
    listByStack,
    getText,
    deleteByOwner,
    readManifest,
    writeManifest,
    removeManifest,
    pruneStack,
  };

  const root = typeof window !== 'undefined' ? window : globalThis;
  root.SideSavantStore = api;

  // The epoch sweep is not started here: panel.js calls boot() only after
  // authorizeMount() succeeds, so a tokenless framed panel cannot delete Stack
  // data. Failures are silent: a missing indexedDB or session storage simply
  // leaves the Stack empty.
})();
