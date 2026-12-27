# SideSavant Design System

SideSavant is a reading companion, not a dashboard. The interface should feel
like a well-set margin note beside an article: warm paper, dark ink, one serif
voice, and almost no chrome. Everything in `extension/common/theme.css`,
`extension/panel/panel.css`, `extension/panel/panel.html`, and
`extension/onboarding/` follows that premise.

The system is SubQ's: warm paper-and-ink surfaces, Timeless type, and the SubQ
blue reserved for links, focus, and small moments of action. Accents are never
used as decoration and never as a gradient.

---

## 1. Type

### Two families, three faces

All type is **Timeless** (timeless.co), bundled locally as WOFF2 variable
fonts:

| File | Family | Style | Weight axis | Used for |
| --- | --- | --- | --- | --- |
| `extension/fonts/TimelessSerifVF.woff2` | Timeless Serif | normal | 200–900 | Headlines, brand, assistant prose, settings titles, editorial labels |
| `extension/fonts/TimelessSerifItalicVF.woff2` | Timeless Serif | italic | 200–900 | The emphasized half of a headline, brand "Savant", inline emphasis |
| `extension/fonts/TimelessSansVF.woff2` | Timeless Sans | normal | 100–900 | All UI chrome: buttons, chips, metadata, form fields, tables, toasts |

They are declared as `@font-face` rules in `extension/common/theme.css` with
`font-display: swap` and relative URLs (`../fonts/...`), so the panel, the
onboarding page, and any other extension page share one definition.

### Why the fonts are local

MV3 extension pages cannot rely on remote font loading; `theme.css` states the
constraint directly: *"Type is bundled (MV3 forbids remote fonts)."* Shipping
the WOFF2 files inside the extension keeps the panel deterministic, offline-
capable, and free of a third-party font request. The same logic applies to the
vendored `marked` and `DOMPurify` builds in `extension/panel/vendor/`.

### Stacks

```css
--serif: 'Timeless Serif', 'Iowan Old Style', 'Palatino Linotype', Georgia, serif;
--sans:  'Timeless Sans', 'Helvetica Neue', Helvetica, Arial, sans-serif;
--mono:  ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, monospace;
```

The fallbacks are all bookish serifs or neutral grotesques, so a font failure
degrades to something still readable rather than to a default sans-serif
headline. Monospace is used only for machine-ish content: context badges, model
notes, API key fields, code, file names, and `<kbd>`.

### Division of labor

- **Serif is the voice.** Assistant messages, empty-state headline, suggestion
  prompts, sheet titles, field labels, brand, and the editorial headline on the
  onboarding page.
- **Sans is the interface.** Chips, page metadata, buttons, status text,
  fineprint, tables, and toast copy.
