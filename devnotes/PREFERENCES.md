# Preferences, automatic actions, and the uninstall page

SideSavant has two opt-in behavior switches and one exclusion list. They are
collected after the first API key is saved, editable later from the panel's
Settings sheet, and consumed by the content script when pages load.

## Storage

`extension/common/prefs.js` is the single source of truth, shared by
`panel.html` and `onboarding.html` (both load it as a classic script and use
`window.SideSavantPrefs`).

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `sidesavant:autoHideAds` | boolean | `false` | Run the Snap ad strip automatically as pages load |
| `sidesavant:autoLegalSummary` | boolean | `false` | Detect legal pages and summarize them in plain English |
| `sidesavant:excludedDomains` | string[] | `[]` | Sites where neither automatic action runs |
| `sidesavant:prefsSurveyed` | boolean | `false` | The first-run survey was completed |

All four live in `chrome.storage.local`. Nothing is synced or sent anywhere.

### Domain normalization

`normalizeDomain()` takes whatever the user pastes - a URL, a host with a
port, mixed case, a leading `www.` - and keeps a bare lowercase host. A leading
`www.` is dropped so excluding `www.example.com` also covers `example.com`.
`normalizeList()` de-duplicates, rejects garbage, and caps the list at 100.
`isExcluded(host, list)` matches the host itself or any subdomain:
`example.com` excludes `news.example.com`.

## First-run survey

`extension/onboarding/` reveals a survey card after a key is saved (or on
load when a key already exists and `prefsSurveyed` is false):

1. **Hide ads automatically** - "Runs as pages load, except on sites you
   exclude. Snap hides the clutter."
2. **Translate legalese** - "On legal-looking pages, opens the panel and asks
   for a plain-English summary."

The "Excluded sites" editor only appears while at least one switch is on. Switches and domains save immediately; **Done** records `prefsSurveyed`
and collapses the card. The same controls exist in the panel's Settings sheet,
so `chrome.storage.onChanged` keeps both surfaces in sync.

Under the survey, a single quiet line states the product's privacy position:
*Private by design.* No tracking, no analytics: the key, conversations, and
attachments are stored in the browser; the only things sent anywhere are the
SubQ requests that answer the user, plus any MCP servers or Stack links the
user adds.

## Automatic behavior

Automation lives in the content script and runs on page load, not when the panel opens. The panel is only a surface for the results.

- `runAutomation()` in `content/content.js` waits until the page is visible (background tabs defer), reads the shared preferences and the saved key, and returns on an excluded domain.
- `autoHideAds()` collects heuristic candidates into `autoSeen` (a `WeakSet`), sends descriptors through `common/ads.js` to the background Snap proxy, then hides the chosen ids with the same inline `display:none !important` and in-memory undo records as the manual action. A short `MutationObserver` window re-scans for late ads; already-judged elements are not asked about twice.
- A scan id (`s0`, `s1`, …) accompanies every collection. `page:hide` refuses a scan whose id is no longer current, so a slow Snap answer can never hide elements from a newer collection.
- `autoDetectLegalese()` sends up to 7,000 characters from `pageDigest(7000)` (it prefers `main`/`article` when large enough and skips script/style/SVG/canvas and editable fields) to Snap with one `noul` question. At 0.6 or higher it opens the panel (if it is not already open) and queues the plain-English summary prompt; the panel auto-submits it once ready and idle.
- Excluded domains apply to both, by host suffix.

The panel is not the API caller for this path: content scripts are CORS-bound to the page origin in MV3, so `background.js` imports `panel/api.js` and exposes a `sidesavant:snap` message. `common/ads.js` takes the Snap transport as an argument: `SubQ.snap` in the panel, the worker proxy in the content script.

## Selection picker

`content/content.js` keeps a second closed-shadow host. On `selectionchange` (and `mouseup`) it positions a 27 px S chip at the end of the selection; hover expands it to "Explain this". It hides for selections in inputs or contenteditable regions, on scroll, on an outside mousedown, and on Escape. Alt/Option+E is the keyboard equivalent and also ignores editable targets and composition.

Clicking it clears the selection, opens the panel, and queues `explain this:` plus up to 20,000 characters of the selection. The panel adds the current page context and auto-submits when idle and the composer is empty; when busy or holding a draft it appends the prompt to the composer instead and says so.

## History

Conversations are archived in `chrome.storage.local` under `sidesavant:history`:

- records are `{ id, title, url, domain, messages, createdAt, updatedAt, bytes }`
- only visible turns are stored (last 40 per record): no page context, no attachment payloads
- 30 records maximum and roughly 3 MB total, oldest dropped first
- the per-tab session record carries the same `id`, so recall survives navigation
- the session copy keeps the last 40 visible messages; saving merges the already-archived older messages back in and restore folds archived older turns back into the live conversation, so reload, History recall, and the visible transcript agree
- the history sheet (clock icon, top right) lists records and loads one into the panel; the next message continues it. **New chat** starts a fresh id. **Clear history** and **Clear all** (saved prompts) ask for inline confirmation before deleting.

On recall, hidden context is deliberately dropped and `lastContextKey` reset, so the next send rebuilds context for the current page. Recall also clears the composer draft and the tab-level attachment tray so state from the conversation being left never crosses into the recalled one. Clearing history keeps the visible conversation open but suppresses re-archiving that conversation id until a new chat starts; the suppression is carried in the session record so it survives a reload.

## Uninstall page

`site/uninstall.html` is a standalone static page: paper background, Timeless
Serif thank-you, a link home, and the Subquadratic footer. It deliberately has
no survey or form.

Chrome cannot open a `chrome-extension://` page after the extension is removed,
so this page must be hosted on a normal origin. Copy `site/` to any static
host, then set `UNINSTALL_URL` in `extension/background/background.js` and
reload the extension. While the constant is empty, no uninstall URL is
registered.

## Manual test checklist

1. Load `extension/` unpacked, paste a key on the welcome page, and confirm the
   survey appears.
2. Turn on both switches, add `example.com`, reload the panel, and check the
   Settings sheet reflects the same state.
3. Open an excluded domain - no automatic ad strip or summary.
4. Open a news page - ads hide on load, and the panel shows an Undo card.
5. Open a terms page - the panel opens with the summary.
6. Highlight text, hover the S, choose Explain this - the panel opens with the prompt.
7. Send a few messages, close the tab, reopen the panel, recall from History, and continue.
8. Remove the key and confirm both the panel and onboarding ask for it again.
