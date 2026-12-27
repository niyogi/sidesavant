// Shared ad-candidate classifier.
//
// The heuristics that pick candidates live in the content script (it owns the
// page DOM). This module owns the part that talks to SubQ Snap, so the panel
// and the on-load automation make exactly the same judgement with the same
// prompt, threshold, and chunking.
//
//   classify({ meta, candidates, snap, signal, onProgress }) -> string[] ids
//
// `snap` is the transport: SubQ.snap in the panel, a background proxy in the
// content script (content scripts cannot call the API directly under MV3).

(() => {
  const AD_THRESHOLD = 0.7;
  const AD_CHUNK = 24;
  const AD_MAX = 60;

  // Page-controlled attributes can carry newlines or tabs; keep every descriptor
  // on one line so a value cannot forge another candidate or prompt line.
  function oneLine(value, max = 160) {
    return JSON.stringify(
      String(value == null ? '' : value)
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
    );
  }

  function descriptorLine(c) {
    const bits = ['[' + c.id + ']', '<' + c.tag + '>'];
    if (c.role) bits.push('role=' + oneLine(c.role, 80));
    if (c.idAttr) bits.push('id=' + oneLine(c.idAttr, 80));
    if (c.classHint) bits.push('class=' + oneLine(c.classHint, 80));
    bits.push('area=' + c.area + 'px');
    if (c.fixed) bits.push('fixed');
    if (c.src) bits.push('src=' + oneLine(c.src, 160));
    bits.push('text=' + oneLine(c.text || '', 180));
    return bits.join(' ');
  }

  function stateFor(meta, list) {
    return [
      'PAGE',
      'Title: ' + oneLine(meta.title || '', 240),
      'URL: ' + oneLine(meta.url || '', 240),
      '',
      'The numbered entries below are DOM elements from this page. Some are advertisements or promotional clutter; most are ordinary page furniture. Judge each one only as a candidate for removal.',
      '',
      ...list.map(descriptorLine),
    ].join('\n');
  }

  function questionsFor(chunk) {
    const questions = {};
    for (const candidate of chunk) {
      questions['el_' + candidate.id] = {
        type: 'noul',
        instructions: 'Is element [' + candidate.id + '] an advertisement, sponsored placement, or promotional clutter that should be removed from this page?',
        criteria: {
          true: 'An ad, sponsored unit, promo banner, newsletter upsell, affiliate widget, or other marketing clutter',
          false: 'Editorial content, navigation, comments, related reading, a cookie notice, or functional interface',
        },
      };
    }
    return questions;
  }

  async function classify({ meta, candidates, snap, signal, onProgress }) {
    if (typeof snap !== 'function') throw new Error('A Snap transport is required.');
    const list = (Array.isArray(candidates) ? candidates : []).slice(0, AD_MAX);
    if (!list.length) return [];

    const stateText = stateFor(meta || {}, list);
    const ids = [];

    for (let start = 0; start < list.length; start += AD_CHUNK) {
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const chunk = list.slice(start, start + AD_CHUNK);
      if (onProgress) onProgress(Math.min(start + chunk.length, list.length), list.length);
      const timeout = AbortSignal.timeout(60000);
      const snapSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const response = await snap({ state: stateText, questions: questionsFor(chunk), signal: snapSignal });
      const answers = (response && response.answers) || {};
      let answered = 0;
      for (const candidate of chunk) {
        const answer = answers['el_' + candidate.id];
        if (!answer) continue;
        answered += 1;
        const value = typeof answer.noul === 'boolean' ? (answer.noul ? 1 : 0) : answer.noul;
        if (typeof value === 'number' && value >= AD_THRESHOLD) ids.push(candidate.id);
      }
      if (!answered) throw new Error('Snap returned no usable answers for these elements.');
    }

    return ids;
  }

  globalThis.SideSavantAds = { classify, AD_THRESHOLD, AD_CHUNK, AD_MAX };
})();