- **Italic is emphasis, not a separate style.** It is used inside serif
  headlines (`<em>` in "Side*Savant*", "Ask this page / *anything.*", "A second
  pair of eyes / *for every tab.*") with a lighter weight than the surrounding
  text, so the italic reads as a change of voice rather than a shout.

---

## 2. Palette

The tokens live in `:root` in `extension/common/theme.css`.

### Surfaces

| Token | Hex | Role |
| --- | --- | --- |
| `--paper` | `#faf9f6` | App background, panel background, onboarding page |
| `--paper-2` | `#f4f1ec` | Page strip, mock browser chrome, secondary fills |
| `--cream` | `#f0ede8` | Hover fills, brand mark, inline code background |
| `--card` | `#ffffff` | Composer, action cards, inputs, mock panel content |

### Ink

| Token | Hex | Role |
| --- | --- | --- |
| `--ink` | `#141311` | Primary text, user bubbles, primary buttons, send button |
| `--ink-2` | `#2a2724` | Assistant prose, chip labels, secondary headings |
| `--ink-3` | `#3a3733` | Deepest secondary ink (defined in the scale) |
| `--muted` | `#6b6760` | Body copy on onboarding, helper text, metadata |
| `--soft` | `#716c65` | Intermediate subdued text |
| `--faint` | `#6f6a63` | Placeholders, glyphs, fineprint, disabled-ish text |

### Lines

| Token | Hex | Role |
| --- | --- | --- |
| `--line` | `#d8d2c9` | Structural hairlines, chip and input borders, kbd |
| `--line-soft` | `#e8e3db` | Internal dividers, suggestion rules, table rules |

### Accents

| Token | Hex | Role |
| --- | --- | --- |
| `--blue` | `#0834bc` | Focus ring, focused input border |
| `--blue-ink` | `#2f4a9e` | Links, primary-button hover, send hover, inline action links |
| `--blue-tint` | `#e8ecfa` | Notice background, focus ring glow |
| `--orange` | `#d0582f` | Reserved editorial accent; defined in the scale but not currently used in the UI |
| `--rust` | `#c4553a` | Error status text |
| `--green` | `#3f6a31` | Success status, completed chip, action-card check |
| `--yellow` | `#f2dc5d` | Text selection, toast action link |

Accent discipline is strict. Ink is the default action color: the send button,
primary buttons, and active chips are all `--ink`, not blue. Blue appears only
where it carries meaning (focus, links). Green appears only for confirmation
("done", "saved"). Rust appears only for failure. Yellow appears only for
selection and the one actionable word in a toast.

---

## 3. Typographic scale

The panel is narrow (a side panel, typically 320–480 px), so the scale is
compressed and tuned per role rather than global. Base body text is 14 px
Timeless Sans, line-height 1.5, set on `body` in `theme.css`.

| Role | Family | Size | Weight | Line-height / tracking |
| --- | --- | --- | --- | --- |
| Empty-state headline | Serif | 31 px | 420 (italic 380) | 1.08, −0.02em |
| Sheet title | Serif | 24 px | 450 | −0.015em |
| Brand name | Serif | 19 px | 450 | −0.015em |
| Assistant prose | Serif | 14.5 px | 400 | 1.58 |
| Suggestion prompt | Serif | 14.5 px | 400 | inherited |
| Field label | Serif | 16 px | 400 | — |
| User bubble | Sans | 12.5 px | 400 | 1.45 |
| Composer input | Sans | 13 px | 400 | 1.45 |
| Chip label | Sans | 11 px | 500 | — |
| Page title | Sans | 11.5 px | 550 | 1.25 |
| Page domain | Sans | 10 px | 400 | — |
| Context badge | Mono | 9 px | 400 | 0.02em |
| Fineprint | Sans | 9.5 px | 400 | 0.01em |
| Toast | Sans | 10.5 px | 400 | 1.35 |
| Error card | Sans | 11.5 px | 400 | 1.45 |
| Code block | Mono | 11 px | 400 | 1.5 |

Onboarding uses the same system at page scale: a `clamp(40px, 5.2vw, 62px)`
serif headline at 430 weight (italic 360), a 14 px / 1.62 muted lede, a 24 px
setup title, and 11.5 px step copy.

Variable weights are used precisely: 550 for a page title or a markdown `strong`,
450 for the brand and sheet title, 420 for the empty headline, 380 for its
italic. Nothing is faux-bolded.

---

## 4. Editorial voice

The writing is the product's second typeface. It is:

- **Short and declarative.** "Ask this page anything." "One key, then you're
  in." "A second pair of eyes for every tab."
- **Specific, not promotional.** The empty-state sub-line explains the actual
  mechanic: "SideSavant reads the page beside you. Every tab keeps its own
  conversation."
- **Wry but not cute.** Suggestion prompts are real questions a careful reader
  would ask: "What is the strongest claim here?", "What should I double-check?"
- **Machine-honest.** Status text says what happened: "Saved, but SubQ could not
  be reached to verify it." Errors name the failure instead of apologizing.
- **Lower-case after the first word** in labels, chips, and metadata ("Strip
  ads", "Ask selection", "theatlantic.com / essay"), except proper nouns.

No exclamation marks, no "Oops!", no "Let's get started!", no anthropomorphic
apologies from the assistant.

---

## 5. Component inventory (panel)

Markup: `extension/panel/panel.html`. Styles: `extension/panel/panel.css`.
Behavior: `extension/panel/panel.js`.

### Top bar (`.topbar`)

A 25 px cream brand mark with a serif "S", the wordmark `Side<em>Savant</em>`,
and two 29 px icon buttons (settings, close) drawn as 1.4 px stroke SVGs. Icon
buttons are muted by default and turn ink on a cream hover. No title text, no
tabs, no avatar.

### Page strip (`.page-strip`)

A single rounded row (11 px radius) on `--paper-2` with a document glyph, the
page title (11.5 px, 550), the domain (10 px, faint), and an optional monospace
context badge. It is an orientation device, not a control: it truncates both
lines with ellipsis and never wraps. It tells you what the panel is reading.

### Quick-action chips (`.chips`)

A horizontally scrolling toolbar (`role="toolbar"`) of pill buttons, 27 px tall,
with a 13 px stroke icon and an 11 px label. The scrollbar is hidden. States:

- default: transparent fill, `--line` border, ink-2 label;
- hover: cream fill;
- `.has-selection`: ink border and ink label, because a selection exists;
- `.busy`: solid ink with paper text, icon replaced by a 9 px spinner, pointer
  events off;
- `.done`: soft green border and wash with green text.

The three actions are Strip ads, Summarize, and Ask selection. The first is the
only one whose tooltip explains the model split ("SubQ Snap finds the ads and
removes them").

### Empty state (`.empty`)

A serif headline ("Ask this page / *anything.*"), a 30 ch muted sub-line, and a
short list of suggestions separated by hairlines. Each suggestion is a
full-width serif row with a right-aligned arrow; on hover the row indents 7 px
and the arrow slides 2 px. The list is deliberately plain: text and a rule, no
cards, no icons, no illustration.

### Message bubbles

- **User** (`.msg.user .bubble`): right-aligned, ink background, paper text,
  13/13/4/13 px radius, max-width 88 %, 12.5 px sans, `pre-wrap`. Attached files
  appear as a divided monospace line inside the bubble.
- **Assistant** (`.msg.assistant`): a 21 px circular avatar with a serif "S"
  beside a full-width serif body at 14.5 px / 1.58. Markdown is rendered and
  sanitized locally; headings stay serif, links use `--blue-ink` with a
  translucent underline, inline code sits on cream, code blocks invert to ink,
  blockquotes get a 2 px rule, and tables fall back to sans at 11 px. A
  hover/focus-visible copy-answer control sits under the avatar in the left
  gutter so it neither shifts nor covers the answer text.

Messages enter with a 220 ms `rise` animation (opacity plus 5 px translate).

### Streaming caret and thinking indicator

While a response streams, `.caret` is a 6 × 14 px ink block after the text,
blinking with `steps(2, start)`. Before the first token, `.thinking` shows a
9 px spinner and the sans word "Thinking" in faint. Both are small, quiet, and
disappear the moment real content arrives.

### Action card (`.action-card`)

A white card with a hairline border, 10 px radius, and a tiny shadow. It
contains a 20 px circular green check glyph, a sentence of muted 11 px text with
the important noun in ink, and an underlined blue-ink text button (for example
Undo). It is the receipt for a quick action such as stripping ads.

### Error card (`.error-card`)

The one intentionally warm-red surface: `#fbf2ef` fill, `#e8cfc7` border, dark
rust text (`#7c3726`). A bold first line names the error, the body explains it,
and an underlined retry link follows. It is sans, 11.5 px, and never shouts.

### Notice (`.notice`)

A blue-tinted inline banner between the chat and the composer, with a message,
an optional underlined action, and a `×` dismiss. It is used for persistent
state ("key missing", "reload to apply") where a toast would vanish too soon.

### Composer (`.composer-wrap`, `.composer`)

A white 15 px-radius rounded field with a hairline border and the card shadow,
lifting slightly on `:focus-within` (darker border, deeper shadow). Inside:
a borderless auto-growing textarea (13 px, 24–150 px height), an attach button,
a monospace "Savant" model note, and a 27 px circular ink send button with an
up-arrow. While a response runs the send button is replaced by a stop button.
Disabled send drops to 28 % opacity. Attachment pills (cream, 7 px radius) sit
above the field with a name and a remove `×`. Fineprint below reads
"Enter to send · Shift+Enter for a line · ⌥S to close".

### Settings sheet (`.sheet`)

A full-panel sheet that slides in from the right (`translateX(101%)` to `0`,
300 ms), over a flat `rgba(20,19,17,.26)` backdrop (220 ms fade). It has a serif
24 px title, a 16 px serif field label for the SubQ API key, a monospace password
input with a Show/Hide ghost button, a dark Save key button with a green status
line, a hairline rule, a model block (Savant 1.4, Snap 1.3, `api.subq.ai`), and
a short list of external links. The key is explicitly described as living in
`chrome.storage.local`. `<kbd>` caps the shortcut note at the bottom.

### Toasts (`.toast-wrap`)

Bottom-centered, 88 px above the bottom edge, max three stacked, ink background
with paper text and the float shadow. They animate in at 220 ms and out at
180 ms. An optional action (for example Undo) is the only yellow text in the
product. Toasts are announced via `aria-live="polite"` and never block the page
(pointer events only on the toast itself).

---

## 6. Layout

The panel is a single full-height column:

```
topbar        fixed height, 13/12/9/16 px padding
page strip    fixed height, 12 px side margins
chips         fixed height, horizontal scroll
chat          flex: 1; min-height: 0; the only scrolling region
notice        optional, fixed height
composer      fixed height, 12 px side margins
```

`html, body` are 100 % with `overflow: hidden`; `.app` is `100dvh` and
`display: flex; flex-direction: column; min-height: 0`. This is what keeps the
composer pinned while the transcript scrolls. Chat content is inset 16 px, with
bubbles capped at 88 % width so the eye always has a margin to return to.

Overlay layers are explicit: backdrop 40, sheet 50, toasts 60. The sheet is
`position: fixed; inset: 0 0 0 auto; width: 100%` within the panel frame.

The onboarding page uses a centered `max-width: 1160px` two-column grid
(`1.06fr / .94fr`) with `clamp()` padding and gap, collapsing to one column at
920 px and to a compact mobile layout at 560 px.

The aesthetic is **hairlines over shadows**. Most separation is a 1 px
`--line-soft` rule. Shadows are reserved for things that actually float: the
composer, the sheet, toasts, the browser mock, and action cards at a whisper.

---

## 7. Motion

One easing curve governs almost everything:

```css
--ease: cubic-bezier(.2, .7, .2, 1);
```

It is a fast-out, soft-landing curve: immediate response, no bounce. Durations:

| Motion | Duration |
| --- | --- |
| Hover, border, color transitions | 140 ms |
| Suggestion indent / arrow | 160 ms `--ease` |
| Backdrop fade | 220 ms |
| Message / card rise | 220 ms `--ease` |
| Toast in / out | 220 ms `--ease` / 180 ms |
| Settings sheet slide | 300 ms `--ease` |
| Onboarding reveal | 560 ms `--ease`, preview delayed 90 ms |

Named keyframes: `spin` (spinners), `blink` (streaming caret), `rise`
(opacity + 5 px translate), `toast-in` / `toast-out` (6 px translate plus 0.98
scale), and `reveal` on onboarding (8 px translate). There are no parallax,
spring, or scroll-triggered effects.

Reduced motion is a first-class state. `panel.css` disables animations,
transitions, and smooth scrolling under `prefers-reduced-motion: reduce` with a
blanket rule; `onboarding.css` removes the `reveal` animation from the intro and
preview. The interface remains fully usable without motion.

---

## 8. Anti-slop rules actually followed

These are checks against the shipped files, not aspirations.

- **No eyebrow labels above headlines.** The empty state begins directly with
  the `h1`; the onboarding intro begins directly with the `h1`. There is no
  uppercase kicker, no "INTRODUCING", no section label hovering over a title.
  The only uppercase text in the product is inside the mock illustration
  (`ESSAY · 12 MIN READ`, `ADVERTISEMENT`) and the micro "copy" label on code
  blocks.
- **No emoji.** All icons are inline 1.3–1.7 px stroke SVGs. The only non-ASCII
  glyphs are typographic: `→`, `↗`, `×`, `✓`, `⌥`, `·`.
- **No purple gradients.** There is no purple in the palette and no CSS
  `gradient` anywhere in the authored stylesheets. Every surface is a flat
  color; the brand is warm paper and ink.
- **No glassmorphism.** There is no `backdrop-filter`, no blur, no frosted
  card. The sheet backdrop is a plain translucent ink wash; all panels are
  opaque.
- **Restrained accent use.** Ink carries the primary actions. Blue is limited
  to focus rings, links, and link-like buttons. Green is limited to success and
  completion. Rust is limited to errors. Yellow is limited to selection and the
  toast action. Orange exists in the token set but is not used in the UI.
- **No stock-photo hero, no 3D blob, no mascot.** The onboarding illustration
  is a hand-built HTML/CSS browser mock (below).
- **Hierarchy comes from type and rules**, not from colored cards or icon
  circles.

---

## 9. Onboarding page

Files: `extension/onboarding/onboarding.html`, `onboarding.css`,
`onboarding.js`.

### Composition

```
site head     brand left; "SubQ console ↗" and "Docs ↗" right; hairline below
main grid
  intro (left)                     preview (right)
    headline (serif, 2 lines)        browser mock
    lede                            ├ mock chrome (traffic lights, URL)
    setup card                      ├ mock article (title, meta, rules, ad)
      title                         └ mock panel (the product miniature)
      2 numbered steps
      key row (input, Show, Save)
      footer (status + local note)
    shortcut (⌥S + Alt+S note)
site foot     "Proudly made with Savant by Subquadratic"
```

The intro column is the argument; the preview column is the proof. They are
weighted almost equally (`1.06fr` vs `.94fr`) so neither dominates.

### Setup card

A white 16 px-radius card with the card shadow, holding the entire first-run
job:

1. A serif 24 px title: "One key, then you're in."
2. Two numbered steps with 18 px circular serif numerals; step one links to
   `console.subq.ai`.
3. A 40 px key row: monospace password input, a Show/Hide ghost button, and a
   dark Save key button.
4. A baseline footer with the live status message (green success, rust error)
   and the quiet note "Stored in this browser only."

`onboarding.js` verifies the key against SubQ when possible, saves to
`chrome.storage.local` through `SubQ.setApiKey`, and deliberately keeps the key
on a network failure rather than discarding what the user pasted.

### Shortcut block

Two `<kbd>` caps (`⌥`, `S`) beside two lines: "Open the panel on any page." and
the fainter "Alt + S on Windows and Linux." It is the only instructional text
outside the card.

### The mock panel

The preview is a miniature of the real product, built entirely from divs and
CSS: a 31 px browser chrome with three 6 px traffic dots and a monospace URL
pill; a mock article with a serif headline ("The quiet case for slower
software"), uppercase meta, skeleton text rules of varying widths, and a dashed
"Advertisement" box; and, on the right, a 62 %-wide (max 274 px) mock panel.

The mock panel repeats the real component vocabulary at roughly half scale:
brand mark and icons, page strip, three chips with the first in its active ink
state, an ink user bubble ("What's the actual argument here?"), a serif
assistant answer with avatar, a green-check action card with an underlined Undo,
and a composer with an ink send dot. It is `aria-hidden="true"` and labeled as a
preview: it is an illustration, not an interactive demo.

### Responsive behavior

At 920 px the grid becomes one column and the preview is capped at 560 px. At
560 px the header tightens, the headline clamps down, the key row wraps (input
full width, buttons split), the footer stacks, and the mock article is hidden so
the mock panel takes the full width. `prefers-reduced-motion` removes the
`reveal` animations.

---

## 10. File map

| File | Responsibility |
| --- | --- |
| `extension/common/theme.css` | Font faces, color tokens, type stacks, easing, reset, focus, selection, scrollbars, shared utilities |
| `extension/panel/panel.html` | Panel structure and inline SVG icon set |
| `extension/panel/panel.css` | All panel components, states, overlays, keyframes, reduced motion |
| `extension/panel/panel.js` | Rendering, streaming, markdown, chips, sheet, toasts, attachments |
| `extension/onboarding/onboarding.html` | Welcome page structure and mock illustration |
| `extension/onboarding/onboarding.css` | Page-scale layout, setup card, mock panel, responsive rules |
| `extension/onboarding/onboarding.js` | Key entry, reveal, verification, save, first-run survey |

## 11. First-run survey, privacy line, and uninstall page

The survey continues the onboarding page rather than becoming a second screen. It is a `paper-2` card with a hairline border, revealed directly under the setup card only after a key exists; the reveal is a 380 ms rise. Two switch rows use the same 33×19 px track and 15 px knob as the panel, with the "Excluded sites" editor appearing only when a switch is on. **Done** records `prefsSurveyed`; the switches themselves save immediately.

The privacy statement is one quiet line under the shortcut: a 13 px lock glyph, then "Private by design." in muted ink and the rest in faint ink at 11.5 px. It claims exactly what the architecture supports: no tracking or analytics, key/conversations/attachments stored in this browser, and only the SubQ requests, configured MCP servers, or added Stack links being contacted. No badge, no eyebrow, no second card.

The uninstall page (`site/uninstall.html`) is standalone because a `chrome-extension://` page no longer exists after removal. It reuses the paper palette and the bundled Timeless faces (copied under `site/fonts/`): one large serif thank-you, a short aside, a hairline link home, and the Subquadratic footer. No survey, no form, no tracking.

## 12. Selection picker and history

The picker is a second closed-shadow surface on the page, not part of the panel. It is a 27 px warm-cream pill holding a serif S; hover (or focus) expands it to "Explain this" with a 220 ms width transition on the same `cubic-bezier(.2,.7,.2,1)`. Near the right edge it flips: the pill anchors to the right and the label grows leftward. It uses the bundled Timeless faces at 11–15 px (the manifest exposes `fonts/*.woff2` for this and the agent highlight UI), and it disappears on scroll, outside click, Escape, or a collapsed selection.

History reuses the settings sheet language exactly: paper surface, hairline border, serif title, rows separated by air rather than boxes. Each record is a serif title (two-line clamp) over a 9.5 px metadata line - domain, a 2 px dot, relative time - with a small blue-tinted **Current** marker. The empty state is two sentences, not an illustration. **New chat** is the only filled button, pinned to the footer above a one-line local-storage note.

Automation adds no new page furniture: hidden ads simply disappear, and the panel's existing action card is the only feedback (with Undo). The legal-page automation uses the panel itself as its surface.

## 13. Browser-use dock

The agent uses the panel's existing vocabulary rather than a new mode. A fourth chip, **Act**, sits beside the quick actions. While a task exists, a compact card above the composer carries the serif goal line, a 10 px status, Pause/Stop mini-buttons, and the last four steps as one-line records with a green check or a dot. The card scrolls inside a 55dvh cap so a six-field question can never push the composer off-screen.

Question, confirmation, and resume cards share one `paper-2` surface with a 11 px radius: serif title, hairline-separated fields, then a right-aligned ghost/primary pair. The confirmation is an `alertdialog` with Cancel focused first and a verb label ("Submit" or "Confirm"), not a vague "Do it". The question card names the origin, marks private fields, and says answers are not saved and are used for this task only. Nothing in the dock uses an eyebrow, an emoji, or a gradient.
