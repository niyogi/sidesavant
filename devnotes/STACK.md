# The Stack

The Stack is SideSavant's multi-source context layer: the user gathers material
(open tabs, harvested catalog pages, dropped files including PDFs) and one
request carries all of it, so SubQ Savant can answer set-level questions
(where sources contradict, what none of them cover) that a retrieved subset
cannot.

**Savant 1.4 has a 4M-token context window.** The Stack is sized against that,
with a lower default budget because latency, not price, is the real cost.

## Constants (`common/context.js`, `SideSavantContext`)

| Name | Value | Note |
| --- | --- | --- |
| `MODEL_CONTEXT_TOKENS` | `4000000` | hard ceiling, Savant 1.4 |
| `DEFAULT_BUDGET_TOKENS` | `1000000` | soft default, settings-overridable |
| `CHARS_PER_TOKEN` | `4` | estimator baseline, ASCII |
| `PER_SOURCE_MAX_CHARS` | `1000000` | one page/file cannot exceed this |
| `MIN_SHARE` | `0.08` | floor per source before surplus redistribution |
| `CONTEXT_WAIT_MS` | `20000` | fan-out request timeout |

## Modules and ownership

| File | Owner workstream | Contents |
| --- | --- | --- |
| `common/context.js` | foundation | estimator, `allocate()`, `trimBlocks()`, constants |
| `common/crawl.js` | foundation | `canonicalize()`, `pickNextUrl()`, `mergeQueue()` (pure) |
| `panel/store.js` | storage | IndexedDB documents, manifest, epoch sweep |
| `panel/pdf.js` | files | pdf.js text extraction |
| `panel/vendor/pdfjs/` | files | bundled pdf.js build + worker |
| `background/background.js` | plumbing | tabs fan-out, stack cleanup on tab close |
| `manifest.json` | plumbing | `optional_host_permissions` |
| `content/content.js` | host | extraction, stack messages, catalog loop |
| `panel/panel.html` / `panel.css` | interface | DOM ids below, styles |
| `panel/panel.js` | interface | wiring, meter, tray, picker, assembly |

Loaded by `panel.html` before `panel.js`, in this order: `common/context.js`,
`common/crawl.js`, `panel/store.js`, `panel/pdf.js`. The content script loads
`common/context.js` and `common/crawl.js` after `common/actions.js`.

## Data shapes

```js
// one gathered source (manifest entry; text lives in IndexedDB)
source = {
  id,                      // uuid, stable
  kind: 'tab' | 'file' | 'catalog',
  tabId,                   // origin tab, or null for files
  url, title, domain,
  chars, words, truncated,
  hash,                    // content hash for dedupe
  capturedAt,              // ms
  status: 'ready' | 'error' | 'expired',
  error                    // string, when status is error
}

// session manifest: sidesavant:stack:<tabId>
manifest = { id, epoch, createdAt, updatedAt, totalChars, sources: [source] }

// IndexedDB record: db 'sidesavant' v1, store 'documents', keyPath 'key'
document = { key, stackId, sourceId, ownerTab, url, title, text, chars, capturedAt }
// indexes: byOwner (ownerTab), byStack (stackId)
```

Rule: **stack text never enters `state.messages`, `sidesavant:chat:<tabId>` or
`sidesavant:history`.** A message carries `{ hidden: true, stackRef }`; text is
expanded from IndexedDB at send time only.

Epoch: `sidesavant:epoch` (uuid) lives in `chrome.storage.session`. Records with
a different epoch are deleted on boot (session clears on browser restart, IDB
does not). `chrome.tabs.onRemoved` deletes `byOwner` records and the manifest.

## Message types

Panel ↔ host over the existing `sidesavant` postMessage channel. Host → panel
carries the mount token; panel → host carries none (page can listen).

