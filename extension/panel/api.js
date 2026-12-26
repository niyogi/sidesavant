// SubQ client for the SideSavant panel.
//
// Two models, one key:
//   • SubQ Savant 1.4  → /v1/chat/completions (streaming) for the conversation
//   • SubQ Snap 1.3    → /v1/systemone (typed decisions) for quick actions
//
// Calls are made from the panel, an extension page, so the request origin is
// the extension itself and the manifest's api.subq.ai host permission applies.
// The key never leaves this browser except as the Authorization header.

(() => {
  const BASE = 'https://api.subq.ai/v1';
  const CHAT_MODEL = 'subq-savant-1.4';
  const SNAP_MODEL = 'subq-snap-1.3';
  const KEY_STORAGE = 'sidesavant:apiKey';
  const CHAT_IDLE_TIMEOUT_MS = 90000;

  class SubQError extends Error {
    constructor(message, status, code) {
      super(message || 'SubQ request failed');
      this.name = 'SubQError';
      this.status = status || 0;
      this.code = code || '';
    }
  }

  function storageGet(key) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(key, (got) => {
          void chrome.runtime.lastError;
          resolve(got && got[key] != null ? got[key] : null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  function storageSet(key, value) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set({ [key]: value }, () => {
          resolve(!chrome.runtime.lastError);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  function storageRemove(key) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.remove(key, () => {
          resolve(!chrome.runtime.lastError);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  async function getApiKey() {
    const key = await storageGet(KEY_STORAGE);
    return typeof key === 'string' ? key.trim() : '';
  }

  async function setApiKey(key) {
    const value = String(key || '').trim();
    if (!value) return storageRemove(KEY_STORAGE);
    return storageSet(KEY_STORAGE, value);
  }

  async function readError(response) {
    try {
      const data = await response.json();
      const detail = data && data.detail;
      if (detail && typeof detail === 'object' && detail.message) return detail.message;
      if (typeof detail === 'string') return detail;
      if (data && data.error) {
        if (typeof data.error === 'string') return data.error;
        if (data.error.message) return data.error.message;
      }
      if (data && data.message) return data.message;
    } catch (_) {
      /* not JSON */
    }
    return response.statusText || ('HTTP ' + response.status);
  }

  async function verifyKey(key) {
    const value = String(key || '').trim();
    if (!value) return { ok: false, status: 0, message: 'Enter a key first.' };
    try {
      const response = await fetch(BASE + '/models', {
        headers: { Authorization: 'Bearer ' + value },
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok) return { ok: true, status: response.status, message: 'Key verified.' };
      return { ok: false, status: response.status, message: await readError(response) };
    } catch (error) {
      return { ok: false, status: 0, message: 'Could not reach SubQ: ' + (error.message || 'network error') };
    }
  }

  // Streams an assistant reply. onDelta receives visible text only; reasoning
  // tokens are reported separately so the panel can show a quiet "thinking"
  // state without printing the model's scratchpad.
  async function chatStream({ messages, signal, onDelta, onReasoning, idleTimeoutMs = CHAT_IDLE_TIMEOUT_MS }) {
    const key = await getApiKey();
    if (!key) throw new SubQError('Add your SubQ API key to start.', 401, 'missing_key');
    const idleMs = Number(idleTimeoutMs) > 0 ? Number(idleTimeoutMs) : CHAT_IDLE_TIMEOUT_MS;

    const idleController = new AbortController();
    let idleTimer = null;
    let idleExpired = false;
    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const resetIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => {
        idleExpired = true;
        try { idleController.abort(); } catch (_) { /* noop */ }
      }, idleMs);
    };
    const requestSignal = signal ? AbortSignal.any([signal, idleController.signal]) : idleController.signal;
    const timeoutError = () => {
      const error = new SubQError('SubQ took too long to answer. Try again.', 0, 'timeout');
      error.name = 'TimeoutError';
      return error;
    };

    resetIdle();
    try {
      const response = await fetch(BASE + '/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + key,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: CHAT_MODEL,
          messages,
          stream: true,
        }),
        signal: requestSignal,
      });
      if (idleExpired) throw timeoutError();
      resetIdle();

      if (!response.ok) {
        throw new SubQError(await readError(response), response.status);
      }

      const contentType = response.headers.get('content-type') || '';
      if (!response.body || !contentType.includes('event-stream')) {
        // A non-streaming response is still a valid answer.
        let data;
        try {
          data = await response.json();
        } catch (_) {
          throw new SubQError('SubQ returned an unexpected response.', response.status);
        }
        if (data && data.error) {
          throw new SubQError(data.error.message || 'SubQ returned an error.', response.status);
        }
        const choice = data?.choices?.[0];
        const text = choice?.message?.content || data?.output_text || '';
        if (text && onDelta) onDelta(text);
        return { text, finishReason: (choice && choice.finish_reason) || '' };
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let full = '';
      let finishReason = '';
      let completed = false;

      const handleLine = (rawLine) => {
        const line = rawLine.replace(/\r$/, '');
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload) return;
        if (payload === '[DONE]') {
          completed = true;
          return;
        }
        let event;
        try {
          event = JSON.parse(payload);
        } catch (_) {
          return;
        }
        if (event && event.error) {
          throw new SubQError(event.error.message || 'SubQ stream error', 0, 'stream_error');
        }
        const choice = event?.choices?.[0];
        // finish_reason often arrives on its own final chunk, with no delta.
        if (choice && choice.finish_reason) finishReason = choice.finish_reason;
        const delta = choice?.delta;
        if (!delta) return;
        if (delta.reasoning && onReasoning) onReasoning(delta.reasoning);
        if (delta.content) {
          full += delta.content;
          if (onDelta) onDelta(delta.content);
        }
      };

      try {
        while (!completed) {
          const { done, value } = await reader.read();
          if (done) break;
          resetIdle();
          buffer += decoder.decode(value, { stream: true });
          let newline;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            handleLine(line);
            if (completed) break;
          }
        }
        if (!completed) {
          // Flush a final event that arrived without a trailing newline.
          buffer += decoder.decode();
          for (const line of buffer.split('\n')) {
            handleLine(line);
            if (completed) break;
          }
        }
      } finally {
        try { await reader.cancel(); } catch (_) { /* already closed or aborted */ }
      }

      return { text: full, finishReason };
    } catch (error) {
      if (idleExpired && !(signal && signal.aborted)) throw timeoutError();
      throw error;
    } finally {
      clearIdle();
    }
  }

  // A single non-streaming completion. The browser-use planner needs a
  // schema-validated JSON object more than it needs token-by-token display.
  async function complete({ messages, response_format, signal, max_tokens }) {
    const key = await getApiKey();
    if (!key) throw new SubQError('Add your SubQ API key to start.', 401, 'missing_key');

    const body = { model: CHAT_MODEL, messages };
    if (response_format) body.response_format = response_format;
    if (max_tokens) body.max_tokens = max_tokens;

    const response = await fetch(BASE + '/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok) throw new SubQError(await readError(response), response.status);

    let data;
    try {
      data = await response.json();
    } catch (_) {
      throw new SubQError('SubQ returned an unexpected response.', response.status);
    }
    if (data && data.error) throw new SubQError(data.error.message || 'SubQ returned an error.', response.status);
    const choice = data && data.choices && data.choices[0];
    if (!choice) throw new SubQError('SubQ returned no answer.', response.status);
    if (choice.message && choice.message.refusal) throw new SubQError(String(choice.message.refusal), response.status, 'refusal');
    if (choice.finish_reason === 'length') throw new SubQError('The answer was cut off before it finished.', response.status, 'truncated');
    return {
      text: (choice.message && choice.message.content) || '',
      usage: data.usage || null,
      finishReason: choice.finish_reason || '',
    };
  }

  // One typed decision request. `questions` is the Decisions API object:
  // { name: { type: 'noul'|'choice'|'score', instructions, criteria } }.
  async function snap({ state, questions, signal }) {
    const key = await getApiKey();
    if (!key) throw new SubQError('Add your SubQ API key to start.', 401, 'missing_key');

    const response = await fetch(BASE + '/systemone', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: SNAP_MODEL, state, questions }),
      signal,
    });

    if (!response.ok) {
      throw new SubQError(await readError(response), response.status);
    }
    try {
      return await response.json();
    } catch (_) {
      throw new SubQError('SubQ returned an unexpected response.', response.status);
    }
  }

  // globalThis is window in an extension page and the worker global in the
  // service worker, which imports this file for background Snap calls.
  globalThis.SubQ = {
    BASE,
    CHAT_MODEL,
    SNAP_MODEL,
    KEY_STORAGE,
    CHAT_IDLE_TIMEOUT_MS,
    SubQError,
    getApiKey,
    setApiKey,
    verifyKey,
    chatStream,
    complete,
    snap,
  };
})();
