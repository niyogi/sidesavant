# SubQ API integration

How SideSavant talks to SubQ. The whole client is
[`extension/panel/api.js`](../extension/panel/api.js), loaded by both
`panel/panel.html` and `onboarding/onboarding.html` before their own scripts.
It exposes a single global, `window.SubQ`, and nothing else in the extension
calls `fetch` to SubQ.

## Constants

Defined at the top of `api.js`:

| Name | Value | Used for |
| --- | --- | --- |
| `BASE` | `https://api.subq.ai/v1` | Prefix for every endpoint |
| `CHAT_MODEL` | `subq-savant-1.4` | Conversation (`/chat/completions`) |
| `SNAP_MODEL` | `subq-snap-1.3` | Quick actions (`/systemone`) |
| `KEY_STORAGE` | `sidesavant:apiKey` | `chrome.storage.local` key holding the API key |

Actual endpoints are `BASE + '/models'`, `BASE + '/chat/completions'`, and
`BASE + '/systemone'`.

Calls are made from the panel, which is an extension page framed into the tab,
so the request origin is the extension itself and the manifest's
`https://api.subq.ai/*` host permission applies.

## Authentication

Every request carries the key as a header:

```
Authorization: Bearer <api key>
```

The key is read from `chrome.storage.local` on each call
(`getApiKey()` → trimmed string, `''` when absent). It is never put in a URL,
query string, or request body. `setApiKey(value)` trims the value and stores
it; an empty value removes the stored key instead of writing `''`.

A missing key is a client-side error, not a round trip: `chatStream` and
`snap` throw

```js
new SubQError('Add your SubQ API key to start.', 401, 'missing_key')
```

`SubQError` extends `Error` with `name = 'SubQError'`, `status` (default `0`)
and `code` (default `''`).

## Key verification: `GET /v1/models`

`verifyKey(key)` checks a pasted key before it is saved:

```js
fetch(BASE + '/models', {
  headers: { Authorization: 'Bearer ' + value },
});
```

No `Content-Type`, no body, no method override (a plain GET). It never throws;
it resolves one of:

| Result | Meaning |
| --- | --- |
| `{ ok: true, status, message: 'Key verified.' }` | `response.ok` |
| `{ ok: false, status, message: await readError(response) }` | Non-2xx |
| `{ ok: false, status: 0, message: 'Could not reach SubQ: …' }` | `fetch` rejected (network) |
| `{ ok: false, status: 0, message: 'Enter a key first.' }` | Empty input, no request made |

Callers (`panel.js` `saveKey`, `onboarding.js` `onSave`) persist the key when
`ok` is true, when `status === 0` or `status >= 500` (a network blip or SubQ
outage should not throw away a pasted key), or when `status === 404` or `405`
(the models endpoint could not verify it). In the latter cases the UI says it
was saved but could not be verified. Any other non-ok status (401, 403, 429, …)
is treated as a rejection: the key is not saved and the returned message is shown.

## Chat: `POST /v1/chat/completions`

`chatStream({ messages, signal, onDelta, onReasoning })` in `api.js`, called
from `panel.js` `streamReply()`.

### Request

```js
fetch(BASE + '/chat/completions', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ model: CHAT_MODEL, messages, stream: true }),
  signal,
});
```

`stream` is always `true`. No `temperature`, `max_tokens`, or other sampling
parameters are sent.

Example body (messages abbreviated):

```json
{
  "model": "subq-savant-1.4",
  "messages": [
    {
      "role": "system",
      "content": "You are SideSavant, a sharp, warm browser sidekick. …"
    },
    {
      "role": "user",
      "content": "Here is the page I am looking at in my browser. …\n\n<page_text>\n…\n</page_text>"
    },
    { "role": "user", "content": "Summarize this page." }
  ],
  "stream": true
}
```

What goes into `messages` (`panel.js` `buildApiMessages()`):

- one `system` message with the `SYSTEM_PROMPT`;
- the full visible + hidden conversation history, in order. Hidden entries
  carry the extracted page text as `apiContent`; the page-context message is
  deduplicated by `url|title|contentHash` (hash of description, first 20
  headings, selection, and page text) so re-sending does not repeat it;
