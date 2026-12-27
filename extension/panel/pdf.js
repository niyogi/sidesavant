// PDF text extraction for the SideSavant panel.
//
// The Stack accepts PDFs as file sources. pdf.js is vendored under
// vendor/pdfjs (see its README for the version and why it is the legacy
// build); this file is the only entry point the panel needs:
//
//   const { text, pages, chars, truncated, scanned } =
//     await window.SideSavantPDF.extract(arrayBuffer, { maxChars, maxPages });
//
// lineText(items) is exported for the pure line-reconstruction tests.
//
// Text is rebuilt line by line from each page's text items using their
// y coordinates, because text content arrives as positioned glyph runs, not
// lines. Pages are streamed and read only until the character budget or the
// time box is spent. Pages are separated with "--- page N ---" markers.
//
// No eval: getDocument() is called with isEvalSupported: false, so pdf.js
// never compiles PostScript functions with Function() (see the vendor README
// for the remaining inert feature probe in the bundle).

(() => {
  'use strict';

  const VENDOR_DIR = 'vendor/pdfjs/';
  const SCRIPT_SRC =
    typeof document !== 'undefined' && document.currentScript
      ? document.currentScript.src
      : '';
  const DEFAULT_MAX_CHARS = 1000000;
  const DEFAULT_MAX_PAGES = 500;
  // A page with less than this much non-whitespace text is treated as having
  // no useful text layer. A scanned PDF (images only) usually yields none at
  // all; the threshold tolerates a stray page number while not flagging short
  // real text like "Hello world".
  const SCANNED_CHARS_PER_PAGE = 4;
  // One PDF gets at most this long. On expiry the loading task is destroyed,
  // which tears down the worker instead of leaving a hostile file running.
  const DEFAULT_TIME_BUDGET_MS = 60000;
  // The largest line-matching tolerance (see findLine), used to bound the
  // y-map search.
  const MAX_Y_TOLERANCE = 6;

  // pdf.js is an ES module and this file is a classic script, so it is loaded
  // once with a dynamic import and cached. The extension CSP allows imports
  // from the extension's own origin ('self').
  let pdfjsPromise = null;

  // ---------------------------------------------------------------------
  // Vendored files
  // ---------------------------------------------------------------------

  function vendorUrl(name) {
    try {
      if (
        typeof chrome !== 'undefined' &&
        chrome.runtime &&
        typeof chrome.runtime.getURL === 'function'
      ) {
        return chrome.runtime.getURL('panel/' + VENDOR_DIR + name);
      }
      if (SCRIPT_SRC) {
        return new URL(VENDOR_DIR + name, SCRIPT_SRC).href;
      }
    } catch (_) {
      // Fall through to the explicit error below.
    }
    throw new Error('SideSavantPDF: cannot locate the bundled pdf.js files.');
  }

  function loadPdfjs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(vendorUrl('pdf.min.mjs'))
        .then((mod) => {
          if (!mod || typeof mod.getDocument !== 'function') {
            throw new Error('pdf.js loaded without getDocument().');
          }
          mod.GlobalWorkerOptions.workerSrc = vendorUrl('pdf.worker.min.mjs');
          return mod;
        })
        .catch((err) => {
          pdfjsPromise = null;
          throw err;
        });
    }
    return pdfjsPromise;
  }

  // ---------------------------------------------------------------------
  // Input and limits
  // ---------------------------------------------------------------------

  function toBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    // Cross-realm ArrayBuffers fail instanceof but still expose byteLength.
    if (input && typeof input.byteLength === 'number') {
      try {
        return new Uint8Array(input);
      } catch (_) {
        // Not actually buffer-like.
      }
    }
    throw new TypeError('SideSavantPDF.extract expects an ArrayBuffer.');
  }

  function positiveInt(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  }

  // Slice without leaving half of a surrogate pair at the end.
  function safeSlice(text, limit) {
    if (text.length <= limit) return text;
    let end = Math.max(0, limit);
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    return text.slice(0, end);
  }

  // ---------------------------------------------------------------------
  // Line reconstruction
  // ---------------------------------------------------------------------

  function normalizeLine(text) {
    return text
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .trim();
  }

  function lineText(items) {
    const ordered = items.slice().sort((a, b) => a.x - b.x);
    // Only text-bearing items vote on the line direction, by character count:
    // pdf.js emits whitespace items as dir='ltr' and they must not flip an RTL
    // sentence. Then group text-bearing runs by direction: LTR runs stay
    // left-to-right, RTL runs read right-to-left. In an RTL line the runs are
    // ordered right-to-left; in an LTR line left-to-right. Whitespace items are
    // dropped and reconstructed from the measured gaps below.
    const textItems = ordered.filter((item) => String(item.str || '').trim());
    let ltrChars = 0;
    let rtlChars = 0;
    for (const item of textItems) {
      const length = String(item.str || '').trim().length;
      if (item.dir === 'rtl') rtlChars += length;
      else ltrChars += length;
    }
    const rtl = rtlChars > ltrChars;

    const runs = [];
    for (const item of textItems) {
      const itemRtl = item.dir === 'rtl';
      const last = runs[runs.length - 1];
      if (last && last.rtl === itemRtl) last.items.push(item);
      else runs.push({ rtl: itemRtl, items: [item] });
    }
    for (const run of runs) {
      if (run.rtl) run.items.reverse();
    }
    if (rtl) runs.reverse();
    const finalItems = [];
    for (const run of runs) finalItems.push(...run.items);

    let out = '';
    let prev = null;
    for (const item of finalItems) {
      if (!item.str) continue;
      if (prev && out && !/\s$/.test(out) && !/^\s/.test(item.str)) {
        const prevWidth =
          prev.width > 0 ? prev.width : prev.str.length * Math.max(1, prev.size) * 0.5;
        const itemWidth =
          item.width > 0 ? item.width : item.str.length * Math.max(1, item.size) * 0.5;
        const gap = prev.x <= item.x
          ? item.x - (prev.x + prevWidth)
          : prev.x - (item.x + itemWidth);
        const space = Math.min(prev.size, item.size) * 0.25;
        if (gap > space) out += ' ';
      }
      out += item.str;
      prev = item;
    }
    return normalizeLine(out);
  }

  // Lines are bucketed by Math.floor(y). A line can only match an item when
  // its y is within MAX_Y_TOLERANCE, so a fixed window of buckets replaces the
  // old scan over every line.
  function findLine(byY, y, size) {
    if (!Number.isFinite(y)) return null;
    const base = Math.floor(y);
    let best = null;
    // Count offsets instead of incrementing the key: at huge y values adding 1
    // no longer changes the number and the loop would never end.
    for (let offset = -MAX_Y_TOLERANCE; offset <= MAX_Y_TOLERANCE; offset += 1) {
      const bucket = byY.get(base + offset);
      if (!bucket) continue;
      // Newest first: the first match in a bucket has the highest order.
      for (let i = bucket.length - 1; i >= 0; i -= 1) {
        const candidate = bucket[i];
        const tolerance = Math.max(1.5, Math.min(6, Math.max(size, candidate.size) * 0.35));
        if (Math.abs(candidate.y - y) <= tolerance) {
          if (!best || candidate.order > best.order) best = candidate;
          break;
        }
      }
    }
    return best;
  }

  function createLineAccumulator() {
    const lines = [];
    const byY = new Map();
    let order = 0;
    let forceNew = false;

    function add(item) {
      if (!item || typeof item.str !== 'string') return;
      const tr = item.transform;
      if (!tr || typeof tr.length !== 'number' || tr.length < 6) return;

      const x = Number(tr[4]) || 0;
      const y = Number(tr[5]) || 0;
      const size =
        Math.abs(Number(item.height) || 0) ||
        Math.hypot(Number(tr[2]) || 0, Number(tr[3]) || 0) ||
        Math.abs(Number(tr[3]) || 0) ||
        10;

      let line = forceNew ? null : findLine(byY, y, size);
      if (!line) {
        line = { y, size, order, items: [] };
        order += 1;
        lines.push(line);
        const key = Math.floor(y);
        const bucket = byY.get(key);
        if (bucket) bucket.push(line);
        else byY.set(key, [line]);
      }
      line.size = Math.max(line.size, size);
      line.items.push({
        x,
        size,
        str: item.str,
        width: Number(item.width) || 0,
        dir: item.dir || 'ltr',
      });
      forceNew = !!item.hasEOL;
    }

    function finish() {
      // PDF y grows upward; readers go top to bottom. Array#sort is stable, so
      // lines forced apart by hasEOL keep their text-layer order.
      lines.sort((a, b) => b.y - a.y);
      return lines.map((line) => lineText(line.items)).filter(Boolean);
    }

    return { add, finish };
  }

  // ---------------------------------------------------------------------
  // Extraction
  // ---------------------------------------------------------------------

  function timeoutError() {
    const err = new Error('Reading the PDF took too long.');
    err.name = 'TimeoutError';
    return err;
  }

  // Races work against a deadline. On expiry the loading task is destroyed,
  // which aborts the worker, so callers see a rejection instead of hanging.
  function createTimeBox(task, ms) {
    let timer = null;
    let expire = null;
    let timedOut = false;
    const expired = new Promise((_, reject) => {
      expire = reject;
    });
    // The rejection is only consumed while a read is racing it.
    expired.catch(() => {});
    timer = setTimeout(() => {
      timer = null;
      timedOut = true;
      expire(timeoutError());
      try {
        Promise.resolve(task.destroy()).catch(() => {});
      } catch (_) {
        // The task may already be destroyed.
      }
    }, ms);
    return {
      expired,
      get timedOut() {
        return timedOut;
      },
      clear() {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      },
    };
  }

  function beforeDeadline(promise, box) {
    return box ? Promise.race([promise, box.expired]) : promise;
  }

  // Reads one page's text stream, stopping once the raw text seen is at least
  // the budget (a page's whole text is never materialized first).
  async function readPageText(page, budget, box) {
    const accumulator = createLineAccumulator();
    const reader = page.streamTextContent().getReader();
    let weight = 0;
    let stopped = false;
    try {
      while (true) {
        const { done, value } = await beforeDeadline(reader.read(), box);
        if (done) break;
        const items = value && value.items;
        if (items) {
          for (const item of items) {
            accumulator.add(item);
            // Raw characters plus one per item bound the rendered text, so
            // this stops before a hostile page can materialize everything.
            if (item && typeof item.str === 'string') weight += item.str.length + 1;
            if (weight >= budget) {
              stopped = true;
              break;
            }
          }
        }
        if (stopped) break;
      }
    } finally {
      // Do not cancel the stream: pdf.js 5.4 can deliver a late close after a
      // cancel and throw on the already-closed controller. Stopping the reads
      // plus destroying the loading task is enough to bound the work.
      try {
        reader.releaseLock();
      } catch (_) {
        // A read is still pending; the page is discarded anyway.
      }
    }
    const text = accumulator.finish().join('\n');
    return { text, stopped };
  }

  function friendlyError(err) {
    if (!err) return new Error('Could not read the PDF.');
    if (err.name === 'PasswordException') {
      return new Error('The PDF is password protected.');
    }
    if (err.name === 'InvalidPDFException') {
      return new Error('The file is not a valid PDF.');
    }
    if (err.name === 'MissingPDFException') {
      return new Error('The PDF data is missing.');
    }
    return err instanceof Error ? err : new Error(String(err));
  }

  async function extract(arrayBuffer, options) {
    const source = toBytes(arrayBuffer);
    if (!source.length) throw new Error('The PDF is empty.');
    // pdf.js transfers the buffer to its worker, which detaches it. Hand it a
    // copy so the caller's ArrayBuffer stays usable (retries, hashing, …).
    const data = source.slice();

    const opts = options || {};
    const maxChars = positiveInt(opts.maxChars, DEFAULT_MAX_CHARS);
    const maxPages = positiveInt(opts.maxPages, DEFAULT_MAX_PAGES);
    const pdfjs = await loadPdfjs();

    let task = null;
    let box = null;
    try {
      task = pdfjs.getDocument({
        data,
        // Never compile PDF-supplied code with Function()/eval under MV3 CSP.
        isEvalSupported: false,
        // Keep all fetches on the extension page, not in the worker.
        useWorkerFetch: false,
        // No wasm is vendored for text extraction.
        useWasm: false,
        cMapUrl: vendorUrl('cmaps/'),
        cMapPacked: true,
        standardFontDataUrl: vendorUrl('standard_fonts/'),
      });
      box = createTimeBox(task, DEFAULT_TIME_BUDGET_MS);
      const doc = await beforeDeadline(task.promise, box);
      const pageLimit = Math.min(doc.numPages, maxPages);
      const parts = [];
      let chars = 0;
      let pages = 0;
      let scannedChars = 0;
      let truncated = doc.numPages > pageLimit;

      for (let n = 1; n <= pageLimit; n += 1) {
        const marker = `--- page ${n} ---`;
        const separator = parts.length ? '\n\n' : '';
        const room = maxChars - chars - separator.length;
        if (room <= marker.length + 1) {
          truncated = true;
          break;
        }

        const page = await beforeDeadline(doc.getPage(n), box);
        let body = '';
        let stopped = false;
        try {
          const result = await readPageText(page, room - marker.length - 1, box);
          body = result.text;
          stopped = result.stopped;
        } finally {
          try {
            page.cleanup();
          } catch (_) {
            // Cleanup is best effort.
          }
        }

        scannedChars += body.replace(/\s/g, '').length;

        const block = body ? marker + '\n' + body : marker;
        if (block.length <= room) {
          parts.push(block);
          chars += separator.length + block.length;
          pages += 1;
        } else {
          const partial = safeSlice(body, room - marker.length - 1);
          parts.push(marker + (partial ? '\n' + partial.replace(/\s+$/, '') : ''));
          pages += 1;
          truncated = true;
          break;
        }
        if (stopped) {
          truncated = true;
          break;
        }
        if (chars >= maxChars) {
          truncated = n < doc.numPages;
          break;
        }
      }

      const text = parts.join('\n\n');
      return {
        text,
        pages,
        chars: text.length,
        truncated,
        scanned: pages > 0 && scannedChars < pages * SCANNED_CHARS_PER_PAGE,
      };
    } catch (err) {
      throw friendlyError(err);
    } finally {
      const timedOut = box ? box.timedOut : false;
      if (box) box.clear();
      if (task) {
        try {
          // On timeout the task is already being destroyed; do not wait for
          // the worker to answer, or a stuck worker would hold the panel.
          const destroyed = task.destroy();
          if (timedOut) Promise.resolve(destroyed).catch(() => {});
          else await destroyed;
        } catch (_) {
          // The document may already be gone.
        }
      }
    }
  }

  window.SideSavantPDF = { extract, lineText };
})();