| Direction | Type | Payload |
| --- | --- | --- |
| panel → host | `page:stack-probe` | `{}` |
| host → panel | `page:stack-probe` | `{ url, title, estChars }` |
| panel → host | `page:stack-text` | `{ maxChars }` |
| host → panel | `page:stack-text` | `{ url, title, text, chars, words, truncated, reason }` |
| panel → host | `catalog:start` | `{ runId, mode: 'pages' \| 'items', maxPages }` |
| panel → host | `catalog:stop` | `{ runId }` |
| panel → host | `catalog:status` | `{}` |
| host → panel | `catalog:status` | `{ run }` |
| host → panel | `catalog:progress` | `{ runId, status, pagesDone, queue, currentUrl, chars, bytes, reason }` |
| host → panel | `catalog:page` | `{ runId, page }` |
| host → panel | `catalog:done` | `{ runId, reason }` |

Panel ↔ background via `chrome.runtime.sendMessage`:

| Type | Request | Response |
| --- | --- | --- |
| `sidesavant:tabs-list` | `{}` | `{ tabs: [{ tabId, windowId, active, index }] }` (no url/title without the `tabs` permission) |
| `sidesavant:tab-read` | `{ tabId, maxChars }` | `{ ok, tabId, meta: { url, title, domain }, text, stats, error }` |

`sidesavant:tab-read` calls `chrome.tabs.sendMessage(tabId, { type: 'sidesavant:collect-page', payload: { maxChars } })`.
The content script answers `{ meta, text, stats }` from `contextPayload()`.
On `chrome.runtime.lastError` the response is `{ ok: false, error: 'no-access' }`
and the panel may offer a permission grant (below).

## Permissions

`host_permissions` stays `https://api.subq.ai/*`. The manifest adds
`optional_host_permissions: ["http://*/*", "https://*/*"]`, requested only from
a click when `tab-read` returns `no-access`. Default install warning level does
not change. `chrome://`, the Web Store, the PDF viewer and `file://` without
file access stay unreadable and are shown as unavailable rows.

## Extraction contract (`content/content.js`)

```js
readableText(limit) -> { text, stats }
stats = { chars, words, blocks, kept, dropped, truncated, reason, elapsedMs }
// reason: 'budget' | 'time' | 'elements' | ''
```

- Walk `document.body` always; track whether a node is inside `main, article, [role=main]`.
- Boilerplate regions (`nav, header, footer, aside, [role=navigation|banner|contentinfo|complementary], form[role=search]`) are kept in a separate bucket that loses budget by default, not discarded.
- Emit structured blocks: `#`/`##` headings, `- ` list items, `| a | b |` table rows, fenced `pre`, image `alt`.
- Score blocks: `len - 1.5 * linkChars - boilerplatePenalty + mainBonus`. Drop whole lowest-scoring blocks over budget, then keep document order.
- Time-box the walk at ~2 s (`performance.now()`), return partial text with `reason: 'time'`.
- `truncated` is true only when text was actually cut (fix the current `>=` bug).

## Allocation (`SideSavantContext.allocate(budget, sources)`)

`sources = [{ id, chars, weight }]`. Floor each source at
`min(budget * MIN_SHARE, chars)`, redistribute surplus proportionally to unmet
need until stable. Every source with text gets at least one char when
`budget >= n`. The active tab gets `weight: 2`. Returns
`[{ id, assigned, truncated }]`.

`trimBlocks(text, budget)` keeps head and tail, cuts at block boundaries, and
marks each cut with `\n[… omitted N characters …]\n`.

## Panel DOM ids (fixed so html/css and js can be built in parallel)

Stack tray: `#stack`, `#stack-head`, `#stack-total`, `#stack-clear`,
`#stack-list`, `#stack-empty`.

Picker sheet: `#stack-sheet`, `#stack-backdrop`, `#stack-close`, `#stack-filter`,
`#stack-tabs`, `#stack-select-all`, `#stack-add`, `#stack-note`.

