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
    window.__sideSavant.toggle();
    return;
  }

  const HOST_ID = 'sidesavant-panel-host';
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
  const candidates = new Map();
  // Elements this panel hid, so the user can put them back.
  const hidden = new Map();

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
    const payload = { meta: m, text: '', stats: null };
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

  function collectAdCandidates() {
    candidates.clear();
    const scored = [];
    const seen = new Set();
    let el;
    const all = document.body ? document.body.querySelectorAll(SCAN_TAGS) : [];
    for (el of all) {
      if (!el || el === host || seen.has(el)) continue;
      seen.add(el);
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
    return { meta: meta(), candidates: list };
  }

  function hideByIds(ids) {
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

  // ── Panel host ────────────────────────────────────────────────────────────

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
      frame.src = base + '?' + query.toString();
    };

    if (tabId != null) start();
    else {
      try {
        chrome.runtime.sendMessage({ type: 'sidesavant:whoami' }, (res) => {
          void chrome.runtime.lastError;
          tabId = res && res.tabId != null ? res.tabId : null;
          start();
        });
      } catch (_) {
        start();
      }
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
    if (!host) buildPanel();
    open = true;
    if (wrap) wrap.inert = false;
    void host.offsetWidth;
    wrap.classList.add('open');
    post('host:shown', {});
  }

  function hide() {
    open = false;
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
        post('page:context', contextPayload(true));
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
        post('page:hide-result', hideByIds(payload && payload.ids));
        break;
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
})();
