# Changelog

All notable changes to SideSavant are recorded here. The extension version
lives in `extension/manifest.json`, and the download package is rebuilt with
`python3 scripts/build.py`.

## 0.2.2 - harvest ownership and cancellable actions

### Harvest

- Closing the panel tab that started a harvest now stops and closes its harvest tab and deletes the run record, stop flag, and pause flag instead of leaving harvested page text in local storage.
- Starting a harvest verifies the owner tab still exists after the harvest tab is ready; if it closed, the harvest tab is closed and no run starts.
- The stop flag is checked before page extraction and again before appending a page or writing a running checkpoint, so Stop does not harvest one more page or overwrite the stopped state.

### Panel

- Strip ads is cancellable from the Stop button and aborts its Snap classification. Hiding the panel, starting a new chat, or recalling history also cancels an in-flight strip, and a late result cannot add action or error cards to a different conversation.
- Added abort coverage for ad classification.

## 0.2.1 - hardening and polish

### Stack and panel

- The Stack picker refreshes its tab list after a five-minute TTL and when tabs are created, updated, or closed; Select all works while rows are still being checked.
- Quick actions and suggested replies no longer clear the composer draft or attachment tray. Selection prompts, saved prompts, and suggestions append to an existing draft, and recalling a conversation clears the previous draft and attachments.
- Clearing History and Saved Prompts asks for confirmation, and a cleared conversation is not silently re-archived on the next save. The History sheet footer stays inside the viewport.
- Restoring a long conversation from session storage keeps all 40 archived turns and merges archived older messages into the visible session, so reload, history recall, and the live transcript agree.
- Page context dedupe hashes the actual description, headings, selection, and text instead of comparing lengths.
- Resuming a harvest paused for more than five minutes refreshes the run timestamp instead of marking it stale.
- Stack picker tab probes request metadata only, avoiding a full page extraction and cache eviction per tab.
- If a page removes the panel host, the next toggle rebuilds it while the extension context still owns the page.
- The extraction cache invalidates on style, class, hidden, aria-hidden, open, alt, and role changes.
- Page digests exclude textarea, select/option, contenteditable, SVG, and canvas text, and tag checks are case-insensitive.
- Suggestion and tool-call markers inside Markdown code fences are inert.
- Assistant answers have a copy-answer control in the left gutter, visible on hover or keyboard focus.
- Items-mode harvesting ignores navigation, header, footer, aside, and search regions even when it falls back to `document.body`.
- In-flight action detection is cancelled when switching conversations, and auto-prompts queue in the composer while it runs.
- Auto-prompts close any open sheet before sending, and suggested reply chips are not consumed when a send is refused because the panel or agent is busy.
- Privacy and behavior notes in the README, onboarding, and devnotes match the shipped expectations (task answers are not saved, automation runs on page load, permissions include `unlimitedStorage`, and MCP/Stack-link network destinations are disclosed).

### MCP and browser-use

- The MCP transport sends `MCP-Protocol-Version` after initialization, resets it on re-initialization, and includes it on session DELETE.
- MCP tool names are tokenized and checked against a conservative write-verb list. Remote `readOnlyHint` annotations can only add caution and never whitelist a tool; only a local read-shaped name can skip confirmation, and explicit `readOnly: false` is preserved. Connector-based compound names (`get_and_*`, `list_or_*`, `*_then_*`) always require confirmation.
- Re-importing an existing MCP server name clears its cached session and tool list and reconnects it against the updated URL, headers, or tool set.
- Planner and ad-classification descriptor attributes are single-line sanitized so page-controlled role/type/autocomplete/id/class/src/title/url values cannot forge prompt lines.
- Stack epoch initialization is serialized across panels with Web Locks, and concurrent manifests are adopted instead of swept, so two panels booting after a restart cannot delete each other's Stack data.
- Short PDFs with a real text layer (such as a page containing only "Hello world") are no longer flagged as possibly scanned.
- The browser-use agent asks for and uses a fresh risk verdict on its retry pass; unknown or out-of-range risk fails closed.
- Switching tabs pauses a running browser-use task, and boot-time auto-resume respects a hidden tab.
- Planner-supplied typed values keep newlines, tabs, and spacing. Native checkbox and radio clicks report `changed: true`.
- Staged typed values and harvest watermarks are pruned on tab close and worker boot.
- Chat streaming completes on the SSE `[DONE]` sentinel and has a 90-second idle timeout.
- Work-lane guards now cover error retries, source-drop retries, and the agent during action detection.

