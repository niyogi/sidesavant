// Post-install / options page.
//
// The only thing standing between a fresh install and a working panel is a
// SubQ API key. The key is verified against the API when possible, then kept
// in chrome.storage.local (never a cookie, never a server of ours). Once a key
// exists, the two behavior questions appear; the same preferences are editable
// from the panel's Settings sheet.

(() => {
  const input = document.getElementById('api-key');
  const reveal = document.getElementById('reveal-key');
  const save = document.getElementById('save-key');
  const status = document.getElementById('save-status');

  const survey = document.getElementById('survey');
  const surveyAds = document.getElementById('survey-ads');
  const surveyLegal = document.getElementById('survey-legal');
  const surveyExclude = document.getElementById('survey-exclude');
  const surveyDomain = document.getElementById('survey-domain');
  const surveyDomainAdd = document.getElementById('survey-domain-add');
  const surveyChips = document.getElementById('survey-chips');
  const surveyDone = document.getElementById('survey-done');
  const surveyStatus = document.getElementById('survey-status');
  const surveyTitle = document.getElementById('survey-title');

  let prefs = { ...SideSavantPrefs.DEFAULTS, excludedDomains: [] };
  let surveyTimer = null;

  function setStatus(text, isError) {
    status.textContent = text;
    status.classList.toggle('error', Boolean(isError));
  }

  function setSurveyStatus(text, isError) {
    surveyStatus.textContent = text;
    surveyStatus.classList.toggle('error', Boolean(isError));
    clearTimeout(surveyTimer);
    if (text) surveyTimer = setTimeout(() => { surveyStatus.textContent = ''; }, 2200);
  }

  // ── Preferences ──────────────────────────────────────────────────────────

  async function loadPrefs() {
    prefs = await SideSavantPrefs.read();
    renderPrefs();
  }

  function renderPrefs() {
    surveyAds.setAttribute('aria-checked', String(Boolean(prefs.autoHideAds)));
    surveyLegal.setAttribute('aria-checked', String(Boolean(prefs.autoLegalSummary)));
    const anyOn = Boolean(prefs.autoHideAds || prefs.autoLegalSummary);
    surveyExclude.hidden = !anyOn;
    if (anyOn) renderDomains();
  }

  function renderDomains() {
    surveyChips.textContent = '';
    const list = prefs.excludedDomains || [];
    if (!list.length) {
      const empty = document.createElement('span');
      empty.className = 'exclude-empty';
      empty.textContent = 'No excluded sites yet.';
      surveyChips.appendChild(empty);
      return;
    }
    for (const domain of list) {
      const chip = document.createElement('span');
      chip.className = 'domain-chip';
      const label = document.createElement('span');
      label.textContent = domain;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', 'Stop excluding ' + domain);
      remove.addEventListener('click', () => {
        const next = (prefs.excludedDomains || []).filter((item) => item !== domain);
        void updatePrefs({ excludedDomains: next });
      });
      chip.append(label, remove);
      surveyChips.appendChild(chip);
    }
  }

  async function updatePrefs(patch) {
    // Optimistic first so a second quick click reads the newest list.
    prefs = { ...prefs, ...patch };
    renderPrefs();
    const ok = await SideSavantPrefs.write(patch);
    if (!ok) {
      prefs = await SideSavantPrefs.read();
      renderPrefs();
      setSurveyStatus('Could not save.', true);
      return false;
    }
    setSurveyStatus('Saved.');
    return true;
  }

  async function addDomain() {
    const host = SideSavantPrefs.normalizeList([surveyDomain.value])[0];
    if (!host) {
      setSurveyStatus('Enter a domain like example.com.', true);
      surveyDomain.setAttribute('aria-invalid', 'true');
      surveyDomain.focus();
      return;
    }
    surveyDomain.removeAttribute('aria-invalid');
    const current = prefs.excludedDomains || [];
    if (current.includes(host)) {
      setSurveyStatus('That site is already excluded.', true);
      surveyDomain.value = '';
      return;
    }
    if (current.length >= 100) {
      setSurveyStatus('The excluded list is full (100 sites).', true);
      return;
    }
    surveyDomain.value = '';
    await updatePrefs({ excludedDomains: [...current, host] });
  }

  function showSurvey() {
    if (prefs.surveyed || !survey.hidden) return;
    survey.hidden = false;
    requestAnimationFrame(() => {
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      survey.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
      try { surveyTitle.focus({ preventScroll: true }); } catch (_) { /* noop */ }
    });
  }

  async function finishSurvey() {
    const ok = await SideSavantPrefs.write({ surveyed: true });
    if (!ok) {
      setSurveyStatus('Could not save.', true);
      return;
    }
    prefs.surveyed = true;
    save.focus();
    survey.classList.add('closing');
    setTimeout(() => {
      survey.hidden = true;
      survey.classList.remove('closing');
    }, 220);
  }

  // ── API key ──────────────────────────────────────────────────────────────

  async function load() {
    await loadPrefs();
    const key = await SubQ.getApiKey();
    if (key) {
      input.value = key;
      setStatus('Key saved in this browser.', false);
      showSurvey();
    } else {
      input.focus();
    }
  }

  async function onSave() {
    const key = input.value.trim();
    if (!key) {
      setStatus('Paste a key first.', true);
      input.focus();
      return;
    }
    save.disabled = true;
    setStatus('Checking with SubQ…');
    const result = await SubQ.verifyKey(key);
    save.disabled = false;

    const persist = async () => {
      const ok = await SubQ.setApiKey(key);
      if (!ok) setStatus('Could not save the key locally.', true);
      return ok;
    };

    if (result.ok) {
      if (!(await persist())) return;
      setStatus('Saved. Open any page and press ⌥S.', false);
      save.textContent = 'Saved';
      setTimeout(() => { save.textContent = 'Save key'; }, 1600);
      showSurvey();
      return;
    }
    if (result.status === 0 || result.status >= 500) {
      // A network blip should not lose the key the user just pasted.
      if (!(await persist())) return;
      setStatus('Saved, but SubQ could not be reached to verify it.', true);
      showSurvey();
      return;
    }
    if (result.status === 404 || result.status === 405) {
      if (!(await persist())) return;
      setStatus('Saved. The models endpoint could not verify it.', true);
      showSurvey();
      return;
    }
    setStatus(result.message || 'That key was rejected.', true);
  }

  // ── Wiring ──────────────────────────────────────────────────────────────

  save.addEventListener('click', () => { void onSave(); });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    void onSave();
  });

  reveal.addEventListener('click', () => {
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    reveal.textContent = showing ? 'Show' : 'Hide';
    reveal.setAttribute('aria-pressed', String(!showing));
  });

  surveyAds.addEventListener('click', () => { void updatePrefs({ autoHideAds: !prefs.autoHideAds }); });
  surveyLegal.addEventListener('click', () => { void updatePrefs({ autoLegalSummary: !prefs.autoLegalSummary }); });
  surveyDomainAdd.addEventListener('click', () => { void addDomain(); });
  surveyDomain.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    void addDomain();
  });
  surveyDone.addEventListener('click', () => { void finishSurvey(); });

  // Another surface (the panel's Settings sheet) writes the same keys.
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[SubQ.KEY_STORAGE]) {
        const value = changes[SubQ.KEY_STORAGE].newValue;
        if (!value) {
          input.value = '';
          setStatus('');
          survey.hidden = true;
        } else {
          input.value = value;
          showSurvey();
        }
      }
      if (Object.values(SideSavantPrefs.KEYS).some((key) => changes[key])) void loadPrefs();
    });
  } catch (_) {
    /* storage unavailable */
  }

  void load();
})();
