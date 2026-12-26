# Side*Savant*

**A browser sidekick with a taste for long pages and a low tolerance for banner ads.**

Built with [SuperFree-Pi](https://freerouter.com/superfree-pi) by [FreeRouter](https://freerouter.com/), using Savant 1.4 by [Subquadratic](https://subquadratic.com/).

SideSavant lives in Chrome and Chromium browsers as a page-side panel. It reads the page you are on, answers questions about it, summarizes the parts worth reading, removes the ads you did not ask for, and turns legalese into something a human can agree to. Every tab keeps its own conversation. Nothing follows you around.

Open it with the **S** in your toolbar or **⌥S** / **Alt+S** on any page.

## What it does

| | |
| --- | --- |
| **Talk to the page** | Ask what the article actually says, where a claim comes from, or what a table means. Savant answers with the page in front of it. |
| **Summarize** | The gist, the key points, or the whole document - without the 40-minute read. |
| **Remove ads** | Snap looks at the page's suspicious little rectangles, decides which are ads, and hides them. Turn it on and it runs as pages load; Undo is one click. |
| **Read legalese** | Terms, privacy policies, licenses, contracts: detect them on load, then get a plain-English version in the panel. |
| **Explain a selection** | Highlight anything, hover the little S, and choose **Explain this**. The panel opens and answers with the selection and the page in context. |
| **Act on the page** | Ask it to fill a form, search a site, add something to a cart, or head to a new site and keep going. Savant plans the next move, Snap picks the control, missing details are asked for (used for that task only and never saved), and payment/delete/send steps stop for your confirmation. |
| **Remember the good parts** | Past conversations are archived locally and come back from the history icon, ready to continue. |
| **Keep tabs apart** | One panel per tab, one conversation per tab, one draft per tab. Your work tab never hears about your recipe tab. |
| **Bring files** | Text files and images ride along, stored locally in the extension. |

## Why Savant and Snap

Two SubQ models, two very different jobs.

**Savant for the long haul.** SubQ Savant has a 4M-token context window, which means a whole terms of service, a 60-page filing, an entire comment thread, or a stack of documents fits in one pass. No chunking, no "I can only see part of this", no lossy summary of a summary. Chunky pages are the point, not the edge case.

**Snap for the quick verdict.** SubQ Snap is a decision model: it answers typed questions - yes/no, pick one, rate it - with probabilities attached. *Is this an ad? Does this read like legalese? Which of these elements is clutter?* It is fast and cheap enough to ask on every page, and the answer is structured enough for code to act on.

Savant reads. Snap decides. Then SideSavant does something about it.

## Install

1. Download this repository as a ZIP (**Code → Download ZIP**) and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `extension/` folder.
4. The welcome page opens. Drop in your SubQ API key and save.
5. Open any page and press **⌥S** (Mac) or **Alt+S** (Windows/Linux), or click the **S** toolbar icon.

The same steps work in Edge, Brave, Arc, Opera, Vivaldi, and anything else Chromium under the hood - the browser just calls its extensions page something slightly different.

## Get a Subquadratic API key

1. Go to [console.subq.ai](https://console.subq.ai) and sign in (or make an account).
2. Open **API keys** at [console.subq.ai/api-keys](https://console.subq.ai/api-keys).
3. Create a key and copy it. It looks like `sk-proj-…`.
4. Paste it into the SideSavant welcome page - or later into the panel's settings sheet - and save.

One key powers everything: chat, summaries, ad decisions, and legalese detection.

## Private by default, in the boring way

- **SubQ requests go straight to Subquadratic** at `https://api.subq.ai`. There is no SideSavant server, no proxy, no middleman.
- **No tracking, no analytics, no telemetry.** No third-party scripts, no remote fonts, no pixels.
- **Your key, conversations, drafts, and attachments stay in this browser** in `chrome.storage`. The key is only ever sent as the `Authorization` header to Subquadratic.
- **Host permissions:** `https://api.subq.ai/*`, `http://*/*`, and `https://*/*`. The first is the SubQ API; the broad pair lets the panel run on pages and lets the Stack read open tabs. The only other outbound requests are direct fetches of links you add to the Stack and JSON-RPC calls to MCP servers you configure. There are no optional or runtime-requested permissions.
- **Data retention:** SubQ deletes request inputs and outputs within 60 days by default. If you want nothing stored at all, enable **ZDR (zero data retention)** in the [Subquadratic console](https://console.subq.ai/settings) - with ZDR on, requests work normally and nothing is kept afterward. More in the [data retention docs](https://docs.subq.ai/using-the-api/data-retention/).

## The repository

```
extension/   the unpacked Chrome extension (load this)
www/         the product site (open www/index.html)
scripts/     build.py - package the extension and relink the site
site/        standalone uninstall page
devnotes/    architecture, API, design, page actions, preferences
AGENTS.md    notes for whoever works on this next
```

`python3 scripts/build.py` reads the version from the extension manifest,
writes `www/downloads/sidesavant-v<version>.zip`, and updates the download
links and version label on the home page.

Architecture and design decisions live in [`devnotes/`](devnotes/). The extension itself has a shorter [README](extension/README.md).

---

Made with Savant by [Subquadratic](https://subq.ai). The ads never saw it coming.