- text attachments are inlined as `<attached_file name="…" type="…">…</attached_file>`;
- image attachments turn the user content into OpenAI-style parts:
  `[{ type: 'text', text }, { type: 'image_url', image_url: { url: dataUrl } }]`.

### Response parsing

Two paths:

1. **Streaming** (`response.body` present and `Content-Type` contains
   `event-stream`): read with `response.body.getReader()` and a streaming
   `TextDecoder`, split on `\n`, strip a trailing `\r`.
   - Lines that do not start with `data:` are ignored.
   - `payload` is `line.slice(5).trim()`; empty payloads are ignored and `[DONE]` completes the stream immediately (the reader is cancelled without waiting for socket EOF).
   - An idle timeout of 90 seconds (`CHAT_IDLE_TIMEOUT_MS`) aborts a stalled stream with a `TimeoutError` and resets on every received chunk.
   - Lines that are not valid JSON are skipped silently.
   - Only `event.choices[0]` is read: its `finish_reason` and `delta`.
   - `finish_reason` is kept whenever a chunk carries it (often the final
     chunk, with no delta); `panel.js` treats `'length'` as a cut-off answer.

     ```js
     if (delta.reasoning && onReasoning) onReasoning(delta.reasoning);
     if (delta.content) {
       full += delta.content;
       if (onDelta) onDelta(delta.content);
     }
     ```

   - Returns `{ text: full, finishReason }`.

   Example wire data:

   ```
   data: {"choices":[{"delta":{"reasoning":"The page is a product page; the question asks for a gist."}}]}

   data: {"choices":[{"delta":{"content":"SideSavant"}}]}

   data: {"choices":[{"delta":{"content":" is a page-side assistant."}}]}

   data: [DONE]
   ```

2. **Non-streaming fallback** (no body, or a different content type): parse
   the JSON and take `choices[0].message.content` or `output_text`:

   ```json
   { "choices": [{ "message": { "content": "SideSavant is a page-side assistant." } }] }
   ```

   If text is present it is delivered once through `onDelta`, and
   `{ text, finishReason }` is returned (`choices[0].finish_reason`, or `''`).

### Reasoning deltas

`delta.reasoning` is parsed but never displayed: `chatStream` only forwards it
when an `onReasoning` callback is passed, and `panel.js` does not pass one.
The panel's "Thinking" indicator is a local placeholder shown while the
assistant bubble is still empty (`makeStream()` in `panel.js`); it does not
render any reasoning text. The intent is that the model's scratchpad stays
private and only `delta.content` reaches the transcript.

### Stop / abort

`panel.js` creates one `AbortController` per reply, stores it in `state.abort`,
and passes `controller.signal` into `chatStream`. The Stop button calls
`state.abort.abort()`, which rejects the in-flight `fetch`/reader with an
`AbortError`.

Handling in `streamReply()`:

- `AbortError` with partial text: the partial answer is finished and kept as an
  assistant message.
- `AbortError` with no text: the empty assistant bubble is removed.
- Any other error: the bubble is removed and `handleError(error, 'The answer stopped short')`
  runs.

## Quick actions: `POST /v1/systemone`

`snap({ state, questions, signal })` in `api.js`, used by the Strip ads flow in
`panel.js` `classifyAds()`.

### Request

```js
fetch(BASE + '/systemone', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ model: SNAP_MODEL, state, questions }),
  signal,
});
```

`state` is plain text describing the situation. `questions` is an object keyed
by question name; each value is a typed question:

| `type` | Meaning |
| --- | --- |
| `noul` | A yes/no judgement returned as a number in `noul` |
| `choice` | Pick one option |
| `score` | A numeric score |

SideSavant uses `noul` for quick actions and legal detection, and `choice` (reading `choice`, `probabilities`, and `confidence`) for browser-use element selection.

### Answers

The parsed JSON is returned as-is (no streaming, no shape validation). Answers
are read as `answers.<question name>.<field>`:

