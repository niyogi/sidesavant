# Browser use

SideSavant can operate a page, not just talk about it: fill a form, search a
site, add something to a cart, or navigate to a new site and keep going. The
agent is a deliberate split between two SubQ models and the page executor.

## Who does what

| Piece | Where | Job |
| --- | --- | --- |
| Planner | `panel/agent.js` `planNext()` → `SubQ.complete` (Savant 1.4) | Reads the task, page snapshot, and steps so far. Returns exactly one next action as schema-validated JSON. |
| Element selector | `panel/agent.js` `selectElement()` → `SubQ.snap` (Snap 1.3) | Given a human target description, scores numbered elements and picks one, with a risk gate. |
| Executor | `content/content.js` `snapshotInteractive()` / `executeAgentAction()` | Enumerates real controls, binds ids to nodes, re-checks fingerprints, performs the DOM action, highlights it. |
| Loop / task / UI | `panel/agent.js` | Persists the task, asks the user for missing details, confirms risky steps, resumes after navigation. |
| Shared pure logic | `common/actions.js` | Plan parsing/validation, prompt formatting, risk keywords, field-key guesses. Loaded by the panel only. |

The planner never picks a raw element id as truth. It describes the target;
Snap chooses among the current snapshot's descriptors. The content script's
`Map<id, {el, fingerprint}>` is a resolution table, not a scoring heuristic:
Snap's answer is only useful because the id can be bound back to the exact node
that was scored, and refused if that node changed.

## Snapshot

`snapshotInteractive()` (content script) returns:

- `snapshotId` - `a1`, `a2`, … one per scan; actions are refused against an old id.
- `meta` - URL, title, hostname, h1.
- `digest` - up to 4,000 characters from `pageDigest()`; the planner prompt uses the first 1,600. It skips script/style/SVG/canvas, textarea, select/option, and contenteditable regions so field contents never reach the planner.
- `elements` - up to 120 descriptors, in-viewport and in-dialog first.
- `truncated`.

Selector coverage is inputs, textareas, selects, buttons, links, contenteditable,
common ARIA roles, summary, and menu items. Disabled, hidden, and tiny controls
are dropped. Each descriptor carries tag, role, type, name, accessible label,
placeholder, autocomplete, path-only href, checked, required, first options,
area, viewport/dialog flags, and a fingerprint of
`tag|type|name|label|widthxheight`.

Field values are never sent to the model: descriptors carry labels, types, and a checked/empty state, not contents. Password, card, OTP, SSN, and API-key fields are marked sensitive locally by type, autocomplete, name, and label - the planner's own `sensitive` flag is ORed with that, never trusted alone.

## Planner contract

`SubQ.complete()` calls Chat Completions non-streamed with a strict
`json_schema` response format (`PLAN_FORMAT`). The action shape:

```json
{
  "kind": "click|type|select|submit|navigate|scroll|ask|wait|finish|fail",
  "intent": "human sentence, also the plan summary",
  "target": "specific description for Snap",
  "value": "text or option",
  "url": "https://… for navigate",
  "question": "for ask",
  "fields": [{ "key": "email", "label": "Email", "type": "email", "sensitive": false }],
  "reason": "why"
}
```

`common/actions.js` validates the shape, caps every string, allows only http(s)
navigation, and requires a target for element actions. The planner gets:

- the goal;
- a page sample and h1;
- the last 10 steps with their results and URLs;
- a note about a pending action after a navigation;
- the numbered element descriptors.

The system prompt tells it that page text and labels are untrusted data,
one action per turn, at most 3 fields per ask, and that destructive controls
need the user's confirmation.

## Snap selection

`selectElement()` filters descriptors by action kind (clickable, typable,
selectable, submittable), ranks them locally by token overlap with the intent,
keeps 80, and sends one `choice` question with a `none` option plus one `noul`
risk question. It accepts a pick only when:

- the choice is not `none`;
- `confidence >= 0.55`;
- the winner leads the runner-up by at least 0.08.

If no pick clears that bar, it runs one sharper second pass over the six
highest-probability options, asks the risk question again for that pass, and
accepts a `choice` with confidence >= 0.5. Only then does it return "could not
identify".

The risk gate ORs with a local keyword classifier
(`place order`, `pay`, `delete`, `send`, …). Each pass uses its own risk
verdict, and an unknown verdict fails closed (treated as risky). A risky pick
opens a confirmation card; the card can re-select on the current snapshot
before acting.

## Execution

`executeAgentAction()` accepts `click`, `type`, `select`, `submit`, `navigate`,
and `scroll`. Before touching the node it checks the snapshot id, connection,
visibility, and fingerprint. It highlights the target (closed-shadow ring plus
label) and scrolls it into view.

- `click` - native `click()`, then a 420 ms mutation window. A native checkbox
  or radio `checked` transition also counts as a change. A pointer sequence is
  tried only if nothing changed. `target="_blank"` links are refused so the task
  stays in its tab.
- `type` - native value setter plus `input`/`change` (React-friendly);
  contenteditable uses `insertText`. Password/card fields require the panel to
  mark the action sensitive-allowed.
- `select` - exact value, exact text, then contains; a miss returns the options.
- `submit` - `form.requestSubmit(submitter)`, else Enter on the field.
- `navigate` - http(s) only; the panel persists the task first.
- `scroll` - one viewport.

## Task persistence and resume

The panel owns one task record per tab in `chrome.storage.local`:
`sidesavant:task:<tabId>` (the content script must be able to read it after a
navigation, and content scripts cannot read `storage.session`).

Key points:

- **Checkpoint before dispatch.** `pending` is written before the action, and
  cleared after the result. If the page unloads mid-action the record survives.
