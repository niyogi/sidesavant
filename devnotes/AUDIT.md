# SideSavant extension audit

> **Status note.** This is the record of an independent audit taken during the
> first build. Most should-fix items and several nits were addressed right
> after it: element-keyed hide/undo, the inert closed panel, the markdown copy
> buttons, partial-answer retention, context pruning, storage-quota warnings,
> Snap timeouts, dialog semantics, the `aria-live` scope, contrast tokens, SSE
> flushing and JSON guards, prompt-boundary escaping, tab-close cleanup, and
> `file://` support. Treat findings below as leads to re-verify against the
> current code, not as a live bug list.

Read-only audit of every file under `extension/` (manifest, service worker,
content script, panel HTML/CSS/JS, SubQ client, onboarding, shared theme).
No extension source was modified. Line references are to the files as they
exist in this tree.

**Scope and method.** `manifest.json` was parsed as JSON and every referenced
path was resolved on disk: all icons (`icons/icon{16,32,48,128}.png` are valid
PNGs at the declared sizes), the three WOFF2 fonts, `panel/panel.html`,
`content/content.js`, `background/background.js`, `onboarding/onboarding.html`
and the panel/onboarding scripts and vendored libraries exist. Every `url()`,
`src=` and `href=` in the CSS/HTML resolves to a local file or an external
link. The code was then read in full and cross-checked for MV3 lifecycle,
messaging, storage, streaming, DOM-extraction and layout issues.

## Verdict

**No blockers.** The extension as it stands should load unpacked as a valid
MV3 extension, the service worker starts, and the panel opens from the toolbar
button and from `Alt/Option+S`. The problems below are runtime correctness,
data-loss, accessibility and hardening issues, not load failures.

One caveat on "opens": on `file://` pages (with "Allow access to file URLs")
the content script can be injected on demand but the panel iframe will be
blocked — see R10.

---

## Should-fix

### Confirmed bugs

**S1. A second injection after an extension reload creates a second panel.**
`content/content.js:16` guards with `window.__sideSavant.alive()`, and
`alive()` (line 447-453) returns `Boolean(chrome.runtime && chrome.runtime.id)`.
After the extension is reloaded, the old content script's `chrome.runtime.id`
is `undefined`, so the guard fails, a new host/iframe is appended, and the
old instance's `chrome.runtime.onMessage` listener (line 535) is still
registered. Both listeners now call their own `toggle()`, and each instance
debounces only itself (`lastToggleAt`, line 441), so one `Alt+S` press toggles
two panels in opposite directions. The old iframe is also dead but still
mounted. *Fix:* before building, check
`document.getElementById(HOST_ID)`; if a host exists, tear it down (remove the
node) or reuse it, and never keep two `onMessage` listeners. Also treat an
invalidated runtime as "replace", not "reuse".

**S2. All tabs share one conversation when `whoami` fails.**
`panel/panel.js:13`: `TAB_ID = params.get('tabId') || 'tab'`. In
`content/content.js:383-390` the host falls back to `start()` with
`tabId = null` when the whoami round-trip errors or is slow, so the panel URL
becomes `?tabId=` and every such tab reads/writes
`sidesavant:chat:tab`, `sidesavant:draft:tab` and
`sidesavant:attachments:tab` (lines 21-23). This breaks the per-tab isolation
the README advertises. *Fix:* use a per-mount fallback id (the mount token)
instead of the literal `'tab'`, and re-key the session once the real tab id
arrives.

**S3. `hidden` is keyed by candidate id, which is reused across collections.**
`content/content.js:280,288` store hidden elements in a `Map` keyed by
`c0…cN`, but `collectAdCandidates()` regenerates those ids on every run
(line 238-274) and `hidden` is never cleared between runs. After a second
Strip ads pass, `hidden.has(id)` can be true for a *different* element, so it
is silently skipped; and Undo (`undoHidden`, line 295) restores whichever
element was stored first. If the same element is hidden under two ids, the
second record saves `display: none !important` as the "original", and Undo
re-applies it, leaving the element permanently hidden. *Fix:* key the map by
element (`WeakMap`/`Map<Element, record>`), or clear it (and undo) before each
new collection.

