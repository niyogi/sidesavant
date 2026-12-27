# SideSavant architecture

SideSavant is an MV3 Chrome extension whose UI is a **page-side panel**: an
extension iframe mounted inside the page you are reading, not Chrome's
`sidePanel` API. The manifest declares no `sidePanel` permission and no
`side_panel` key; `extension/content/content.js` builds the panel itself.

The design follows one split of responsibility:

- **The content script owns the page.** It reads the DOM, extracts readable
  text, finds ad-like elements, hides/restores them, and hosts the panel
  iframe.
- **The panel owns the conversation.** It is an ordinary extension page
  (`chrome-extension://…/panel/panel.html`), so it can hold chat state, storage,
  and the SubQ API calls without going through the service worker.
- **The service worker owns browser entry points only.** Toolbar action,
  keyboard command, first-run onboarding, and answering "which tab am I in?".

## 1. Runtime shape

`extension/manifest.json` (MV3, `minimum_chrome_version` 116) declares:

| Piece | Declaration |
| --- | --- |
| Background | `background.service_worker: background/background.js` |
| Content script | `common/prefs.js`, `common/ads.js`, `common/actions.js`, `common/context.js`, `common/crawl.js`, `content/content.js`; matches `http://*/*`, `https://*/*`, `file:///*`, `run_at: document_idle`, `all_frames: false` |
| Toolbar action | `action` with icons and title "Open SideSavant (⌥S)"; no popup, so `chrome.action.onClicked` fires |
| Command | `toggle-panel`, suggested key `Alt+S` for both `default` and `mac` |
| Web-accessible resource | `panel/panel.html` and `fonts/*.woff2`, exposed to `http://*/*`, `https://*/*`, and `file:///*` |
| Options page | `options_ui.page: onboarding/onboarding.html`, `open_in_tab: true` |
| Permissions | `storage`, `unlimitedStorage`, `activeTab`, `scripting` |
| Host permissions | `https://api.subq.ai/*`, `http://*/*`, `https://*/*` |
| Icons | `icons/icon16|32|48|128.png` |

Layering inside a tab:

```
documentElement
└── #sidesavant-panel-host           fixed, right:0, z-index:2147483647,
    │                                pointer-events:none  (page cannot see in)
    └── #shadow-root (closed)
        ├── <style>                  host styles, slide transition, resize edge
        └── .wrap                    pointer-events:auto, translateX slide
            ├── <iframe>             chrome-extension://…/panel/panel.html?token=…&tabId=…
            └── .edge                drag-to-resize handle (left edge)
```

The host is appended to `document.documentElement` (falling back to
`document.body`). The shadow root is **closed**, so page script cannot reach
the iframe element, its `src`, or its `contentWindow`. The iframe is an
extension page, which is why it can use `chrome.storage` and call
`api.subq.ai` directly (the manifest host permission applies to it).

The service worker holds no chat state, but it does proxy content-script Snap
calls (page-load automation and ad detection) and owns browser operations such
as tab harvesting, history writes, and per-tab storage cleanup. Chrome can
suspend it at any time without affecting an open panel.

## 2. Panel lifecycle

### Toggling

Two browser-level paths and one in-page fallback all end in the same
`sidesavant:toggle` message or `toggle()` call:

1. **Toolbar action** — `chrome.action.onClicked` → `openPanelOnTab(tab.id)` →
   `chrome.tabs.sendMessage(tabId, { type: 'sidesavant:toggle' })`.
2. **Keyboard command** — `chrome.commands.onCommand` for `toggle-panel` →
   query `{ active: true, lastFocusedWindow: true }` → same
   `openPanelOnTab`.
3. **Content-script keydown fallback** — for environments where the command
   is not registered, `content.js` listens on `window` in the capture phase
   for Alt/Option+S (`altKey` only, no Ctrl/Meta/Shift; `event.code === 'KeyS'`
   or `event.key` `s`/`ß`). It ignores events whose target is
   content-editable or an `INPUT`/`TEXTAREA`/`SELECT`, then calls
   `preventDefault()`, `stopPropagation()`, and `toggle()`.

The command and the keydown listener can both fire for one keypress, so
`toggle()` debounces: it ignores a second toggle within 400 ms
(`lastToggleAt`).

