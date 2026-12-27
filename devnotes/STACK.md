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
| `NON_ASCII_TOKENS` | `1` | token charged per non-ASCII code unit |
| `PER_SOURCE_MAX_CHARS` | `1000000` | one page/file cannot exceed this |
| `MIN_SHARE` | `0.08` | floor per source before surplus redistribution |
| `CONTEXT_WAIT_MS` | `20000` | fan-out request timeout |

`estimateTokens()` keeps the ASCII baseline but charges every non-ASCII code
unit a full token (`NON_ASCII_TOKENS`): CJK text and emoji tokenize far denser
than four characters per token, so the plain character count would undercount
them.

## Modules and ownership

| File | Owner workstream | Contents |
| --- | --- | --- |
| `common/context.js` | foundation | estimator, `allocate()`, `trimBlocks()`, constants |
| `common/crawl.js` | foundation | `canonicalize()`, `pickNextUrl()`, `mergeQueue()` (pure) |
| `panel/store.js` | storage | IndexedDB documents, manifest, epoch sweep |
| `panel/pdf.js` | files | pdf.js text extraction |
| `panel/vendor/pdfjs/` | files | bundled pdf.js build + worker |
| `background/background.js` | plumbing | tabs fan-out, stack cleanup on tab close |
| `manifest.json` | plumbing | host permissions and content-script list |
| `content/content.js` | host | extraction, stack messages, catalog loop |
| `panel/panel.html` / `panel.css` | interface | DOM ids below, styles |
| `panel/panel.js` | interface | wiring, meter, tray, picker, assembly |

Loaded by `panel.html` before `panel.js`: `common/prefs.js`, `common/ads.js`,
`common/actions.js`, `common/protocol.js`, `common/context.js`,
`common/crawl.js`, `panel/store.js`, `panel/pdf.js`, and `panel/mcp.js`. The
content script loads `common/prefs.js`, `common/ads.js`, `common/actions.js`,
`common/context.js`, and `common/crawl.js` before `content/content.js`.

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
does not). `ensureEpoch()` serializes creation with the Web Lock
`sidesavant:epoch-init`, and `sweepEpoch()` adopts a manifest created after the
sweep started instead of deleting it, so two panels booting together cannot
purge each other's Stack. `chrome.tabs.onRemoved` deletes `byOwner` records and
the manifest.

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
| panel → host | `catalog:trim` | `{ runId, count }` |
| panel → host | `catalog:status` | `{}` |
| host → panel | `catalog:status` | `{ run }` |
| host → panel | `catalog:progress` | `{ runId, status, pagesDone, queue, currentUrl, chars, bytes, reason }` |
| host → panel | `catalog:page` | `{ runId, page }` |
| host → panel | `catalog:done` | `{ runId, reason }` |

Panel ↔ background via `chrome.runtime.sendMessage`:

| Type | Request | Response |
| --- | --- | --- |
| `sidesavant:tabs-list` | `{}` | `{ tabs: [{ tabId, windowId, active, index }] }` (no url/title without the `tabs` permission) |
| `sidesavant:tab-read` | `{ tabId, maxChars, metaOnly? }` | `{ ok, tabId, meta: { url, title, domain }, text, stats, error }` |

`sidesavant:tab-read` calls `chrome.tabs.sendMessage(tabId, { type: 'sidesavant:collect-page', payload: { maxChars, metaOnly } })`.
The content script answers `{ meta, text, stats }` from `contextPayload()`; when `metaOnly` is true it returns `{ meta, text: '', stats: null }` without walking the page.
On `chrome.runtime.lastError` the response is `{ ok: false, error: 'no-access' }`
and the panel may offer a permission grant (below).

## Permissions

`host_permissions` is `https://api.subq.ai/*`, `http://*/*` and `https://*/*`.
Reading the tabs a user already has open is the feature, so the access is
declared at install instead of requested later; the picker has no permission
prompt. `chrome://`, the Web Store, the PDF viewer and `file://` without file
access stay unreadable and are shown as unavailable rows.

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
- `truncated` is true when blocks were dropped, the joined text was cut to the cap, or the walk hit its time/element box; `reason` names it (`budget`, `time`, `elements`, or empty).

The extraction is cached per URL and limit. Any DOM mutation outside SideSavant's own hosts bumps an epoch and forces a fresh walk (hiding or undoing ads drops the cache explicitly), so a send right after a page change never gets the previous text back. The observer watches `childList`, `characterData`, and the display/extraction-affecting attributes `style`, `class`, `hidden`, `aria-hidden`, `open`, `alt`, and `role`; the panel, picker, and agent highlight hosts are ignored.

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

Stop flag: `sidesavant:catalog-stop:<tabId>`, checked before page extraction and again before appending a page or writing a checkpoint. Pausing writes only
`sidesavant:catalog-pause:<tabId>`; resuming refreshes the run's `updatedAt`
before waking the paused content script, so a pause longer than
`CATALOG_RESUME_MAX_MS` (5 minutes) is not mistaken for a stale run. Closing
the owner panel tab stops and closes the harvest tab and deletes its catalog,
stop, and pause records. Guards: same origin only, 25 pages default / 100 hard,
4 MB, 10 minutes, canonical-URL plus content-hash dedupe, deny-list
(`logout|delete|checkout|pay|cart|admin`), pause while the tab is hidden, stop
on origin or login redirect.

