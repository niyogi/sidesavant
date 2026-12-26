#!/usr/bin/env node
// Dependency-free tests for the Stack foundation modules.
//   node scripts/context.test.mjs

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (relative) => {
  const code = fs.readFileSync(path.join(root, relative), 'utf8');
  eval(code);
};

globalThis.window = globalThis;
load('extension/common/context.js');
load('extension/common/crawl.js');

const C = globalThis.SideSavantContext;
const R = globalThis.SideSavantCrawl;

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ok  ' + name);
  } catch (error) {
    console.error('  FAIL ' + name);
    throw error;
  }
}

// --- context constants and estimator ---------------------------------------

test('exposes the Stack constants', () => {
  assert.equal(C.MODEL_CONTEXT_TOKENS, 4000000);
  assert.equal(C.DEFAULT_BUDGET_TOKENS, 1000000);
  assert.equal(C.CHARS_PER_TOKEN, 4);
  assert.equal(C.PER_SOURCE_MAX_CHARS, 1000000);
  assert.equal(C.MIN_SHARE, 0.08);
  assert.equal(C.CONTEXT_WAIT_MS, 20000);
});

test('estimates tokens at four ASCII characters each', () => {
  assert.equal(C.estimateTokens(''), 0);
  assert.equal(C.estimateTokens(null), 0);
  assert.equal(C.estimateTokens('abcd'), 1);
  assert.equal(C.estimateTokens('abcde'), 2);
  assert.equal(C.estimateTokens(1234), 1);
});

test('charges non-ASCII code units a full token', () => {
  // CJK tokenizes near one token per character, not four characters per token.
  assert.equal(C.estimateTokens('中文'), 2);
  assert.equal(C.estimateTokens('中文测试'), 4);
  assert.ok(C.estimateTokens('中文测试') > Math.ceil('中文测试'.length / C.CHARS_PER_TOKEN));
  // A surrogate-pair emoji is two code units; counting both is conservative.
  assert.equal(C.estimateTokens('😀'), 2);
  assert.equal(C.estimateTokens('a😀'), 3);
  // Mixed text keeps the ASCII baseline and adds the wide characters.
  assert.equal(C.estimateTokens('abcd中'), 2);
  assert.equal(C.estimateTokens('abcde中'), 3);
  assert.equal(C.estimateTokens('é'), 1);
});

test('formats token counts compactly', () => {
  assert.equal(C.formatTokens(0), '0');
  assert.equal(C.formatTokens(-5), '0');
  assert.equal(C.formatTokens(999), '999');
  assert.equal(C.formatTokens(1000), '1k');
  assert.equal(C.formatTokens(1500), '1.5k');
  assert.equal(C.formatTokens(999949), '999.9k');
  assert.equal(C.formatTokens(999950), '1M');
  assert.equal(C.formatTokens(1000000), '1M');
  assert.equal(C.formatTokens(4000000), '4M');
});

// --- allocation ------------------------------------------------------------

test('returns nothing for an empty stack or an empty budget', () => {
  assert.deepEqual(C.allocate(100, []), []);
  assert.deepEqual(C.allocate(0, [{ id: 'a', chars: 10 }]), []);
  assert.deepEqual(C.allocate(100, null), []);
});

test('assigns everything when the stack fits', () => {
  const sources = [{ id: 'a', chars: 40 }, { id: 'b', chars: 50 }];
  assert.deepEqual(C.allocate(100, sources), [
    { id: 'a', assigned: 40, truncated: false },
    { id: 'b', assigned: 50, truncated: false },
  ]);
});

test('splits an over-budget stack and uses the whole budget', () => {
  const result = C.allocate(100, [{ id: 'a', chars: 1000 }, { id: 'b', chars: 1000 }]);
  assert.equal(result[0].assigned, 50);
  assert.equal(result[1].assigned, 50);
  assert.equal(result.reduce((sum, item) => sum + item.assigned, 0), 100);
  assert.equal(result.every((item) => item.truncated), true);
});

test('weights redistribution, not the minimum floor', () => {
  const result = C.allocate(100, [
    { id: 'active', chars: 1000, weight: 2 },
    { id: 'other', chars: 1000, weight: 1 },
  ]);
  assert.equal(result[0].assigned, 64);
  assert.equal(result[1].assigned, 36);
  assert.equal(result[0].assigned + result[1].assigned, 100);
});

