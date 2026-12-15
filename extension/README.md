# SideSavant

A page-side browser sidekick for Chrome, powered by SubQ Savant and SubQ Snap.

The panel is mounted beside the page you are reading (not Chrome's built-in
`sidePanel` API), so every tab keeps its own page context and conversation.
Open it with the toolbar **S** icon or **⌥S / Alt+S**.

## What it does

- **Chat about the page.** The panel extracts the readable text of the current
  page and sends it with your question to `subq-savant-1.4`.
- **Quick actions.** *Summarize* asks Savant for the gist. *Ask selection*
  quotes the text you selected. *Strip ads* asks `subq-snap-1.3` to judge
  ad-like elements, hides the ones it picks, and offers an Undo.
- **Local by design.** The API key, chat history, drafts, and attachments stay
  in `chrome.storage` in this browser. The only network endpoint is
  `https://api.subq.ai`.
- **Per-tab.** Each tab gets its own panel frame, conversation, draft, and
  attachment tray.

## Install (unpacked)

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Choose **Load unpacked** and select this `extension/` directory.
4. The welcome page opens. Create a key at <https://console.subq.ai>, paste it,
   and save.
5. Open any page and press **⌥S** (Mac) or **Alt+S** (Windows/Linux), or click
   the SideSavant toolbar icon.

## Project layout

```
extension/
  manifest.json          MV3 manifest
  background/            service worker: action, command, first-run page
  content/content.js     closed-shadow panel host + page bridge
  panel/                 the framed panel: UI, SubQ client, vendored libs
  onboarding/            post-install / options page
  common/theme.css       bundled Timeless fonts + design tokens
  fonts/                 Timeless Serif, Italic, and Sans (woff2)
  icons/                 toolbar and store icons
```

Architecture, API notes, and design decisions live in `../devnotes/`.
