// SideSavant remote MCP transport.
//
// Talks to user-configured MCP servers over Streamable HTTP: JSON-RPC 2.0
// POSTed to the server url, carrying the configured headers plus a JSON
// content type and an SSE-capable Accept. Both response shapes are read: a
// plain JSON body and a text/event-stream body.
//
// Configuration lives in chrome.storage.local under 'sidesavant:mcpServers':
//
//   { "name": { "url": "https://...", "headers": { "Authorization": "..." } } }
//
// Header values are secrets. They are sent to their own server and nowhere
// else; this file never logs them, and importJson() reports only counts and
// server names. Sessions (Mcp-Session-Id) are kept in memory only.
//
// Everything degrades quietly: missing storage resolves to an empty config,
// and one dead server never stops the others from connecting.

(() => {
  'use strict';

  const STORAGE_KEY = 'sidesavant:mcpServers';
  const PROTOCOL_VERSION = '2025-06-18';
  const CLIENT_NAME = 'SideSavant';
  const CLIENT_VERSION = '0.1.0';
  const TIMEOUT_MS = 15000;

  // name -> { sessionId, protocolVersion, initialized, tools }
  const sessions = new Map();
  let requestId = 0;

  // ── Small utilities ──────────────────────────────────────────────────────

  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const asText = (value) => (value == null ? '' : String(value));

  function nextId() {
    requestId += 1;
    return requestId;
  }

  function errorText(error, fallback) {
    if (typeof error === 'string' && error) return error;
    if (error && typeof error.message === 'string' && error.message) return error.message;
    return fallback || 'MCP request failed.';
  }

  function isHttpUrl(value) {
    return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
  }

  function headerOf(response, name) {
    try {
      if (response && response.headers && typeof response.headers.get === 'function') {
        return response.headers.get(name) || '';
      }
    } catch (_) { /* no headers in a stripped test double */ }
    return '';
  }

  // ── chrome.storage.local ─────────────────────────────────────────────────

  function storageArea() {
    try {
      return chrome && chrome.storage && chrome.storage.local ? chrome.storage.local : null;
    } catch (_) {
      return null;
    }
  }

  function storageGet(key) {
    return new Promise((resolve) => {
      const area = storageArea();
      if (!area) return resolve(null);
      try {
        area.get(key, (got) => {
          try { void chrome.runtime.lastError; } catch (_) { /* no runtime in tests */ }
          resolve(got && got[key] != null ? got[key] : null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function storageSet(key, value) {
    return new Promise((resolve) => {
      const area = storageArea();
      if (!area) return resolve(false);
      try {
        area.set({ [key]: value }, () => {
          let failed = false;
          try { failed = Boolean(chrome.runtime.lastError); } catch (_) { failed = false; }
          resolve(!failed);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  function storageRemove(key) {
    return new Promise((resolve) => {
      const area = storageArea();
      if (!area) return resolve(false);
      try {
        area.remove(key, () => {
          let failed = false;
          try { failed = Boolean(chrome.runtime.lastError); } catch (_) { failed = false; }
          resolve(!failed);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  async function load() {
    const raw = await storageGet(STORAGE_KEY);
    return isObject(raw) ? raw : {};
  }

  function save(config) {
    if (!isObject(config)) return Promise.resolve(false);
    return storageSet(STORAGE_KEY, config);
  }

  // ── Import ───────────────────────────────────────────────────────────────

  // Returns { server } or { error }. Error text names the server and what is
  // wrong; it never echoes the entry, so a pasted token cannot reach the UI.
  function validateServer(name, entry) {
    const label = name ? '"' + name + '"' : '(unnamed)';
    if (!name || !String(name).trim()) return { error: 'Every MCP server needs a name.' };
    if (!isObject(entry)) return { error: 'Server ' + label + ' must be an object.' };
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (!isHttpUrl(url)) return { error: 'Server ' + label + ' needs an http(s) url.' };
    const headers = {};
    if (entry.headers != null) {
      if (!isObject(entry.headers)) {
        return { error: 'Server ' + label + ' headers must be an object of strings.' };
      }
      for (const [key, value] of Object.entries(entry.headers)) {
        if (typeof value !== 'string') {
          return { error: 'Server ' + label + ' has a header that is not a string.' };
        }
        headers[key] = value;
      }
    }
    return { server: { url, headers } };
  }

  async function importJson(text) {
    let parsed;
    try {
      parsed = JSON.parse(asText(text));
    } catch (_) {
      return { ok: false, added: 0, error: 'Could not parse the pasted JSON.' };
    }

    let map = parsed;
    if (isObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'mcpServers')) {
      if (!isObject(parsed.mcpServers)) {
        return { ok: false, added: 0, error: '"mcpServers" must be an object.' };
      }
      map = parsed.mcpServers;
    }
    if (!isObject(map)) {
      return { ok: false, added: 0, error: 'Expected an object of MCP servers.' };
    }

    const incoming = {};
    for (const [name, entry] of Object.entries(map)) {
      const checked = validateServer(name, entry);
      if (checked.error) return { ok: false, added: 0, error: checked.error };
      incoming[name] = checked.server;
    }
    const added = Object.keys(incoming).length;
    if (!added) return { ok: false, added: 0, error: 'No MCP servers found.' };

    const previous = await load();
    const names = Object.keys(incoming);
    const merged = { ...previous, ...incoming };
    if (!(await save(merged))) {
      return { ok: false, added: 0, error: 'Could not save MCP servers.' };
    }
    // The URL, headers, or tool set may have changed for an existing name:
    // drop its cached handshake and tool list so the panel reconnects fresh,
    // and best-effort close the abandoned server-side session.
    for (const name of names) {
      const oldState = sessions.get(name);
      const oldEntry = isObject(previous[name]) ? previous[name] : null;
      sessions.delete(name);
      if (oldState && oldState.sessionId && oldEntry && isHttpUrl(oldEntry.url)) {
        void deleteSession(oldEntry, oldState.sessionId, oldState.protocolVersion);
      }
    }
    return { ok: true, added, names };
  }

  // ── Transport ────────────────────────────────────────────────────────────

  function configSignature(entry) {
    const headers = entry && isObject(entry.headers) ? entry.headers : {};
    const pairs = Object.keys(headers)
      .sort()
      .map((key) => [key.toLowerCase(), headers[key]]);
    return String((entry && entry.url) || '') + '\n' + JSON.stringify(pairs);
  }

  // Keep no cached handshake or tool list for the named servers. Other panels
  // call this from chrome.storage.onChanged when the shared config changes.
  function invalidate(names) {
    const list = Array.isArray(names)
      ? names
      : (names == null ? Array.from(sessions.keys()) : [names]);
    for (const name of list) sessions.delete(String(name));
  }

  // The stored entry, normalized. null means the server is gone or unusable.
  async function serverConfig(name) {
    const config = await load();
    const entry = config[name];
    if (!isObject(entry)) return null;
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (!isHttpUrl(url)) return null;
    const headers = {};
    if (isObject(entry.headers)) {
      for (const [key, value] of Object.entries(entry.headers)) {
        if (typeof value === 'string') headers[key] = value;
      }
    }
    return { url, headers };
  }

  // Configured headers first, then the ones the transport owns. Header names
  // are case-insensitive, so a configured "content-type" is replaced, not
  // duplicated next to "Content-Type".
  function buildHeaders(entry, state, json) {
    const out = {};
    const put = (key, value) => {
      const lower = key.toLowerCase();
      for (const existing of Object.keys(out)) {
        if (existing.toLowerCase() === lower) delete out[existing];
      }
      out[key] = value;
    };
    const configured = entry && isObject(entry.headers) ? entry.headers : {};
    for (const [key, value] of Object.entries(configured)) {
      if (key && typeof value === 'string') put(key, value);
    }
    // The protocol version is transport-owned: a configured or stale value
    // must never reach initialize, and the negotiated value is added below.
    for (const key of Object.keys(out)) {
      if (key.toLowerCase() === 'mcp-protocol-version') delete out[key];
    }
    if (json) {
      put('Content-Type', 'application/json');
      put('Accept', 'application/json, text/event-stream');
    }
    if (state && state.sessionId) put('Mcp-Session-Id', state.sessionId);
    if (state && state.protocolVersion) put('MCP-Protocol-Version', state.protocolVersion);
    return out;
  }

  function stateFor(name) {
    let state = sessions.get(name);
    if (!state) {
      state = { sessionId: '', protocolVersion: '', initialized: false, tools: [], configKey: '' };
      sessions.set(name, state);
    }
    return state;
  }

  // One message out of a JSON or SSE body. Notifications are ignored; the
  // first response (matching id, or the only result/error) wins.
  function pickMessage(data, id) {
    const list = Array.isArray(data) ? data : [data];
    let fallback = null;
    for (const item of list) {
      if (!isObject(item)) continue;
      if (item.id === id) return item;
      if (!fallback && (item.result !== undefined || item.error !== undefined)) fallback = item;
    }
    return fallback;
  }

  async function readSseMessage(response, id) {
    const body = response && response.body;
    if (!body || typeof body.getReader !== 'function') {
      // A test double without a stream: read its text and treat it as SSE.
      try {
        const text = typeof response.text === 'function' ? await response.text() : '';
        for (const block of String(text).split(/\n\n+/)) {
          const data = block.split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''))
            .join('\n');
          if (!data) continue;
          try {
            const message = pickMessage(JSON.parse(data), id);
            if (message) return message;
          } catch (_) { /* not JSON, keep reading */ }
        }
      } catch (_) { /* no body */ }
      return null;
    }

    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines = [];

    const flush = () => {
      if (!dataLines.length) return null;
      const raw = dataLines.join('\n');
      dataLines = [];
      try {
        return pickMessage(JSON.parse(raw), id);
      } catch (_) {
        return null;
      }
    };

    const handleLine = (rawLine) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line === '') return flush();
      if (line.startsWith(':')) return null;
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      return null;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          const message = handleLine(line);
          if (message) return message;
        }
      }
      buffer += decoder.decode();
      if (buffer) {
        const message = handleLine(buffer);
        if (message) return message;
      }
      return flush();
    } finally {
      try { await reader.cancel(); } catch (_) { /* already closed */ }
    }
  }

  async function readMessage(response, id) {
    const contentType = headerOf(response, 'content-type').toLowerCase();
    if (contentType.includes('text/event-stream')) return readSseMessage(response, id);

    let data = null;
    try {
      if (typeof response.json === 'function') {
        data = await response.json();
      } else if (typeof response.text === 'function') {
        const text = await response.text();
        if (text && text.trim()) data = JSON.parse(text);
      }
    } catch (_) {
      return null;
    }
    return pickMessage(data, id);
  }

  // A short, header-free reason from an error response.
  async function errorDetail(response) {
    try {
      const text = typeof response.text === 'function' ? await response.text() : '';
      if (!text) return '';
      let data;
      try { data = JSON.parse(text); } catch (_) { return ''; }
      const error = data && data.error;
      const detail = (error && (error.message || error)) || (data && data.message) || '';
      return typeof detail === 'string' ? detail.slice(0, 200) : '';
    } catch (_) {
      return '';
    }
  }

  function jrpcError(error) {
    if (typeof error === 'string') return error;
    if (error && typeof error.message === 'string' && error.message) return error.message;
    return 'MCP request failed.';
  }

  // POSTs one JSON-RPC message. Resolves { result } on a response,
  // { notFound: true } for a 404 (the caller decides whether to re-initialize),
  // and throws for everything else.
  async function post(name, payload, options) {
    const opts = options || {};
    const entry = await serverConfig(name);
    if (!entry) throw new Error('Server "' + name + '" is not configured.');

    const state = opts.state || stateFor(name);
    // A config change (or another panel's in-flight reconnect) invalidates the
    // old state. Never send its session id to a newly configured server.
    if (sessions.get(name) !== state) {
      throw new Error('The MCP server configuration changed.');
    }
    const signature = configSignature(entry);
    if (state.configKey && state.configKey !== signature) {
      throw new Error('The MCP server configuration changed.');
    }
    if (!state.configKey) state.configKey = signature;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      let response;
      try {
        response = await fetch(entry.url, {
          method: 'POST',
          headers: buildHeaders(entry, state, true),
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (error) {
        if (error && error.name === 'AbortError') throw error;
        throw new Error('Could not reach the MCP server.');
      }

      const sessionId = headerOf(response, 'Mcp-Session-Id');
      if (sessionId) state.sessionId = sessionId;

      const status = Number(response.status) || 0;
      if (status === 404) {
        try { await response.text(); } catch (_) { /* drain */ }
        return { notFound: true };
      }
      if (status >= 400) {
        const detail = await errorDetail(response);
        throw new Error('MCP server error (HTTP ' + status + ')' + (detail ? ': ' + detail : ''));
      }

      if (opts.notify) {
        try { await response.text(); } catch (_) { /* a notification may have no body */ }
        return { ok: true, result: null };
      }

      const message = await readMessage(response, payload.id);
      if (!message) throw new Error('MCP server returned no response.');
      if (message.error) throw new Error(jrpcError(message.error));
      return { ok: true, result: message.result };
    } catch (error) {
      if (error && error.name === 'AbortError') throw new Error('MCP request timed out.');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  // ── Handshake ────────────────────────────────────────────────────────────

  async function initialize(name, state) {
    state.sessionId = '';
    state.protocolVersion = '';
    state.initialized = false;

    const response = await post(name, {
      jsonrpc: '2.0',
      id: nextId(),
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
      },
    }, { state });

    if (response.notFound) throw new Error('MCP server not found (HTTP 404).');
    const result = isObject(response.result) ? response.result : {};
    state.protocolVersion = typeof result.protocolVersion === 'string'
      ? result.protocolVersion
      : PROTOCOL_VERSION;
    state.initialized = true;

    await post(name, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }, { state, notify: true });
  }

  // A request with one re-initialize allowed when the server forgot the
  // session (404). The retry cannot re-initialize again, so a permanently
  // wrong url still fails instead of looping.
  async function rpc(name, method, params, state, canReinitialize) {
    const response = await post(name, {
      jsonrpc: '2.0',
      id: nextId(),
      method,
      params: params || {},
    }, { state });

    if (response.notFound) {
      if (canReinitialize && state.initialized) {
        await initialize(name, state);
        return rpc(name, method, params, state, false);
      }
      throw new Error('MCP server not found (HTTP 404).');
    }
    return response.result;
  }

  // ── Tools ────────────────────────────────────────────────────────────────

  function normalizeTool(server, tool) {
    if (!isObject(tool) || typeof tool.name !== 'string' || !tool.name) return null;
    return {
      server,
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      inputSchema: isObject(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} },
      annotations: isObject(tool.annotations) ? tool.annotations : {},
    };
  }

  async function connect(name) {
    const server = asText(name);
    if (!server) return { ok: false, tools: [], error: 'Name a server first.' };
    const state = stateFor(server);

    try {
      if (!state.initialized) await initialize(server, state);
      const result = await rpc(server, 'tools/list', {}, state, true);
      const list = result && Array.isArray(result.tools) ? result.tools : [];
      const tools = [];
      for (const tool of list) {
        const normalized = normalizeTool(server, tool);
        if (normalized) tools.push(normalized);
      }
      state.tools = tools;
      return { ok: true, tools, error: '' };
    } catch (error) {
      // A failed connection exposes no half-learned tools.
      state.tools = [];
      return { ok: false, tools: [], error: errorText(error, 'Could not connect to the MCP server.') };
    }
  }

  async function connectAll() {
    const config = await load();
    const names = Object.keys(config);
    return Promise.all(names.map(async (name) => {
      const result = await connect(name);
      return { server: name, ok: result.ok, tools: result.tools, error: result.error };
    }));
  }

  function getTools() {
    const out = [];
    for (const state of sessions.values()) {
      for (const tool of state.tools || []) {
        const annotations = isObject(tool.annotations) ? tool.annotations : {};
        out.push({
          server: tool.server,
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          // MCP hints are advisory and untrusted: keep an explicit boolean
          // readOnlyHint (so an explicit false is not lost) and a strict
          // destructive hint. The panel only lets them increase caution, never
          // whitelist a tool; nothing else from annotations is forwarded.
          readOnly: typeof annotations.readOnlyHint === 'boolean' ? annotations.readOnlyHint : null,
          destructive: annotations.destructiveHint === true,
        });
      }
    }
    return out;
  }

  // Best-effort DELETE of the server-side session. No body, no response use.
  async function deleteSession(entry, sessionId, protocolVersion) {
    const url = entry && isHttpUrl(entry.url) ? entry.url.trim() : '';
    if (!url || !sessionId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      await fetch(url, {
        method: 'DELETE',
        headers: buildHeaders(entry, { sessionId, protocolVersion }, false),
        signal: controller.signal,
      });
    } catch (_) {
      /* the session may already be gone, or the server may not support DELETE */
    } finally {
      clearTimeout(timer);
    }
  }

  async function disconnect(name) {
    const server = asText(name);
    const state = sessions.get(server);
    sessions.delete(server);

    let entry = null;
    try {
      const config = await load();
      entry = isObject(config[server]) ? config[server] : null;
      if (Object.prototype.hasOwnProperty.call(config, server)) {
        const next = { ...config };
        delete next[server];
        if (Object.keys(next).length) await save(next);
        else await storageRemove(STORAGE_KEY);
      }
    } catch (_) { /* storage is best-effort; the in-memory drop already happened */ }

    if (state && state.sessionId && entry) {
      await deleteSession(entry, state.sessionId, state.protocolVersion);
    }
  }

  async function callTool(server, name, args) {
    const target = asText(server);
    const tool = asText(name);
    if (!target || !tool) {
      return { ok: false, content: [{ type: 'text', text: 'Name a server and a tool.' }], isError: true };
    }

    try {
      let state = sessions.get(target);
      if (!state || !state.initialized) {
        const connected = await connect(target);
        if (!connected.ok) {
          return {
            ok: false,
            content: [{ type: 'text', text: connected.error || 'Could not connect to the MCP server.' }],
            isError: true,
          };
        }
        state = sessions.get(target);
      }
      if (!state) throw new Error('The MCP server is not connected.');

      const result = await rpc(target, 'tools/call', {
        name: tool,
        arguments: isObject(args) ? args : {},
      }, state, true);

      const content = result && Array.isArray(result.content) ? result.content : [];
      return { ok: true, content, isError: Boolean(result && result.isError) };
    } catch (error) {
      return {
        ok: false,
        content: [{ type: 'text', text: errorText(error, 'The MCP tool call failed.') }],
        isError: true,
      };
    }
  }

  // ── Public API ──────────────────────────────────────────────────────────

  const api = {
    load,
    save,
    importJson,
    connect,
    disconnect,
    invalidate,
    connectAll,
    getTools,
    callTool,
  };

  const root = typeof window !== 'undefined' ? window : globalThis;
  root.SideSavantMCP = api;
})();