### Injection fallback

A tab that was already open when the extension was installed or reloaded has
no content script. `background.js` catches the failed `sendMessage`, then:

```js
await chrome.scripting.executeScript({
  target: { tabId },
  files: ['common/prefs.js', 'common/ads.js', 'common/actions.js', 'common/context.js', 'common/crawl.js', 'content/content.js'],
});
await chrome.tabs.sendMessage(tabId, { type: 'sidesavant:toggle' });
```

The `activeTab` grant from the action click or command plus the `scripting`
permission makes this possible. If injection also fails (restricted page), the
error is swallowed silently.

`content.js` guards against double injection: if `window.__sideSavant` exists
and `alive()` (which checks `chrome.runtime.id`), the new injection just calls
the existing panel's `toggle()` instead of building a second host.

### Show, hide, and why the iframe stays mounted

`buildPanel()` runs once per mount and creates the host, shadow root, iframe,
and resize edge. `show()` adds `.wrap.open`; `hide()` removes it. The slide is
a CSS transform transition (260 ms, disabled under
`prefers-reduced-motion`). **The iframe is never removed on hide**, so the
panel's in-memory conversation, composer, and attachment tray survive closing
and reopening the panel in the same tab. Persistence to
`chrome.storage.session` (section 4) additionally covers navigations, where
the content script and iframe are torn down and rebuilt.

On show, the host posts `host:shown`; the panel focuses the composer. On hide
it posts `host:hidden`. The panel's close button and Escape handling send
`panel:close` to the host. Page-side Escape closes the panel only when it is
open. The panel requests page context itself on boot (`ensureContext`) and caches it for 2.5 s.
If the page removes `#sidesavant-panel-host`, the next show rebuilds it as long
as this extension context still owns the page (a superseded old context refuses
to rebuild).

Quick actions and suggested-reply chips call `send()` with their own text and
do not consume the composer draft or attachment tray; only explicit composer
submissions (form submit or Enter, `fromComposer: true`) clear them. Other
programmatic fills (selection, saved prompts, empty-state suggestions, and
queued auto-prompts) append to an existing draft with a blank line instead of
replacing it, and recalling a conversation clears the composer draft and
tab-level attachment tray for the conversation it leaves.

### Width

The left edge is a pointer-capture drag handle. Width is clamped to 340–720 px
and to the viewport minus 16 px, then saved to `chrome.storage.local` under
`sidesavant:panelWidth` on pointer up. The saved width is read when the
content script starts and re-clamped on window resize.

## 3. postMessage bridge and security model

Both sides use `channel: 'sidesavant'`. Host-to-panel messages target the extension
origin (`chrome.runtime.getURL('')`); panel-to-host messages use `'*'` because the
page origin varies and the payload holds no secret. Security does not rely on
origin checks; it relies on two invariants.

**Per-mount token.** When the content script mounts, it generates
`crypto.randomUUID()` (fallback: timestamp + random string). The token lives
in a closure variable, is placed in the iframe URL
(`panel/panel.html?token=<uuid>&tabId=<id>`), and is written to a mount record
in `chrome.storage.local`: `sidesavant:mount:<mountId> = { token, at }`. The
panel reads that record at boot and refuses to run unless the URL token
matches. This matters because `panel.html` is web-accessible: a page can frame
it with a token of its own, but it cannot read the mount record, so its token
cannot match. Every host-to-panel message is:

```js
frame.contentWindow.postMessage(
  { channel: 'sidesavant', token, type, payload },
  chrome.runtime.getURL('')
);
```

The panel checks `event.source === window.parent`, `data.channel`, and
`data.token === TOKEN` before acting. The page cannot read the token: it is in
the iframe URL, and the iframe sits in a closed shadow root.

**Panel → host carries no token.** The panel posts:

```js
window.parent.postMessage({ channel: 'sidesavant', type, payload }, '*');
```

The content script authenticates by `event.source === frame.contentWindow`
plus the channel. The token is deliberately omitted: a page can listen to
`message` events on its own window, and anything the iframe sends to the parent
would be visible to it. Only the iframe's own window can produce that
`event.source`, so the identity check is sufficient in this direction. The
token authenticates the other direction, where the host is talking to a
specific iframe.