```json
{
  "answers": {
    "el_c0": { "noul": 0.93 },
    "el_c1": { "noul": 0.04 }
  }
}
```

For `noul` questions the field is `noul`, a number where higher means more
likely true. `common/ads.js` `classify()` hides a candidate only when
`typeof answer.noul === 'number' && answer.noul >= AD_THRESHOLD` (0.7).

### Strip ads flow

1. The caller asks the content script for candidates
   (`page:ad-candidates`): the panel for the manual chip, or the content
   script itself for on-load automation. `content.js` heuristically scores visible DOM
   elements and returns at most 60 descriptors (`c0`, `c1`, …) with tag, role,
   id, class hint, text, iframe src, area, and fixed positioning.
2. `SideSavantAds.classify()` builds one `state` block:

   ```
   PAGE
   Title: "Example page"
   URL: "https://example.com/article"

   The numbered entries below are DOM elements from this page. Some are advertisements or promotional clutter; most are ordinary page furniture. Judge each one only as a candidate for removal.

   [c0] <div> role="complementary" id="ad-slot" class="ad.unit" area=72800px fixed src="https://ads.example/banner" text="Sponsored: …"
   [c1] <aside> class="related" area=24000px text="Related reading"
   ```

3. Candidates are sent in chunks of 24 (`AD_CHUNK`), sequentially. Every
   request carries the full `state` text, but `questions` only covers the
   current chunk, named `el_<id>`:

   ```json
   {
     "model": "subq-snap-1.3",
     "state": "PAGE\nTitle: \"Example page\"\nURL: \"https://example.com/article\"\n\n…\n[c0] <div> …",
     "questions": {
       "el_c0": {
         "type": "noul",
         "instructions": "Is element [c0] an advertisement, sponsored placement, or promotional clutter that should be removed from this page?",
         "criteria": {
           "true": "An ad, sponsored unit, promo banner, newsletter upsell, affiliate widget, or other marketing clutter",
           "false": "Editorial content, navigation, comments, related reading, a cookie notice, or functional interface"
         }
       }
     }
   }
   ```

4. The ids over threshold go back to the content script (`page:hide`,
   carrying the scan id), which sets `display: none !important` while
   recording the previous inline styles, so Undo (`page:undo-hide`) can
   restore them. Snap never touches the page: heuristics propose, Snap
   decides, the content script mutates.

### Legalese detection

The "Translate legalese" preference adds a second Snap use. On page load,
the content script sends the first 7,000 characters of the page with one
`noul` question:

```json
{
  "model": "subq-snap-1.3",
  "state": "PAGE TITLE: …\nURL: …\n\n<page sample>",
  "questions": {
    "legalese": {
      "type": "noul",
      "instructions": "Is this page a legal document such as terms of service, a privacy policy, a license, a contract, or a regulatory disclosure?",
      "criteria": {
        "true": "Terms, policy, license, contract, legal notice, or regulatory text",
        "false": "An article, product page, documentation, blog post, or other ordinary page"
      }
    }
  }
}
```

A `noul` of **0.6 or higher** is treated as legalese; the content script then
opens the panel and queues a plain-English summary prompt for Savant. The
request carries a 30-second timeout. It is opt-in, runs once per page load, and
is skipped on excluded domains, without a key, and when the panel is already
open. The ad-strip Snap chunks use a 60-second timeout.

### The worker proxy

Page-load automation cannot call the API from the content script: MV3 ties
content-script `fetch` to the page's CORS origin. `content.js` therefore sends
`{ type: 'sidesavant:snap', payload: { state, questions, timeoutMs } }` to the
service worker, which imports `panel/api.js` with `importScripts()` and calls
`SubQ.snap` itself. The panel still calls SubQ directly.

## Errors

### Envelope

SubQ error bodies are JSON with a `detail` object:

```json
{
  "detail": {
    "error_type": "…",
    "message": "Human-readable explanation"
  }
}
```

`api.js` `readError(response)` looks for, in order:

