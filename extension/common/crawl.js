// Shared, DOM-free crawl helpers for catalog harvesting.
//
// The content script owns the catalog loop; this module only decides which
// link is next and keeps the queue clean. Loaded by the content script and the
// panel, so it can be exercised in Node with no browser.

(() => {
  const CATALOG_DEFAULT_PAGES = 25;
  const CATALOG_MAX_PAGES = 100;
  const CATALOG_MAX_BYTES = 4000000;
  const CATALOG_MAX_MS = 10 * 60 * 1000;
  const CATALOG_DELAY_MS = 1200;
  const DENY_PATTERN = /(logout|delete|checkout|pay|cart|admin)/i;

  const root = typeof window !== 'undefined' ? window : globalThis;

  function entryUrl(entry) {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object') return entry.url || entry.href || '';
    return '';
  }

  function canonicalize(url, base) {
    try {
      const raw = String(url == null ? '' : url).trim();
      if (!raw) return '';
      const parsed = base ? new URL(raw, String(base)) : new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      // A catalog never needs the fragment, and credentials must not travel
      // into a queue that gets written to storage.
      parsed.hash = '';
      parsed.username = '';
      parsed.password = '';
      // Assigning an empty search also drops a trailing '?'.
      if (!parsed.search) parsed.search = '';
      return parsed.href;
    } catch (_) {
      return '';
    }
  }

  function originOf(value) {
    const url = canonicalize(value);
    if (!url) return '';
    try {
      return new URL(url).origin;
    } catch (_) {
      return '';
    }
  }

  function sameOrigin(url, origin) {
    if (!origin) return true;
    try {
      return new URL(url).origin === origin;
    } catch (_) {
      return false;
    }
  }

  // The deny list guards what a catalog visits, so match the part that names
  // the resource (path plus query), never the hostname: paypal.com and
  // admin.example.org are ordinary sites, not admin or payment pages.
  // Decode valid percent sequences independently, so one malformed escape
  // cannot mask a valid encoded deny word. Repeated passes catch double
  // encoding like %2563heckout, with a small bound.
  function decodeDenyTarget(value) {
    let current = String(value == null ? '' : value);
    for (let pass = 0; pass < 3; pass += 1) {
      const decoded = current.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
        try {
          return decodeURIComponent(run);
        } catch (_) {
          return run.replace(/%([0-9A-Fa-f]{2})/g, (__, hex) => String.fromCharCode(parseInt(hex, 16)));
        }
      });
      if (decoded === current) break;
      current = decoded;
    }
    return current;
  }

  function isDenied(url) {
    const raw = String(url == null ? '' : url);
    let target = raw;
    try {
      const parsed = new URL(raw);
      target = parsed.pathname + parsed.search;
    } catch (_) {
      // Unparseable input keeps the whole string, so a deny word anywhere in
      // it still wins: over-matching is safer than crawling a checkout link.
    }
    target = decodeDenyTarget(target);
    return DENY_PATTERN.test(target);
  }

  function seenSet(seen, base) {
    const set = new Set();
    if (!seen) return set;
    let values;
    if (seen instanceof Set) values = Array.from(seen);
    else if (seen instanceof Map) values = Array.from(seen.keys());
    else if (Array.isArray(seen)) values = seen;
    else if (typeof seen === 'object') values = Object.keys(seen);
    else values = [seen];

    for (const value of values) {
      const url = canonicalize(entryUrl(value), base);
      if (url) set.add(url);
    }
    return set;
  }

  function unpack(queue, seen, options) {
    if (queue && !Array.isArray(queue) && typeof queue === 'object') {
      const run = queue;
      return {
        list: Array.isArray(run.queue) ? run.queue : [],
        seen: seen == null ? run.seen : seen,
        options: options == null ? { origin: run.origin, base: run.startUrl } : options,
      };
    }
    return { list: Array.isArray(queue) ? queue : [], seen, options };
  }

  function normalizeOptions(options) {
    if (typeof options === 'string') return { origin: options };
    return options && typeof options === 'object' ? options : {};
  }

  function pickNextUrl(queue, seen, options) {
    try {
      const unpacked = unpack(queue, seen, options);
      const opts = normalizeOptions(unpacked.options);
      const origin = originOf(opts.origin);
      const known = seenSet(unpacked.seen, opts.base);

      for (const entry of unpacked.list) {
        const url = canonicalize(entryUrl(entry), opts.base);
        if (!url) continue;
        if (!sameOrigin(url, origin)) continue;
        if (known.has(url)) continue;
        if (opts.deny !== false && isDenied(url)) continue;
        return url;
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  function mergeQueue(queue, incoming, seen, options) {
    try {
      const unpacked = unpack(queue, seen, options);
      const opts = normalizeOptions(unpacked.options);
      const origin = originOf(opts.origin);
      const known = seenSet(unpacked.seen, opts.base);
      const requested = Number(opts.max);
      const max = opts.max == null || !Number.isFinite(requested)
        ? Infinity
        : Math.max(0, Math.floor(requested));
      const result = [];
      if (max <= 0) return result;

      const add = (entry) => {
        const url = canonicalize(entryUrl(entry), opts.base);
        if (!url || known.has(url)) return;
        if (!sameOrigin(url, origin)) return;
        if (opts.deny !== false && isDenied(url)) return;
        known.add(url);
        result.push(url);
      };

      for (const entry of unpacked.list) {
        if (result.length >= max) break;
        add(entry);
      }

      const extra = Array.isArray(incoming)
        ? incoming
        : incoming instanceof Set
          ? Array.from(incoming)
          : incoming == null
            ? []
            : [incoming];
      for (const entry of extra) {
        if (result.length >= max) break;
        add(entry);
      }
      return result;
    } catch (_) {
      return [];
    }
  }

  root.SideSavantCrawl = {
    CATALOG_DEFAULT_PAGES,
    CATALOG_MAX_PAGES,
    CATALOG_MAX_BYTES,
    CATALOG_MAX_MS,
    CATALOG_DELAY_MS,
    canonicalize,
    isDenied,
    pickNextUrl,
    mergeQueue,
  };
})();
