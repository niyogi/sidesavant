# Vendored pdf.js

Version: **pdfjs-dist 5.4.624** (Mozilla PDF.js, Apache-2.0).

Source: `npm pack pdfjs-dist@5.4.624`, then copied from the package's
`legacy/build/` directory. The license is in `LICENSE`.

## Files

- `pdf.min.mjs` - the main-thread library (`legacy` build).
- `pdf.worker.min.mjs` - the worker (`legacy` build, loaded as a module
  worker by pdf.js).
- `cmaps/` - predefined CMaps for CJK and other non-Latin encodings.
- `standard_fonts/` - the standard font data used when a PDF relies on the
  PDF base-14 fonts without embedding them.
- `LICENSE` - PDF.js's Apache-2.0 license.

Source maps, the sandbox build, the viewer, wasm image decoders and ICC
profiles are intentionally not vendored: SideSavant only extracts text, it
does not render pages.

## Why 5.4.624, and why the legacy build

`extension/manifest.json` sets `minimum_chrome_version` to 116. PDF.js starts
each release line at a minimum Chrome version; 5.4.624 is the newest release
that still declares Chrome 116 support (5.5 and later require Chrome 118).
The `legacy` build is the one that runs on Chrome 116: it carries the
polyfills for APIs the newer build assumes (for example
`Promise.withResolvers` and async iteration of `ReadableStream`).

The panel loads this build through `extension/panel/pdf.js`; it is the only
file that knows the vendor path.

## eval / Function under the MV3 CSP

There is no `eval` in these files. The bundle does contain `new Function`
occurrences inherited from PDF.js:

- a feature probe, `try { new Function(""); } catch { ... }`, and
- a PostScript function compiler that is only reached when that probe says
  eval is available.

`extension/panel/pdf.js` calls `getDocument({ isEvalSupported: false })`.
That makes the probe-carrying branch unreachable, so under the extension's
`script-src 'self'` CSP neither the probe nor the compiler runs. Text
extraction was verified in Chrome 116 with a CSP of
`script-src 'self'; worker-src 'self'` during vendoring.

## Updating

1. Check `gulpfile.mjs` at the release tag for the `Chrome >=` target; keep a
   version that covers the manifest's minimum Chrome version.
2. `npm pack pdfjs-dist@<version>` and copy `legacy/build/pdf.min.mjs`,
   `legacy/build/pdf.worker.min.mjs`, `LICENSE`, `cmaps/` and
   `standard_fonts/`.
3. Re-check `new Function`/`eval` occurrences and re-run the extraction test.