test('honours the minimum share before redistributing', () => {
  const sources = Array.from({ length: 10 }, (_, i) => ({ id: 's' + i, chars: 10000 }));
  const result = C.allocate(1000, sources);
  assert.equal(result.length, 10);
  assert.equal(result.every((item) => item.assigned >= 80), true);
  assert.equal(result.reduce((sum, item) => sum + item.assigned, 0), 1000);
});

test('gives one character each when the budget is tiny', () => {
  const sources = Array.from({ length: 5 }, (_, i) => ({ id: 's' + i, chars: 10 }));
  const result = C.allocate(3, sources);
  assert.equal(result.reduce((sum, item) => sum + item.assigned, 0), 3);
  assert.equal(result.filter((item) => item.assigned >= 1).length, 3);
});

test('caps a single source and reports truncation', () => {
  const result = C.allocate(5000000, [{ id: 'big', chars: 1500000 }]);
  assert.equal(result[0].assigned, C.PER_SOURCE_MAX_CHARS);
  assert.equal(result[0].truncated, true);
});

test('does not mutate the source list', () => {
  const sources = [{ id: 'a', chars: 100 }, { id: 'b', chars: 200, weight: 2 }];
  const copy = JSON.parse(JSON.stringify(sources));
  C.allocate(50, sources);
  assert.deepEqual(sources, copy);
});

test('never assigns more than a source holds', () => {
  const sources = [{ id: 'a', chars: 3 }, { id: 'b', chars: 1000 }];
  for (const budget of [1, 2, 5, 50, 500, 5000]) {
    const result = C.allocate(budget, sources);
    result.forEach((item, index) => {
      assert.ok(item.assigned >= 0);
      assert.ok(item.assigned <= sources[index].chars);
    });
  }
});

// --- trimming --------------------------------------------------------------

test('leaves text at or under budget unchanged', () => {
  assert.equal(C.trimBlocks('hello', 5), 'hello');
  assert.equal(C.trimBlocks('hello', 50), 'hello');
  assert.equal(C.trimBlocks('', 10), '');
});

test('returns an empty string for a zero budget', () => {
  assert.equal(C.trimBlocks('hello', 0), '');
});

test('keeps head and tail and marks the cut', () => {
  const text = 'A'.repeat(500);
  const result = C.trimBlocks(text, 100);
  assert.ok(result.length <= 100, 'result fits the budget');
  assert.ok(result.startsWith('A'));
  assert.ok(result.endsWith('A'));
  const marker = result.match(/\n\[… omitted (\d+) characters …\]\n/);
  assert.ok(marker, 'has an omission marker');
  assert.ok(Number(marker[1]) > 0);
});

test('prefers block boundaries', () => {
  const blocks = [
    '# One',
    'first paragraph '.repeat(20),
    '# Two',
    'second paragraph '.repeat(20),
    '# Three',
    'third paragraph '.repeat(20),
  ];
  const text = blocks.join('\n\n');
  const result = C.trimBlocks(text, 900);
  assert.ok(result.length <= 900, 'result fits the budget');
  assert.ok(result.startsWith('# One'), 'keeps the first block whole');
  assert.ok(result.includes('# Three'), 'keeps the last block');
  assert.ok(result.includes('[… omitted'));
});

// --- crawl helpers ---------------------------------------------------------

test('canonicalizes URLs for dedupe', () => {
  assert.equal(R.canonicalize('https://Example.com:443/a/../b?x=1#frag'), 'https://example.com/b?x=1');
  assert.equal(R.canonicalize('/docs?q=1', 'https://example.com/root/page'), 'https://example.com/docs?q=1');
  assert.equal(R.canonicalize('https://user:pass@example.com/x'), 'https://example.com/x');
  assert.equal(R.canonicalize('https://example.com/x?'), 'https://example.com/x');
  assert.equal(R.canonicalize('https://example.com/x#'), 'https://example.com/x');
});

test('rejects URLs a catalog cannot fetch', () => {
  assert.equal(R.canonicalize('javascript:alert(1)'), '');
  assert.equal(R.canonicalize('mailto:hi@example.com'), '');
  assert.equal(R.canonicalize('not a url'), '');
  assert.equal(R.canonicalize(''), '');
  assert.equal(R.canonicalize(null), '');
});

test('picks the next unseen same-origin URL', () => {
  const queue = ['https://a.com/1#top', 'https://a.com/2', 'https://b.com/3', 'https://a.com/1'];
  const seen = new Set(['https://a.com/1']);
  assert.equal(R.pickNextUrl(queue, seen, { origin: 'https://a.com' }), 'https://a.com/2');
});

