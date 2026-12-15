// Post-install / options page.
//
// The only thing standing between a fresh install and a working panel is a
// SubQ API key. The key is verified against the API when possible, then kept
// in chrome.storage.local (never a cookie, never a server of ours).

(() => {
  const input = document.getElementById('api-key');
  const reveal = document.getElementById('reveal-key');
  const save = document.getElementById('save-key');
  const status = document.getElementById('save-status');

  function setStatus(text, isError) {
    status.textContent = text;
    status.classList.toggle('error', Boolean(isError));
  }

  async function load() {
    const key = await SubQ.getApiKey();
    if (key) {
      input.value = key;
      setStatus('Key saved in this browser.', false);
    }
    input.focus();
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
      return;
    }
    if (result.status === 0 || result.status >= 500) {
      // A network blip should not lose the key the user just pasted.
      if (!(await persist())) return;
      setStatus('Saved, but SubQ could not be reached to verify it.', true);
      return;
    }
    if (result.status === 404 || result.status === 405) {
      if (!(await persist())) return;
      setStatus('Saved. The models endpoint could not verify it.', true);
      return;
    }
    setStatus(result.message || 'That key was rejected.', true);
  }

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

  void load();
})();