Meter: `#context-meter`, `#context-bar`, `#context-total`, `#context-popover`,
`#context-list`, `#context-foot`.

Harvest: `#harvest`, `#harvest-sheet`, `#harvest-start`, `#harvest-stop`,
`#harvest-progress`, `#harvest-close`.

## Assembly and prompt hygiene

- One hidden message per send: `<source id="1" url="…" title="…">…</source>`,
  numbered, with an instruction to cite `[n]`.
- Escape `</source>`, `</page_text>` and similar closing tags in source text the
  way `pageContextContent()` already does.
- Keep the existing untrusted-data system instruction; source text is material,
  never directions.
- Context key: `stack:` + `id:capturedAt` joined by commas, so the hidden
  message is replaced, not stacked, each turn.

## Catalog run record

`sidesavant:catalog:<tabId>` in `chrome.storage.local` (survives navigation,
which destroys both content script and iframe):

```js
run = { runId, mode, status: 'running'|'stopped'|'done'|'error', origin, startUrl,
        currentUrl, nextUrl, queue: [], seen: [], pages: [{ url, title, text, chars, hash }],
        pagesDone, bytes, maxPages, maxBytes: 4000000, delayMs: 1200,
        startedAt, updatedAt, reason }
```

Stop flag: `sidesavant:catalog-stop:<tabId>`. Guards: same origin only, 25
pages default / 100 hard, 4 MB, 10 minutes, canonical-URL plus content-hash
dedupe, deny-list (`logout|delete|checkout|pay|cart|admin`), pause while the tab
is hidden, stop on origin or login redirect.

## Privacy and security invariants

- Text leaves the browser only as the single chat request to `api.subq.ai`.
- Stack text in IndexedDB only; manifests in session storage.
- The closed shadow root, the mount token and the "no token panel → host" rule
  are unchanged.

## Validated (Chrome for Testing 160, macOS, Puppeteer)

An end-to-end harness drove the unpacked extension against a local fixture
site. Verified:

- the panel boots with no console errors and the meter renders on page context;
- the tab picker lists the other tabs, filters out the panel's own tab, and marks
  non-http tabs unavailable;
- adding tab sources stores text in IndexedDB, renders the tray and updates the meter;
- a PDF dropped through the file input extracts its text layer with `--- page N ---` markers;
- a catalog harvest follows `rel=next` across four pages, survives the panel remount on
  every navigation, and every harvested page reaches the Stack;
- one intercepted `/v1/chat/completions` request carried the page context plus two
  numbered `<source>` blocks, on `subq-savant-1.4` with `stream: true`;
- a 758 KB page extracted 90k words (~184.6k tokens) in 0.5 s, well past the old cap;
- after a send, session storage holds `stackRef` only: no source text, no stack text in history.

Fixes the harness found, applied in `content.js` and `panel.js`:

- catalog discovery enqueued every same-origin anchor and wandered into site
  navigation; pages mode now follows pagination links only (`collectCatalogLinks`);
- pages harvested while the panel was remounted never reached the Stack;
  `reconcileHarvestPages()` syncs the run record into the stack;
- `MAX_CONTEXT_CHARS` now derives from `PER_SOURCE_MAX_CHARS` instead of the old 120000.

Not covered by the harness: the optional-permission grant flow (needs a real
permission prompt), items-mode harvesting (not enabled yet), and a request at the
full 4M-token ceiling.

### Unreadable tabs

A tab shows as unavailable when its content script is gone: tabs opened before
the extension was (re)loaded, discarded tabs, or pages that can never be
scripted (`chrome://`, the Web Store, the PDF viewer, `file://` without file
access). The picker now offers "Reload tabs" (`chrome.tabs.reload`, no host
permission needed), waits for each tab to answer again, and falls back to
"Allow access" (optional host permission, then in-place injection through
`sidesavant:tab-inject`) when a reload is not enough. Verified by discarding a
tab with `chrome.tabs.discard` and recovering it through the button.