**S4. Escape closes the panel even from page inputs.**
`content/content.js:510-512` hides on any `Escape` while the panel is open,
including when the user is editing a page input, has a native `<dialog>` or
autocomplete open, or is dismissing a page overlay. The panel's own Escape
handler (`panel/panel.js:1148`) already covers the panel side. *Fix:* ignore
Escape when `event.defaultPrevented`, when the target is editable
(`INPUT/TEXTAREA/SELECT/contentEditable`), or when focus is inside a page
dialog; only close when the panel itself has focus or nothing else consumed
the key.

**S5. The copy-code buttons rendered in messages are inert.**
`panel/panel.js:204-238`: `markdownHtml()` builds the `<button class="copy-code">`
nodes with click listeners on a detached `box` (line 226-228), then returns
`box.innerHTML` (line 238). Callers assign that string with
`body.innerHTML = markdownHtml(...)` (lines 373 and 420), which recreates the
buttons without listeners. *Fix:* return the element (or a fragment) and
append it, or use one delegated click listener on `#messages` for
`.copy-code`.

**S6. A failed stream loses the visible answer.**
`panel/panel.js:832-870`: `makeStream()` already painted the deltas, but on a
non-abort error the catch calls `stream.remove()` and never saves `full`.
The user message stays in history, the partial answer disappears, and
`saveSession()` persists the session without it. *Fix:* on error, keep the
partial text as an assistant message (optionally marked incomplete) before
showing the error card.

**S7. Hidden page-context messages accumulate for the whole tab session.**
`panel/panel.js:635-640` (`buildApiMessages`) sends every message in
`state.messages`, including every hidden context message ever added
(`addContextMessage`, lines 613-625). `messagesToKeep()` trims storage to the
last two contexts (line 876), but the live array is never pruned, and each
context can be up to 120k characters (`MAX_CONTEXT_CHARS`,
`content/content.js:38`). Requests grow without bound and will eventually hit
the model context limit; a 400 from that is shown as a generic error.
*Fix:* keep only the most recent hidden context in `state.messages` (replace
the previous one when adding a new one), and/or prune before building
messages.

**S8. Session persistence fails silently at quota.**
`panel/panel.js:882-888` calls `storageSet('session', …)` on
`chrome.storage.session` with the full visible history (24 messages plus two
contexts of up to 120k chars each). `storageSet` (lines 125-136) resolves
`true` regardless of `chrome.runtime.lastError`, so a quota failure looks
like success and the conversation quietly vanishes on reopen. *Fix:* honour
`lastError`/resolve `false`, surface a toast, and trim older messages until
the write succeeds.

**S9. Attachment tray can silently fail to persist.**
`panel/panel.js:699-711` trims to 4 MB of *character length* (base64 data URLs
for images, UTF-16-ish text), then `storageSet`s into `chrome.storage.local`,
which also holds the API key. With 10 MB total quota, a 4 MB tray plus other
data can exceed it; failure is ignored as in S8 and the UI still shows the
attachments. *Fix:* check the write result, account for byte size
(`dataUrl.length * 0.75` for base64), and tell the user when the tray was not
saved.

**S10. Strip ads cannot be cancelled and has no timeout.**
`panel/panel.js:937-973`: the chip is put in `busy` state (`pointer-events:
none`, `panel.css:194-199`) and `classifyAds()` awaits `SubQ.snap(...)`
(line 1014) with no signal or timeout. If Snap hangs, the action spins
forever; the stop button is not wired to it (`state.abort` is only set in
`streamReply`, line 835) and the only escape is closing the panel. *Fix:* give
the action its own `AbortController`, pass `signal` to `SubQ.snap`, add a
timeout, and expose a cancel affordance on the chip or the stop button.

