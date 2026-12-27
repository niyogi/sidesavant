#!/usr/bin/env node
// Dependency-free tests for the remote MCP transport.
//   node scripts/mcp.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (relative) => {
  const code = fs.readFileSync(path.join(root, relative), 'utf8');
  eval(code);
};

globalThis.window = globalThis;

function installChrome(initial) {
  const mem = { ...initial };
  globalThis.chrome = {
    runtime: { lastError: null },
    storage: {
      local: {
        get(key, done) { done({ [key]: mem[key] }); },
        set(value, done) { Object.assign(mem, value); done(); },
        remove(key, done) { delete mem[key]; done(); },
      },
    },
  };
  return mem;
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

installChrome({
  'sidesavant:mcpServers': {
    demo: {
      url: 'https://mcp.example.test/http',
      headers: { 'MCP-Protocol-Version': 'stale-configured-version' },
    },
    demo2: { url: 'https://mcp2.example.test/http', headers: {} },
  },
});
load('extension/panel/mcp.js');
const MCP = globalThis.SideSavantMCP;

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

const tools = [
  { name: 'get_weather', annotations: {} },
  { name: 'read_file', annotations: { readOnlyHint: false } },
  { name: 'weather_forecast', annotations: { readOnlyHint: true } },
  { name: 'delete_file', annotations: { readOnlyHint: true, destructiveHint: true } },
];

await test('sends MCP-Protocol-Version after initialize and preserves hint tri-state', async () => {
  const seen = [];
  globalThis.fetch = async (_url, init) => {
    const headers = {};
    for (const [key, value] of Object.entries(init.headers || {})) headers[key.toLowerCase()] = value;
    if ((init.method || 'GET') === 'DELETE') {
      seen.push({
        method: 'DELETE',
        version: headers['mcp-protocol-version'] || null,
        session: headers['mcp-session-id'] || null,
      });
      return new Response('', { status: 204 });
    }
    const body = JSON.parse(init.body);
    seen.push({ method: body.method, version: headers['mcp-protocol-version'] || null, session: headers['mcp-session-id'] || null });
    if (body.method !== 'initialize' && !headers['mcp-protocol-version']) {
      return new Response('Missing MCP-Protocol-Version', { status: 400 });
    }
    if (body.method === 'initialize') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } }, 200, {
        'Mcp-Session-Id': 'sess-1',
      });
    }
    if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
    if (body.method === 'tools/list') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools } });
    }
    if (body.method === 'tools/call') {
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'ok' }] } });
    }
    return jsonResponse({ jsonrpc: '2.0', id: body.id, result: {} });
  };

  const connected = await MCP.connect('demo');
  assert.equal(connected.ok, true);
  const exposed = MCP.getTools().find((tool) => tool.name === 'read_file');
  assert.equal(exposed.readOnly, false);
  const neutral = MCP.getTools().find((tool) => tool.name === 'weather_forecast');
  assert.equal(neutral.readOnly, true);
  const absent = MCP.getTools().find((tool) => tool.name === 'get_weather');
  assert.equal(absent.readOnly, null);
  const destructive = MCP.getTools().find((tool) => tool.name === 'delete_file');
  assert.equal(destructive.destructive, true);

  const called = await MCP.callTool('demo', 'get_weather', {});
  assert.equal(called.ok, true);
  await MCP.disconnect('demo');

  const initialize = seen.find((entry) => entry.method === 'initialize');
  assert.equal(initialize.version, null);
  assert.equal(seen.find((entry) => entry.method === 'notifications/initialized').version, '2025-06-18');
  assert.equal(seen.find((entry) => entry.method === 'tools/list').version, '2025-06-18');
  assert.equal(seen.find((entry) => entry.method === 'tools/call').version, '2025-06-18');
  assert.equal(seen.find((entry) => entry.method === 'tools/call').session, 'sess-1');
  assert.equal(seen.find((entry) => entry.method === 'DELETE').version, '2025-06-18');
  assert.equal(seen.find((entry) => entry.method === 'DELETE').session, 'sess-1');
});