1. `detail.message` (when `detail` is an object);
2. `detail` itself when it is a string;
3. `error` as a string, or `error.message`;
4. `message`;
5. otherwise `response.statusText` or `'HTTP ' + response.status` (also the
   fallback when the body is not JSON).

The `error_type` field is part of the payload but is not surfaced by the
client today; only the message reaches the UI.

### Status handling

| Condition | Where | Behavior |
| --- | --- | --- |
| `401` or `code === 'missing_key'` | `panel.js` `handleError` | Notice "Your SubQ key is missing or was rejected." with an *Open settings* action, plus an error card with the same action |
| `429` | `panel.js` `handleError` | Error card: "SubQ is rate limiting this key. Give it a moment and try again." |
| `5xx` | `panel.js` `handleError` | Falls through to the generic card showing `error.message` (no automatic retry) |
| `5xx` during key save | `panel.js` / `onboarding.js` | Key is saved anyway with "Saved, but SubQ could not be reached to verify it." |
| `404`/`405` during key save | `panel.js` / `onboarding.js` | Key is saved anyway with "Saved. The models endpoint could not verify it." |
| Network failure during chat/Snap | `chatStream` / `snap` | `fetch` rejects; the panel shows the generic error card with the browser message |
| Network failure during verification | `verifyKey` | Returns `{ ok: false, status: 0, message: 'Could not reach SubQ: …' }` |
| `AbortError` | `panel.js` `handleError` | Ignored (stop is handled in `streamReply`) |

Chat streams stop on `[DONE]` or after 90 seconds without bytes (a
non-streaming JSON response is bounded by 90 seconds from headers), and a
stream can still be stopped with the panel's Stop button (an `AbortController`).
Snap requests in the Strip ads flow are bounded by `AbortSignal.timeout(60000)`.
There are no retries or backoff.

## Key storage and privacy boundary

- The API key lives in `chrome.storage.local` under `sidesavant:apiKey`
  (plain string, trimmed; removing it means `storage.remove`). It is entered
  in Settings (`panel.html`) or the welcome page (`onboarding.html`), both
  password inputs with a Show/Hide toggle.
- The panel listens to `chrome.storage.onChanged` for that key, so clearing or
  replacing it in another surface immediately updates the notice in every open
  panel.
- **The only built-in network endpoint is `https://api.subq.ai`.** The manifest
  declares three host permissions: `https://api.subq.ai/*` for the SubQ API,
  plus `http://*/*` and `https://*/*`. The broad pair lets the Stack read open
  tabs and lets the panel run on ordinary pages; it also allows direct fetches
  of links the user adds to the Stack and JSON-RPC calls to MCP servers the
  user configures. There is no analytics, telemetry, font CDN, or third-party
  script loading:
  Timeless fonts (`extension/fonts/`), `marked`, and `DOMPurify`
  (`extension/panel/vendor/`) are bundled locally.
- Page content is only sent to SubQ as part of a chat or Snap request the user
  triggered; the content script itself makes no network calls.
- Conversations and drafts are kept in `chrome.storage.session`, attachments
  in `chrome.storage.local` (`sidesavant:attachments:<tabId>`), and the panel
  width in `chrome.storage.local` (`sidesavant:panelWidth`). None of it is
  uploaded anywhere except as request context.
- Links to `console.subq.ai`, `docs.subq.ai`, and `subq.ai` are ordinary
  user-initiated navigation, not background requests.

## Things worth knowing when changing this

- `api.js` is an IIFE with no module system; both `panel.html` and
  `onboarding.html` rely on `window.SubQ` being defined before their own script.
- The SSE parser is deliberately line-based and forgiving; it does not handle
  multi-line `data:` events or `event:` fields, and it ignores anything that
  fails `JSON.parse`.
- `snap()` returns raw JSON; any change to the answers shape must be made in
  `classifyAds()`.
- `snap()` accepts an optional `signal`; the Strip ads flow passes a 60-second
  `AbortSignal.timeout`, so a hung decision request ends with a TimeoutError card
  instead of spinning forever.
