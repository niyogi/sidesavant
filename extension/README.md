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
- **On-load automation.** With the preference on, ads are hidden as pages
  load and legal pages open the panel with a plain-English summary.
- **Explain this.** Highlight text, hover the S, and the selection goes to the
  panel with the page as context.
- **History.** Conversations are archived locally and recallable from the
  history icon in the panel.
- **Browser use.** Ask it to fill a form, search a site, add to a cart, or
  navigate and continue. Savant plans each step, Snap picks the element, and
  risky actions wait for confirmation.
- **Local by design.** The API key, chat history, drafts, and attachments stay
  in `chrome.storage` in this browser. SubQ requests go only to
  `https://api.subq.ai`; links you add to the Stack are fetched from their own
  URL, and MCP tools contact servers you configure.
- **Per-tab.** Each tab gets its own panel frame, conversation, draft, and
  attachment tray.
- **Opt-in automation.** Choose whether SideSavant hides ads and translates
  legalese as pages load, and exclude sites you would rather it left alone.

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
  onboarding/            post-install / options page + first-run survey
  common/theme.css       bundled Timeless fonts + design tokens
  common/prefs.js        shared preference storage and domain matching
  common/ads.js          shared Snap ad-classification prompt
  fonts/                 Timeless Serif, Italic, and Sans (woff2)
  icons/                 toolbar and store icons
```

Architecture, API notes, and design decisions live in `../devnotes/`.