test('skips denied paths unless asked not to', () => {
  const queue = ['https://a.com/cart', 'https://a.com/admin/users', 'https://a.com/ok'];
  assert.equal(R.pickNextUrl(queue, [], { origin: 'https://a.com' }), 'https://a.com/ok');
  assert.equal(R.pickNextUrl(queue, [], { origin: 'https://a.com', deny: false }), 'https://a.com/cart');
});

test('matches the deny list on path and query, not the host', () => {
  // Hostnames that merely contain a deny word are ordinary sites.
  assert.equal(R.isDenied('https://paypal.com/help'), false);
  assert.equal(R.isDenied('https://admin.example.org/docs'), false);
  assert.equal(R.isDenied('https://cart.example.com/'), false);
  // The path and the query are still guarded.
  assert.equal(R.isDenied('https://a.com/checkout'), true);
  assert.equal(R.isDenied('https://a.com/users/admin'), true);
  assert.equal(R.isDenied('https://a.com/search?q=cart'), true);
  assert.equal(R.isDenied('https://a.com/?next=/logout'), true);
  // Unparseable input falls back to the whole-string match.
  assert.equal(R.isDenied('/admin/users'), true);
  assert.equal(R.isDenied('not a url'), false);
  assert.equal(R.isDenied(''), false);
});

test('decodes percent-encoded paths before applying the deny list', () => {
  assert.equal(R.isDenied('https://a.com/%63heckout'), true);
  assert.equal(R.isDenied('https://a.com/%61dmin/users'), true);
  assert.equal(R.isDenied('https://a.com/cart?next=%2Flogout'), true);
  // Malformed escapes keep the encoded text instead of throwing, but valid
  // escapes in the same URL are still decoded.
  assert.equal(R.isDenied('https://a.com/%E0%A4%A'), false);
  assert.equal(R.isDenied('https://a.com/%63heckout?discount=50%'), true);
  assert.equal(R.isDenied('https://a.com/%63heckout/%E0%A4%A'), true);
  assert.equal(R.isDenied('/%61dmin/users'), true);
  assert.equal(R.isDenied('https://a.com/%2563heckout'), true);
  // Decoding applies only to the path/query, never the hostname.
  assert.equal(R.isDenied('https://paypal.com/%68elp'), false);
  assert.equal(R.isDenied('https://admin.example.org/%64ocs'), false);
});

test('keeps catalog links on hosts that contain a deny word', () => {
  const merged = R.mergeQueue([], [
    'https://paypal.com/help',
    'https://admin.example.org/docs',
    'https://a.com/cart',
    'https://a.com/ok',
  ], [], {});
  assert.deepEqual(merged, [
    'https://paypal.com/help',
    'https://admin.example.org/docs',
    'https://a.com/ok',
  ]);
});

test('returns null when nothing is left', () => {
  assert.equal(R.pickNextUrl(['https://a.com/1'], ['https://a.com/1']), null);
  assert.equal(R.pickNextUrl([], []), null);
});

test('accepts a catalog run record directly', () => {
  const run = {
    queue: ['/next'],
    seen: ['https://a.com/old'],
    origin: 'https://a.com',
    startUrl: 'https://a.com/base/page',
  };
  assert.equal(R.pickNextUrl(run), 'https://a.com/next');
});

test('merges a queue without duplicates, off-origin links, or seen URLs', () => {
  const queue = ['https://a.com/1'];
  const seen = new Set(['https://a.com/2']);
  const merged = R.mergeQueue(
    queue,
    ['https://a.com/2', 'https://a.com/3#x', 'https://b.com/4', 'https://a.com/1'],
    seen,
    { origin: 'https://a.com' }
  );
  assert.deepEqual(merged, ['https://a.com/1', 'https://a.com/3']);
  assert.deepEqual(queue, ['https://a.com/1']);
  assert.deepEqual(Array.from(seen), ['https://a.com/2']);
});

test('caps a merged queue', () => {
  assert.deepEqual(R.mergeQueue([], ['https://a.com/1', 'https://a.com/2', 'https://a.com/3'], [], { max: 2 }), [
    'https://a.com/1',
    'https://a.com/2',
  ]);
  assert.deepEqual(R.mergeQueue(['https://a.com/1'], ['https://a.com/2'], [], { max: 0 }), []);
});

test('resolves relative links in a merged queue', () => {
  assert.deepEqual(
    R.mergeQueue([], ['/a', '/b', '/a#frag'], [], { origin: 'https://a.com', base: 'https://a.com/dir/page' }),
    ['https://a.com/a', 'https://a.com/b']
  );
});

console.log('\n' + passed + ' context tests passed.');
