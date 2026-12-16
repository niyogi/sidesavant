// PDF text extraction for the SideSavant panel.
//
// The Stack accepts PDFs as file sources. pdf.js is vendored under
// vendor/pdfjs (see its README for the version and why it is the legacy
// build); this file is the only entry point the panel needs:
//
//   const { text, pages, chars, truncated, scanned } =
//     await window.SideSavantPDF.extract(arrayBuffer, { maxChars, maxPages });
//
// Text is rebuilt line by line from each page's text items using their
// y coordinates, because getTextContent() returns positioned glyph runs, not
// lines. Pages are separated with "--- page N ---" markers.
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
  // all; the threshold tolerates a stray page number.
  const SCANNED_CHARS_PER_PAGE = 16;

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
    const ordered = items.slice();
    const rtl = ordered.filter((item) => item.dir === 'rtl').length > ordered.length / 2;
    // RTL runs are already in logical order in the text layer; sorting them by
    // x would reverse them. LTR runs are laid out by position.
    if (!rtl) ordered.sort((a, b) => a.x - b.x);

    let out = '';
    let prev = null;
    for (const item of ordered) {
      if (!item.str) continue;
      if (prev && out && !/\s$/.test(out) && !/^\s/.test(item.str)) {
        const prevWidth =
          prev.width > 0 ? prev.width : prev.str.length * Math.max(1, prev.size) * 0.5;
        const gap = item.x - (prev.x + prevWidth);
        const space = Math.min(prev.size, item.size) * 0.25;
        if (gap > space) out += ' ';
      }
      out += item.str;
      prev = item;
    }
    return normalizeLine(out);
  }

  function itemsToLines(items) {
    const lines = [];
    let forceNew = false;

    for (const item of items || []) {
      if (!item || typeof item.str !== 'string') continue;
      const tr = item.transform;
      if (!tr || typeof tr.length !== 'number' || tr.length < 6) continue;

      const x = Number(tr[4]) || 0;
      const y = Number(tr[5]) || 0;
      const size =
        Math.abs(Number(item.height) || 0) ||
        Math.hypot(Number(tr[2]) || 0, Number(tr[3]) || 0) ||
        Math.abs(Number(tr[3]) || 0) ||
        10;

      let line = null;
      if (!forceNew) {
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const candidate = lines[i];
          const tolerance = Math.max(1.5, Math.min(6, Math.max(size, candidate.size) * 0.35));
          if (Math.abs(candidate.y - y) <= tolerance) {
            line = candidate;
            break;
          }
        }
      }
      if (!line) {
        line = { y, size, items: [] };
        lines.push(line);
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

    // PDF y grows upward; readers go top to bottom. Array#sort is stable, so
    // lines forced apart by hasEOL keep their text-layer order.
    lines.sort((a, b) => b.y - a.y);
    return lines.map((line) => lineText(line.items)).filter(Boolean);
  }

  // ---------------------------------------------------------------------
  // Extraction
  // ---------------------------------------------------------------------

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
      const doc = await task.promise;
      const pageLimit = Math.min(doc.numPages, maxPages);
      const parts = [];
      let chars = 0;
      let pages = 0;
      let scannedChars = 0;
      let truncated = doc.numPages > pageLimit;

      for (let n = 1; n <= pageLimit; n += 1) {
        const page = await doc.getPage(n);
        let body = '';
        try {
          const content = await page.getTextContent();
          body = itemsToLines(content.items).join('\n');
        } finally {
          try {
            page.cleanup();
          } catch (_) {
            // Cleanup is best effort.
          }
        }

        scannedChars += body.replace(/\s/g, '').length;

        const marker = `--- page ${n} ---`;
        const block = body ? marker + '\n' + body : marker;
        const separator = parts.length ? '\n\n' : '';
        const room = maxChars - chars - separator.length;

        if (room <= marker.length + 1) {
          truncated = true;
          break;
        }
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
      if (task) {
        try {
          await task.destroy();
        } catch (_) {
          // The document may already be gone.
        }
      }
    }
  }

  window.SideSavantPDF = { extract };
})();