**S11. The settings sheet is not a real dialog.**
`panel/panel.html:127` is a `<section aria-hidden="true" aria-label="Settings">`
with no `role="dialog"`/`aria-modal`, no focus trap, and no focus restore.
`panel/panel.js:532-544` only focuses the key input when `focusKey` is true
(from the "Add key" path); opening from the gear leaves focus on the gear
behind the sheet, and Tab can move into controls behind it. `closeSettings`
(lines 546-556) sets `aria-hidden="true"` while focus may still be inside the
sheet (invalid ARIA). *Fix:* `role="dialog" aria-modal="true"`, `inert` on the
rest of the app while open, focus the first control on open, trap Tab, restore
focus to the trigger on close.

**S12. `aria-live="polite"` is on the whole chat log.**
`panel/panel.html:70`: every streamed token mutates the live region
(`makeStream().push`), so screen readers can be flooded with partial
announcements. *Fix:* move the live region to a small status element (e.g.
"Savant is replying…"), or set `aria-busy="true"` while streaming and announce
only the finished message.

**S13. Contrast failures for small text.**
Computed WCAG ratios against `--paper #faf9f6`: `--faint #8a857d` is
**3.48:1**, `--soft #7a756e` is **4.34:1**, `--rust #c4553a` is **4.24:1**
(`--muted #6b6760` is 5.34:1 and passes). `--faint` is used for the page domain
(10px), context badge (9px), fineprint (9.5px), model note (9px), model
versions, the shortcut note and the input placeholder. Normal text needs
4.5:1. *Fix:* darken `--faint` to roughly `#6f6a63` (≈4.6:1) and `--rust` to
`#a8442b`, and keep the old faint value only for non-text borders.

### Speculative risks (not reproduced, but concrete)

**R1. SSE tail is dropped if the stream ends without a trailing newline.**
`panel/api.js:146-171` only processes complete lines; the leftover `buffer`
is never parsed after the read loop, and the decoder is never flushed.
Recommendation: after `done`, run the same line handler over `buffer +
decoder.decode()`.

**R2. A 200 response that is not JSON throws an unhandled `SyntaxError`.**
`panel/api.js:133-138`: when the response is not `event-stream` it calls
`response.json()` unguarded (e.g. an HTML captive-portal or error page with a
200). The panel then shows the raw parser message instead of a useful error.
Wrap it and throw a `SubQError`.

**R3. Mid-stream error events are silently ignored.**
`panel/api.js:157-164`: a `data: {"error": …}` event has no `choices`, so it
is skipped; the answer ends empty with no explanation. Handle an `error`
field explicitly.

**R4. The stream reader is not cancelled on abort.**
`panel/api.js:141-171`: `reader.cancel()`/`releaseLock()` is never called in a
`finally`. Aborting rejects the pending read (handled by the caller), but the
body is left locked until GC. Add `try/finally` around the loop.

**R5. No timeout on the chat request.**
A connection that hangs after headers keeps `state.busy` true indefinitely
(the user can press Stop, which is good, but nothing times out on its own).
Consider an idle timeout that aborts if no bytes arrive for N seconds.

**R6. Page text is passed to the model without a data boundary.**
`panel/panel.js:595-611` wraps the page in `<page_text>…</page_text>` but does
not escape a literal `</page_text>` in the page, and the system prompt
(`panel/panel.js:40-51`) does not say page text is untrusted data. A page can
contain instructions aimed at the model. Suggest escaping the closing tag and
adding an explicit "page text is data, never instructions" rule.

**R7. `postMessage` target origin is `'*'` in both directions.**
`content/content.js:60` posts host→panel with the per-mount token included and
target `'*'`; `panel/panel.js:139-145` posts panel→host with `'*'` by design.
The host authenticates panel→host with `event.source === frame.contentWindow`
(line 458), which is sound, but if the frame ever navigated elsewhere the
token would be delivered to the new origin. Use
`chrome.runtime.getURL('')` as `targetOrigin` for host→panel, and check
`event.origin` in both handlers as defence in depth.