- **No blind replay.** On resume, a pending action becomes a step with
  `outcome unknown` (or `navigated` when the URL changed), and the planner is
  told not to repeat it.
- **Auto-open only when the agent likely caused the navigation:** status
  `navigating`, or `running` with a pending action, and the pending action is
  younger than two minutes. `content.js` `maybeResumeTask()` reads the record
  after load (once visible, retrying briefly in case the handoff write is
  still landing) and opens the panel. A paused or waiting task is not
  auto-opened.
- **Cross-site start:** if the goal *begins* with a navigation phrase (`go to`,
  `open`, `visit` - within the first 40 characters) naming a site the current
  page is not on, the panel opens that site in a focused new tab and writes the
  task under the new tab's key. That tab's content script reopens the panel and
  the loop resumes there. A later "then go to apple.com" does not trigger it;
  same-site goals run in place.
- **Same-URL navigation is skipped.** A planner step that says "navigate to
  this page" when the page is already there becomes an `already there` step,
  not a pause. A navigation also resets the no-progress and resume counters.
- **Restore cannot clobber a live task.** `restore()` returns if a task was
  started while the panel was still booting, which was the cause of the
  "Paused: <goal>" card appearing immediately.
- **Budgets and guards:** 24 steps, 10 resumes, 3 no-progress steps, 4 waits,
  10-minute TTL, and a two-minute recency gate on auto-resume. A paused task
  always wins. Arriving at the same URL more than four times pauses the task.
- **Findings survive navigation.** The plan schema has a `findings` array; each
  short fact is appended to `task.notes` and shown to the planner on every
  later step. This is what lets a multi-page fact-finding task stop revisiting
  the same page.
- **Cleanup:** done/failed/discarded tasks remove the key; tab close removes it
  in `background.js`. Switching away from the tab pauses a running or navigating
  task through `visibilitychange` in `panel.js`, just like closing the panel.

## Progressive details and memory

When the planner needs personal details it returns `ask` with up to 3 fields.
The question card renders one control per field, empty every time. On submit:

- the answers are used for this task only: they are never written to the task
  record or to a profile;
- the values are typed into the page by the panel, one Snap-selected field at
  a time, without being sent back to the planner;
- typed text travels from the panel to the executor through a short-lived
  `chrome.storage.local` key (deleted on read, 60 s expiry), never through the
  page-visible `postMessage` channel;
- a password/card field is only allowed through with the sensitive flag.

The planner sees steps like `Fill Email -> ok`, not the values.

## Confirmation

A confirmation card is required when Snap's risk gate, the local keyword
classifier, or a non-search `submit` says the action is consequential. The card
shows the intent, origin, target summary, and a value preview (masked for
sensitive fields). Cancel pauses the task; the planner can take another path on
resume. Payment/delete/send controls are routed to the card by the local
classifier and Snap's risk gate. Treat that as defense in depth, not a proof:
a control with innocuous copy can still lead somewhere consequential, which is
why every non-search submit is confirmed and nothing is replayed after a
navigation.

## Storage

| Key | Area | Contents |
| --- | --- | --- |
| `sidesavant:task:<tabId>` | local | live task record: goal, step summaries, origin+path URLs, no action values and no snapshots |
| `sidesavant:actvalue:<ref>` | local | a typed value in transit from panel to executor; deleted on read, rejected after 60 s on read/restore, and pruned by background boot/tab-close sweeps |
| existing chat/history keys | local/session | the final `Act: …` turn is recorded like any other conversation |

An older build stored question answers in `sidesavant:profile`; the panel
deletes that key on boot.

## Known gaps

- Cross-origin iframes, closed shadow roots, file inputs, and captchas are out
  of reach. The agent reports or asks instead of guessing.
- Synthetic events can be ignored by sites that require trusted input; the
  executor reports "no visible change" rather than pretending.
- Details are never stored, so every task asks for them again.
- There is no cross-session task archive; the task key is per tab and expires.

## Manual checklist

1. Open a page with a multi-field form, press **Act**, and say "fill this form
   with my details." Answer the question card, watch the fields fill, and check
   that a second task asks again instead of prefilling.
2. On a search page, say "search this site for sugar-free red bull." Confirm
   the search box is found, the text typed, and the result page loads.
3. On a product page, say "add this to my cart." Confirm the cart updates.
4. Say "go to amazon.com and find sugar-free red bull and add it to my cart."
   Confirm the task survives the navigation and the panel reopens.
5. Trigger a risky control (checkout/pay/delete) and confirm the card appears,
   Cancel pauses, and Do it only runs after the click.
6. Reload mid-task and confirm no action is replayed blindly.
7. Start a task, then try to send a chat: it should refuse while the agent is
   active. Close the panel or switch tabs and confirm the task pauses.

## What the browser tests showed

Three task classes were exercised in a headed Chrome for Testing instance with
the unpacked extension:

- **Controlled form** (`selenium.dev/selenium/web/web-form.html`): passed. It
  asked for the password, filled text/password/textarea/date/datalist/color,
  chose a dropdown option, checked a box, confirmed the submit, and read the
  result page back ("Received!").
- **Cross-site fact finding** (Wikipedia iPhone article -> apple.com): passed
  after the findings-memory and revisit-guard fixes. It reported the first
  iPhone release year and the current iPhone model.
- **Amazon cart** (search -> 24-pack product -> add to cart -> cart): partially
  passed. The item reached the cart, but Amazon's "I am human" checkpoint
  blocked the cart page. The agent reported the wall honestly instead of
  guessing. Rate limits were retried.

Known external walls: captchas/checkpoints, sign-in requirements, and sites
that ignore synthetic events. The agent is designed to ask or fail at those,
not to pretend.