**The panel refuses to boot without a token.** `panel.html` is
web-accessible because the in-page host frames it, so any web page could try
to frame it. `panel.js` reads `token` from the query string; if it is missing,
it empties `document.documentElement` and returns. A framed panel with no
token is an empty document, not a privileged extension context with an empty
token to spoof.

### Message types

Panel → host (`content.js` handles these):

| Type | Purpose |
| --- | --- |
| `page:context` | Request fresh page meta + readable text |
| `page:meta` | Request page meta only (supported by the host; not currently sent by the panel) |
| `page:stack-probe` | Ask for the tab's URL, title, and estimated text length |
| `page:stack-text` | `payload.maxChars`; read the page for the Stack |
| `catalog:start` | `payload.runId`, `mode` (`'pages'` or `'items'`), `maxPages`; begin a harvest |
| `catalog:stop` | `payload.runId`; set the run's stop flag |
| `catalog:status` | Ask for the current run record |
| `catalog:trim` | `payload.runId`, `count`; drop the stored text of the first `count` harvested pages once the panel has persisted them |
| `page:ad-candidates` | Collect ad candidates |
| `page:hide` | Hide candidate ids (`payload.ids`) for a scan (`payload.scanId`); a stale scan id is refused |
| `page:undo-hide` | Restore everything this mount hid |
| `panel:ready` | Panel finished booting; the host flushes a queued automatic prompt |
| `panel:close` | Ask the host to slide the panel out |

Host → panel (`panel.js` handles these):

| Type | Purpose |
| --- | --- |
| `page:context` | `{ meta, text, stats, hiddenCount }`; also resolves the pending request |
| `page:meta` | `{ meta }` |
| `page:stack-probe` | `{ url, title, estChars }` |
| `page:stack-text` | `{ url, title, text, chars, words, truncated, reason }` |
| `catalog:status` | `{ run }` |
| `catalog:progress` | `{ runId, status, pagesDone, queue, currentUrl, chars, bytes, reason }` |
| `catalog:page` | `{ runId, page }` |
| `catalog:done` | `{ runId, reason }` |
| `page:ad-candidates` | `{ scanId, meta, candidates }` |
| `page:hide-result` | `{ hidden, undoable, stale? }` |
| `page:undo-result` | `{ restored }` |
| `host:shown` / `host:hidden` | Panel visibility; `host:shown` focuses the composer |
| `host:auto-prompt` | The picker or legal-page automation asks the panel to submit (or park) a prompt |

The page itself is never a party to this bridge: the host reads and mutates
the page DOM on the panel's behalf. The panel's SubQ calls go directly to
`api.subq.ai` over `fetch`; the content script's on-load automation goes
through the worker proxy described below. MCP requests go to the user-configured
servers, and Stack link sources are fetched from the URL the user added.

## 4. Storage

All keys are namespaced with `sidesavant:`. There is no server-side storage.

### `chrome.storage.local` (persistent)

| Key | Written by | Contents |
| --- | --- | --- |
| `sidesavant:apiKey` | `panel/api.js` (`KEY_STORAGE`), used by panel settings and onboarding | SubQ API key string. MCP header values are also secrets (in `sidesavant:mcpServers`). |
| `sidesavant:panelWidth` | `content/content.js` | Last dragged panel width in px. Global, not per tab. |
| `sidesavant:attachments:<tabId>` | `panel/panel.js` | Attachment tray for that tab: `{ id, name, type, size, kind, text | dataUrl }[]`. Persisted tray is trimmed to stay under 3 MB (byte estimate). |
| `sidesavant:autoHideAds`, `sidesavant:autoLegalSummary` | `common/prefs.js` | Opt-in automatic page actions (default false). |
| `sidesavant:excludedDomains` | `common/prefs.js` | Lowercase bare hosts where automatic actions never run. |
| `sidesavant:prefsSurveyed` | `common/prefs.js` | The first-run preference survey has been completed. |
| `sidesavant:mount:<mountId>` | `content/content.js` | `{ token, at }` written before the iframe loads; the panel's boot-time check. Removed with the tab. |
| `sidesavant:history` | `panel/panel.js` | Archived conversations for the history sheet: `{ id, title, url, domain, messages, createdAt, updatedAt, bytes }[]`, capped at 30 records / ~3 MB. Visible turns only. |
| `sidesavant:mcpServers` | `panel/mcp.js` | User-configured remote MCP endpoints and their headers (header values are secrets). |
| `sidesavant:prompts`, `sidesavant:textSize` | `panel/panel.js` | Saved prompts and the panel type scale. |

