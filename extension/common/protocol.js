// Pure parsing for the panel's text protocol.
//
// Savant ends a reply with protocol blocks: <suggestions>…</suggestions> for
// clickable next replies and <tool_call>…</tool_call> for an MCP tool call.
// The blocks are held out of the transcript while streaming, parsed when the
// reply settles, and stripped before the turn is sent back to the model.
//
// Markdown code fences are prose examples, never live protocol: markers inside
// them are ignored and their text is preserved.
//
// Loaded by panel.html before panel.js and by scripts/protocol.test.mjs.

(() => {
  const SUGGESTIONS_OPEN = '<suggestions>';
  const SUGGESTIONS_CLOSE = '</suggestions>';
  const SUGGESTIONS_MAX = 4;
  const TOOL_CALL_OPEN = '<tool_call>';
  const TOOL_CALL_CLOSE = '</tool_call>';

  // Fenced code blocks are prose examples, never live protocol. Mask each
  // fenced line with spaces of the same length so marker indices still line up
  // with the original string. An unclosed fence masks to the end, which also
  // keeps streaming output from flashing a marker inside an open code block.
  function maskFencedCode(text) {
    const source = String(text == null ? '' : text);
    const lines = source.split('\n');
    let fenceChar = '';
    let fenceSize = 0;
    return lines.map((line) => {
      if (fenceChar) {
        const masked = ' '.repeat(line.length);
        // Fences may sit in blockquotes or indented list items.
        const close = line.match(/^\s*(?:>\s*)*(`{3,}|~{3,})\s*$/);
        if (close && close[1][0] === fenceChar && close[1].length >= fenceSize) {
          fenceChar = '';
          fenceSize = 0;
        }
        return masked;
      }
      const open = line.match(/^\s*(?:>\s*)*(`{3,}|~{3,})/);
      if (open) {
        fenceChar = open[1][0];
        fenceSize = open[1].length;
        return ' '.repeat(line.length);
      }
      return line;
    }).join('\n');
  }

  // Lowercase only ASCII letters so indices into the masked string stay valid
  // for the original string (Unicode case folding can change string length).
  function asciiLower(value) {
    return String(value == null ? '' : value).replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  }

  function findOutsideFences(text, pattern) {
    const masked = maskFencedCode(text);
    const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g';
    const regex = new RegExp(pattern.source, flags);
    const matches = [];
    let match;
    while ((match = regex.exec(masked))) {
      matches.push({ index: match.index, length: match[0].length });
      if (!match[0].length) regex.lastIndex += 1;
    }
    return matches;
  }

  function removeRanges(text, matches) {
    if (!matches.length) return text;
    let out = '';
    let cursor = 0;
    for (const match of matches) {
      if (match.index < cursor) continue;
      out += text.slice(cursor, match.index);
      cursor = match.index + match.length;
    }
    return out + text.slice(cursor);
  }

  function parseSuggestions(text) {
    const raw = String(text == null ? '' : text);
    const matches = findOutsideFences(raw, /<suggestions>[\s\S]*?<\/suggestions>/gi);
    if (!matches.length) {
      // A cut-off answer can end mid-block. Keep the prose, drop the marker.
      return { text: visibleStreamText(raw).trim(), suggestions: [] };
    }
    const last = matches[matches.length - 1];
    const inner = raw.slice(
      last.index + SUGGESTIONS_OPEN.length,
      last.index + last.length - SUGGESTIONS_CLOSE.length
    );
    const suggestions = inner
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
      .filter(Boolean)
      .filter((item, index, list) => list.indexOf(item) === index)
      .slice(0, SUGGESTIONS_MAX);
    const prose = removeRanges(raw, matches).trim();
    return { text: prose, suggestions: suggestions.length >= 2 ? suggestions : [] };
  }

  function stripSuggestionBlocks(text) {
    const raw = String(text == null ? '' : text);
    return removeRanges(raw, findOutsideFences(raw, /<suggestions>[\s\S]*?<\/suggestions>/gi)).trim();
  }

  // While the answer streams, hold back a protocol block and any tail that
  // could still become its opening tag, so it never flashes in the transcript.
  function hideProtocolBlock(text, marker) {
    const source = String(text == null ? '' : text);
    const needle = asciiLower(marker);
    const lower = asciiLower(maskFencedCode(source));
    const at = lower.indexOf(needle);
    if (at >= 0) return source.slice(0, at);
    const max = Math.min(source.length, needle.length - 1);
    for (let length = max; length > 0; length -= 1) {
      if (needle.startsWith(lower.slice(-length))) {
        return source.slice(0, source.length - length);
      }
    }
    return source;
  }

  function visibleStreamText(raw) {
    let text = String(raw == null ? '' : raw);
    text = hideProtocolBlock(text, SUGGESTIONS_OPEN);
    text = hideProtocolBlock(text, TOOL_CALL_OPEN);
    return text;
  }

  function stripToolCallBlocks(text) {
    let value = String(text == null ? '' : text);
    for (;;) {
      const lower = asciiLower(maskFencedCode(value));
      const openAt = lower.indexOf(TOOL_CALL_OPEN);
      if (openAt < 0) return value;
      const restStart = openAt + TOOL_CALL_OPEN.length;
      const closeAt = lower.indexOf(TOOL_CALL_CLOSE, restStart);
      const end = closeAt < 0 ? value.length : closeAt + TOOL_CALL_CLOSE.length;
      value = value.slice(0, openAt) + value.slice(end);
    }
  }

  // Tolerant tool-call reader. The model is told to end with
  // <tool_call>{"server":"…","name":"…","arguments":{…}}</tool_call>, but a
  // chatty or cut-off block should still be understood (or reported as
  // malformed) without leaking into the transcript. Code-fenced examples are
  // prose and never become calls.
  function parseToolCall(text) {
    const raw = String(text == null ? '' : text);
    const lower = asciiLower(maskFencedCode(raw));
    const openAt = lower.indexOf(TOOL_CALL_OPEN);
    if (openAt < 0) return { text: raw, call: null, malformed: '', more: false };
    const restStart = openAt + TOOL_CALL_OPEN.length;
    const closeAt = lower.indexOf(TOOL_CALL_CLOSE, restStart);
    const bodyEnd = closeAt >= 0 ? closeAt : raw.length;
    const afterStart = closeAt >= 0 ? closeAt + TOOL_CALL_CLOSE.length : raw.length;
    const body = raw.slice(restStart, bodyEnd);
    const after = raw.slice(afterStart);
    const more = lower.indexOf(TOOL_CALL_OPEN, afterStart) >= 0;
    // A second block is never run (one call per reply keeps confirmation and
    // results unambiguous); it is removed from the prose and reported.
    const prose = (raw.slice(0, openAt) + stripToolCallBlocks(after)).trim();
    const call = parseToolCallJson(body);
    return { text: prose, call, malformed: call ? '' : body.trim().slice(0, 2000), more };
  }

  function parseToolCallJson(body) {
    let text = String(body == null ? '' : body).trim();
    if (!text) return null;
    text = text.replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
    const read = (value) => {
      try {
        const data = JSON.parse(value);
        return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
      } catch (_) {
        return null;
      }
    };
    let data = read(text);
    if (!data) {
      // Prose around the object: try the widest brace pair.
      const from = text.indexOf('{');
      const to = text.lastIndexOf('}');
      if (from >= 0 && to > from) data = read(text.slice(from, to + 1));
    }
    if (!data) return null;
    const server = typeof data.server === 'string' ? data.server.trim() : '';
    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (!server || !name) return null;
    const rawArgs = data.arguments != null ? data.arguments : data.args;
    if (rawArgs != null && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) return null;
    return { server, name, arguments: rawArgs || {} };
  }

  const root = typeof window !== 'undefined' ? window : globalThis;
  root.SideSavantProtocol = {
    SUGGESTIONS_OPEN,
    SUGGESTIONS_CLOSE,
    SUGGESTIONS_MAX,
    TOOL_CALL_OPEN,
    TOOL_CALL_CLOSE,
    maskFencedCode,
    findOutsideFences,
    removeRanges,
    parseSuggestions,
    stripSuggestionBlocks,
    hideProtocolBlock,
    visibleStreamText,
    stripToolCallBlocks,
    parseToolCall,
    parseToolCallJson,
  };
})();
