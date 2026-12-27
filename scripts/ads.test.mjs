#!/usr/bin/env node
// Dependency-free tests for shared ad-classification prompt framing.
//   node scripts/ads.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis;
eval(fs.readFileSync(path.join(root, 'extension/common/ads.js'), 'utf8'));

let captured = '';
const result = await globalThis.SideSavantAds.classify({
  meta: {
    title: 'T\u2028INJECTED',
    url: 'https://example.com/\r\nINJECTED',
  },
  candidates: [{
    id: 'c0',
    tag: 'div',
    role: 'x\r\nINJECTED\u202e',
    idAttr: 'i\nINJECTED',
    classHint: 'a\tb',
    area: 100,
    text: 'hi\u202e\u2028\u200b there',
    src: 'https://x\nINJECTED',
  }],
  snap: async ({ state }) => {
    captured = state;
    return { answers: { el_c0: { noul: 0 } } };
  },
});

assert.deepEqual(result, []);
assert.equal(captured.includes('\nINJECTED'), false);
assert.equal(captured.includes('\t'), false);
assert.ok(captured.includes('role="x INJECTED"'));
assert.ok(captured.includes('id="i INJECTED"'));
assert.ok(captured.includes('class="a b"'));
assert.ok(captured.includes('text="hi there"'));
assert.ok(captured.includes('src="https://x INJECTED"'));
assert.ok(captured.includes('Title: "T INJECTED"'));
assert.ok(captured.includes('URL: "https://example.com/ INJECTED"'));
assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u200b-\u200f\u202a-\u202e]/.test(captured), false);
console.log('  ok  ad descriptors stay single-line and cannot inject prompt lines');

let snapCalls = 0;
const abort = new AbortController();
const candidates = Array.from({ length: 25 }, (_, index) => ({
  id: 'c' + index, tag: 'div', area: 100, text: 'x',
}));
const pending = globalThis.SideSavantAds.classify({
  meta: {},
  candidates,
  snap: ({ signal }) => {
    snapCalls += 1;
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
    });
  },
  signal: abort.signal,
});
await new Promise((resolve) => setTimeout(resolve, 0));
abort.abort();
await assert.rejects(pending, (error) => error && error.name === 'AbortError');
assert.equal(snapCalls, 1);
console.log('  ok  aborting the signal stops classification before the next chunk');
console.log('\n2 ads tests passed.');