### Harvest

- Stopping or closing a harvest no longer deletes its catalog record in a double-close race, and the panel keeps the pages it has not yet reconciled.
- The catalog deny-list checks percent-decoded paths and query strings, including malformed escapes and double encoding.
- Items mode collects links only from the starting listing page and does not wander into its pagination; Follow pagination mode keeps walking next pages.

### Files

- RTL PDF text reconstruction orders runs in reading direction before gap measurement, keeping both word order and spaces in right-to-left lines and mixed-direction lines.

### Site

- Wrapped Markdown bullets on the changelog page render as one list item, and the public download package is refreshed to this build.

## 0.2.0 - the Stack, MCP and a larger panel

### The Stack

- Gather sources from any number of open tabs, a harvested catalog, or dropped
  files, then ask one question across all of them in a single request.
- PDFs are read with a bundled pdf.js build (no remote code).
- A context meter shows what a request will carry, broken down by source, with
  trimmed sources labelled honestly.
- Budget defaults to 1M tokens against SubQ Savant's 4M-token window, clamped
  with a safety margin. Per-source allocation runs in token space, so text in
  any language is sized fairly.
- Sources are stored locally: text in IndexedDB, a small manifest in session
  storage. Stack text never enters chat records or history.

### Harvest

- Catalog harvesting runs in a background tab, so the page you are reading is
  never refreshed out from under you.
- Modes: links on this page, or follow pagination.
- Pause, resume and stop; stopping keeps everything already collected.
- Runs survive navigation and are reconciled into the Stack as pages arrive.

### MCP

- Import an `mcpServers` JSON object in Settings to add remote MCP servers
  (HTTP/SSE only; a browser extension cannot run stdio servers).
- Each server lists its connection state and tools, and can be disconnected
  through a confirmation dialog.
- Tools are offered to the model in the conversation, executed with the
  result fed back, and calls that are not read-only ask before running.
- Header values are never shown in the UI, logged, or written to history.

### Panel

- Text size S / M / L (M is the new default), persisted and synced across
  panels.
- Saved prompts: hover your own message to bookmark it, then pick it from the
  sheet next to send; saved prompts can also be deleted there.
- Exclude the current page from a conversation.
- Suggested replies after an answer, with a Snap-ranked fallback when the model
  offers none; clicking one sends it.
- Natural-language Stack commands ("add <url> to the stack"), a manual link
  form, and a confirmation notice that is never sent to the model.
- New chat from the top bar.

### Fixes

- Stack sources dedupe by URL, so tabs with identical text no longer collapse
  into one.
- Harvested pages are no longer lost when the panel remounts mid-run, and a
  cleared Stack is no longer resurrected by a finished run.
- Attached files and Stack sources can no longer close their untrusted-data
  blocks early.
- A paused harvest is no longer mistaken for a stalled one, and a closed owner
  tab stops its harvest.
- Runs are stamped per browser session, so a reused tab id cannot resume or
  adopt another run after a restart.
- The agent's `select` actions carry their value instead of choosing the first
  option, and question answers dispatch the right kind for selects,
  checkboxes and contenteditable fields.
- Link and PDF reads are bounded, binary bodies are rejected instead of stored
  as text, and PDF extraction has a time box.
- The context meter counts what is actually sent, and a reply cut off at the
  length limit is reported instead of looking complete.

### Site

- Open Graph and Twitter card metadata with a 1200x630 preview image
  (`www/og.png`).

## 0.1.0

- Initial public build: page-side panel on every tab, chat with the page,
  opt-in ad stripping and legal summaries, history, attachments, selection
  picker and browser-use.
