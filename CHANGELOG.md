# Changelog

All notable changes to SideSavant are recorded here. The extension version
lives in `extension/manifest.json`, and the download package is rebuilt with
`python3 scripts/build.py`.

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
