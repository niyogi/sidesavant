#!/usr/bin/env node
// Dependency-free tests for the panel text-protocol parser.
//   node scripts/protocol.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis;
eval(fs.readFileSync(path.join(root, 'extension/common/protocol.js'), 'utf8'));
const P = globalThis.SideSavantProtocol;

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

test('parses and strips an unfenced suggestions block', () => {
  const result = P.parseSuggestions('Here is the gist.\n<suggestions>\n- First\n- Second\n</suggestions>\n');
  assert.equal(result.text, 'Here is the gist.');
  assert.deepEqual(result.suggestions, ['First', 'Second']);
});

test('ignores suggestions inside a Markdown code fence', () => {
  const reply = 'Format:\n\n```html\n<suggestions>\n- First\n- Second\n</suggestions>\n```\n';
  const result = P.parseSuggestions(reply);
  assert.deepEqual(result.suggestions, []);
  assert.equal(result.text, reply.trim());
  assert.equal(P.stripSuggestionBlocks(reply), reply.trim());
});

test('parses and strips an unfenced tool call', () => {
  const result = P.parseToolCall('Sure.\n<tool_call>{"server":"demo","name":"get_weather","arguments":{"city":"Paris"}}</tool_call>\n');
  assert.equal(result.text, 'Sure.');
  assert.deepEqual(result.call, { server: 'demo', name: 'get_weather', arguments: { city: 'Paris' } });
  assert.equal(result.malformed, '');
  assert.equal(result.more, false);
});

test('ignores a tool call inside a Markdown code fence', () => {
  const reply = 'Here is the format:\n\n```json\n<tool_call>{"server":"demo","name":"get_weather","arguments":{"city":"Paris"}}</tool_call>\n```\n';
  const result = P.parseToolCall(reply);
  assert.equal(result.call, null);
  assert.equal(result.malformed, '');
  assert.equal(result.text, reply);
});

test('keeps fenced examples visible while streaming', () => {
  const reply = 'Here is the format:\n\n```json\n<tool_call>{"server":"demo","name":"get_weather","arguments":{}}</tool_call>\n```\n';
  assert.equal(P.visibleStreamText(reply), reply);
  assert.equal(P.visibleStreamText('```html\n<suggestions>\n- First\n'), '```html\n<suggestions>\n- First\n');
});

test('still hides live protocol markers and partial markers while streaming', () => {
  assert.equal(P.visibleStreamText('Answer.\n<tool_call>{"server":"demo"}'), 'Answer.\n');
  assert.equal(P.visibleStreamText('Answer.\n<suggestions>'), 'Answer.\n');
  assert.equal(P.visibleStreamText('Answer.\n<tool_ca'), 'Answer.\n');
});

test('reports a second unfenced tool call but ignores a fenced one', () => {
  const two = '<tool_call>{"server":"a","name":"one","arguments":{}}</tool_call>\n<tool_call>{"server":"b","name":"two","arguments":{}}</tool_call>';
  const parsed = P.parseToolCall(two);
  assert.equal(parsed.more, true);
  assert.equal(parsed.call.name, 'one');
  assert.equal(parsed.text, '');
  const fencedSecond = '<tool_call>{"server":"a","name":"one","arguments":{}}</tool_call>\n```json\n<tool_call>{"server":"b","name":"two","arguments":{}}</tool_call>\n```';
  assert.equal(P.parseToolCall(fencedSecond).more, false);
});

test('handles tilde fences and CRLF fences', () => {
  const tilde = 'Example:\n~~~json\n<tool_call>{"server":"a","name":"b","arguments":{}}</tool_call>\n~~~\n';
  assert.equal(P.parseToolCall(tilde).call, null);
  const crlf = 'Example:\r\n```json\r\n<suggestions>\r\n- One\r\n- Two\r\n</suggestions>\r\n```\r\n';
  assert.deepEqual(P.parseSuggestions(crlf).suggestions, []);
});

test('handles blockquote and indented list fences', () => {
  const quoted = '> ```json\n> <tool_call>{"server":"a","name":"b","arguments":{}}</tool_call>\n> ```\n';
  assert.equal(P.parseToolCall(quoted).call, null);
  const listed = '1. Example:\n\n    ```html\n    <suggestions>\n    - One\n    - Two\n    </suggestions>\n    ```\n';
  assert.deepEqual(P.parseSuggestions(listed).suggestions, []);
});

test('keeps indices aligned when Unicode lowercasing changes length', () => {
  const reply = 'İstanbul is nice. <tool_call>{"server":"a","name":"b","arguments":{}}</tool_call>';
  const parsed = P.parseToolCall(reply);
  assert.deepEqual(parsed.call, { server: 'a', name: 'b', arguments: {} });
  assert.equal(parsed.text, 'İstanbul is nice.');
  assert.equal(
    P.visibleStreamText('İstanbul. <suggestions>\n- One'),
    'İstanbul. '
  );
});

console.log('\n' + passed + ' protocol tests passed.');
