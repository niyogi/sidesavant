#!/usr/bin/env node
// Dependency-free tests for Stack epoch initialization.
//   node scripts/store.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis;

const mem = {};
globalThis.chrome = {
  runtime: { lastError: null },
  storage: {
    session: {
      get(key, done) {
        if (key == null) { done({ ...mem }); return; }
        if (Array.isArray(key)) {
          const value = {};
          for (const k of key) if (k in mem) value[k] = mem[k];
          done(value);
          return;
        }
        done({ [key]: mem[key] });
      },
      set(values, done) {
        Object.assign(mem, values);
        done();
      },
      remove(key, done) {
        for (const k of (Array.isArray(key) ? key : [key])) delete mem[k];
        done();
      },
    },
  },
};

let chain = Promise.resolve();
const lockNames = [];
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    locks: {
      request(name, fn) {
        lockNames.push(name);
        const next = chain.then(fn, fn);
        chain = next.catch(() => {});
        return next;
      },
    },
  },
});

eval(fs.readFileSync(path.join(root, 'extension/panel/store.js'), 'utf8'));
const store = globalThis.SideSavantStore;

const [first, second] = await Promise.all([store.ensureEpoch(), store.ensureEpoch()]);
assert.deepEqual(lockNames, ['sidesavant:epoch-init', 'sidesavant:epoch-init']);
assert.ok(first.epoch);
assert.equal(first.epoch, second.epoch);
assert.equal([first.fresh, second.fresh].filter(Boolean).length, 1);
console.log('  ok  concurrent ensureEpoch calls serialize under the Web Lock');

// A manifest created by a concurrently booting panel (newer than sweepStart)
// is adopted rather than deleted; an old-epoch manifest is still removed.
const future = Date.now() + 60000;
mem['sidesavant:stack:9'] = { id: 's9', epoch: 'other-candidate', createdAt: future, sources: [] };
mem['sidesavant:stack:10'] = { id: 's10', epoch: 'old-epoch', createdAt: 1, sources: [] };
const swept = await store.sweepEpoch();
assert.equal(swept.epoch, first.epoch);
assert.equal(mem['sidesavant:stack:9'].epoch, first.epoch);
assert.equal('sidesavant:stack:10' in mem, false);
console.log('  ok  sweep adopts a concurrent manifest and removes a stale epoch manifest');

console.log('\n2 store tests passed.');
