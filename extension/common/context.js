// Shared context-budget helpers for the Stack.
//
// Loaded by the panel (before panel.js) and by the content script. DOM-free and
// dependency-free so it can be exercised in Node.
//
// Budgets are character counts: allocate() and trimBlocks() compare a budget
// against source `chars`, and a caller holding a token budget converts it with
// `tokens * CHARS_PER_TOKEN`. estimateTokens() keeps that ASCII baseline for
// display but charges every non-ASCII code unit a full token, because CJK text
// and emoji tokenize far denser than four characters per token.

(() => {
  const MODEL_CONTEXT_TOKENS = 4000000;
  const DEFAULT_BUDGET_TOKENS = 1000000;
  const CHARS_PER_TOKEN = 4;
  // Conservative per-code-unit weight for anything outside ASCII. CJK runs
  // about 1-1.5 characters per token and emoji can cost more than one token
  // per code point, so one token per non-ASCII code unit never undercounts.
  const NON_ASCII_TOKENS = 1;
  const PER_SOURCE_MAX_CHARS = 1000000;
  const MIN_SHARE = 0.08;
  const CONTEXT_WAIT_MS = 20000;

  const root = typeof window !== 'undefined' ? window : globalThis;

  function toCount(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return 0;
    return Math.floor(number);
  }

  function estimateTokens(text) {
    try {
      const source = text == null ? '' : String(text);
      let ascii = 0;
      let other = 0;
      for (let i = 0; i < source.length; i += 1) {
        if (source.charCodeAt(i) < 0x80) ascii += 1;
        else other += 1;
      }
      return Math.ceil(ascii / CHARS_PER_TOKEN) + other * NON_ASCII_TOKENS;
    } catch (_) {
      return 0;
    }
  }

  function trimZero(value) {
    const fixed = (Math.round(value * 10) / 10).toFixed(1);
    return fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed;
  }

  function formatTokens(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return '0';
    if (number >= 999950) return trimZero(number / 1000000) + 'M';
    if (number >= 1000) return trimZero(number / 1000) + 'k';
    return String(Math.round(number));
  }

  // Cheap content identity: FNV-1a over UTF-16 code units, then the length in
  // base 36. The catalog dedupe and the Stack both key on this string, so its
  // output must stay byte-identical wherever it is called from.
  function textHash(text) {
    const source = String(text || '');
    let hash = 0x811c9dc5;
    for (let index = 0; index < source.length; index += 1) {
      hash ^= source.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16) + '-' + source.length.toString(36);
  }

  // Give `amount` characters to items that still have unmet need, split by
  // weight * need. Items carrying a short need take only what they can hold and
  // the rest flows to the others on the next pass.
  function spread(items, amount, weightOf) {
    let left = toCount(amount);
    while (left > 0) {
      const active = items.filter((item) => item.chars > item.assigned);
      if (!active.length) break;

      let total = 0;
      const shares = active.map((item) => {
        const need = item.chars - item.assigned;
        const weight = Math.max(0, Number(weightOf(item)) || 0);
        const score = weight * need;
        total += score;
        return { item, need, score };
      });

      // A zero weight is not a reason to starve a source; fall back to need.
      if (total <= 0) {
        for (const share of shares) share.score = share.need;
        total = shares.reduce((sum, share) => sum + share.score, 0);
      }
      if (total <= 0) break;

      let given = 0;
      let best = null;
      for (const share of shares) {
        const raw = (left * share.score) / total;
        const give = Math.min(share.need, Math.floor(raw));
        if (give > 0) {
          share.item.assigned += give;
          given += give;
        }
        const fraction = raw - Math.floor(raw);
        if (
          !best
          || fraction > best.fraction + 1e-9
          || (Math.abs(fraction - best.fraction) <= 1e-9 && share.item.assigned < best.item.assigned)
        ) {
          best = { item: share.item, fraction };
        }
      }
      left -= given;
      // Rounding can leave a whole character unassigned when every share is
      // below one; hand it to the largest fractional share so the loop ends.
      if (given === 0 && best) {
        best.item.assigned += 1;
        left -= 1;
      }
    }
  }

  function allocate(budget, sources) {
    try {
      const list = Array.isArray(sources) ? sources : [];
      const cap = toCount(budget);
      if (!list.length || cap <= 0) return [];

      const items = list.map((source, index) => {
        const rawChars = toCount(source && source.chars);
        const weight = source && Number.isFinite(Number(source.weight)) && Number(source.weight) > 0
          ? Number(source.weight)
          : 1;
        return {
          id: source && source.id != null ? source.id : String(index),
          rawChars,
          chars: Math.min(rawChars, PER_SOURCE_MAX_CHARS),
          weight,
          assigned: 0,
        };
      });

      const totalChars = items.reduce((sum, item) => sum + item.chars, 0);
      if (totalChars <= cap) {
        return items.map((item) => ({
          id: item.id,
          assigned: item.chars,
          truncated: item.rawChars > item.chars,
        }));
      }

      const withText = items.filter((item) => item.chars > 0);
      const count = withText.length;
      const floorShare = cap * MIN_SHARE;

      let baseTotal = 0;
      for (const item of items) {
        let base = Math.min(item.chars, floorShare);
        // Below one char the percentage floor is meaningless; still give every
        // text source a character when the budget can afford it.
        if (item.chars > 0 && cap >= count) base = Math.max(base, 1);
        item.assigned = Math.floor(base);
        baseTotal += item.assigned;
      }

      if (baseTotal > cap) {
        // Too many sources for the percentage floor. Keep the one-char
        // guarantee when possible, then split the rest by weight * need.
        for (const item of items) item.assigned = 0;
        let remaining = cap;
        if (cap >= count) {
          for (const item of withText) {
            item.assigned = 1;
            remaining -= 1;
          }
        }
        spread(items, remaining, (item) => item.weight);
      } else {
        spread(items, cap - baseTotal, (item) => item.weight);
      }

      return items.map((item) => ({
        id: item.id,
        assigned: item.assigned,
        truncated: item.assigned < item.rawChars,
      }));
    } catch (_) {
      return [];
    }
  }

  function omittedMarker(count) {
    return '\n[… omitted ' + count + ' characters …]\n';
  }

  // Prefer paragraph boundaries, then line boundaries, then a hard cut.
  function chooseCuts(text, headTarget, tailTarget) {
    let headEnd = 0;
    let tailStart = text.length;
    let firstBlockEnd = 0;
    let lastNextStart = 0;
    const paragraph = /\n{2,}/g;
    let match;
    while ((match = paragraph.exec(text))) {
      const blockEnd = match.index;
      const nextStart = match.index + match[0].length;
      if (!firstBlockEnd) firstBlockEnd = blockEnd;
      lastNextStart = nextStart;
      if (blockEnd <= headTarget) headEnd = Math.max(headEnd, blockEnd);
      if (nextStart >= text.length - tailTarget) {
        tailStart = Math.min(tailStart, nextStart);
      }
    }

    if (headEnd === 0) {
      // Whole blocks beat a mid-paragraph cut even when the first block is a
      // little larger than half the target.
      if (firstBlockEnd > 0) {
        headEnd = firstBlockEnd;
      } else {
        const at = text.lastIndexOf('\n', Math.max(0, headTarget - 1));
        headEnd = at >= 0 ? Math.min(headTarget, at + 1) : headTarget;
      }
    }
    if (tailStart === text.length) {
      if (lastNextStart > 0) {
        tailStart = lastNextStart;
      } else {
        const at = text.indexOf('\n', text.length - tailTarget);
        tailStart = at >= 0 ? at + 1 : text.length - tailTarget;
      }
    }

    headEnd = Math.max(0, Math.min(headEnd, text.length));
    tailStart = Math.max(0, Math.min(tailStart, text.length));
    if (headEnd > tailStart) {
      const middle = Math.floor((headEnd + tailStart) / 2);
      headEnd = middle;
      tailStart = middle;
    }
    return { headEnd, tailStart };
  }

  function trimBlocks(text, budget) {
    try {
      const source = text == null ? '' : String(text);
      const cap = toCount(budget);
      if (source.length <= cap) return source;
      if (cap <= 0) return '';

      let keep = cap;
      let result = '';
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const { headEnd, tailStart } = chooseCuts(
          source,
          Math.ceil(keep / 2),
          Math.floor(keep / 2)
        );
        const omitted = tailStart - headEnd;
        if (omitted <= 0) break;
        const marker = omittedMarker(omitted);
        const total = source.length - omitted + marker.length;
        if (total <= cap) {
          result = source.slice(0, headEnd) + marker + source.slice(tailStart);
          break;
        }
        const next = keep - (total - cap);
        if (next >= keep || next <= 0) break;
        keep = next;
      }

      if (result) return result;

      // Budget too small for a block-aligned split with a marker: hard cut.
      let room = Math.max(0, cap - omittedMarker(source.length).length);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const head = Math.ceil(room / 2);
        const tail = Math.floor(room / 2);
        const omitted = source.length - head - tail;
        const marker = omittedMarker(omitted);
        const total = head + tail + marker.length;
        if (total <= cap || room <= 0) {
          return source.slice(0, head) + marker + (tail ? source.slice(source.length - tail) : '');
        }
        room = Math.max(0, room - (total - cap));
      }
      return omittedMarker(source.length);
    } catch (_) {
      return String(text == null ? '' : text).slice(0, Math.max(0, Number(budget) || 0));
    }
  }

  root.SideSavantContext = {
    MODEL_CONTEXT_TOKENS,
    DEFAULT_BUDGET_TOKENS,
    CHARS_PER_TOKEN,
    PER_SOURCE_MAX_CHARS,
    MIN_SHARE,
    CONTEXT_WAIT_MS,
    estimateTokens,
    formatTokens,
    textHash,
    allocate,
    trimBlocks,
  };
})();
