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

  function descriptorLine(c) {
    const bits = ['[' + c.id + ']', '<' + c.tag + '>'];
    if (c.role) bits.push('role=' + c.role);
    if (c.idAttr) bits.push('id="' + c.idAttr + '"');
    if (c.classHint) bits.push('class="' + c.classHint + '"');
    bits.push('area=' + c.area + 'px');
    if (c.fixed) bits.push('fixed');
    if (c.src) bits.push('src="' + c.src + '"');
    bits.push('text=' + JSON.stringify(c.text || ''));
    return bits.join(' ');
  }

  function stateFor(meta, list) {
    return [
      'PAGE',
      'Title: ' + (meta.title || ''),
      'URL: ' + (meta.url || ''),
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
