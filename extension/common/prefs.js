// SideSavant preferences, shared by the panel and the onboarding page.
//
// Everything lives in chrome.storage.local. The two behavior switches are
// opt-in (default off), and an excluded domain list applies to both.
// Matching is suffix-based: example.com also excludes www.example.com and
// news.example.com.

(() => {
  const KEYS = {
    autoHideAds: 'sidesavant:autoHideAds',
    autoLegalSummary: 'sidesavant:autoLegalSummary',
    excludedDomains: 'sidesavant:excludedDomains',
    surveyed: 'sidesavant:prefsSurveyed',
  };

  const DEFAULTS = {
    autoHideAds: false,
    autoLegalSummary: false,
    excludedDomains: [],
    surveyed: false,
  };

  function read() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(Object.values(KEYS), (got) => {
          void chrome.runtime.lastError;
          const raw = got || {};
          resolve({
            autoHideAds: Boolean(raw[KEYS.autoHideAds]),
            autoLegalSummary: Boolean(raw[KEYS.autoLegalSummary]),
            excludedDomains: normalizeList(raw[KEYS.excludedDomains]),
            surveyed: Boolean(raw[KEYS.surveyed]),
          });
        });
      } catch (_) {
        resolve({ ...DEFAULTS });
      }
    });
  }

  function write(patch) {
    const data = {};
    if (Object.prototype.hasOwnProperty.call(patch, 'autoHideAds')) data[KEYS.autoHideAds] = Boolean(patch.autoHideAds);
    if (Object.prototype.hasOwnProperty.call(patch, 'autoLegalSummary')) data[KEYS.autoLegalSummary] = Boolean(patch.autoLegalSummary);
    if (Object.prototype.hasOwnProperty.call(patch, 'excludedDomains')) data[KEYS.excludedDomains] = normalizeList(patch.excludedDomains);
    if (Object.prototype.hasOwnProperty.call(patch, 'surveyed')) data[KEYS.surveyed] = Boolean(patch.surveyed);
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set(data, () => {
          resolve(!chrome.runtime.lastError);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  // "https://www.Example.com/terms?x=1" -> "example.com"
  function normalizeDomain(value) {
    let host = String(value || '').trim().toLowerCase();
    host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    host = host.replace(/[/?#].*$/, '');
    host = host.replace(/:\d+$/, '');
    host = host.replace(/^\.+|\.+$/g, '');
    if (host.startsWith('www.')) host = host.slice(4);
    return host;
  }

  function validHost(host) {
    if (host === 'localhost') return true;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
    return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(host);
  }

  function normalizeList(list) {
    const seen = new Set();
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      const host = normalizeDomain(item);
      if (!host || seen.has(host) || !validHost(host)) continue;
      seen.add(host);
      out.push(host);
    }
    return out.slice(0, 100);
  }

  function isExcluded(hostname, excluded) {
    const host = normalizeDomain(hostname);
    if (!host) return false;
    return normalizeList(excluded).some((entry) => host === entry || host.endsWith('.' + entry));
  }

  window.SideSavantPrefs = {
    KEYS,
    DEFAULTS,
    read,
    write,
    normalizeDomain,
    normalizeList,
    isExcluded,
  };
})();
