// SideSavant in-page host.
//
// One closed shadow root on the page, one chrome-extension iframe inside it.
// The panel is page-oriented on purpose: it is mounted per tab, beside that
// tab's page, and several tabs can each keep their own conversation. The
// browser's own sidePanel API is not used.
//
// The page cannot reach the iframe (closed shadow root), and every message
// between the panel and this script carries a per-mount token. The content
// script is the only thing that reads or changes the page's DOM; the panel is
// an extension page and makes the SubQ API calls itself.

(() => {
  // A second injection (background.js falls back to scripting.executeScript)
  // must toggle the existing panel, not build a second one.
  if (window.__sideSavant && typeof window.__sideSavant.alive === 'function' && window.__sideSavant.alive()) {
    // The background always follows an on-demand injection with an explicit
    // toggle message, so this copy must not toggle a panel it did not open.
    return;
  }

  const HOST_ID = 'sidesavant-panel-host';
  const PICKER_ID = 'sidesavant-picker-host';
  const DEFAULT_WIDTH = 424;
  const MIN_WIDTH = 340;
  const MAX_WIDTH = 720;
  const WIDTH_KEY = 'sidesavant:panelWidth';
  // One page may use the whole per-source budget; the shared constant lives in
  // common/context.js so the panel, the Stack and the harvest agree.
  const MAX_CONTEXT_CHARS = (window.SideSavantContext && window.SideSavantContext.PER_SOURCE_MAX_CHARS) || 1000000;
  const MAX_AD_CANDIDATES = 60;
  const CHANNEL = 'sidesavant';
  const EXT_ORIGIN = (() => {
    try { return chrome.runtime.getURL('').replace(/\/$/, ''); } catch (_) { return ''; }
  })();

  // A host left behind by an earlier extension context (update or reload) is
  // dead weight. Remove it before building anything new. Its old listener may
  // still run, but it can only toggle a detached node.
  try {
    const stale = document.getElementById(HOST_ID);
    if (stale && stale.getAttribute('data-sidesavant') === 'host') stale.remove();
    const stalePicker = document.getElementById(PICKER_ID);
    if (stalePicker) stalePicker.remove();
  } catch (_) {
    /* noop */
  }

  const token = (() => {
    try {
      return crypto.randomUUID();
    } catch (_) {
      return String(Date.now()) + Math.random().toString(36).slice(2);
    }
  })();

  let host = null;
  let shadow = null;
  let frame = null;
  let wrap = null;
  let highlightHost = null;
  let tabId = null;
  let open = false;
  let width = DEFAULT_WIDTH;
  let lastToggleAt = 0;

  // Ad candidates from the latest collection, by id assigned in this tab.
  // A scan id guards against a slow Snap answer hiding elements from a newer
  // collection that reused the same c0… ids.
  const candidates = new Map();
  let scanSeq = 0;
  let activeScanId = '';

  // Elements this panel hid, so the user can put them back.
  const hidden = new Map();

  // Panel prompt plumbing: automation can open the panel and hand it a prompt
  // before the iframe has finished booting. A queue because the picker and the
  // legal-page check can both want to say something.
  const pendingPrompts = [];
  let panelReady = false;

  // Page-load automation state.
  let automationStarted = false;
  let automationRunning = false;
  let automationWaiting = false;
  let autoAdsBusy = false;
  let autoRescanTimer = null;
  let autoRescanRuns = 0;
  const autoSeen = new WeakSet();

  const clampWidth = (value) => {
    const room = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, window.innerWidth - 16));
    return Math.max(MIN_WIDTH, Math.min(room, Math.round(Number(value) || DEFAULT_WIDTH)));
  };

  function post(type, payload) {
    if (!frame || !frame.contentWindow) return;
    try {
      frame.contentWindow.postMessage({ channel: CHANNEL, token, type, payload }, chrome.runtime.getURL(''));
    } catch (_) {
      /* frame or runtime went away */
    }
  }

  function meta() {
    let selection = '';
    try {
      selection = String(window.getSelection() || '').trim().slice(0, 20000);
    } catch (_) {
      selection = '';
    }
    const description = document.querySelector('meta[name="description"]')?.content || '';
    const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
      .slice(0, 40)
      .map((h) => (h.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    return {
      url: location.href,
      title: (document.title || location.hostname || '').trim(),
      domain: location.hostname,
      description: description.trim(),
      selection,
      headings,
    };
  }

  // ── Readable page text ────────────────────────────────────────────────────
  // Walk the live DOM so visibility (display / visibility / opacity) is honest,
  // keep block boundaries and a little structure, and score blocks so a budget
  // drops whole low-value blocks (nav, footers, link farms) instead of cutting
  // the page in half. document.body is always the root: a short <main> beside a
  // long article must not hide the rest of the page.

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME',
    'VIDEO', 'AUDIO', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'LINK', 'META',
  ]);
  const BLOCK_TAGS = /^(P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|ASIDE|NAV|UL|OL|LI|BLOCKQUOTE|PRE|H[1-6]|TABLE|THEAD|TBODY|TFOOT|TR|TD|TH|CAPTION|FIGURE|FIGCAPTION|FORM|FIELDSET|LEGEND|LABEL|DT|DD|HR|ADDRESS|DETAILS|SUMMARY|DIALOG)$/;
  const BOILERPLATE_SELECTOR = 'nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], form[role="search"]';
  const MAIN_SELECTOR = 'main, article, [role="main"]';
  const READABLE_TIME_MS = 2000;
  const READABLE_MAX_ELEMENTS = 60000;
  const BOILERPLATE_PENALTY = 200;
  const MAIN_BONUS = 80;

  function nowMs() {
    return typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  // ── Extraction cache ─────────────────────────────────────────────────────
  // Every send re-walks the page, and a big page can spend the whole 2 s time
  // box; the Stack's multi-tab fan-out repeats that walk once per tab. Keep the
  // last extraction for this URL and limit, and forget it on any DOM change.
  // Mutations from our own hosts are ignored: mounting the panel or moving the
  // picker must not invalidate the text.

  let textCache = null; // { url, limit, epoch, result }
  let textEpoch = 0;
  let textObserver = null;

  function ownNode(node) {
    if (!host && !pickerHost && !highlightHost) return false;
    let el = node;
    if (el && el.nodeType !== Node.ELEMENT_NODE) el = el.parentElement;
    while (el) {
      if (el === host || el === pickerHost || el === highlightHost) return true;
      el = el.parentElement;
    }
    return false;
  }

  function noteDomChanges(records) {
    for (const record of records) {
      if (ownNode(record.target)) continue;
      if (record.type === 'childList') {
        const nodes = [...record.addedNodes, ...record.removedNodes];
        if (nodes.length && nodes.every((node) => ownNode(node))) continue;
      }
      textEpoch += 1;
      return;
    }
  }

  function watchDomChanges() {
    if (textObserver || typeof MutationObserver === 'undefined' || !document.documentElement) return;
    try {
      textObserver = new MutationObserver(noteDomChanges);
      textObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden', 'aria-hidden', 'open', 'alt', 'role'],
      });
    } catch (_) {
      textObserver = null;
    }
  }

  function readableText(limit) {
    const started = nowMs();
    const elapsed = () => Math.round(nowMs() - started);
    const asked = limit == null ? MAX_CONTEXT_CHARS : Number(limit);
    const cap = Math.max(0, Math.floor(Number.isFinite(asked) ? asked : MAX_CONTEXT_CHARS));
    // The observer callback runs later; drain what is pending first so a send
    // right after a page change never gets the previous text back.
    if (textObserver) {
      const pending = textObserver.takeRecords();
      if (pending.length) noteDomChanges(pending);
    }
    if (textCache && textCache.limit === cap && textCache.epoch === textEpoch && textCache.url === location.href) {
      return { text: textCache.result.text, stats: { ...textCache.result.stats, elapsedMs: elapsed() } };
    }
    const empty = { text: '', stats: { chars: 0, words: 0, blocks: 0, kept: 0, dropped: 0, truncated: false, reason: '', elapsedMs: elapsed() } };
    if (!document.body || cap <= 0) return empty;
    watchDomChanges();

    const blocks = [];
    let visited = 0;
    let timedOut = false;
    let elementsHit = false;

    const overTime = () => {
      if (nowMs() - started <= READABLE_TIME_MS) return false;
      timedOut = true;
      return true;
    };
    const spent = () => timedOut || elementsHit;
    const countElement = () => {
      visited += 1;
      if (visited > READABLE_MAX_ELEMENTS) {
        elementsHit = true;
        return false;
      }
      return true;
    };
    const clean = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    const matches = (el, selector) => {
      try {
        return Boolean(el.matches && el.matches(selector));
      } catch (_) {
        return false;
      }
    };
    const visible = (el) => {
      if (SKIP_TAGS.has(String(el.tagName || '').toUpperCase())) return false;
      if (el.getAttribute('aria-hidden') === 'true') return false;
      if (el === host) return false;
      try {
        const cs = getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0)) return false;
      } catch (_) {
        /* traverse anyway */
      }
      return true;
    };

    const emit = (value, state, linkChars, raw) => {
      if (spent()) return;
      let text = raw ? String(value == null ? '' : value).trim() : clean(value);
      if (!text) return;
      if (state.prefix) {
        text = state.prefix + text;
        state.prefix = '';
      }
      blocks.push({
        text,
        boilerplate: Boolean(state.boilerplate),
        main: Boolean(state.main),
        linkChars: Math.max(0, Number(linkChars) || 0),
      });
    };

    const emitHeading = (el, state) => {
      const sink = { parts: [], linkChars: 0, boilerplate: false, main: false };
      for (const child of el.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          const text = clean(child.nodeValue);
          if (text) sink.parts.push(text);
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          collectInline(child, sink, false);
        }
      }
      const text = sink.parts.join(' ');
      if (!text) return;
      const level = Math.min(3, Math.max(1, Number(String(el.tagName).slice(1)) || 2));
      emit('#'.repeat(level) + ' ' + text, {
        ...state,
        boilerplate: state.boilerplate || sink.boilerplate,
        main: state.main || sink.main,
      }, sink.linkChars, false);
    };

    const emitRow = (el, state) => {
      const cells = [];
      for (const cell of el.children) {
        if (!/^(TD|TH)$/.test(cell.tagName)) continue;
        cells.push(clean(cell.textContent));
      }
      if (!cells.some(Boolean)) return;
      emit('| ' + cells.join(' | ') + ' |', state, 0, false);
    };

    const emitPre = (el, state) => {
      const raw = String(el.textContent || '')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      if (!raw) return;
      emit('```\n' + raw + '\n```', state, 0, true);
    };

    // Inline content joins the surrounding block. Links count their characters
    // so navigation-heavy blocks can be scored down.
    const collectInline = (el, sink, inLink) => {
      if (spent()) return;
      if (el.nodeType !== Node.ELEMENT_NODE) return;
      if (!countElement()) return;
      if (!visible(el)) return;
      if (overTime()) return;
      const link = inLink || el.tagName === 'A';
      sink.boilerplate = sink.boilerplate || matches(el, BOILERPLATE_SELECTOR);
      sink.main = sink.main || matches(el, MAIN_SELECTOR);
      if (el.tagName === 'IMG') {
        const alt = clean(el.getAttribute('alt'));
        if (alt) sink.parts.push('[image: ' + alt + ']');
        return;
      }
      if (el.tagName === 'BR') {
        sink.parts.push(' ');
        return;
      }
      for (const child of el.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          const text = clean(child.nodeValue);
          if (!text) continue;
          sink.parts.push(text);
          if (link) sink.linkChars += text.length;
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          collectInline(child, sink, link);
        }
      }
    };

    const walkChildren = (parent, state) => {
      const sink = { parts: [], linkChars: 0, boilerplate: false, main: false };
      const flush = () => {
        if (!sink.parts.length) return;
        const text = sink.parts.join(' ');
        sink.parts.length = 0;
        const blockState = {
          boilerplate: state.boilerplate || sink.boilerplate,
          main: state.main || sink.main,
          prefix: state.prefix,
        };
        if (blockState.prefix) state.prefix = '';
        emit(text, blockState, sink.linkChars, false);
        sink.linkChars = 0;
        sink.boilerplate = false;
        sink.main = false;
      };
      for (const child of parent.childNodes) {
        if (spent()) break;
        if (child.nodeType === Node.TEXT_NODE) {
          const text = clean(child.nodeValue);
          if (text) sink.parts.push(text);
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          if (BLOCK_TAGS.test(child.tagName)) {
            flush();
            walkBlock(child, state);
          } else {
            collectInline(child, sink, false);
          }
        }
      }
      flush();
    };

    const walkBlock = (el, state) => {
      if (spent()) return;
      if (!countElement()) return;
      if (!visible(el)) return;
      if (overTime()) return;
      const next = {
        boilerplate: state.boilerplate || matches(el, BOILERPLATE_SELECTOR),
        main: state.main || matches(el, MAIN_SELECTOR),
        listDepth: state.listDepth || 0,
        prefix: state.prefix || '',
      };
      const tag = String(el.tagName || '').toUpperCase();
      if (/^H[1-6]$/.test(tag)) {
        emitHeading(el, next);
        return;
      }
      if (tag === 'LI') {
        next.prefix = '  '.repeat(Math.max(0, next.listDepth - 1)) + '- ';
        walkChildren(el, next);
        return;
      }
      if (tag === 'UL' || tag === 'OL') {
        next.listDepth += 1;
        walkChildren(el, next);
        return;
      }
      if (tag === 'TR') {
        emitRow(el, next);
        return;
      }
      if (tag === 'PRE') {
        emitPre(el, next);
        return;
      }
      if (tag === 'HR') return;
      walkChildren(el, next);
    };

    walkBlock(document.body, { boilerplate: false, main: false, listDepth: 0, prefix: '' });

    // Score: length first, then link density and boilerplate, with a main-region
    // bonus. Boilerplate is its own bucket: it loses budget before main content
    // is touched. Within a bucket the lowest score goes first, and survivors
    // keep document order.
    const scored = blocks.map((block, index) => ({
      index,
      block,
      score: block.text.length
        - 1.5 * block.linkChars
        - (block.boilerplate ? BOILERPLATE_PENALTY : 0)
        + (block.main ? MAIN_BONUS : 0),
    }));
    let total = blocks.reduce((sum, block) => sum + block.text.length, 0) + Math.max(0, blocks.length - 1);
    const dropped = new Set();
    if (total > cap) {
      const order = scored.slice().sort((a, b) => {
        if (a.block.boilerplate !== b.block.boilerplate) return a.block.boilerplate ? -1 : 1;
        return a.score - b.score || b.block.text.length - a.block.text.length;
      });
      for (const item of order) {
        if (total <= cap) break;
        // Never drop the last block: a hard cut below beats returning nothing.
        if (dropped.size >= blocks.length - 1) break;
        dropped.add(item.index);
        // At least one block survives, so dropping one block also removes one
        // of the '\n' separators from the join.
        total -= item.block.text.length + 1;
      }
    }
    let text = blocks.filter((block, index) => !dropped.has(index)).map((block) => block.text).join('\n');
    const cut = text.length > cap;
    if (cut) text = text.slice(0, cap);
    const truncated = dropped.size > 0 || cut || timedOut || elementsHit;
    const reason = timedOut ? 'time' : elementsHit ? 'elements' : truncated ? 'budget' : '';
    const words = text.trim() ? text.trim().split(/\s+/).length : 0;
    const result = {
      text,
      stats: {
        chars: text.length,
        words,
        blocks: blocks.length,
        kept: blocks.length - dropped.size,
        dropped: dropped.size,
        truncated,
        reason,
        elapsedMs: elapsed(),
      },
    };
    textCache = { url: location.href, limit: cap, epoch: textEpoch, result };
    return result;
  }

  function contextPayload(withText, limit) {
    const m = meta();
    const payload = { meta: m, text: '', stats: null, hiddenCount: hidden.size };
    if (withText) {
      const result = readableText(limit == null ? MAX_CONTEXT_CHARS : limit);
      payload.text = result.text;
      payload.stats = result.stats;
    }
    return payload;
  }

  // ── Ad candidates ─────────────────────────────────────────────────────────
  // Heuristics propose, SubQ Snap decides. The panel sends descriptors to the
  // decision model and comes back with ids; nothing is removed until then.

  const AD_HINT = /(^|[-_ ])(ad|ads|advert|advertisement|advertising|sponsor|sponsored|promo|promoted|dfp|doubleclick|taboola|outbrain|revcontent|mgid|zergnet|native[-_]?ad|ad[-_]?(slot|unit|container|wrapper|banner|block|zone)|sponsored[-_]?(post|content|module))([-_ ]|$)/i;
  const AD_SRC = /(doubleclick|googlesyndication|googleadservices|adnxs|amazon-adsystem|taboola|outbrain|revcontent|mgid|zergnet|criteo|pubmatic|rubicon|openx|smartadserver|adsystem)/i;
  const SCAN_TAGS = 'div,aside,section,ins,iframe,figure,ul,li,span,a,header,footer';

  function isVisible(el) {
    try {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 8 && r.height > 8;
    } catch (_) {
      return false;
    }
  }

  function hintFor(el) {
    const id = el.id ? String(el.id) : '';
    const cls = typeof el.className === 'string' ? el.className : '';
    const attrs = [
      id,
      cls,
      el.getAttribute('data-ad') || '',
      el.getAttribute('data-ad-slot') || '',
      el.getAttribute('data-ad-unit') || '',
      el.getAttribute('aria-label') || '',
      el.getAttribute('data-testid') || '',
      el.getAttribute('src') || '',
    ].join(' ');
    let score = 0;
    if (AD_HINT.test(id) || AD_HINT.test(cls)) score += 2;
    if (AD_HINT.test(attrs)) score += 1;
    if (el.tagName === 'IFRAME' && AD_SRC.test(el.getAttribute('src') || '')) score += 3;
    if (el.matches && el.matches('ins.adsbygoogle, [data-ad], [data-ad-slot], [data-ad-unit]')) score += 4;
    // Native ads often have no telltale class: a short block whose own text
    // starts with "Sponsored" or "Advertisement" is worth judging too. Only
    // direct text nodes are read, so this stays cheap on big containers.
    let lead = '';
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) lead += node.nodeValue || '';
      if (lead.length > 40) break;
    }
    if (/^\s*(sponsored|promoted|advertisement)\b/i.test(lead)) score += 2;
    return score;
  }

  function describe(el, id) {
    const text = (el.innerText || el.getAttribute('alt') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
    const rect = el.getBoundingClientRect();
    const cls = typeof el.className === 'string'
      ? el.className.split(/\s+/).filter(Boolean).slice(0, 3).join('.').slice(0, 80)
      : '';
    return {
      id,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || '',
      idAttr: (el.id || '').slice(0, 60),
      classHint: cls,
      text,
      src: el.tagName === 'IFRAME' ? String(el.getAttribute('src') || '').slice(0, 160) : '',
      area: Math.round(rect.width * rect.height),
      fixed: (() => {
        try {
          return ['fixed', 'sticky'].includes(getComputedStyle(el).position);
        } catch (_) {
          return false;
        }
      })(),
    };
  }

  function collectAdCandidates(skip) {
    // Detached nodes would otherwise be retained until Undo forever.
    for (const el of hidden.keys()) {
      if (!el.isConnected) hidden.delete(el);
    }
    scanSeq += 1;
    const scanId = 's' + scanSeq;
    activeScanId = scanId;
    candidates.clear();
    const scored = [];
    const seen = new Set();
    let el;
    const all = document.body ? document.body.querySelectorAll(SCAN_TAGS) : [];
    for (el of all) {
      if (!el || el === host || seen.has(el)) continue;
      seen.add(el);
      if (skip && skip.has(el)) continue;
      const score = hintFor(el);
      if (score <= 0) continue;
      if (!isVisible(el)) continue;
      // Skip the page shell and anything that is most of the viewport.
      const rect = el.getBoundingClientRect();
      if (rect.width * rect.height > window.innerWidth * window.innerHeight * 0.9) continue;
      scored.push({ el, score, area: rect.width * rect.height });
    }
    // Strong hints first, then smaller units (an ad iframe before its wrapper).
    scored.sort((a, b) => b.score - a.score || a.area - b.area);

    const chosen = [];
    for (const item of scored) {
      if (chosen.length >= MAX_AD_CANDIDATES) break;
      // If an already-chosen element contains this one and is about as small,
      // the wrapper is the better thing to hide.
      const parent = chosen.find((c) => c.el !== item.el && c.el.contains(item.el));
      if (parent && parent.area <= item.area * 1.6) continue;
      chosen.push(item);
    }

    const list = chosen.map((item, index) => {
      const id = 'c' + index;
      candidates.set(id, item.el);
      return describe(item.el, id);
    });
    return { scanId, meta: meta(), candidates: list };
  }

  function hideByIds(scanId, ids) {
    if (scanId && scanId !== activeScanId) return { hidden: 0, undoable: hidden.size, stale: true };
    let count = 0;
    for (const id of Array.isArray(ids) ? ids : []) {
      const el = candidates.get(id);
      if (!el || !el.isConnected || hidden.has(el)) continue;
      const rec = {
        el,
        display: el.style.getPropertyValue('display'),
        displayPriority: el.style.getPropertyPriority('display'),
        visibility: el.style.getPropertyValue('visibility'),
        visibilityPriority: el.style.getPropertyPriority('visibility'),
      };
      hidden.set(el, rec);
      el.style.setProperty('display', 'none', 'important');
      count += 1;
    }
    // Drop the cached text immediately instead of waiting for the observer
    // callback to bump the epoch for the style mutation.
    if (count) textCache = null;
    return { hidden: count, undoable: hidden.size };
  }

  function undoHidden() {
    let count = 0;
    for (const [, rec] of hidden) {
      const el = rec.el;
      if (!el || !el.isConnected) continue;
      if (rec.display) el.style.setProperty('display', rec.display, rec.displayPriority);
      else el.style.removeProperty('display');
      if (rec.visibility) el.style.setProperty('visibility', rec.visibility, rec.visibilityPriority);
      else el.style.removeProperty('visibility');
      count += 1;
    }
    hidden.clear();
    if (count) textCache = null;
    return { restored: count };
  }

  // ── Browser-use primitives ───────────────────────────────────────────────
  // The panel plans and decides; this script is the eyes and hands. Element
  // ids are ephemeral to one snapshot, and every action is checked against the
  // fingerprint captured when that snapshot was taken.

  const AGENT_CONTROL_SELECTOR = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'textarea', 'select',
    '[contenteditable="true"]', '[role="button"]', '[role="link"]',
    '[role="textbox"]', '[role="searchbox"]', '[role="combobox"]',
    '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="tab"]',
    '[role="menuitem"]', 'summary',
  ].join(',');

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let agentSeq = 0;
  let activeAgentSnapshot = '';
  // A resolution table, not a decision. Snap scores the numbered descriptors and
  // picks one; this binds that id to the exact node it scored, so a stale or
  // ambiguous label can never resolve to a different element by accident.
  const agentElements = new Map();
  let highlightRing = null;
  let highlightLabel = null;
  let highlightTimer = null;

  function accessibleName(el) {
    let text = '';
    try {
      text = el.getAttribute('aria-label') || '';
      if (!text) {
        const ids = String(el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
        if (ids.length) text = ids.map((id) => document.getElementById(id)?.textContent || '').join(' ');
      }
      if (!text && el.labels && el.labels.length) text = el.labels[0].textContent || '';
      if (!text) text = el.getAttribute('placeholder') || el.getAttribute('alt') || el.getAttribute('title') || '';
      if (!text && (el.tagName === 'INPUT' || el.tagName === 'BUTTON') && ['submit', 'button'].includes((el.type || '').toLowerCase())) text = el.value || '';
      // Never let a field's contents become its label. innerText is only a
      // label source for ordinary elements like links and buttons.
      if (!text && !['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) && !el.isContentEditable) {
        text = el.innerText || el.textContent || '';
      }
    } catch (_) {
      text = '';
    }
    return String(text).replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  function fingerprintOf(el, label) {
    const rect = el.getBoundingClientRect();
    return [
      el.tagName,
      (el.getAttribute('type') || '').toLowerCase(),
      el.getAttribute('name') || '',
      label || '',
      Math.round(rect.width) + 'x' + Math.round(rect.height),
    ].join('|');
  }

  function agentDescriptor(el, id, rect, inViewport, inDialog) {
    const label = accessibleName(el);
    const type = (el.getAttribute('type') || '').toLowerCase();
    let href = '';
    if (el.tagName === 'A') {
      try {
        const url = new URL(el.href);
        href = (url.origin + url.pathname).slice(0, 160);
      } catch (_) {
        href = '';
      }
    }
    return {
      id,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || '',
      type,
      name: el.getAttribute('name') || '',
      label,
      placeholder: el.getAttribute('placeholder') || '',
      autocomplete: el.getAttribute('autocomplete') || '',
      href,
      checked: el.tagName === 'INPUT' && (type === 'checkbox' || type === 'radio') ? Boolean(el.checked) : null,
      required: Boolean(el.required || el.getAttribute('aria-required') === 'true'),
      options: el.tagName === 'SELECT' ? Array.from(el.options).slice(0, 8).map((o) => (o.textContent || '').trim()).filter(Boolean) : [],
      editable: el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable,
      formSearch: (() => {
        try {
          const form = el.form || el.closest('form');
          return Boolean(form && form.querySelector('input[type="search"], input[name*="search" i], input[placeholder*="search" i], input[aria-label*="search" i]'));
        } catch (_) {
          return false;
        }
      })(),
      area: Math.round(rect.width * rect.height),
      inViewport,
      inDialog,
      fingerprint: fingerprintOf(el, label),
    };
  }

  function pageDigest(limit) {
    const cap = limit || 1600;
    if (!document.body) return '';
    const parts = [];
    let total = 0;
    try {
      let root = document.body;
      const main = document.querySelector('main, article, [role="main"]');
      if (main && (main.textContent || '').trim().length > 400) root = main;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode()) && total < cap) {
        const text = String(node.nodeValue || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const parent = node.parentElement;
        if (!parent || parent.isContentEditable) continue;
        if (parent.closest('script, style, noscript, template, svg, canvas, textarea, select, [contenteditable="true"]')) continue;
        parts.push(text);
        total += text.length + 1;
      }
    } catch (_) {
      return '';
    }
    return parts.join(' ').slice(0, cap);
  }

  function snapshotInteractive() {
    const started = performance.now();
    const BUDGET_MS = 3500;
    const MAX_SCANNED = 6000;
    const MAX_COLLECTED = 420;
    agentSeq += 1;
    activeAgentSnapshot = 'a' + agentSeq;
    agentElements.clear();

    const collected = [];
    const seen = new Set();
    let nodes = [];
    try {
      nodes = document.querySelectorAll(AGENT_CONTROL_SELECTOR);
    } catch (_) {
      nodes = [];
    }

    let scanned = 0;
    for (const el of nodes) {
      if (scanned >= MAX_SCANNED || collected.length >= MAX_COLLECTED || performance.now() - started > BUDGET_MS) break;
      scanned += 1;
      if (!el || seen.has(el)) continue;
      seen.add(el);
      if (host && (el === host || host.contains(el))) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      let visible = false;
      try {
        visible = typeof el.checkVisibility === 'function'
          ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
          : isVisible(el);
      } catch (_) {
        visible = false;
      }
      if (!visible) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 6 || rect.height < 6) continue;
      const inViewport = rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth;
      const inDialog = Boolean(el.closest('dialog[open], [aria-modal="true"]'));
      collected.push({ el, rect, inViewport, inDialog });
    }

    // A modal owns the page while it is open; otherwise on-screen first.
    collected.sort((a, b) => (Number(b.inDialog) - Number(a.inDialog))
      || (Number(b.inViewport) - Number(a.inViewport))
      || (a.rect.top - b.rect.top));

    const elements = collected.slice(0, SideSavantActions.MAX_ELEMENTS).map((item, index) => {
      const id = 'e' + index;
      const descriptor = agentDescriptor(item.el, id, item.rect, item.inViewport, item.inDialog);
      agentElements.set(id, { el: item.el, fingerprint: descriptor.fingerprint });
      return descriptor;
    });

    const digest = pageDigest(4000);

    return {
      snapshotId: activeAgentSnapshot,
      meta: {
        url: location.href,
        title: document.title || '',
        domain: location.hostname,
        h1: (document.querySelector('h1')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160),
      },
      digest,
      elements,
      truncated: collected.length > elements.length,
    };
  }

  function ensureHighlight() {
    // The page may remove our host; a cached-but-detached node would silently
    // disable every later highlight, so rebuild when it is no longer mounted.
    if (highlightHost && highlightHost.isConnected) return;
    highlightHost = document.createElement('div');
    highlightHost.id = 'sidesavant-agent-highlight';
    highlightHost.style.cssText = 'all:initial;position:fixed;left:0;top:0;z-index:2147483646;pointer-events:none;display:none;';
    const shadow = highlightHost.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      @font-face {
        font-family: 'Timeless Sans';
        src: url('${chrome.runtime.getURL('fonts/TimelessSansVF.woff2')}') format('woff2');
        font-weight: 100 900;
        font-display: swap;
      }
      @font-face {
        font-family: 'Timeless Serif';
        src: url('${chrome.runtime.getURL('fonts/TimelessSerifVF.woff2')}') format('woff2');
        font-weight: 200 900;
        font-display: swap;
      }
      .ring {
        position: fixed; border: 2px solid #0834bc; border-radius: 4px;
        box-shadow: 0 0 0 3px rgba(8,52,188,.14); pointer-events: none;
        transition: opacity 120ms ease;
      }
      .label {
        position: fixed; background: #141311; color: #faf9f6;
        font: 10px/1.2 'Timeless Sans', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif;
        padding: 3px 6px; border-radius: 5px; white-space: nowrap;
        max-width: 260px; overflow: hidden; text-overflow: ellipsis;
        pointer-events: none;
      }
    `;
    const ring = document.createElement('div');
    ring.className = 'ring';
    const label = document.createElement('div');
    label.className = 'label';
    shadow.append(style, ring, label);
    highlightRing = ring;
    highlightLabel = label;
    (document.documentElement || document.body).appendChild(highlightHost);
  }

  function highlightElement(el, label) {
    if (!el || !el.isConnected) return;
    try {
      ensureHighlight();
      const rect = el.getBoundingClientRect();
      const ring = highlightRing;
      const tag = highlightLabel;
      ring.style.left = Math.max(0, rect.left - 3) + 'px';
      ring.style.top = Math.max(0, rect.top - 3) + 'px';
      ring.style.width = Math.max(0, rect.width + 6) + 'px';
      ring.style.height = Math.max(0, rect.height + 6) + 'px';
      tag.textContent = label || accessibleName(el) || el.tagName.toLowerCase();
      tag.style.left = Math.max(6, Math.min(window.innerWidth - 200, rect.left)) + 'px';
      tag.style.top = (rect.top > 26 ? rect.top - 23 : rect.bottom + 5) + 'px';
      highlightHost.style.display = 'block';
      clearTimeout(highlightTimer);
      highlightTimer = setTimeout(() => { highlightHost.style.display = 'none'; }, 1400);
    } catch (_) {
      /* decoration only */
    }
  }

  async function executeAgentAction(payload = {}) {
    const kind = String(payload.kind || '');
    if (kind === 'navigate') {
      let url = '';
      try {
        const parsed = new URL(String(payload.url || ''));
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') url = parsed.href;
      } catch (_) {
        url = '';
      }
      if (!url) return { ok: false, error: 'Only http(s) navigation is allowed.' };
      location.href = url;
      return { ok: true, navigating: true, url };
    }
    if (kind === 'scroll') {
      const before = window.scrollY;
      try { window.scrollBy({ top: Math.round(window.innerHeight * 0.8), behavior: 'instant' }); } catch (_) { window.scrollBy(0, Math.round(window.innerHeight * 0.8)); }
      await sleep(250);
      return { ok: true, changed: window.scrollY !== before, url: location.href };
    }
    if (!['click', 'type', 'select', 'submit'].includes(kind)) return { ok: false, error: 'Unsupported action.' };
    if (payload.snapshotId !== activeAgentSnapshot) return { ok: false, error: 'stale', message: 'The page changed. Take a fresh look.' };

    const record = agentElements.get(String(payload.elementId || ''));
    if (!record) return { ok: false, error: 'missing', message: 'That element is gone.' };
    const el = record.el;
    if (!el.isConnected) return { ok: false, error: 'missing', message: 'That element is gone.' };
    if (!isVisible(el)) return { ok: false, error: 'hidden', message: 'That element is no longer visible.' };
    if (fingerprintOf(el, accessibleName(el)) !== record.fingerprint) {
      return { ok: false, error: 'stale', message: 'That element changed since I looked.' };
    }

    highlightElement(el, payload.intent || '');
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (_) { /* noop */ }
    await sleep(120);

    const type = (el.getAttribute('type') || '').toLowerCase();
    const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase();
    const localSensitive = window.SideSavantActions
      ? window.SideSavantActions.sensitiveField({
        type,
        autocomplete,
        name: el.getAttribute('name') || '',
        label: accessibleName(el),
      })
      : false;
    const sensitive = type === 'password' || autocomplete.startsWith('cc-') || localSensitive;
    if (sensitive && kind === 'type' && !payload.sensitiveAllowed) {
      return { ok: false, error: 'sensitive', message: 'That field holds a password or payment detail.' };
    }

    if (kind === 'click') {
      if (el.tagName === 'A' && el.target === '_blank') {
        return { ok: false, error: 'new-tab', href: el.href, message: 'That link opens a new tab; I can go there directly instead.' };
      }
      const before = location.href;
      const beforeChecked = typeof el.checked === 'boolean' ? el.checked : null;
      let mutations = 0;
      const observer = new MutationObserver((records) => { mutations += records.length; });
      try { observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true }); } catch (_) { /* noop */ }
      try { el.focus(); } catch (_) { /* noop */ }
      el.click();
      await sleep(420);
      try { observer.disconnect(); } catch (_) { /* noop */ }
      const toggled = beforeChecked !== null && el.checked !== beforeChecked;
      if (!mutations && !toggled && location.href === before) {
        // Some sites listen for the pointer sequence, not the click event.
        try {
          const opts = { bubbles: true, cancelable: true, view: window };
          el.dispatchEvent(new PointerEvent('pointerdown', opts));
          el.dispatchEvent(new MouseEvent('mousedown', opts));
          el.dispatchEvent(new PointerEvent('pointerup', opts));
          el.dispatchEvent(new MouseEvent('mouseup', opts));
        } catch (_) { /* noop */ }
        await sleep(180);
      }
      const changed = mutations > 0
        || location.href !== before
        || (beforeChecked !== null && el.checked !== beforeChecked);
      return { ok: true, changed, url: location.href };
    }

    if (kind === 'type') {
      const editable = ['INPUT', 'TEXTAREA'].includes(el.tagName) || el.isContentEditable;
      if (!editable) return { ok: false, error: 'not-editable', message: 'That is not a text field.' };
      let value = String(payload.value == null ? '' : payload.value);
      if (payload.valueRef) {
        // Typed text is relayed through extension storage, never through the
        // page-visible postMessage channel.
        const key = 'sidesavant:actvalue:' + String(payload.valueRef);
        const saved = await new Promise((resolve) => {
          try {
            chrome.storage.local.get(key, (got) => {
              void chrome.runtime.lastError;
              resolve(got && got[key]);
            });
          } catch (_) {
            resolve(null);
          }
        });
        try { chrome.storage.local.remove(key); } catch (_) { /* noop */ }
        if (!saved || typeof saved.value !== 'string' || Date.now() - (Number(saved.at) || 0) > 60000) {
          return { ok: false, error: 'value-lost', message: 'The text expired before it reached the field.' };
        }
        value = saved.value;
      }
      try { el.focus(); } catch (_) { /* noop */ }
      if (el.isContentEditable) {
        try { document.execCommand('insertText', false, value); } catch (_) { el.textContent = value; }
      } else {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
          : el.tagName === 'INPUT' ? HTMLInputElement.prototype : null;
        try {
          if (proto) {
            const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
            setter.call(el, value);
          } else {
            el.value = value;
          }
        } catch (_) {
          el.value = value;
        }
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(100);
      return { ok: true, changed: true, url: location.href };
    }

    if (kind === 'select') {
      if (el.tagName !== 'SELECT') return { ok: false, error: 'not-a-select', message: 'That is not a dropdown.' };
      const wanted = String(payload.value || '').trim().toLowerCase();
      const options = Array.from(el.options);
      const option = options.find((o) => (o.value || '').toLowerCase() === wanted || (o.textContent || '').trim().toLowerCase() === wanted)
        || options.find((o) => (o.textContent || '').toLowerCase().includes(wanted));
      if (!option) {
        return { ok: false, error: 'no-option', options: options.slice(0, 12).map((o) => (o.textContent || '').trim()) };
      }
      el.value = option.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(100);
      return { ok: true, changed: true, url: location.href };
    }

    // submit
    const form = el.form || el.closest('form');
    if (form) {
      const submitter = (el.tagName === 'BUTTON' || (el.tagName === 'INPUT' && ['submit', 'image'].includes(type))) ? el : null;
      try {
        if (typeof form.requestSubmit === 'function') form.requestSubmit(submitter || undefined);
        else form.submit();
      } catch (_) {
        try { el.click(); } catch (_) { form.submit(); }
      }
      await sleep(350);
      return { ok: true, url: location.href };
    }
    try { el.focus(); } catch (_) { /* noop */ }
    for (const key of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(key, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    }
    await sleep(350);
    return { ok: true, url: location.href };
  }

  // ── Page-load automation ─────────────────────────────────────────────────
  // The panel is not required. When the user opts in, the content script asks
  // the worker to run Snap (it cannot call the API directly under MV3), then
  // hides what Snap picks. Everything here is silent and best-effort.

  function localGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (got) => {
          void chrome.runtime.lastError;
          resolve(got || {});
        });
      } catch (_) {
        resolve({});
      }
    });
  }

  function snapViaWorker(args) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      if (args.signal) {
        if (args.signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        args.signal.addEventListener('abort', () => finish(reject, new DOMException('Aborted', 'AbortError')), { once: true });
      }
      try {
        chrome.runtime.sendMessage({
          type: 'sidesavant:snap',
          payload: {
            state: args.state,
            questions: args.questions,
            timeoutMs: args.timeoutMs || 60000,
          },
        }, (response) => {
          const runtimeError = chrome.runtime.lastError;
          if (runtimeError) {
            finish(reject, new Error(runtimeError.message));
            return;
          }
          if (!response || !response.ok) {
            const error = new Error((response && response.error && response.error.message) || 'Snap failed');
            error.status = response && response.error ? response.error.status || 0 : 0;
            finish(reject, error);
            return;
          }
          finish(resolve, response.result);
        });
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  async function autoHideAds() {
    if (autoAdsBusy) return;
    autoAdsBusy = true;
    try {
      const collected = collectAdCandidates(autoSeen);
      if (!collected.candidates.length) return;
      // Snapshot the nodes now: a manual scan while Snap is thinking replaces
      // the positional c0… ids in the shared candidates map.
      const judged = collected.candidates
        .map((candidate) => candidates.get(candidate.id))
        .filter(Boolean);
      const ids = await SideSavantAds.classify({
        meta: collected.meta,
        candidates: collected.candidates,
        snap: snapViaWorker,
      });
      // Only mark elements judged after Snap succeeded, so a transient
      // failure leaves them eligible for the next late-ad rescan.
      for (const el of judged) autoSeen.add(el);
      if (ids.length) hideByIds(collected.scanId, ids);
    } catch (_) {
      /* automation never interrupts the page */
    } finally {
      autoAdsBusy = false;
    }
  }

  // Ads are often injected after document_idle. Watch briefly, re-scan with
  // the already-judged set, and stop after a few passes.
  function watchForLateAds() {
    if (!document.body || typeof MutationObserver === 'undefined') return;
    let active = true;
    let observer = null;
    const stop = () => {
      if (!active) return;
      active = false;
      clearTimeout(autoRescanTimer);
      autoRescanTimer = null;
      if (observer) {
        try { observer.disconnect(); } catch (_) { /* noop */ }
      }
    };
    const runRescan = () => {
      if (!active) return;
      if (autoRescanRuns >= 3) {
        stop();
        return;
      }
      if (autoAdsBusy) {
        // Do not burn a rescan pass while the initial Snap round is running.
        autoRescanTimer = setTimeout(runRescan, 1200);
        return;
      }
      autoRescanRuns += 1;
      void autoHideAds();
    };
    observer = new MutationObserver(() => {
      if (!active) return;
      if (autoRescanRuns >= 3) {
        stop();
        return;
      }
      clearTimeout(autoRescanTimer);
      autoRescanTimer = setTimeout(runRescan, 1200);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    // Stop watching new mutations after 20 s, but let an already scheduled
    // rescan wait for a slow initial Snap round instead of dropping it.
    setTimeout(() => {
      try { observer.disconnect(); } catch (_) { /* noop */ }
    }, 20000);
  }

  async function autoDetectLegalese() {
    try {
      if (open || !document.body) return;
      const sample = pageDigest(7000);
      if (sample.length < 600) return;
      const response = await snapViaWorker({
        state: 'PAGE TITLE: ' + (document.title || '') + '\nURL: ' + location.href + '\n\n' + sample,
        questions: {
          legalese: {
            type: 'noul',
            instructions: 'Is this page a legal document such as terms of service, a privacy policy, a license, a contract, or a regulatory disclosure?',
            criteria: {
              true: 'Terms, policy, license, contract, legal notice, or regulatory text',
              false: 'An article, product page, documentation, blog post, or other ordinary page',
            },
          },
        },
        timeoutMs: 30000,
      });
      const raw = response && response.answers && response.answers.legalese && response.answers.legalese.noul;
      const score = typeof raw === 'boolean' ? (raw ? 1 : 0) : raw;
      if (typeof score !== 'number' || score < 0.6) return;
      if (open) return;
      show();
      queuePrompt({
        text: 'This page reads like a legal document. Summarize it in plain English: what it actually says, the obligations it creates, and anything unusual or one-sided I should pay attention to. Keep it tight and point to sections.',
        display: 'Summarize this legal document',
      });
    } catch (_) {
      /* silent */
    }
  }

  // After a navigation that an agent caused, the panel is gone. Re-open it so
  // the task can continue. Only auto-open when there is a pending action or we
  // were explicitly navigating; a paused task waits for a manual open.
  async function maybeResumeTask() {
    if (open) return;
    const resume = async () => {
      const info = await whoami();
      if (!info || info.tabId == null) return;
      const key = 'sidesavant:task:' + info.tabId;
      let task = null;
      // The tab that handed this task off may still be writing the record.
      for (let attempt = 0; attempt < 3 && !task; attempt += 1) {
        if (attempt) await sleep(400);
        const got = await localGet(key);
        task = got[key];
      }
      if (!task || typeof task !== 'object') return;
      if (task.status !== 'running' && task.status !== 'navigating') return;
      if (Date.now() - (Number(task.updatedAt) || 0) > SideSavantActions.TASK_TTL_MS) {
        try { chrome.storage.local.remove(key); } catch (_) { /* noop */ }
        return;
      }
      // Same window the panel uses to decide a pending action is resumable.
      const resumeRecentMs = Number(SideSavantActions.RESUME_RECENT_MS) || 120000;
      const recent = task.pending && Date.now() - (Number(task.pending.dispatchedAt) || 0) < resumeRecentMs;
      if (!recent) return;
      show();
    };
    if (document.visibilityState === 'visible') {
      void resume();
    } else {
      document.addEventListener('visibilitychange', function onVisible() {
        if (document.visibilityState !== 'visible') return;
        document.removeEventListener('visibilitychange', onVisible);
        void resume();
      });
    }
  }

  function runAutomation() {
    if (automationStarted || automationRunning) return Promise.resolve();
    automationRunning = true;
    return runAutomationNow().finally(() => { automationRunning = false; });
  }

  async function runAutomationNow() {
    if (automationStarted) return;
    if (document.visibilityState === 'hidden') {
      if (automationWaiting) return;
      automationWaiting = true;
      document.addEventListener('visibilitychange', function onVisible() {
        if (document.visibilityState !== 'visible') return;
        document.removeEventListener('visibilitychange', onVisible);
        automationWaiting = false;
        void runAutomation();
      });
      return;
    }

    // A harvest tab is a tool tab: page-load automation there would mount a
    // second panel and spend the key on pages the harvest already owns. The
    // record is keyed by this tab id, so a running one identifies the tab.
    try {
      const run = await readCatalogRun();
      if (run && run.status === 'running') return;
    } catch (_) {
      /* no run record */
    }

    let prefs;
    try {
      prefs = await SideSavantPrefs.read();
    } catch (_) {
      return;
    }
    if (!prefs.autoHideAds && !prefs.autoLegalSummary) return;
    const got = await localGet('sidesavant:apiKey');
    if (!got['sidesavant:apiKey']) return;
    if (SideSavantPrefs.isExcluded(location.hostname, prefs.excludedDomains)) return;
    automationStarted = true;

    if (prefs.autoHideAds) {
      // Watch first so ads injected during the initial Snap round are caught,
      // and let legal detection run alongside instead of behind a long scan.
      watchForLateAds();
      void autoHideAds();
    }
    if (prefs.autoLegalSummary) await autoDetectLegalese();
  }

  // ── Stack and catalog ────────────────────────────────────────────────────
  // The panel asks for this page's text (a cheap probe first, then a budgeted
  // read), and can hand this tab a catalog run. A run walks one origin page by
  // page; navigation destroys this script, so the run record lives in
  // chrome.storage.local and the next page load picks it up again.

  const CATALOG_KEY = 'sidesavant:catalog:';
  const CATALOG_STOP_KEY = 'sidesavant:catalog-stop:';
  const CATALOG_PAUSE_KEY = 'sidesavant:catalog-pause:';
  const CATALOG_MAX_QUEUE = 200;
  const CATALOG_MAX_LINKS = 400;
  // A run record is keyed by tab id and lives in storage.local across browser
  // restarts, so only a recently touched one is safe to resume.
  const CATALOG_RESUME_MAX_MS = 5 * 60 * 1000;
  const LOGIN_PATH = /(^|\/)(log[-_]?in|log[-_]?on|sign[-_]?in|sign[-_]?on|authenticate|auth)(\/|$)/i;

  let catalogBusy = false;
  let catalogPending = null;
  // The browser session stamp (owned by the background in storage.session).
  // A run record survives a restart in storage.local, so a record stamped by
  // another session must never be resumed here, even if its tab id was reused.
  let sessionId = null;
  let sessionChecked = false;

  function localSet(values) {
    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.set(values, () => {
          const error = chrome.runtime.lastError;
          if (error) reject(new Error(error.message || 'storage write failed'));
          else resolve();
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  function localRemove(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.remove(keys, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch (_) {
        resolve();
      }
    });
  }

  function crawlLib() {
    return window.SideSavantCrawl || null;
  }

  function contextLib() {
    return window.SideSavantContext || null;
  }

  function canonicalUrl(url, base) {
    const lib = crawlLib();
    if (lib) return lib.canonicalize(url, base);
    try {
      const parsed = new URL(String(url), base || location.href);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      parsed.hash = '';
      return parsed.href;
    } catch (_) {
      return '';
    }
  }

  function originOfUrl(url) {
    try {
      return new URL(url).origin;
    } catch (_) {
      return '';
    }
  }

  function uniqueUrls(list) {
    const out = [];
    const seen = new Set();
    for (const value of Array.isArray(list) ? list : []) {
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out;
  }

  function byteLength(text) {
    const source = String(text || '');
    try {
      return new TextEncoder().encode(source).length;
    } catch (_) {
      return source.length;
    }
  }

  function loginUrl(url) {
    try {
      return LOGIN_PATH.test(new URL(url || location.href).pathname);
    } catch (_) {
      return false;
    }
  }

  function passwordVisible() {
    try {
      const field = document.querySelector('input[type="password"]');
      return Boolean(field && isVisible(field));
    } catch (_) {
      return false;
    }
  }

  // ── Stack page text ──────────────────────────────────────────────────────

  function stackMaxChars(value) {
    const shared = contextLib();
    const ceiling = shared && shared.PER_SOURCE_MAX_CHARS ? shared.PER_SOURCE_MAX_CHARS : MAX_CONTEXT_CHARS;
    const asked = Math.floor(Number(value));
    if (!Number.isFinite(asked) || asked <= 0) return ceiling;
    return Math.min(ceiling, asked);
  }

  function estimatePageChars() {
    try {
      const body = document.body;
      if (!body) return 0;
      const text = typeof body.innerText === 'string' ? body.innerText : body.textContent || '';
      const shared = contextLib();
      const ceiling = shared && shared.PER_SOURCE_MAX_CHARS ? shared.PER_SOURCE_MAX_CHARS : MAX_CONTEXT_CHARS;
      return Math.min(ceiling, String(text).length);
    } catch (_) {
      return 0;
    }
  }

  function stackProbe() {
    return {
      url: location.href,
      title: (document.title || location.hostname || '').trim(),
      estChars: estimatePageChars(),
    };
  }

  function stackText(maxChars) {
    const result = readableText(stackMaxChars(maxChars));
    return {
      url: location.href,
      title: (document.title || location.hostname || '').trim(),
      text: result.text,
      chars: result.stats.chars,
      words: result.stats.words,
      truncated: result.stats.truncated,
      reason: result.stats.reason,
    };
  }

  // ── Catalog run ──────────────────────────────────────────────────────────

  // Resolve this page's tab id and browser session stamp together. The
  // background answers both from the sender, and content scripts cannot read
  // storage.session themselves. A failed lookup is retried by the next call.
  async function ensureSessionId() {
    if (sessionId) return sessionId;
    if (sessionChecked) return null;
    const info = await whoami();
    if (!info) return null;
    sessionChecked = true;
    if (tabId == null && info.tabId != null) tabId = info.tabId;
    if (info.sessionId) sessionId = String(info.sessionId);
    return sessionId;
  }

  async function readCatalogRun() {
    if (tabId == null) await ensureSessionId();
    if (tabId == null) return null;
    const got = await localGet(CATALOG_KEY + tabId);
    const run = got && got[CATALOG_KEY + tabId];
    return run && typeof run === 'object' ? run : null;
  }

  async function writeCatalogRun(run) {
    if (tabId == null || !run) return;
    run.updatedAt = Date.now();
    await localSet({ [CATALOG_KEY + tabId]: run });
  }

  function catalogProgress(run) {
    const pages = Array.isArray(run.pages) ? run.pages : [];
    const last = pages.length ? pages[pages.length - 1] : null;
    return {
      runId: run.runId,
      status: run.status,
      mode: run.mode || 'pages',
      pagesDone: run.pagesDone || 0,
      queue: Array.isArray(run.queue) ? run.queue.length : 0,
      currentUrl: run.currentUrl || '',
      chars: last ? last.chars : 0,
      bytes: run.bytes || 0,
      reason: run.reason || '',
    };
  }

  async function finishCatalog(run, reason) {
    if (!run) return;
    run.status = reason === 'stopped' ? 'stopped' : reason === 'error' || reason === 'storage' ? 'error' : 'done';
    run.reason = reason || '';
    run.nextUrl = '';
    try {
      await writeCatalogRun(run);
    } catch (_) {
      // The run is over even when its last checkpoint cannot be saved.
    }
    if (tabId != null) await localRemove(CATALOG_PAUSE_KEY + tabId);
    // Leave the stop flag for the next start (or maybeResumeCatalog) to clear.
    // An in-flight harvest may still be between its last status check and a
    // write; the flag is what keeps it from navigating again.
    post('catalog:done', { runId: run.runId, reason: run.reason });
  }

  // A harvest runs in its own inactive tab (the background creates it), so
  // page visibility is not a gate: the tab is hidden by design. The panel's
  // pause flag is the only voluntary wait; a stop or a replaced run ends the
  // wait too, so a paused harvest can always be stopped.
  function whenNotPaused(runId) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { chrome.storage.onChanged.removeListener(onChange); } catch (_) { /* noop */ }
        resolve();
      };
      const schedule = () => {
        if (!settled) timer = setTimeout(check, 600);
      };
      const check = async () => {
        if (settled) return;
        if (tabId == null) {
          finish();
          return;
        }
        try {
          const got = await localGet([CATALOG_PAUSE_KEY + tabId, CATALOG_STOP_KEY + tabId]);
          const paused = Boolean(got[CATALOG_PAUSE_KEY + tabId]);
          const stopped = Boolean(got[CATALOG_STOP_KEY + tabId]);
          if (!paused || stopped) {
            finish();
            return;
          }
          const run = await readCatalogRun();
          if (!run || run.runId !== runId || run.status !== 'running') {
            finish();
            return;
          }
        } catch (_) {
          finish();
          return;
        }
        schedule();
      };
      const onChange = (changes, area) => {
        if (area !== 'local' || tabId == null) return;
        if (!changes[CATALOG_PAUSE_KEY + tabId] && !changes[CATALOG_STOP_KEY + tabId]) return;
        clearTimeout(timer);
        void check();
      };
      try {
        chrome.storage.onChanged.addListener(onChange);
      } catch (_) {
        resolve();
        return;
      }
      void check();
    });
  }

  async function catalogStart(payload) {
    const request = payload && typeof payload === 'object' ? payload : {};
    // Resolves the tab id: the run record is keyed by the tab that harvests,
    // which the background created for this run (or the panel's own tab for
    // the legacy postMessage path).
    await readCatalogRun();
    if (tabId == null) return { ok: false, reason: 'no-tab' };
    const lib = crawlLib();
    const current = canonicalUrl(location.href);
    if (!current) return { ok: false, reason: 'bad-url' };
    const requested = Math.floor(Number(request.maxPages));
    const ceiling = lib ? lib.CATALOG_MAX_PAGES : 100;
    const fallback = lib ? lib.CATALOG_DEFAULT_PAGES : 25;
    const maxPages = Math.max(1, Math.min(ceiling, Number.isFinite(requested) && requested > 0 ? requested : fallback));
    // The tab that asked for the harvest, kept in the record so a later page
    // load (or the panel) can still tell which tab owns it.
    const requestedOwner = request.ownerTab == null || request.ownerTab === '' ? NaN : Number(request.ownerTab);
    const ownerTab = Number.isInteger(requestedOwner) && requestedOwner >= 0 ? requestedOwner : null;
    // The background stamps the run with the session it started in. The legacy
    // panel path has no stamp in its message, so ask for this page's instead.
    const stamp = String(request.sessionId || (await ensureSessionId()) || '');
    if (stamp && !sessionId) {
      sessionId = stamp;
      sessionChecked = true;
    }
    const run = {
      runId: String(request.runId || ('r' + Date.now().toString(36))),
      mode: request.mode === 'items' ? 'items' : 'pages',
      ownerTab,
      sessionId: stamp,
      status: 'running',
      origin: originOfUrl(current),
      startUrl: current,
      currentUrl: current,
      nextUrl: current,
      queue: [],
      seen: [current],
      pages: [],
      pagesDone: 0,
      bytes: 0,
      maxPages,
      maxBytes: lib ? lib.CATALOG_MAX_BYTES : 4000000,
      delayMs: lib ? lib.CATALOG_DELAY_MS : 1200,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      reason: '',
    };
    await localRemove([CATALOG_STOP_KEY + tabId, CATALOG_PAUSE_KEY + tabId]);
    try {
      await writeCatalogRun(run);
    } catch (_) {
      post('catalog:done', { runId: run.runId, reason: 'storage' });
      return { ok: false, reason: 'storage' };
    }
    post('catalog:progress', catalogProgress(run));
    void catalogHarvest(run);
    return { ok: true, runId: run.runId, tabId };
  }

  async function catalogStop(payload) {
    const run = await readCatalogRun();
    const runId = String((payload && payload.runId) || '');
    if (run && runId && run.runId !== runId) return;
    if (tabId == null) return;
    try {
      await localSet({ [CATALOG_STOP_KEY + tabId]: { runId: run ? run.runId : runId, at: Date.now() } });
    } catch (_) {
      // The flag could not be written; finishing the run below still stops it.
    }
    await localRemove(CATALOG_PAUSE_KEY + tabId);
    if (run && run.status === 'running') await finishCatalog(run, 'stopped');
  }

  async function catalogStatus() {
    const run = await readCatalogRun();
    post('catalog:status', { run: run || null });
  }

  // Once a harvested page is safely in the Stack (IndexedDB), the run record
  // keeps only its metadata. The text must not linger in storage.local, where
  // it would survive a restart; the record itself still has to continue.
  async function catalogTrim(payload) {
    const run = await readCatalogRun();
    const runId = String((payload && payload.runId) || '');
    if (!run || !runId || run.runId !== runId) return;
    const count = Math.floor(Number(payload && payload.count));
    if (!Number.isFinite(count) || count <= 0) return;
    const pages = Array.isArray(run.pages) ? run.pages : [];
    let changed = false;
    for (let index = 0; index < pages.length && index < count; index += 1) {
      const page = pages[index];
      if (page && Object.prototype.hasOwnProperty.call(page, 'text')) {
        delete page.text;
        changed = true;
      }
    }
    if (!changed) return;
    try {
      await localSet({ [CATALOG_KEY + tabId]: run });
    } catch (error) {
      // The harvest must keep going even when the trim cannot be saved, so
      // report it instead of turning it into a run failure.
      console.warn('[SideSavant] harvested page text could not be trimmed', error);
    }
  }

  // One page per content-script life: read this page, queue its links, then
  // navigate to the next one. The record is written before every navigation so
  // the next load can resume exactly where this one stopped.
  const NEXT_LABEL = /^(next|next page|older|more|continue|→|›|»)$/i;

  // What the harvest may follow from this page. In pages mode only pagination
  // links count, so a catalog run cannot wander into the site's navigation. In
  // items mode the main content links are collected from the starting page
  // only: later pages are the items themselves and their links are not
  // followed.
  function collectCatalogLinks(mode, first) {
    const links = [];
    try {
      if (mode === 'items') {
        if (!first) return links;
        const root = document.querySelector('main, [role="main"], article') || document.body;
        for (const anchor of root.querySelectorAll('a[href]')) {
          if (links.length >= CATALOG_MAX_LINKS) break;
          // Ignore page chrome inside the chosen root, but keep links in the
          // header/footer of an article card (common on listing pages).
          const chrome = anchor.closest(BOILERPLATE_SELECTOR);
          if (chrome && chrome !== root && root.contains(chrome)
            && !(chrome.matches('header, footer') && chrome.closest('article'))) continue;
          if (anchor.matches && anchor.matches('a[rel~="next"]')) continue;
          const label = (anchor.textContent || '').replace(/\s+/g, ' ').trim();
          const aria = (anchor.getAttribute('aria-label') || '').trim();
          if (NEXT_LABEL.test(label) || NEXT_LABEL.test(aria)) continue;
          links.push(anchor.getAttribute('href'));
        }
        return links;
      }
      const next = document.querySelector('link[rel~="next"], a[rel~="next"]');
      if (next) links.push(next.getAttribute('href'));
      for (const anchor of document.querySelectorAll('a[href]')) {
        if (links.length >= 3) break;
        const label = (anchor.textContent || '').replace(/\s+/g, ' ').trim();
        const aria = (anchor.getAttribute('aria-label') || '').trim();
        if (NEXT_LABEL.test(label) || NEXT_LABEL.test(aria)) links.push(anchor.getAttribute('href'));
      }
    } catch (_) {
      /* no links */
    }
    return links;
  }

  async function stopRequested() {
    if (tabId == null) return false;
    const got = await localGet(CATALOG_STOP_KEY + tabId);
    return Boolean(got && got[CATALOG_STOP_KEY + tabId]);
  }

  async function catalogHarvest(run) {
    if (!run) return;
    if (catalogBusy) {
      // A second request for the same run is the resume path racing the start:
      // the busy loop already re-reads the record, so only a different run is
      // worth queueing.
      if (!catalogPending || catalogPending.runId !== run.runId) catalogPending = run;
      return;
    }
    catalogBusy = true;
    try {
      const latest = await readCatalogRun();
      if (!latest || latest.runId !== run.runId || latest.status !== 'running') return;
      const stop = await localGet(CATALOG_STOP_KEY + tabId);
      if (stop && stop[CATALOG_STOP_KEY + tabId]) {
        await finishCatalog(latest, 'stopped');
        return;
      }

      await whenNotPaused(latest.runId);
      // The panel may have stopped or replaced the run while the tab waited.
      const currentRun = await readCatalogRun();
      if (!currentRun || currentRun.runId !== latest.runId || currentRun.status !== 'running') return;
      Object.assign(latest, currentRun);
      if (await stopRequested()) {
        await finishCatalog(latest, 'stopped');
        return;
      }

      const lib = crawlLib();
      const maxMs = lib ? lib.CATALOG_MAX_MS : 600000;
      const current = canonicalUrl(location.href) || location.href;
      if (loginUrl(current)) {
        await finishCatalog(latest, 'login');
        return;
      }
      if (latest.pagesDone > 0 && passwordVisible()) {
        await finishCatalog(latest, 'login');
        return;
      }
      const elapsed = Date.now() - (Number(latest.startedAt) || Date.now());
      if (elapsed > maxMs) {
        await finishCatalog(latest, 'time');
        return;
      }
      if (latest.pagesDone >= latest.maxPages) {
        await finishCatalog(latest, 'pages');
        return;
      }
      if (latest.bytes >= latest.maxBytes) {
        await finishCatalog(latest, 'bytes');
        return;
      }

      const expected = latest.nextUrl ? (canonicalUrl(latest.nextUrl) || latest.nextUrl) : '';
      if (expected && current !== expected) {
        const origin = originOfUrl(current);
        if (origin && latest.origin && origin !== latest.origin) {
          await finishCatalog(latest, 'origin');
          return;
        }
        // A same-origin redirect is accepted, but both URLs are remembered so
        // a redirect loop cannot revisit them.
        latest.seen = uniqueUrls([...(latest.seen || []), expected, current]);
      }

      const shared = contextLib();
      const perSource = shared ? shared.PER_SOURCE_MAX_CHARS : 1000000;
      const remaining = Math.max(1, (latest.maxBytes || 4000000) - (latest.bytes || 0));
      const extracted = readableText(Math.min(perSource, remaining));
      // Stop may arrive while the synchronous page walk was running; check it
      // before appending a page or writing a running-status checkpoint.
      if (await stopRequested()) {
        await finishCatalog(latest, 'stopped');
        return;
      }
      const url = current;
      const title = (document.title || location.hostname || '').trim();
      const hash = shared ? shared.textHash(extracted.text) : '';
      const firstPage = (latest.pagesDone || 0) === 0;

      latest.pagesDone = (latest.pagesDone || 0) + 1;
      latest.currentUrl = url;
      latest.seen = uniqueUrls([...(latest.seen || []), url]);

      const knownHash = (Array.isArray(latest.pages) ? latest.pages : []).some((page) => page && page.hash === hash);
      if (extracted.text && !knownHash) {
        const page = { url, title, text: extracted.text, chars: extracted.text.length, hash };
        latest.pages = Array.isArray(latest.pages) ? latest.pages : [];
        latest.pages.push(page);
        latest.bytes = (latest.bytes || 0) + byteLength(extracted.text);
        post('catalog:page', { runId: latest.runId, page });
      }

      const links = collectCatalogLinks(latest.mode, firstPage);
      const options = { origin: latest.origin, base: current, max: CATALOG_MAX_QUEUE };
      latest.queue = lib
        ? lib.mergeQueue(latest.queue, links, latest.seen, options)
        : (Array.isArray(latest.queue) ? latest.queue : []);
      const next = lib
        ? lib.pickNextUrl(latest.queue, latest.seen, options)
        : (latest.queue[0] || null);
      if (next) latest.queue = latest.queue.filter((entry) => entry !== next);

      let reason = '';
      if (!next) reason = 'complete';
      else if (latest.pagesDone >= latest.maxPages) reason = 'pages';
      else if ((latest.bytes || 0) >= (latest.maxBytes || 4000000)) reason = 'bytes';
      else if (Date.now() - (Number(latest.startedAt) || Date.now()) > maxMs) reason = 'time';

      if (reason) {
        await finishCatalog(latest, reason);
        return;
      }

      latest.nextUrl = next;
      try {
        await writeCatalogRun(latest);
      } catch (_) {
        // The checkpoint is what the next page load resumes from; without it
        // a navigation would replay or skip pages, so stop the run here.
        await finishCatalog(latest, 'storage');
        return;
      }
      post('catalog:progress', catalogProgress(latest));

      // Honor a pause or a stop before the politeness delay too: Stop should
      // not have to wait it out, and the page just harvested is already in the
      // record, so finishing now keeps it.
      await whenNotPaused(latest.runId);
      const early = await readCatalogRun();
      if (!early || early.runId !== latest.runId || early.status !== 'running') return;
      const earlyStop = await localGet(CATALOG_STOP_KEY + tabId);
      if (earlyStop && earlyStop[CATALOG_STOP_KEY + tabId]) {
        await finishCatalog(early, 'stopped');
        return;
      }

      // One breath between requests, then check the run again before leaving.
      await sleep(Math.max(0, Number(latest.delayMs) || 1200));
      const after = await readCatalogRun();
      if (!after || after.runId !== latest.runId || after.status !== 'running') return;
      const stopped = await localGet(CATALOG_STOP_KEY + tabId);
      if (stopped && stopped[CATALOG_STOP_KEY + tabId]) {
        await finishCatalog(after, 'stopped');
        return;
      }
      await whenNotPaused(latest.runId);
      // The tab may have waited a long time: re-check the run before leaving.
      const finalRun = await readCatalogRun();
      if (!finalRun || finalRun.runId !== latest.runId || finalRun.status !== 'running') return;
      const finalStop = await localGet(CATALOG_STOP_KEY + tabId);
      if (finalStop && finalStop[CATALOG_STOP_KEY + tabId]) {
        await finishCatalog(finalRun, 'stopped');
        return;
      }
      // A pause can last longer than CATALOG_RESUME_MAX_MS. Refresh the
      // checkpoint timestamp right before leaving so the next page load does
      // not mistake an explicit resume for a stale run.
      try {
        await writeCatalogRun(finalRun);
      } catch (_) {
        await finishCatalog(finalRun, 'storage');
        return;
      }
      location.href = finalRun.nextUrl || next;
    } catch (_) {
      const latest = await readCatalogRun();
      if (latest && latest.runId === run.runId) await finishCatalog(latest, 'error');
    } finally {
      catalogBusy = false;
      const pending = catalogPending;
      catalogPending = null;
      if (pending) void catalogHarvest(pending);
    }
  }

  // A run survives navigation, so every page load checks for one and picks it
  // up. The harvest runs in its own tab; the panel that shows progress lives
  // in another tab and reads the run record from storage, so nothing is opened
  // here (unlike maybeResumeTask, which reopens the agent's panel).
  async function maybeResumeCatalog() {
    try {
      const run = await readCatalogRun();
      if (!run) return;
      if (run.status !== 'running') {
        if (tabId != null) await localRemove(CATALOG_STOP_KEY + tabId);
        return;
      }
      // A record from an earlier browser session can still say 'running', and
      // its tab id may now belong to a different page. A stamp that is not this
      // session's is decisive; without one, only a recently touched run is
      // trusted to continue. Either way it is marked stale, never used to
      // navigate.
      const stamp = await ensureSessionId();
      const foreign = Boolean(run.sessionId && stamp && run.sessionId !== stamp);
      const updatedAt = Number(run.updatedAt) || Number(run.startedAt) || 0;
      const pauseRecord = tabId != null ? await localGet(CATALOG_PAUSE_KEY + tabId) : null;
      const paused = Boolean(pauseRecord && (!pauseRecord.runId || pauseRecord.runId === run.runId));
      const stale = !updatedAt || Date.now() - updatedAt > CATALOG_RESUME_MAX_MS;
      if (foreign || (stale && !paused)) {
        // A new harvest can start in this reused tab while the page loads:
        // only close out the record that was actually judged.
        const latest = await readCatalogRun();
        if (!latest || latest.runId !== run.runId) return;
        latest.status = 'error';
        latest.reason = 'stale';
        latest.nextUrl = '';
        try {
          await writeCatalogRun(latest);
        } catch (_) {
          const still = await readCatalogRun();
          if (still && still.runId === run.runId && tabId != null) await localRemove(CATALOG_KEY + tabId);
        }
        if (tabId != null) await localRemove(CATALOG_STOP_KEY + tabId);
        return;
      }
      // A deliberately paused run can outlive the resume window, and its tab
      // may reload while paused. Refresh its timestamp and let catalogHarvest
      // wait for the user's resume instead of marking it stale.
      if (stale && paused) {
        const latest = await readCatalogRun();
        if (!latest || latest.runId !== run.runId) return;
        try {
          await writeCatalogRun(latest);
        } catch (_) {
          /* catalogHarvest will re-check the record */
        }
      }
      // The harvest runs in its own tab and the panel showing progress lives in
      // another one: do not open a panel here, just continue across navigation.
      void catalogHarvest(run);
    } catch (_) {
      /* silent */
    }
  }

  // ── Panel host ────────────────────────────────────────────────────────────

  function whoami() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'sidesavant:whoami' }, (response) => {
          void chrome.runtime.lastError;
          resolve(response && (response.tabId != null || response.sessionId) ? response : null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function buildPanel() {
    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('data-sidesavant', 'host');
    host.style.cssText = [
      'all: initial',
      'position: fixed',
      'top: 0',
      'right: 0',
      'bottom: 0',
      `width: ${width}px`,
      'z-index: 2147483647',
      'pointer-events: none',
      'display: block',
    ].join(';');

    shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      @font-face {
        font-family: 'Timeless Sans';
        src: url('${chrome.runtime.getURL('fonts/TimelessSansVF.woff2')}') format('woff2');
        font-weight: 100 900;
        font-display: swap;
      }
      @font-face {
        font-family: 'Timeless Serif';
        src: url('${chrome.runtime.getURL('fonts/TimelessSerifVF.woff2')}') format('woff2');
        font-weight: 200 900;
        font-display: swap;
      }
      .wrap {
        position: absolute; inset: 0;
        pointer-events: auto;
        transform: translateX(calc(100% + 24px));
        transition: transform 260ms cubic-bezier(.2,.7,.2,1);
        will-change: transform;
        filter: drop-shadow(-18px 0 36px rgba(20,19,17,.16));
      }
      .wrap.open { transform: translateX(0); }
      iframe { width: 100%; height: 100%; border: 0; display: block; background: #FAFAFA; }
      .edge {
        position: absolute; left: -4px; top: 0; bottom: 0; width: 9px;
        cursor: col-resize; pointer-events: auto; z-index: 2;
        background: transparent;
      }
      .edge::after {
        content: ""; position: absolute; left: 4px; top: 0; bottom: 0; width: 1px;
        background: rgba(20,19,17,.14); transition: background 140ms ease;
      }
      .edge:hover::after, .edge.dragging::after { background: rgba(8,52,188,.55); width: 2px; }
      @media print { .wrap { display: none !important; } }
      @media (prefers-reduced-motion: reduce) { .wrap { transition: none; } }
    `;
    shadow.appendChild(style);

    wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.inert = true;
    shadow.appendChild(wrap);

    frame = document.createElement('iframe');
    frame.title = 'SideSavant';
    frame.setAttribute('allow', 'clipboard-write');
    wrap.appendChild(frame);

    const edge = document.createElement('div');
    edge.className = 'edge';
    edge.title = 'Drag to resize';
    edge.tabIndex = 0;
    edge.setAttribute('role', 'separator');
    edge.setAttribute('aria-orientation', 'vertical');
    edge.setAttribute('aria-label', 'Resize the SideSavant panel');
    wrap.appendChild(edge);
    makeResizable(edge);

    (document.documentElement || document.body).appendChild(host);

    const start = () => {
      const base = chrome.runtime.getURL('panel/panel.html');
      // A per-mount fallback keeps tabs isolated even when the background is
      // unreachable and the real tab id never arrives.
      const mountId = tabId == null ? 'm' + token.slice(0, 8) : String(tabId);
      const query = new URLSearchParams({ token, tabId: mountId });
      const url = base + '?' + query.toString();
      // panel.html is web-accessible, so the token in its URL alone proves
      // nothing: a page can frame it with a token of its own. The panel boots
      // only when the URL token matches this record, which lives in extension
      // storage the page cannot read. Write it before the iframe loads; if it
      // cannot be written the panel could not authorize itself, so do not load
      // it at all rather than open a blank, unauthorized frame.
      localSet({ ['sidesavant:mount:' + mountId]: { token, at: Date.now() } })
        .then(() => { frame.src = url; })
        .catch(() => {
          console.warn('[SideSavant] mount record could not be written; panel not loaded');
        });
    };

    if (tabId != null) start();
    else {
      void whoami().then((info) => {
        tabId = info && info.tabId != null ? info.tabId : null;
        start();
      });
    }
  }

  function makeResizable(edge) {
    let dragging = false;
    let startX = 0;
    let startWidth = 0;
    edge.addEventListener('pointerdown', (event) => {
      dragging = true;
      startX = event.clientX;
      startWidth = host.getBoundingClientRect().width;
      edge.classList.add('dragging');
      edge.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    edge.addEventListener('pointermove', (event) => {
      if (!dragging) return;
      width = clampWidth(startWidth + (startX - event.clientX));
      host.style.width = width + 'px';
    });
    const stop = () => {
      if (!dragging) return;
      dragging = false;
      edge.classList.remove('dragging');
      try {
        chrome.storage.local.set({ [WIDTH_KEY]: width });
      } catch (_) {
        /* storage is optional */
      }
    };
    edge.addEventListener('pointerup', stop);
    edge.addEventListener('pointercancel', stop);
    edge.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const step = event.shiftKey ? 48 : 12;
      width = clampWidth(width + (event.key === 'ArrowLeft' ? step : -step));
      host.style.width = width + 'px';
      try {
        chrome.storage.local.set({ [WIDTH_KEY]: width });
      } catch (_) {
        /* storage is optional */
      }
    });
  }

  function show() {
    // A host that exists but is no longer in the document was removed either by
    // the page or by a newer extension context. Only rebuild it when this
    // context still owns the page.
    if (host && !host.isConnected) {
      const newerContext = window.__sideSavant
        && window.__sideSavant.toggle
        && window.__sideSavant.toggle !== toggle;
      if (!alive() || newerContext) return;
      host = null;
      shadow = null;
      frame = null;
      wrap = null;
      open = false;
      panelReady = false;
      pendingPrompts.length = 0;
    }
    hidePicker();
    if (!host) buildPanel();
    open = true;
    if (wrap) wrap.inert = false;
    void host.offsetWidth;
    wrap.classList.add('open');
    post('host:shown', {});
  }

  function hide() {
    open = false;
    pendingPrompts.length = 0;
    if (wrap) {
      wrap.classList.remove('open');
      wrap.inert = true;
    }
    try { if (frame) frame.blur(); } catch (_) { /* noop */ }
    post('host:hidden', {});
  }

  function toggle() {
    const now = Date.now();
    if (now - lastToggleAt < 400) return;
    lastToggleAt = now;
    if (open && host && !host.isConnected) open = false;
    if (open) hide();
    else show();
  }

  function alive() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  // ── Prompt handoff ────────────────────────────────────────────────────────
  // The picker and the legal-page automation can both want to say something
  // in the panel. If the iframe is not ready yet, hold the prompt until it is.

  function queuePrompt(prompt) {
    if (!prompt || !prompt.text) return;
    pendingPrompts.push(prompt);
    if (pendingPrompts.length > 3) pendingPrompts.shift();
    if (panelReady) flushPrompts();
  }

  function flushPrompts() {
    while (pendingPrompts.length && frame) {
      post('host:auto-prompt', pendingPrompts.shift());
    }
  }

  // ── Selection picker ──────────────────────────────────────────────────────
  // Select text, then hover the small S at the end of the selection. It opens
  // into one action: Explain this. The picker is its own closed shadow root so
  // page CSS cannot touch it, and it uses the bundled Timeless faces.

  let pickerHost = null;
  let pickerButton = null;
  let pickerText = '';
  let pickerTimer = null;

  function editableNode(node) {
    const el = node && node.nodeType === Node.ELEMENT_NODE ? node : node && node.parentElement;
    if (!el) return false;
    if (el.isContentEditable) return true;
    return Boolean(el.closest && el.closest('input, textarea, select, [contenteditable="true"]'));
  }

  function ensurePicker() {
    // A page cleanup script can remove the host; recreate it instead of
    // keeping a detached node that can never show the selection chip again.
    if (pickerHost && pickerHost.isConnected) return;
    pickerHost = document.createElement('div');
    pickerHost.id = PICKER_ID;
    pickerHost.style.cssText = 'all:initial;position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;display:none;';

    const shadow = pickerHost.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      @font-face {
        font-family: 'Timeless Sans';
        src: url('${chrome.runtime.getURL('fonts/TimelessSansVF.woff2')}') format('woff2');
        font-weight: 100 900;
        font-display: swap;
      }
      @font-face {
        font-family: 'Timeless Serif';
        src: url('${chrome.runtime.getURL('fonts/TimelessSerifVF.woff2')}') format('woff2');
        font-weight: 200 900;
        font-display: swap;
      }
      .picker {
        box-sizing: border-box;
        pointer-events: auto;
        display: inline-flex; align-items: center;
        height: 27px; padding: 0 5px;
        max-width: 27px; overflow: hidden; white-space: nowrap;
        border: 1px solid #d8d2c9; border-radius: 999px;
        background: #f0ede8; color: #141311;
        font-family: 'Timeless Sans', sans-serif;
        font-size: 11px; line-height: 1;
        box-shadow: 0 2px 10px rgba(20,19,17,.16);
        cursor: pointer;
        transition: max-width 220ms cubic-bezier(.2,.7,.2,1), background 160ms ease, border-color 160ms ease;
      }
      .mark {
        width: 15px; flex: none;
        display: inline-flex; align-items: center; justify-content: center;
        font-family: 'Timeless Serif', serif;
        font-size: 15px; padding-top: 1px;
      }
      .label {
        opacity: 0; width: 0; overflow: hidden; padding-left: 0;
        transition: opacity 150ms ease;
      }
      .picker:hover, .picker:focus-visible {
        max-width: 170px; background: #fff; border-color: #bdb6ab;
      }
      .picker:focus-visible {
        outline: 2px solid #0834bc; outline-offset: 2px;
      }
      .picker:hover .label, .picker:focus-visible .label { opacity: 1; width: auto; padding-left: 6px; }
      .picker.flip { flex-direction: row-reverse; }
      .picker.flip .label { padding-left: 0; }
      .picker.flip:hover .label, .picker.flip:focus-visible .label { padding-left: 0; padding-right: 6px; }
      @media (prefers-reduced-motion: reduce) {
        .picker, .label { transition: none; }
      }
    `;

    pickerButton = document.createElement('button');
    pickerButton.type = 'button';
    pickerButton.className = 'picker';
    pickerButton.setAttribute('aria-label', 'Explain this selection');
    const mark = document.createElement('span');
    mark.className = 'mark';
    mark.setAttribute('aria-hidden', 'true');
    mark.textContent = 'S';
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = 'Explain this';
    pickerButton.append(mark, label);
    pickerButton.addEventListener('click', () => {
      const text = pickerText;
      hidePicker();
      try { window.getSelection().removeAllRanges(); } catch (_) { /* noop */ }
      explainText(text);
    });

    shadow.append(style, pickerButton);
    (document.documentElement || document.body).appendChild(pickerHost);
  }

  function explainText(text) {
    if (!text) return;
    show();
    queuePrompt({
      text: 'explain this:\n\n' + text,
      display: 'Explain this: “' + text.slice(0, 120) + (text.length > 120 ? '…' : '') + '”',
    });
  }

  function hidePicker() {
    if (!pickerHost) return;
    pickerHost.style.display = 'none';
    pickerText = '';
  }

  function positionPicker() {
    try {
      placePicker();
    } catch (_) {
      hidePicker();
    }
  }

  function placePicker() {
    const selection = window.getSelection ? window.getSelection() : null;
    if (!selection || selection.isCollapsed || !selection.rangeCount) {
      hidePicker();
      return;
    }
    const text = String(selection).trim();
    if (!text) {
      hidePicker();
      return;
    }
    const anchor = selection.anchorNode;
    if (!anchor || editableNode(anchor)) {
      hidePicker();
      return;
    }
    if (host && host.contains(anchor)) {
      hidePicker();
      return;
    }
    const range = selection.getRangeAt(0);
    const rects = range.getClientRects();
    const rect = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) {
      hidePicker();
      return;
    }
    ensurePicker();
    pickerText = text.slice(0, 20000);
    const top = rect.bottom + 6 + 29 > window.innerHeight
      ? Math.max(6, rect.top - 35)
      : Math.min(window.innerHeight - 36, Math.max(6, rect.bottom + 6));
    if (rect.right > window.innerWidth - 190) {
      pickerHost.style.left = 'auto';
      pickerHost.style.right = Math.max(6, window.innerWidth - rect.right) + 'px';
      pickerButton.classList.add('flip');
    } else {
      pickerHost.style.right = 'auto';
      pickerHost.style.left = Math.max(6, rect.right - 13) + 'px';
      pickerButton.classList.remove('flip');
    }
    pickerHost.style.top = top + 'px';
    pickerHost.style.display = 'block';
  }

  function schedulePicker() {
    clearTimeout(pickerTimer);
    pickerTimer = setTimeout(positionPicker, 130);
  }

  document.addEventListener('selectionchange', schedulePicker);
  document.addEventListener('mouseup', schedulePicker, true);
  document.addEventListener('mousedown', (event) => {
    if (pickerHost && event.composedPath().includes(pickerHost)) return;
    hidePicker();
  }, true);
  window.addEventListener('scroll', hidePicker, true);
  window.addEventListener('resize', hidePicker);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hidePicker();
  }, true);

  // Keyboard path for the same action: no mouse needed to explain a selection.
  document.addEventListener('keydown', (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    if (event.code !== 'KeyE' && String(event.key).toLowerCase() !== 'e') return;
    if (editableNode(event.target)) return;
    const selection = window.getSelection ? window.getSelection() : null;
    if (!selection || editableNode(selection.anchorNode) || editableNode(selection.focusNode)) return;
    const text = String(selection).trim();
    if (!text) return;
    event.preventDefault();
    explainText(text.slice(0, 20000));
  }, true);

  // ── Panel messages ────────────────────────────────────────────────────────

  // The panel awaits every page:* reply (up to CONTEXT_WAIT_MS), so a handler
  // that trips on a pathological DOM must still answer: log it, then post the
  // empty shape that case promises instead of leaving the request hanging.
  function reply(type, work, fallback) {
    let result;
    try {
      result = work();
    } catch (error) {
      console.warn('[SideSavant] ' + type + ' failed', error);
      try {
        result = typeof fallback === 'function' ? fallback(error) : fallback;
      } catch (_) {
        result = { error: error && error.message ? error.message : 'failed' };
      }
    }
    post(type, result);
  }

  window.addEventListener('message', (event) => {
    if (!frame || event.source !== frame.contentWindow) return;
    if (EXT_ORIGIN && event.origin !== EXT_ORIGIN) return;
    const data = event.data;
    // The token is not required in this direction: only the iframe's own
    // window can produce event.source === frame.contentWindow. The token stays
    // private inside the iframe and authenticates host→panel messages.
    if (!data || data.channel !== CHANNEL) return;
    const { type, payload } = data;
    switch (type) {
      case 'panel:ready':
        panelReady = true;
        flushPrompts();
        break;
      case 'page:context':
        reply('page:context', () => contextPayload(true), { meta: null, text: '', stats: null, hiddenCount: 0 });
        break;
      case 'page:meta':
        reply('page:meta', () => ({ meta: meta() }), { meta: null });
        break;
      case 'page:stack-probe':
        reply('page:stack-probe', stackProbe, { url: location.href, title: '', estChars: 0 });
        break;
      case 'page:stack-text':
        reply('page:stack-text', () => stackText(payload && payload.maxChars), {
          url: location.href, title: '', text: '', chars: 0, words: 0, truncated: false, reason: 'error',
        });
        break;
      case 'catalog:start':
        void catalogStart(payload);
        break;
      case 'catalog:stop':
        void catalogStop(payload);
        break;
      case 'catalog:status':
        void catalogStatus();
        break;
      case 'catalog:trim':
        void catalogTrim(payload);
        break;
      case 'page:ad-candidates':
        reply('page:ad-candidates', () => collectAdCandidates(), { scanId: '', meta: null, candidates: [] });
        break;
      case 'page:hide':
        reply('page:hide-result', () => hideByIds(payload && payload.scanId, payload && payload.ids), { hidden: 0, undoable: 0 });
        break;
      case 'page:agent-snapshot':
        reply('page:agent-snapshot', snapshotInteractive, (error) => ({
          error: error && error.message ? error.message : 'snapshot failed',
        }));
        break;
      case 'page:agent-act':
        void executeAgentAction(payload || {})
          .then((result) => post('page:agent-act-result', result))
          .catch((error) => post('page:agent-act-result', { ok: false, error: error.message || 'action failed' }));
        break;
      case 'page:agent-highlight': {
        const record = agentElements.get(String((payload && payload.elementId) || ''));
        if (record) highlightElement(record.el, (payload && payload.label) || '');
        break;
      }
      case 'page:undo-hide':
        reply('page:undo-result', undoHidden, { restored: 0 });
        break;
      case 'panel:close':
        hide();
        break;
      default:
        break;
    }
  });

  // Alt/Option + S fallback for environments where the browser command is not
  // registered. The command and this listener can both fire; toggle() debounces.
  window.addEventListener('keydown', (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.code !== 'KeyS' && event.key !== 's' && event.key !== 'ß') return;
    const target = event.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName || ''))) return;
    event.preventDefault();
    event.stopPropagation();
    toggle();
  }, true);

  // Escape closes the panel when focus is on the page (the panel handles its
  // own Escape and asks the host to close). Never steal Escape from a field or
  // an overlay the page is using.
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !open || event.defaultPrevented) return;
    const target = event.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName || ''))) return;
    hide();
  }, true);

  window.addEventListener('resize', () => {
    if (!host) return;
    width = clampWidth(width);
    host.style.width = width + 'px';
  });

  try {
    chrome.storage.local.get(WIDTH_KEY, (got) => {
      void chrome.runtime.lastError;
      width = clampWidth(got && got[WIDTH_KEY]);
      if (host) host.style.width = width + 'px';
    });
  } catch (_) {
    /* keep default */
  }

  window.__sideSavant = { toggle, alive, hide, show };

  // The background sends 'toggle' after injecting this script, and the action
  // click path sends it too. Listen before the first panel exists.
  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message !== 'object') return;
      // The background pings a tab before handing it work (a harvest tab may
      // still be loading) and starts catalog runs through this message.
      if (message.type === 'sidesavant:ping') {
        sendResponse({ ok: true, tabId: tabId == null ? null : tabId });
        return;
      }
      if (message.type === 'sidesavant:catalog-run') {
        catalogStart(message.payload)
          .then((result) => sendResponse(result || { ok: false, reason: 'failed' }))
          .catch((error) => sendResponse({ ok: false, reason: error && error.message ? error.message : 'failed' }));
        return true;
      }
      // The background fans out to every tab for the Stack's multi-tab
      // sources. Answer with the same payload page:context uses, budgeted to
      // the per-source ceiling; metaOnly probes skip the page walk entirely.
      if (message.type === 'sidesavant:collect-page') {
        try {
          const request = message.payload || {};
          if (request.metaOnly) {
            sendResponse({ meta: meta(), text: '', stats: null });
          } else {
            const payload = contextPayload(true, stackMaxChars(request.maxChars));
            sendResponse({ meta: payload.meta, text: payload.text, stats: payload.stats });
          }
        } catch (_) {
          sendResponse({ meta: meta(), text: '', stats: null });
        }
        return;
      }
      if (message.type !== 'sidesavant:toggle') return;
      // Resolve through the live global so a listener left behind by an
      // earlier extension context can only drive the current panel.
      try { window.__sideSavant && window.__sideSavant.toggle(); } catch (_) { /* noop */ }
    });
  } catch (_) {
    /* runtime went away (extension reload) */
  }

  // Opt-in page-load automation. It must never block the rest of the page.
  void runAutomation();
  void maybeResumeTask();
  void maybeResumeCatalog();

  // Flipping a switch on while the page is already open should work without a
  // reload, as long as automation has not begun yet.
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || automationStarted) return;
      const keys = SideSavantPrefs.KEYS;
      const turnedOn =
        (changes[keys.autoHideAds] && changes[keys.autoHideAds].newValue) ||
        (changes[keys.autoLegalSummary] && changes[keys.autoLegalSummary].newValue);
      const keySet = changes['sidesavant:apiKey'] && changes['sidesavant:apiKey'].newValue;
      if (turnedOn || keySet) void runAutomation();
    });
  } catch (_) {
    /* runtime went away */
  }
})();
