#!/usr/bin/env node
// Dependency-free tests for the SubQ chat streaming client.
//   node scripts/api.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis;
globalThis.chrome = {
  runtime: { lastError: null },
  storage: {
    local: {
      get(key, done) { done({ [key]: 'test-key' }); },
      set(_value, done) { done(); },
      remove(_key, done) { done(); },
    },
  },
};
eval(fs.readFileSync(path.join(root, 'extension/panel/api.js'), 'utf8'));
const SubQ = globalThis.SubQ;

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ok  ' + name);
  } catch (error) {
    console.error('  FAIL ' + name);
    throw error;
  }
}

const encoder = new TextEncoder();

function sseResponse(stream) {
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

await test('resolves on [DONE] without waiting for the connection to close', async () => {
  globalThis.fetch = async () => sseResponse(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      // Deliberately leave the stream open.
    },
  }));
  const result = await Promise.race([
    SubQ.chatStream({ messages: [] }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('chatStream hung after [DONE]')), 500)),
  ]);
  assert.deepEqual(result, { text: 'Hello', finishReason: '' });
});

await test('flushes a final event at EOF without [DONE]', async () => {
  globalThis.fetch = async () => sseResponse(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}'));
      controller.close();
    },
  }));
  const result = await SubQ.chatStream({ messages: [] });
  assert.equal(result.text, 'Hi');
  assert.equal(result.finishReason, 'stop');
});

await test('still reads a non-streaming JSON response', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: 'Plain answer' }, finish_reason: 'stop' }],
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  const result = await SubQ.chatStream({ messages: [] });
  assert.equal(result.text, 'Plain answer');
  assert.equal(result.finishReason, 'stop');
});

await test('surfaces a stream error event as SubQError', async () => {
  globalThis.fetch = async () => sseResponse(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"error":{"message":"boom"}}\n\n'));
      controller.close();
    },
  }));
  await assert.rejects(
    () => SubQ.chatStream({ messages: [] }),
    (error) => error.name === 'SubQError' && error.code === 'stream_error' && /boom/.test(error.message)
  );
});

function abortableResponse(init) {
  return sseResponse(new ReadableStream({
    start(controller) {
      init.signal.addEventListener('abort', () => {
        controller.error(new DOMException('Aborted', 'AbortError'));
      });
    },
  }));
}

await test('aborts a stalled stream with TimeoutError', async () => {
  globalThis.fetch = async (_url, init) => abortableResponse(init);
  await assert.rejects(
    () => SubQ.chatStream({ messages: [], idleTimeoutMs: 40 }),
    (error) => error.name === 'TimeoutError'
      && error.code === 'timeout'
      && error.status === 0
      && /took too long/.test(error.message)
  );
});

await test('resets the idle timeout as chunks arrive', async () => {
  globalThis.fetch = async () => sseResponse(new ReadableStream({
    start(controller) {
      const send = (text) => controller.enqueue(encoder.encode(text));
      send('data: {"choices":[{"delta":{"content":"A"}}]}\n\n');
      setTimeout(() => send('data: {"choices":[{"delta":{"content":"B"}}]}\n\n'), 80);
      setTimeout(() => send('data: {"choices":[{"delta":{"content":"C"}}]}\n\n'), 160);
      setTimeout(() => send('data: [DONE]\n\n'), 240);
    },
  }));
  const result = await SubQ.chatStream({ messages: [], idleTimeoutMs: 200 });
  assert.deepEqual(result, { text: 'ABC', finishReason: '' });
});

await test('caller abort still surfaces AbortError, not TimeoutError', async () => {
  const outer = new AbortController();
  globalThis.fetch = async (_url, init) => abortableResponse(init);
  setTimeout(() => outer.abort(), 30);
  await assert.rejects(
    () => SubQ.chatStream({ messages: [], signal: outer.signal, idleTimeoutMs: 5000 }),
    (error) => error.name === 'AbortError'
  );
});

console.log('\n' + passed + ' API tests passed.');