### `chrome.storage.session` (in memory, cleared when the browser exits)

| Key | Written by | Contents |
| --- | --- | --- |
| `sidesavant:chat:<tabId>` | `panel/panel.js` | `{ id, messages, excludePage, historySuppressed, updatedAt }`. Kept: the last 2 hidden page-context messages and the last 40 visible messages (matching the history archive; restore also merges older archived turns). `historySuppressed` stops a cleared conversation from being re-archived after reload. |
| `sidesavant:draft:<tabId>` | `panel/panel.js` | Composer draft string, saved 400 ms after typing stops and removed when empty. |

`<tabId>` is the tab id obtained by the content script from the background
(`sidesavant:whoami` → `sender.tab.id`) and passed in the iframe URL; the panel
falls back to `m` plus the first eight characters of the mount token if it is
absent. Session history is therefore
keyed by tab id, not stored per tab by the browser.

## 5. File map

```
extension/
  manifest.json                MV3 declaration: worker, content script, action,
                               command, WAR, options page, permissions, icons
  background/background.js     Service worker: action + command handlers,
                               scripting injection fallback, whoami, open onboarding,
                               first-run onboarding on install
  content/content.js           In-page host: closed shadow root + iframe,
                               toggle/debounce/keyboard, width persistence,
                               readable-text extraction, ad candidate scoring,
                               hide/undo, postMessage bridge
  panel/panel.html             Panel markup: topbar, page strip, chips, chat,
                               composer, settings sheet; loads vendor libs,
                               api.js, panel.js
  panel/panel.css              Panel styling
  panel/panel.js               Panel logic: token gate, context, conversation and
                               streaming, Markdown rendering, attachments,
                               settings, quick actions, local/session persistence
  panel/api.js                 SubQ client shared with onboarding: BASE
                               https://api.subq.ai/v1, key get/set, verifyKey
                               (GET /v1/models), chatStream (POST
                               /v1/chat/completions, SSE), snap (POST /v1/systemone)
  panel/vendor/marked.min.js   Local Markdown parser (no CDN)
  panel/vendor/purify.min.js   Local DOMPurify sanitizer (no CDN)
  panel/vendor/pdfjs/          Bundled pdf.js build, worker, cmaps, and standard fonts
  panel/pdf.js                PDF text extraction for dropped files
  panel/store.js              Stack storage: IndexedDB documents, session manifest,
                               epoch sweep
  onboarding/onboarding.html   First-run / options page
  onboarding/onboarding.css    Onboarding styling
  onboarding/onboarding.js     Key entry, verification, save via SubQ helpers
  common/theme.css             @font-face for bundled Timeless faces + design tokens
  common/actions.js            shared plan parsing/validation, risk + field helpers
  common/protocol.js          shared suggestion/tool-call protocol parsing; ignores
                               markers inside Markdown code fences
  common/context.js            shared Stack estimator, allocation, trimming, constants
  common/crawl.js              shared catalog URL canonicalization, queue merge, next-url pick
  panel/agent.js               browser-use loop, planner, Snap selector, task/resume UI
  fonts/TimelessSerifVF.woff2   Bundled fonts (Serif, Serif Italic, Sans)
  fonts/TimelessSerifItalicVF.woff2
  fonts/TimelessSansVF.woff2
  icons/icon16|32|48|128.png    Toolbar / store icons
  README.md                    User-facing overview and install steps
devnotes/                      These notes
```

Ownership summary: `content.js` is the only code that reads or changes the
page's DOM. `panel.js` owns everything the user sees and the conversation
state. `api.js` is the only code that talks to SubQ, and it is loaded by both
`panel.html` and `onboarding.html`. `background.js` never touches page content
except to inject `content.js` when it is missing.

