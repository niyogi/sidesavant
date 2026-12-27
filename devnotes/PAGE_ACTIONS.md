# Page actions

This note covers the two things SideSavant does to the page it is mounted beside:

1. **Read it** — extract the readable page text (and the current selection) so Savant can answer questions about "this page".
2. **Act on it** — use SubQ Snap to classify ad-like elements, hide the ones it is confident about, and offer an undo.

The split of responsibility is deliberate and is stated at the top of `extension/content/content.js`:

> The content script is the only thing that reads or changes the page's DOM; the panel is an extension page and makes the SubQ API calls itself.

The content script is injected into every `http(s)` and `file://` page (`manifest.json`, `all_frames: false`; file pages need the user's file access). It owns the DOM, the ad-candidate map, and the record of hidden elements. The panel (`extension/panel/panel.js`) owns the conversation, the SubQ client (`extension/panel/api.js`), and the UI.

Messages between them go over `window.postMessage` on channel `sidesavant`:

- Panel → content: `{ channel, type, payload }` posted to `window.parent`. No token is attached, because the page could listen to that direction; the content script authenticates it with `event.source === frame.contentWindow`.
- Content → panel: `{ channel, token, type, payload }` posted into the iframe. The panel rejects anything whose `token` is not the per-mount token from its URL.

The page-action message types are `page:context`, `page:meta`, `page:ad-candidates`, `page:hide` / `page:hide-result`, and `page:undo-hide` / `page:undo-result`. The panel's `request(type, responseType, payload, timeout)` helper registers one waiter for `responseType`, posts the request, and resolves with the reply or `null` on timeout. There is only one waiter per response type; a second concurrent request of the same type resolves the earlier one with `null`.

---

## Page-context extraction

### `meta()`

`extension/content/content.js:66` builds the small metadata object attached to every context payload:

| Field | Source |
| --- | --- |
| `url` | `location.href` |
| `title` | `document.title` trimmed, falling back to `location.hostname` |
| `domain` | `location.hostname` |
| `description` | `meta[name="description"]` content, trimmed |
| `selection` | `window.getSelection()` string, trimmed and capped at **20,000 chars** |
| `headings` | the first **40** `h1, h2, h3` elements, `innerText` whitespace-collapsed, empties filtered out |

The selection is read at request time, so it reflects whatever is selected when the panel asks, not when the panel opened.

### `readableText()`

`extension/content/content.js`. It walks the **live DOM** rather than parsing HTML, so computed visibility is honest.

**Root.** It always walks `document.body`. Nodes inside `main, article, [role="main"]` are tracked and get a scoring bonus, but no subtree is preferred: a short `main` beside a long article cannot hide the rest of the page.

**Walk.** A depth-first recursion that emits structured blocks:

- Text nodes are whitespace-collapsed (`\s+` → one space), trimmed, and kept if non-empty.
- Only element nodes are visited; the walk stops after roughly **60,000** elements.
- `SKIP_TAGS` are dropped with their entire subtree:
  `SCRIPT, STYLE, NOSCRIPT, TEMPLATE, SVG, CANVAS, IFRAME, VIDEO, AUDIO, INPUT, BUTTON, SELECT, TEXTAREA, LINK, META`.
- `aria-hidden="true"` subtrees and the SideSavant host element are dropped.
- `getComputedStyle(el)` is checked: `display: none`, `visibility: hidden`, or `opacity` exactly `0` drops the subtree. If `getComputedStyle` throws, the element is still traversed.
- Blocks keep a little structure: `#`/`##` headings, `- ` list items, `| a | b |` table rows, fenced `pre`, and `[image: alt]` for images.
- Boilerplate regions (`nav, header, footer, aside, …`) are kept in a separate bucket that loses budget first, not discarded.

**Output and caps.** Blocks are scored (`len - 1.5 * linkChars - boilerplatePenalty + mainBonus`); while the total is over the cap, the lowest-scoring blocks are dropped (boilerplate first) and the survivors keep document order. The joined text is then hard-sliced to `MAX_CONTEXT_CHARS`, which is `PER_SOURCE_MAX_CHARS` (**1,000,000**) from `common/context.js`: one page may use the whole per-source budget. `contextPayload()` reports `stats = { chars, words, blocks, kept, dropped, truncated, reason, elapsedMs }`. `truncated` is computed from real cuts - blocks dropped, text sliced, or the walk's time/element box hit - never from `text.length >= cap`. `reason` is `'time'`, `'elements'`, `'budget'`, or empty. The full contract is in [STACK.md](STACK.md#extraction-contract-contentcontentjs).

### How the panel uses the context

- On boot, the panel requests `page:context` itself (`ensureContext`) and caches it for 2.5 s.
- Every chat send calls `ensureContext()` (`extension/panel/panel.js:2594`), which requests a fresh `page:context` with the shared **20 s** timeout (`CONTEXT_WAIT_MS`) and falls back to the last cached `state.page` if the host does not answer.
- `addContextMessage(page)` (`extension/panel/panel.js:2555`) turns the payload into a **hidden user message** whose `apiContent` is built by `pageContextContent()`: URL, title, description, up to 20 headings, then the text inside `<page_text> … </page_text>`.
- It de-duplicates by `url|title|hash` (`lastContextKey`), where the hash covers the description, headings, selection, and page text, so the same page is not re-sent on every turn while a same-length edit is still recognized.
- Hidden context messages are not rendered, but they are part of `buildApiMessages()` and are persisted with the session (the last two hidden messages are kept by `messagesToKeep()`).
- `renderPage()` shows the title, domain, a word-count badge (with a truncation tooltip), and whether a selection exists.

### Selection action

The **Ask selection** chip (`#selection-chip`, `data-action="selection"`) calls `askSelection()` (`extension/panel/panel.js:1024`):

1. It requests a fresh `page:context` (20 s timeout), falling back to `state.page`.
2. If `page.meta.selection` is empty it toasts "Select some text on the page first." and does nothing else.
3. Otherwise it appends the selection block to the composer (with a blank line when a draft already exists):

   ```
   About this selection:

   “<selection>”

   ```

   resizes the textarea, updates the send button, focuses the input, saves the draft, and toasts "Added to your draft." when it appended to existing text.

It does **not** send automatically; the user can edit the prompt or add attachments first. The selection is whatever was selected when the context was requested, capped at 20,000 characters.

---

## Snap-powered ad strip

### 1. Trigger and guards

The **Strip ads** chip (`extension/panel/panel.html:48`, `data-action="strip-ads"`) calls `stripAds(chip)` (`extension/panel/panel.js:937`).

- It returns immediately if a chat reply is streaming (`state.busy`) or another quick action is running (`state.actionBusy`).
- `ensureKey()` must find a key in `chrome.storage.local`; otherwise it shows the "Add your SubQ API key" notice, opens settings, and the strip stops.
- The chip is put into a busy state with the label **"Reading ads"**. `setChipBusy()` saves the original label in `chip.dataset.label`, prepends a spinner, and restores everything when the action ends.
- The action owns an `AbortController` (`state.actionAbort`), passes its signal to `SideSavantAds.classify()`, and the composer Stop button cancels it while `state.actionBusy` is true. Hiding the panel, starting a new chat, or recalling another conversation also aborts it, and a late result is never written into the new conversation.
- The whole body is wrapped in `try/finally`, so the chip is restored even on error or cancellation.

### 2. Candidate collection (heuristics propose, Snap decides)

The panel asks the content script for candidates:

```js
request('page:ad-candidates', 'page:ad-candidates', {}, 15000)
```

`collectAdCandidates()` (`extension/content/content.js:238`) scans `document.body.querySelectorAll(SCAN_TAGS)` with

```
div,aside,section,ins,iframe,figure,ul,li,span,a,header,footer
```

For each element it computes a heuristic score in `hintFor()` (`extension/content/content.js:185`):

| Signal | Score |
| --- | --- |
| `AD_HINT` matches the element's `id` **or** `className` | +2 |
| `AD_HINT` matches the joined attribute blob (`id`, `class`, `data-ad`, `data-ad-slot`, `data-ad-unit`, `aria-label`, `data-testid`, `src`) | +1 |
| element is an `IFRAME` and `AD_SRC` matches its `src` | +3 |
| element matches `ins.adsbygoogle, [data-ad], [data-ad-slot], [data-ad-unit]` | +4 |
| `textContent` is shorter than 400 chars and starts with `Sponsored`, `Promoted`, or `Advertisement` (case-insensitive, word boundary) | +2 |

Scores are additive. Because the attribute blob also contains `id` and `class`, a class like `ad-slot` usually scores 2 + 1 = 3. `ins.adsbygoogle` gets the +4 selector signal even though `adsbygoogle` does not match `AD_HINT` (there is no boundary after `ads`).

The two network/name regexes (`extension/content/content.js:170-171`) are:

```js
AD_HINT = /(^|[-_ ])(ad|ads|advert|advertisement|advertising|sponsor|sponsored|promo|promoted|dfp|doubleclick|taboola|outbrain|revcontent|mgid|zergnet|native[-_]?ad|ad[-_]?(slot|unit|container|wrapper|banner|block|zone)|sponsored[-_]?(post|content|module))([-_ ]|$)/i

AD_SRC = /(doubleclick|googlesyndication|googleadservices|adnxs|amazon-adsystem|taboola|outbrain|revcontent|mgid|zergnet|criteo|pubmatic|rubicon|openx|smartadserver|adsystem)/i
```

`AD_HINT` requires a boundary (`start`, `-`, `_`, or space) on both sides, so `header` does not match just because it contains `ad`. `AD_SRC` is only consulted for `IFRAME` sources.

**Filters.** An element is kept only if:

- its score is greater than 0;
- `isVisible(el)` (`extension/content/content.js:174`) is true: computed `display !== 'none'`, `visibility !== 'hidden'`, `opacity` is not `0`, and the bounding rect is wider and taller than **8 px**;
- its bounding-rect area is **not more than 90% of the viewport area** (this skips the page shell and full-screen overlays).

`isVisible` is about rendered size and style, not viewport intersection: an ad far below the fold still qualifies. It also does not detect clipping, off-screen positioning, or `content-visibility`.

**Ordering.** Survivors are sorted by descending score, then ascending area:

```js
scored.sort((a, b) => b.score - a.score || a.area - b.area);
```

**Wrapper-vs-child dedupe.** Iterating the sorted list, an element is skipped if an already-chosen element contains it **and** that container's area is at most `1.6 ×` the element's area:

```js
const parent = chosen.find((c) => c.el !== item.el && c.el.contains(item.el));
if (parent && parent.area <= item.area * 1.6) continue;
```

So a wrapper that was chosen first (normally because it scored higher) suppresses its child when the wrapper is not much larger. The rule is order-dependent: on equal scores the smaller child is visited first, so a same-score wrapper arrives later and both can be kept. The selection stops at **60** candidates (`MAX_AD_CANDIDATES`).

**Ids.** Chosen elements get ids `c0`, `c1`, … in final order and are stored in the per-tab `candidates` Map, which is cleared on every scan. The Map is what `hideByIds()` later resolves ids against.

**Descriptor.** `describe()` (`extension/content/content.js:210`) sends only:

| Field | Value |
| --- | --- |
| `id` | `c0`, `c1`, … |
| `tag` | lower-case tag name |
| `role` | `role` attribute or `''` |
| `idAttr` | element id, max 60 chars |
| `classHint` | first 3 class names joined by `.`, max 80 chars |
| `text` | `innerText` (or `alt`), whitespace-collapsed, max 180 chars |
| `src` | `iframe` src only, max 160 chars |
| `area` | rounded `width × height` |
| `fixed` | true if computed position is `fixed` or `sticky` |

No HTML, attributes, or page URL are sent beyond those fields. The reply is `{ meta, candidates }`.

### 3. Classification with Snap

`classifyAds(collected, chip)` (`extension/panel/panel.js:975`):

- It slices to `AD_MAX = 60` as a second line of defence.
- Each candidate becomes one line of the Snap **state**:

  ```
  [c0] <div> role="…" id="…" class="…" area=12345px fixed src="…" text="…"
  ```

  Optional fields are omitted when empty; `text` is always JSON-quoted.
- The state string is:

  ```
  PAGE
  Title: <page title>
  URL: <page url>

  The numbered entries below are DOM elements from this page. Some are advertisements or promotional clutter; most are ordinary page furniture. Judge each one only as a candidate for removal.

  [c0] …
  [c1] …
  ```

  It is built **once from the full list** and sent unchanged with every chunk, so each request sees all candidates in the state even though it only asks about its own chunk.

- Candidates are processed in chunks of **24** (`AD_CHUNK`), sequentially with `await`; 60 candidates means at most 3 Snap requests.
- For each candidate the questions object gets one entry, keyed `el_<id>`:

  ```js
  {
    type: 'noul',
    instructions: 'Is element [c0] an advertisement, sponsored placement, or promotional clutter that should be removed from this page?',
    criteria: {
      true: 'An ad, sponsored unit, promo banner, newsletter upsell, affiliate widget, or other marketing clutter',
      false: 'Editorial content, navigation, comments, related reading, a cookie notice, or functional interface',
    },
  }
  ```

- Before each chunk the chip label is updated to **"Reading X/Y"**, where `X` is the cumulative end of the chunk and `Y` is the list length.
- `SubQ.snap({ state, questions })` posts to `https://api.subq.ai/v1/systemone` with `model: 'subq-snap-1.3'` and the bearer key (`extension/panel/api.js`). It is a plain JSON request/response, not a stream.
- Answers are read from `response.answers['el_' + id]`. An id is marked for removal only when `answer.noul` is a **number** and `>= 0.7` (`AD_THRESHOLD`). Missing answers, other types, and values below the threshold are treated as "no".

If no id passes, the panel toasts "Snap found nothing worth removing." and nothing is hidden.

### 4. Hiding and undo

Back in the content script, `hideByIds(ids)` (`extension/content/content.js:276`):

- For each id, look it up in the current `candidates` Map; skip if the element is missing, no longer connected (`el.isConnected`), or already recorded as hidden (the `hidden` Map is keyed by the element, so recycled ids cannot collide).
- Record the current **inline** values and priorities for both properties:

  ```js
  { el, display, displayPriority, visibility, visibilityPriority }
  ```

- Store the record in the `hidden` Map keyed by the element.
- Apply `el.style.setProperty('display', 'none', 'important')`.
- Return `{ hidden: count, undoable: hidden.size }`.

The panel calls this with an **8 s** timeout. If the result is missing or `hidden` is 0, it toasts "Those elements were already gone." Otherwise it toasts "Hid N element(s)." and adds an action card: *"Hid N ad element(s) on this page."* with an **Undo** button. A new action card disables the previous card's button and labels it "Superseded".

Undo asks the content script to run `undoHidden()` (`extension/content/content.js:295`):

- For every record in `hidden`: if a `display` value was recorded, restore it with its original priority; otherwise `removeProperty('display')`. The same for `visibility`.
- Clear the Map and return `{ restored: count }`.

So undo restores the exact inline values that were there before hiding, and removes the properties entirely if there were none. The panel toasts the restored count. The card's button goes "Working…" → "Done". Undo restores **all** records held by this content-script instance, not just the latest batch, and it counts records even if the element has since been detached.

### Why the panel makes the API call

- The panel is an extension page (`chrome-extension://…`), so its `fetch` origin is the extension and the manifest's `host_permissions` entry for `https://api.subq.ai/*` applies. A content-script fetch is tied to the page's origin/CORS context instead.
- The API key lives in `chrome.storage.local` under `sidesavant:apiKey` and is read inside the panel's SubQ client. It is never posted into the page or sent over the page-action messages; the content script only ever sees element ids and sends back descriptors.
- The content script stays a DOM worker: it collects candidates, hides elements, and undoes them. Model choice, prompting, thresholds, and error handling stay in the panel.

### Why hide instead of `element.remove()`

`display: none !important` is reversible with the information the content script records. `element.remove()` would detach the node: it cannot be undone without keeping the node (or a clone) and re-inserting it at the right position, it can break page scripts that hold references or listeners to the element, and it permanently changes the DOM structure the page may depend on. Hiding keeps the element connected, so undo can restore the previous inline values exactly, and the page's own code still sees the element. The inline `!important` also beats ordinary author stylesheet rules, so the hide wins without editing classes or attributes.

---

## Automatic actions

The two preference switches in `common/prefs.js` turn the manual actions into opt-in automatic ones. Automation runs in the content script on page load, not when the panel opens.

- `runAutomation()` waits for the page to be visible (background tabs defer), reads the key and preferences, and returns on an excluded domain. It runs once per page load.
- `autoHideAds()` calls the same candidate heuristics with a `WeakSet` of already-judged elements, sends the descriptors through `common/ads.js` to the background Snap proxy, and hides the chosen ids. A `MutationObserver` window (up to 3 rescans, 20 s) catches late-injected ads without re-asking about the same nodes. Elements are marked judged only after Snap succeeds, and a scheduled rescan waits instead of burning a pass while a Snap round is in flight.
- Every collection carries a scan id. `page:hide` rejects a stale id, so an in-flight Snap answer cannot hide elements that belong to a newer collection.
- `autoDetectLegalese()` sends a 7,000-character sample to Snap with one `noul` question (30 s timeout). At 0.6 or higher it opens the panel and queues a plain-English summary prompt; the panel auto-submits it when ready and idle.
- Domains are normalized to bare lowercase hosts and matched by suffix: `example.com` covers `news.example.com`.
- Because MV3 content-script fetches use the page's CORS origin, the Snap call goes through `background.js` (`sidesavant:snap`), which imports `panel/api.js`. The panel keeps calling SubQ directly.

---

## Failure modes and what is intentionally not handled

### Ad strip

- **No key / rejected key.** No key: notice plus settings, action aborts. 401: notice and an error card pointing at settings. 429: error card noting rate limiting. Other statuses/network errors: an error card titled "Could not strip ads".
- **Timeouts.** 15 s for candidate collection, 8 s for hide and undo. A timeout resolves to `null`; the panel treats it as no result (toast or silent no-op for undo).
- **Nothing to do.** No candidates → toast. Snap returns no ids above 0.7 → toast. Every candidate already gone or already hidden → toast "Those elements were already gone."
- **Chunk failure aborts the whole strip.** `classifyAds` awaits chunks in a loop and only returns after all of them. If a later chunk throws (HTTP error, network), earlier passing ids are discarded and nothing is hidden.
- **Malformed Snap output.** Only `answers.el_<id>.noul` numbers are read. A different response shape silently yields no removals.
- **Cap and scan set.** At most 60 candidates per scan; elements outside `SCAN_TAGS`, inside shadow roots, or inside iframes (the iframe's own contents) are never inspected. A cross-origin ad iframe can only be hidden as an iframe element if its `src` or attributes trip a heuristic.
- **One-shot scan.** There is no `MutationObserver`. Ads loaded later, re-inserted after hiding, or swapped in by the page are not re-evaluated or re-hidden. The page can also override the inline style with its own script.
- **Heuristic blind spots and false positives.** Canvas-drawn ads, plain-text ads with innocuous wrappers, or ads inside otherwise normal containers may be missed. Sponsored editorial, newsletter prompts, or affiliate widgets may be classified as ads. Snap's judgment at the 0.7 threshold is final; the user never reviews the list before hiding.
- **Full-viewport elements are excluded** by the 90%-of-viewport filter, so full-screen interstitials/overlays are not candidates.
- **Layout is not repaired.** Hiding a wrapper can leave blank space or shift the page; no placeholder or reflow cleanup is attempted.
- **Undo is global, not per element or per batch.** The `hidden` Map is keyed by element, persists across scans in the same content-script instance, and is cleared only by undo. A later scan cannot confuse a new element with an old record. The newest action card's Undo restores everything hidden so far, including earlier batches.
- **Panel reload loses the Undo card.** The hidden records live in the content script, but action cards are not persisted; after a panel reload there is no UI path to undo until the page reloads (or a new strip creates a new card).
- **Navigation resets everything.** A full page load creates a new content script and panel; hidden records and candidate ids are gone.
- **Concurrency.** `request()` keeps a single waiter per response type. Overlapping requests of the same type (for example two `page:context` calls) resolve the earlier one with `null`.

### Page context

- **Hard caps.** 1,000,000 characters of text (`PER_SOURCE_MAX_CHARS`), roughly 60,000 visited elements, a ~2 s walk, and 20,000 characters of selection. Whole low-scoring blocks are dropped first; if the total is still over, the text is sliced at the cap. There is no truncation marker inside the text; only `stats.truncated` and `stats.reason` tell the panel.
- **Visibility is style-only.** Elements clipped, moved off-screen, or hidden with `content-visibility` are still included. Conversely, `opacity: 0` and `visibility: hidden` subtrees are dropped even if they contain meaningful text.
- **Skipped content.** Form controls, buttons, media, SVG/canvas, iframes, script/style, `aria-hidden="true"` regions, and shadow DOM are not read. Image `alt` text is kept as `[image: alt]`.
- **Snapshot semantics.** Lazy-loaded or infinite-scroll content that is not in the DOM yet is missing. The walk reflects the page at request time.
- **Stale fallback.** If the 20 s context request times out, the panel reuses `state.page`; if that is also absent, the question is sent with no page context.
- **Dedupe by content.** `url|title|contentHash` covers description, headings, selection, and page text, so a same-length edit or a different same-length selection is re-sent.
- **Selection is manual.** The selection action only fills or appends to the composer; it never sends. The selection may be stale by the time the user sends.
- **Untrusted page text.** Page text is placed in a hidden user message inside `<page_text>` tags, but it is not sanitized or treated as untrusted instructions. A page that contains prompt-injection text is passed to the model as-is.