## Privacy and security invariants

- Page and Stack text leaves the browser only in SubQ requests (chat or Snap)
  to `api.subq.ai`. Adding a link fetches that URL directly, and MCP tool calls
  go to the servers the user configured.
- Stack text lives in IndexedDB and manifests in session storage. A live
  harvest run keeps unread page text in its `sidesavant:catalog:<tabId>` record
  in local storage until the panel reconciles and trims it.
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

Not covered by that original harness: the optional-permission grant flow (needs
a real permission prompt), items-mode harvesting (now enabled and the default),
and a request at the full 4M-token ceiling.

### Unreadable tabs

A tab shows as unavailable when its content script is gone: tabs opened before
the extension was (re)loaded, discarded tabs, or pages that can never be
scripted (`chrome://`, the Web Store, the PDF viewer, `file://` without file
access). The picker now offers "Reload tabs" (`chrome.tabs.reload`, no host
permission needed), waits for each tab to answer again, and falls back to
"Load into tabs" (in-place injection through `sidesavant:tab-inject`)
when a reload is not enough. Verified by discarding a
tab with `chrome.tabs.discard` and recovering it through the button.

Picker polish, verified in Chrome:

- Every tab row carries its own status: a spinner while it is checked, read or
  reloaded, then the domain, or an honest label ("not loaded", "no access",
  "unavailable"). A tab's name, once learned, is cached per tab id so a
  re-probe never demotes it back to "Tab N".
- "Reload tabs…" opens a confirmation (`#reload-confirm`) that explains the
  cost and lists every unreadable tab with a checkbox, so a tab holding
  unsaved work can be left alone. The reload waits for each tab's content
  script to answer again, updating rows as they come back.
- The first time the panel opens on a profile with an empty stack, a callout
  above the composer explains that Stack gathers tabs; it is dismissed by
  "Got it" or by opening the picker, and remembered in
  `sidesavant:stackCalloutSeen`.

Picker responsiveness, verified in Chrome:

- The tab list and each tab's probe result are cached for five minutes
  (`STACK_TABS_TTL`), so reopening the picker re-renders instead of touching
  every tab. The refresh icon (`#stack-refresh`) forces a full re-probe.
- `chrome.tabs.onRemoved` drops a tab from the cache; `onCreated` and
  `onUpdated` (URL or title changes) mark the list stale, so the next open
  re-queries tabs and re-probes changed ones. A refresh that is superseded by
  a newer one cannot mark the newer list fresh (`stackRefreshSeq`).
- Select all includes tabs whose background probe is still in flight, matching
  the rows (only `available === false` is disabled).
- Host access also un-redacts `url`/`title` in `chrome.tabs.query`, so the
  background now passes those through and real names appear even for tabs the
  content script cannot reach.
- "Add N sources" carries a spinner and live `Adding 2/4…` progress while it
  reads, instead of only greying out.
- "Load into tabs" injects four tabs at a time and reports per-tab results
  (`N of M loaded`), with "Reload tabs…" as the alternative that restarts the
  pages instead.

### Lazy picker

The picker paints before it probes. `tabs.query` gives every tab's name in one
call, so the full list renders immediately (rows marked "checking…") and the
probe results are folded in row by row in the background, four at a time. Each
result repaints only its own row (`updateTabRow`), never the whole list, which
matters at a hundred tabs. Tabs that answer with `no-receiver` and have an
injectable URL are loaded automatically; the buttons remain only for retries.
Measured in Chrome with 26 tabs: first paint at 10 ms with 22 rows busy, all
settled by 75 ms.

### Row actions

A tab row's name is a button that switches to that tab (`chrome.tabs.update`
plus a focused window) without touching the checkbox, and a failed row shows a
retry icon that forgets the cached attempt and tries again. The status label
carries a tooltip explaining the failure: `no-access` means the page can never
be scripted (chrome://, the Web Store, the PDF viewer, other extensions, or
file:// without file access), `no-receiver` means the content script is absent
and could not be loaded, `no-reply` means the tab did not answer in time.

### Reading progress

Adding sources shows a centered card over the picker instead of a bare
"Adding…": one row per selected tab (queued, then reading with a spinner,
then its word count and whether the text was trimmed), a progress bar, and the
pipeline note (extract in the tab, trim to budget, store locally, nothing sent
until asked). The card stays up half a second after the last source settles so
100% is actually visible, and it closes with the sheet.

### Harvest modes

The harvest sheet starts in "Links on this page" (items): it reads the main
content links from the page where the run starts, visits each once, and never
follows pagination or page-level navigation/header/footer/aside/search-region
links from that page. Links in the header/footer of an `<article>` card are
still treated as item links. Discovery happens only on that first page, so a
run cannot wander off a listing into the rest of the site. "Follow
pagination" walks rel=next and next-looking anchors across pages. Both keep one run record in storage.local,
survive the panel remount on every navigation, and stop at a login, an origin
change, the page/byte/time caps, or a dead end. Verified in Chrome on a
six-item listing (the listing plus six items in the stack) and on a four-page
paginated catalog.

Clearing the Stack also forgets the tab's finished harvest record, and only a
running harvest is reconciled back into the stack. Before this, the record of a
completed run was replayed on the next panel boot and resurrected sources the
user had cleared (reproduced in Chrome: harvest, clear, navigate, all sources
back; after the fix, none return while a live run still reconciles).