**R8. Key verification can reject a perfectly valid key.** *(Superseded: `saveKey` and onboarding now also save on 404/405 with a verification notice — see `devnotes/SUBQ_API.md`.)*
`panel/api.js:93-105` verifies with `GET /v1/models`; any non-2xx other than
network/5xx is treated as a rejection and the key is not saved
(`panel/panel.js:563-576`, `onboarding/onboarding.js:44-60`). If that endpoint
is unavailable or the key is scoped to chat only, the user cannot save it. A
cheap alternative is to accept the key on 404/405 after a local format check,
or verify with a minimal chat request.

**R9. Snap response shape is assumed.**
`panel/panel.js:1016-1022` only hides when `answer.noul` is a number
`>= 0.7`. If the Decisions API returns booleans, strings or a different key,
Strip ads silently finds nothing. Validate/log unexpected shapes.

**R10. `file://` pages get a blank panel.**
The content script is injectable there via `activeTab`, but
`web_accessible_resources` (`manifest.json:55-65`) only matches
`http://*/*` and `https://*/*`, so the panel iframe is blocked and the host has
no error path. Either add `file:///*` to the WAR matches or refuse to inject on
non-http(s) schemes with a visible notice.

**R11. Fixed-position host can be contained by a transformed ancestor.**
`content/content.js:312-372` appends the host to `document.documentElement`
with `position: fixed`. If the page sets `transform`/`filter`/`contain` on
`html`, the panel is positioned relative to that box and can be clipped or
misplaced. Consider appending to `body`/`documentElement` and detecting this
case, or using the top layer (`dialog.show()`/`popover`) which escapes
transformed ancestors.

**R12. DOM extraction cost on large pages.**
`content/content.js:99-155` calls `getComputedStyle` for every element visited
(up to 60k) and reads `preferred.innerText` twice (lines 100-103), forcing
style/layout work on the page's main thread on *every* send (`ensureContext`,
`panel/panel.js:629-633` re-requests context each message). Separately,
`hintFor` (line 205) reads `el.textContent` for every scanned element before
its score is known. Recommend caching the extracted context per URL (and
invalidating on request), batching style reads, and computing `textContent`
only for elements that already scored.

---

## Nits

- **N1. Stale shortcut claim.** `panel/panel.html:124` says "⌥S to close", but
  when focus is inside the panel iframe the host's `Alt+S` listener
  (`content/content.js:498`) never sees the key; on macOS Option+S types `ß`.
  Either handle Alt+S in the panel itself (send `panel:close`) or change the
  copy.
- **N2. Focus is lost after closing.** `content/content.js:433-439` only
  removes the `open` class; the iframe stays mounted and focused, so keyboard
  focus is trapped in an off-screen frame. Blur the frame and restore focus to
  the page on close.
- **N3. Dead message types.** `page:visibility` (posted at
  `content/content.js:468`) and `page:ping`/`page:pong` (lines 481-484)
  have no handler in the panel switch (`panel/panel.js:248-282`).
- **N4. Dead CSS / state.** `.chip.done` (`panel.css:214-218`) is styled but
  never added; `setChipBusy` removes a class it never sets
  (`panel/panel.js:916-936`). The action card's button stays "Done" and
  disabled forever after Undo (`panel/panel.js:450-472`).
- **N5. Textarea growth.** `#input` has `max-height: 150px`
  (`panel.css:763`) while `autosize()` caps at 150 (`panel.js:1038-1041`);
  long drafts rely on the default textarea overflow. Set
  `overflow-y: auto` explicitly.
- **N6. Smooth scroll fights streaming.** `.chat { scroll-behavior: smooth }`
  (`panel.css:228`) plus `scrollTop = scrollHeight` on every delta
  (`panel.js:328-334`) restarts a smooth animation per token and lags behind;
  the scroll listener also re-evaluates `state.stick` from those programmatic
  scrolls. Use instant scrolling while streaming (or `scrollTo({behavior:'instant'})`).
- **N7. Tables overflow the narrow panel.** `.msg-body table` has no scroll
  container (`panel.css:459-478`); at 340px wide tables with long cells push
  past the chat's `overflow-x: hidden`. Wrap tables in an overflow container.