## 6. Known limitations

- **Restricted pages cannot be injected.** `chrome://` pages, the Chrome Web
  Store, and Chrome's PDF viewer do not run content scripts, and the manifest
  matches `http://`, `https://`, and `file://` (file pages need the user's file
  access). Unmatched pages get no injection: the toolbar click or shortcut then
  does nothing; `background.js` swallows the injection error silently.
- **Some page CSPs can block extension frames.** A page's
  `Content-Security-Policy` (for example a restrictive `frame-src`) can prevent
  the `chrome-extension://` iframe from loading. There is no detection or
  fallback UI for this in the code.
- **Top-layer content can paint above the panel.** Elements in the browser's
  top layer (`<dialog>` opened with `showModal()`, popovers, fullscreen
  elements) render above all z-index stacking contexts, so the host's
  `z-index: 2147483647` does not win. The panel has no mitigation for this.
- **Session history is per tab id.** `sidesavant:chat:<tabId>` follows the
  tab, not the page: navigating within a tab keeps the conversation (the page
  context is refreshed when URL, title, or content hash changes), while a
  duplicated, restored, or newly opened tab gets a new id and an empty
  conversation. `background.js` removes the per-tab session and attachment
  keys when a tab closes; fallback mount ids (`m<token>`) used when the
  background was unreachable are not tied to a tab and can linger until the
  browser exits.
- **Ad hiding is in-page and per mount.** Ads are hidden with inline
  `display: none !important`; Undo restores the recorded inline styles from an
  in-memory map, so it only works in the same panel mount. A page re-render can
  bring ads back, and a reload restores everything.
- **Page context is bounded.** Readable text is capped at 1,000,000 characters
  (`MAX_CONTEXT_CHARS`, from `PER_SOURCE_MAX_CHARS`), selection at 20,000
  characters, and headings at 40; very long pages are truncated before being
  sent to the model.
- **Panel width is global.** `sidesavant:panelWidth` is a single value shared
  by every tab.

## 7. Automation, selection picker, and history

**Page-load automation.** `content/content.js` reads the shared preferences and
the stored key directly from `chrome.storage.local` (content scripts may use
`storage` but not `storage.session`). It waits until the page is visible, then:

- collects ad candidates and sends descriptors through `common/ads.js` to the
  worker (`sidesavant:snap`), because an MV3 content-script `fetch` is bound to
  the page's CORS origin. The worker imports `panel/api.js` with
  `importScripts()` and calls `SubQ.snap`. Chosen elements are hidden with the
  same inline-style records the manual action uses; a short
  `MutationObserver` window catches late ads.
- samples up to 7,000 characters of the page for a Snap legalese decision. At
  0.6 or higher it opens the panel and queues a summary prompt; the panel
  auto-submits once `panel:ready` arrives.

Every collection has a scan id; `page:hide` refuses a stale one.

**Selection picker.** A second closed-shadow host holds a 27 px S chip placed at
the end of the current selection. Hover expands it to "Explain this"; the click
opens the panel and queues `explain this:` plus the selection (20,000 char cap).
The panel adds page context and submits when idle, or appends to the composer
when busy.

**MCP tools.** The read-only policy in `common/actions.js` splits tool names into
words (snake/kebab/dotted/camelCase) and requires a locally read-shaped first
word with no write-shaped word to skip confirmation. Remote `readOnlyHint` and
`destructiveHint` annotations can only add caution; they never whitelist a tool.
The policy is unit-tested in `scripts/smoke.mjs`, and `scripts/mcp.test.mjs`
covers the transport's `MCP-Protocol-Version` header, re-initialization, and
session invalidation when an existing server config is re-imported. Suggestion and tool-call
blocks are parsed by `common/protocol.js` (markers inside code fences are inert);
`scripts/protocol.test.mjs` covers that parser.

**History.** `panel/panel.js` archives visible turns in
`sidesavant:history` (local, 30 records / ~3 MB) and writes the conversation id
into the per-tab session record. The history sheet recalls a record into the
panel; hidden context is dropped and rebuilt on the next send. The current
conversation can also be replaced with a new one from the same sheet.
