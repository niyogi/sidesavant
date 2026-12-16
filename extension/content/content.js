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
  const MAX_CONTEXT_CHARS = 120000;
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
  // stop at chrome-like regions, and keep block boundaries as newlines. The
  // result is what Savant reads when the user asks about "this page".

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME',
    'VIDEO', 'AUDIO', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'LINK', 'META',
  ]);
  const BLOCK_TAGS = /^(P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|ASIDE|NAV|UL|OL|LI|BLOCKQUOTE|PRE|H[1-6]|TABLE|TR|TD|TH|FIGURE|FIGCAPTION|FORM|LABEL|DT|DD|HR)$/;

  function readableText() {
    const preferred = document.querySelector('main, article, [role="main"]');
    const root = preferred && preferred.innerText && preferred.innerText.trim().length > 400
      ? preferred
      : document.body;
    if (!root) return '';
    const out = [];
    let visited = 0;
    let chars = 0;
    const LIMIT = 60000;

    const push = (value) => {
      out.push(value);
      chars += value.length;
    };

    const walk = (node) => {
      if (visited > LIMIT || chars > MAX_CONTEXT_CHARS * 1.2) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const text = String(node.nodeValue || '').replace(/\s+/g, ' ').trim();
        if (text) push(text);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      visited += 1;
      const el = node;
      if (SKIP_TAGS.has(el.tagName)) return;
      if (el.getAttribute('aria-hidden') === 'true') return;
      if (el === host) return;
      let cs;
      try {
        cs = getComputedStyle(el);
      } catch (_) {
        cs = null;
      }
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0)) return;
      const block = BLOCK_TAGS.test(el.tagName);
      if (block) push('\n');
      for (const child of el.childNodes) walk(child);
      if (block) push('\n');
    };

    walk(root);
    return out
      .join(' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ ?\n ?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, MAX_CONTEXT_CHARS);
  }

  function contextPayload(withText) {
    const m = meta();
    const payload = { meta: m, text: '', stats: null, hiddenCount: hidden.size };
    if (withText) {
      const text = readableText();
      payload.text = text;
      payload.stats = {
        chars: text.length,
        words: text ? text.split(/\s+/).length : 0,
        truncated: text.length >= MAX_CONTEXT_CHARS,
      };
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
  let highlightHost = null;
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
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode()) && total < cap) {
        const text = String(node.nodeValue || '').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        const parent = node.parentElement;
        if (!parent || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|CANVAS)$/.test(parent.tagName)) continue;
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
    const MAX_COLLECTED = 240;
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

    const elements = collected.slice(0, 120).map((item, index) => {
      const id = 'e' + index;
      const descriptor = agentDescriptor(item.el, id, item.rect, item.inViewport, item.inDialog);
      agentElements.set(id, { el: item.el, fingerprint: descriptor.fingerprint });
      return descriptor;
    });

    const digest = pageDigest(1600);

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
    if (highlightHost) return;
    highlightHost = document.createElement('div');
    highlightHost.id = 'sidesavant-agent-highlight';
    highlightHost.style.cssText = 'all:initial;position:fixed;left:0;top:0;z-index:2147483646;pointer-events:none;display:none;';
    const shadow = highlightHost.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .ring {
        position: fixed; border: 2px solid #0834bc; border-radius: 4px;
        box-shadow: 0 0 0 3px rgba(8,52,188,.14); pointer-events: none;
        transition: opacity 120ms ease;
      }
      .label {
        position: fixed; background: #141311; color: #faf9f6;
        font: 10px/1.2 -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif;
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
    highlightHost.__ring = ring;
    highlightHost.__label = label;
    (document.documentElement || document.body).appendChild(highlightHost);
  }

  function highlightElement(el, label) {
    if (!el || !el.isConnected) return;
    try {
      ensureHighlight();
      const rect = el.getBoundingClientRect();
      const ring = highlightHost.__ring;
      const tag = highlightHost.__label;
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
      let mutations = 0;
      const observer = new MutationObserver((records) => { mutations += records.length; });
      try { observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true }); } catch (_) { /* noop */ }
      try { el.focus(); } catch (_) { /* noop */ }
      el.click();
      await sleep(420);
      try { observer.disconnect(); } catch (_) { /* noop */ }
      if (!mutations && location.href === before) {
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
      return { ok: true, changed: mutations > 0 || location.href !== before, url: location.href };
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
      // Judge each element once. Mark before the await so a rescan while Snap
      // is thinking cannot ask about the same nodes again.
      for (const candidate of collected.candidates) {
        const el = candidates.get(candidate.id);
        if (el) autoSeen.add(el);
      }
      const ids = await SideSavantAds.classify({
        meta: collected.meta,
        candidates: collected.candidates,
        snap: snapViaWorker,
      });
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
    const observer = new MutationObserver(() => {
      if (autoRescanRuns >= 3) {
        observer.disconnect();
        return;
      }
      clearTimeout(autoRescanTimer);
      autoRescanTimer = setTimeout(() => {
        autoRescanRuns += 1;
        void autoHideAds();
      }, 1200);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 20000);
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
      const recent = task.pending && Date.now() - (Number(task.pending.dispatchedAt) || 0) < 20000;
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

  // ── Panel host ────────────────────────────────────────────────────────────

  function whoami() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'sidesavant:whoami' }, (response) => {
          void chrome.runtime.lastError;
          resolve(response && response.tabId != null ? response : null);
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
      // storage the page cannot read. Write it before the iframe loads.
      try {
        chrome.storage.local.set({ ['sidesavant:mount:' + mountId]: { token, at: Date.now() } }, () => {
          void chrome.runtime.lastError;
          frame.src = url;
        });
      } catch (_) {
        frame.src = url;
      }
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
    // A host that exists but is no longer in the document was removed by a
    // newer extension context. Do not rebuild it from this stale one.
    if (host && !host.isConnected) return;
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
  // page CSS cannot touch it, and it uses system faces at this tiny size.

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
    if (pickerHost) return;
    pickerHost = document.createElement('div');
    pickerHost.id = PICKER_ID;
    pickerHost.style.cssText = 'all:initial;position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;display:none;';

    const shadow = pickerHost.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .picker {
        box-sizing: border-box;
        pointer-events: auto;
        display: inline-flex; align-items: center;
        height: 27px; padding: 0 5px;
        max-width: 27px; overflow: hidden; white-space: nowrap;
        border: 1px solid #d8d2c9; border-radius: 999px;
        background: #f0ede8; color: #141311;
        font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif;
        font-size: 11px; line-height: 1;
        box-shadow: 0 2px 10px rgba(20,19,17,.16);
        cursor: pointer;
        transition: max-width 220ms cubic-bezier(.2,.7,.2,1), background 160ms ease, border-color 160ms ease;
      }
      .mark {
        width: 15px; flex: none;
        display: inline-flex; align-items: center; justify-content: center;
        font-family: 'Iowan Old Style', Palatino, Georgia, serif;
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
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (String(event.key).toLowerCase() !== 'e') return;
    const selection = window.getSelection ? window.getSelection() : null;
    const text = selection ? String(selection).trim() : '';
    if (!text) return;
    event.preventDefault();
    explainText(text.slice(0, 20000));
  }, true);

  // ── Panel messages ────────────────────────────────────────────────────────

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
        post('page:context', contextPayload(true));
        break;
      case 'page:meta':
        post('page:meta', { meta: meta() });
        break;
      case 'page:ad-candidates':
        post('page:ad-candidates', collectAdCandidates());
        break;
      case 'page:hide':
        post('page:hide-result', hideByIds(payload && payload.scanId, payload && payload.ids));
        break;
      case 'page:agent-snapshot':
        try {
          post('page:agent-snapshot', snapshotInteractive());
        } catch (error) {
          console.warn('[SideSavant] snapshot failed', error);
          post('page:agent-snapshot', { error: error && error.message ? error.message : 'snapshot failed' });
        }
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
        post('page:undo-result', undoHidden());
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
    chrome.runtime.onMessage.addListener((message) => {
      if (!message || message.type !== 'sidesavant:toggle') return;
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