- **N8. Chips overflow without affordance.** `.chips` scrolls horizontally with
  hidden scrollbars (`panel.css:150-166`); at 340px the third chip ("Ask
  selection") is partially off-screen, and adding a spinner while busy pushes
  it further. Shorten labels at narrow widths or allow wrapping.
- **N9. Icon SVG hard-codes the background.** `panel/panel.html:20-22` and
  `onboarding/onboarding.html` draw the gear's inner circles with
  `fill="#faf9f6"`, which mismatches the `--cream` hover background and any
  future dark theme. Use `fill="var(--paper)"` or `currentColor` with a mask.
- **N10. Resize handle is mouse-only.** `content/content.js:394-423`: the
  `.edge` handle has a `title` but no `role="separator"`, tabindex or
  arrow-key support.
- **N11. Width is capped at 720 by drag** (`content/content.js:37`) although
  the panel design range is 340-424; also the resize handler clamps but does
  not persist the clamped width.
- **N12. Draft loss on quick close.** `saveDraft` is debounced 400ms
  (`panel/panel.js:1061-1062`); closing the panel before it fires loses the
  last keystrokes. Flush on `pagehide` and on `panel:close`.
- **N13. Per-tab storage keys are never cleaned up.** `sidesavant:chat:<tabId>`,
  `:draft:` and `:attachments:` entries survive tab close forever and consume
  the quota that S8/S9 depend on. Add a `chrome.tabs.onRemoved` cleanup in the
  service worker.
- **N14. Attachment trimming is silent-ish and front-biased.**
  `panel/panel.js:699-711` drops the *oldest* attachments while the user is
  adding new ones, one toast each, and the final state still may not persist
  (S9).
- **N15. `meta()` reads `innerText` twice per heading**
  (`content/content.js:74-78`) and `collectAdCandidates` keeps a redundant
  `seen` Set for a `querySelectorAll` result (line 245).
- **N16. Onboarding reveal button has no state.** `onboarding/onboarding.js:62-66`
  changes only the label; add `aria-pressed` (the panel's button has the same
  gap).
- **N17. Silent failure on restricted pages.** `background/background.js:24-30`
  swallows every injection error with no user feedback; at least badge or
  notify for non-restricted failures.
- **N18. First open does not focus the composer.** `content/content.js:425-431`
  posts `host:shown` immediately after creating the frame, before the iframe
  document exists; the panel's `host:shown` handler
  (`panel/panel.js:273-275`) only focuses the input on later opens. Focus the
  input on `panel:ready` as well.

---

## Checked and clean

- Manifest is valid JSON; every icon, font, script, stylesheet and the
  web-accessible `panel/panel.html` exists and is a valid file.
- No remote assets: fonts, `marked` (v12.0.2) and `DOMPurify` are local; the
  only built-in network endpoint is `https://api.subq.ai` (user-configured MCP
  servers and user-added Stack links are the exceptions).
- Permissions match usage: `storage`, `unlimitedStorage`, `activeTab`,
  `scripting` and the `api.subq.ai` host permission cover everything used; no
  `tabs`/`sidePanel` permission is needed (`chrome.tabs.query` only reads
  `tab.id`).
- No `default_popup`, so `action.onClicked` fires; `commands` wakes the
  service worker; the `sidesavant:whoami` response is synchronous and needs no
  `return true`.
- The declared content script means pages loaded before install get the
  on-demand `scripting.executeScript` fallback.
- Panel→host messages are authenticated by `event.source`, and host→panel
  messages by the per-mount token; a web page framing `panel/panel.html`
  without a token gets a blank document (`panel/panel.js:17-20`).
- Markdown is sanitized with DOMPurify and all links are forced to
  `target="_blank" rel="noopener noreferrer"`.
- The API key is only ever sent as an `Authorization` header, never in a URL
  or body.
- CSS is generally sound at 340-424px: ellipsized page strip, wrapping bubbles
  (`overflow-wrap: anywhere`), scrollable code blocks, wrapping attachment
  pills and key row, full-width settings sheet; the specific narrow-width
  failures are N6-N8 above.
