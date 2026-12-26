#!/usr/bin/env node
// Dependency-free tests for the service worker's storage hygiene.
//   node scripts/background.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const now = Date.now();

globalThis.self = globalThis;
globalThis.self.indexedDB = null;
globalThis.importScripts = () => {};

const mem = {
  local: {
    'sidesavant:actvalue:expired': { value: 'expired-secret', at: now - 120000 },
    'sidesavant:actvalue:fresh': { value: 'fresh-secret', at: now },
    'sidesavant:history': [],
  },
  session: {
    'sidesavant:harvestSeen:1': JSON.stringify({ runId: 'live', count: 1 }),
    'sidesavant:harvestSeen:777': JSON.stringify({ runId: 'dead', count: 1 }),
  },
};

function storageArea(name) {
  return {
    get(keys, callback) {
      const all = mem[name];
      let value;
      if (keys == null) value = { ...all };
      else if (Array.isArray(keys)) {
        value = {};
        for (const key of keys) if (key in all) value[key] = all[key];
      } else if (typeof keys === 'string') {
        value = {};
        if (keys in all) value[keys] = all[keys];
      } else {
        value = { ...all };
      }
      if (typeof callback === 'function') {
        callback(value);
        return;
      }
      return Promise.resolve(value);
    },
    set(values, callback) {
      Object.assign(mem[name], values);
      if (typeof callback === 'function') {
        callback();
        return;
      }
      return Promise.resolve();
    },
    remove(keys, callback) {
      for (const key of (Array.isArray(keys) ? keys : [keys])) delete mem[name][key];
      if (typeof callback === 'function') {
        callback();
        return;
      }
      return Promise.resolve();
    },
  };
}

const removedListeners = [];
globalThis.chrome = {
  runtime: {
    id: 'testid',
    lastError: null,
    getURL: (relative) => 'chrome-extension://testid/' + relative,
    setUninstallURL: () => {},
    onInstalled: { addListener() {} },
    onMessage: { addListener() {} },
  },
  storage: {
    local: storageArea('local'),
    session: storageArea('session'),
    onChanged: { addListener() {} },
  },
  action: { onClicked: { addListener() {} } },
  commands: { onCommand: { addListener() {} } },
  tabs: {
    query: async () => [{ id: 1 }],
    onRemoved: { addListener(fn) { removedListeners.push(fn); } },
    create: async () => ({}),
    get: async () => ({}),
    sendMessage: async () => ({}),
  },
};

eval(fs.readFileSync(path.join(root, 'extension/background/background.js'), 'utf8'));

async function waitFor(check, label, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for ' + label);
}

// 1. The boot sweep drops expired staged values and harvest watermarks for tabs
// that no longer exist, while keeping fresh values and live tabs.
await waitFor(
  () => !('sidesavant:actvalue:expired' in mem.local)
    && !('sidesavant:harvestSeen:777' in mem.session),
  'boot sweep'
);
assert.equal('sidesavant:actvalue:fresh' in mem.local, true);
assert.equal('sidesavant:harvestSeen:1' in mem.session, true);
console.log('  ok  boot sweep removes expired staged values and dead harvest watermarks');

// 2. Closing a tab removes its staged values immediately (even before 60 s) and
// its harvest watermark, without touching another tab's fresh state.
mem.local['sidesavant:actvalue:owned'] = { value: 'owned-secret', at: Date.now(), tabId: '42' };
mem.local['sidesavant:actvalue:other'] = { value: 'other-secret', at: Date.now(), tabId: '99' };
mem.session['sidesavant:harvestSeen:42'] = JSON.stringify({ runId: 'closing', count: 1 });
mem.session['sidesavant:harvestSeen:99'] = JSON.stringify({ runId: 'other', count: 1 });
for (const listener of removedListeners) listener(42);

await waitFor(
  () => !('sidesavant:actvalue:owned' in mem.local)
    && !('sidesavant:harvestSeen:42' in mem.session),
  'closed-tab cleanup'
);
assert.equal('sidesavant:actvalue:other' in mem.local, true);
assert.equal('sidesavant:actvalue:fresh' in mem.local, true);
assert.equal('sidesavant:harvestSeen:99' in mem.session, true);
console.log('  ok  tab close removes staged values and harvest watermark for that tab only');

console.log('\n2 background tests passed.');