await test('re-initializes on 404 without sending a stale protocol version', async () => {
  let initialized = 0;
  const seen = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const headers = {};
    for (const [key, value] of Object.entries(init.headers || {})) headers[key.toLowerCase()] = value;
    seen.push({ method: body.method, version: headers['mcp-protocol-version'] || null });
    if (body.method === 'initialize') {
      initialized += 1;
      return jsonResponse(
        { jsonrpc: '2.0', id: body.id, result: { protocolVersion: initialized === 1 ? '2025-03-26' : '2025-06-18' } },
        200,
        { 'Mcp-Session-Id': 'sess-' + initialized }
      );
    }
    if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
    if (body.method === 'tools/list') {
      if (initialized === 1) return new Response('', { status: 404 });
      return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { tools: [] } });
    }
    return jsonResponse({ jsonrpc: '2.0', id: body.id, result: {} });
  };

  const connected = await MCP.connect('demo2');
  assert.equal(connected.ok, true);
  assert.equal(initialized, 2);
  const initializeCalls = seen.filter((entry) => entry.method === 'initialize');
  assert.equal(initializeCalls[0].version, null);
  assert.equal(initializeCalls[1].version, null);
  const lists = seen.filter((entry) => entry.method === 'tools/list');
  assert.equal(lists.length, 2);
  assert.equal(lists[0].version, '2025-03-26');
  assert.equal(lists[1].version, '2025-06-18');
});

await test('importJson invalidates the cached session and tool list for an updated server', async () => {
  const seen = [];
  const deleted = [];
  globalThis.fetch = async (url, init) => {
    const headers = {};
    for (const [key, value] of Object.entries(init.headers || {})) headers[key.toLowerCase()] = value;
    if ((init.method || 'GET') === 'DELETE') {
      deleted.push({ url, session: headers['mcp-session-id'] || null });
      return new Response('', { status: 204 });
    }
    const body = JSON.parse(init.body);
    const session = headers['mcp-session-id'] || null;
    seen.push({ url, method: body.method, session });
    if (body.method === 'initialize') {
      return jsonResponse(
        { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } },
        200,
        { 'Mcp-Session-Id': session || (url.includes('old') ? 'old-session' : 'new-session') }
      );
    }
    if (body.method === 'notifications/initialized') return new Response('', { status: 202 });
    if (body.method === 'tools/list') {
      return jsonResponse({
        jsonrpc: '2.0',
        id: body.id,
        result: { tools: [{ name: session === 'old-session' ? 'old_tool' : 'new_tool' }] },
      });
    }
    return jsonResponse({ jsonrpc: '2.0', id: body.id, result: {} });
  };

  const added = await MCP.importJson(JSON.stringify({
    mcpServers: { demo3: { url: 'https://old.test/mcp' } },
  }));
  assert.equal(added.ok, true);
  assert.deepEqual(added.names, ['demo3']);
  assert.equal((await MCP.connect('demo3')).ok, true);
  assert.deepEqual(MCP.getTools().filter((tool) => tool.server === 'demo3').map((tool) => tool.name), ['old_tool']);

  const updated = await MCP.importJson(JSON.stringify({
    mcpServers: { demo3: { url: 'https://new.test/mcp' } },
  }));
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.names, ['demo3']);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(deleted, [{ url: 'https://old.test/mcp', session: 'old-session' }]);
  const mark = seen.length;
  assert.equal((await MCP.connect('demo3')).ok, true);
  assert.equal(seen[mark].method, 'initialize');
  assert.equal(seen[mark].url, 'https://new.test/mcp');
  assert.equal(seen[mark].session, null);
  assert.deepEqual(MCP.getTools().filter((tool) => tool.server === 'demo3').map((tool) => tool.name), ['new_tool']);
});

await test('invalidate drops cached tools for named servers', async () => {
  assert.equal(MCP.getTools().some((tool) => tool.server === 'demo3'), true);
  MCP.invalidate(['demo3']);
  assert.equal(MCP.getTools().some((tool) => tool.server === 'demo3'), false);
});

console.log('\n' + passed + ' MCP tests passed.');
