// Shared, DOM-free logic for the browser-use agent.
//
// Loaded by the panel (plan parsing, prompt formatting) and by the content
// script (action validation). Keep it pure so it can be smoke-tested in Node.

(() => {
  const MAX_ELEMENTS = 200;
  const MAX_STEPS = 24;
  const TASK_TTL_MS = 10 * 60 * 1000;
  // How long after dispatch a pending action still counts as resumable. The
  // panel and the content script must agree, or a slow navigation stalls.
  const RESUME_RECENT_MS = 120000;
  const MAX_PLAN_FIELDS = 3;

  const KINDS = ['click', 'type', 'select', 'submit', 'navigate', 'scroll', 'ask', 'wait', 'finish', 'fail'];
  const ELEMENT_KINDS = new Set(['click', 'type', 'select', 'submit']);

  // Anything that might spend money, destroy something, or send something on
  // the user's behalf needs a confirmation card, whatever the model says.
  const RISKY_RE = /\b(place (your )?order|buy( now)?|purchase|pay( now)?|make (a )?payment|checkout|delete|remove account|close account|unsubscribe|cancel subscription|send( message)?|submit( application)?|transfer|book( now)?|confirm( order)?|place bid|subscribe|donate|withdraw|redeem|submit)\b/i;

  const SENSITIVE_RE = /password|passcode|one.?time|\botp\b|verification code|card|cc-|cvc|cvv|ssn|social security|routing|iban|account number|api.?key|secret|token/i;

  // MCP tool names are classified conservatively before a call may skip the
  // confirmation card. A remote server's readOnlyHint can only increase
  // caution (never whitelist a tool); the local read-name allowlist is the
  // only thing that may skip confirmation.
  const TOOL_READ_WORDS = new Set([
    'get', 'list', 'search', 'read', 'find', 'fetch', 'query', 'describe',
    'lookup', 'inspect', 'status', 'show', 'resolve', 'retrieve', 'check',
    'count', 'view', 'display', 'browse', 'enumerate', 'ping',
  ]);
  const TOOL_WRITE_WORDS = new Set([
    'create', 'update', 'delete', 'remove', 'write', 'send', 'post', 'put',
    'patch', 'set', 'add', 'insert', 'edit', 'move', 'rename', 'upload',
    'download', 'execute', 'run', 'invoke', 'submit', 'publish', 'merge',
    'close', 'open', 'start', 'stop', 'cancel', 'approve', 'reject', 'accept',
    'pay', 'order', 'book', 'drop', 'clear', 'reset', 'install', 'uninstall',
    'replace', 'modify', 'alter', 'change', 'append', 'prepend', 'save',
    'apply', 'enable', 'disable', 'lock', 'unlock', 'activate', 'deactivate',
    'archive', 'restore', 'sync', 'import', 'export', 'deploy', 'schedule',
    'assign', 'tag', 'label', 'destroy', 'kill', 'terminate', 'wipe', 'purge',
    'revoke', 'grant', 'share', 'invite', 'buy', 'purchase', 'charge',
    'refund', 'transfer', 'deposit', 'withdraw', 'sell', 'bid', 'trade',
    'checkout', 'subscribe', 'donate', 'redeem', 'email', 'message', 'reply',
    'notify', 'comment', 'copy', 'paste', 'clone', 'fork', 'commit', 'push',
    'trigger', 'generate', 'overwrite', 'override', 'truncate', 'mutate',
    'upsert', 'exec', 'persist', 'increment', 'decrement', 'dispatch',
    'enqueue', 'dequeue', 'register', 'unregister', 'deregister', 'migrate',
    'seed', 'flush', 'rotate', 'payment', 'authorize', 'deauthorize',
    'toggle', 'pause', 'resume', 'reload', 'refresh', 'retry', 'click', 'type',
    'fill', 'press', 'select', 'navigate', 'visit', 'hover', 'drag', 'evaluate',
    'eval', 'undo', 'redo', 'revert', 'rollback', 'mark', 'flag', 'star', 'pin',
    'highlight', 'dismiss', 'ban', 'unban', 'mute', 'unmute', 'follow',
    'unfollow', 'like', 'unlike', 'login', 'logout', 'signin', 'signup',
    'confirm', 'deny', 'acknowledge', 'escalate', 'suspend', 'delegate',
    'forward', 'redirect', 'erase', 'validate', 'verify', 'choose', 'pick', 'store',
    'switch', 'attach', 'detach', 'link', 'unlink', 'bind', 'unbind', 'claim',
    'release', 'checkin', 'renew', 'issue', 'request', 'watch', 'unwatch',
    'scroll', 'zoom', 'focus', 'blur', 'capture', 'screenshot', 'record',
    'draft', 'consume', 'use',
  ]);

  // Split snake_case, kebab-case, dotted and camelCase tool names into words,
  // so "list_messages" is not mistaken for a messaging verb while
  // "search_and_replace" still exposes its write verb.
  function toolNameTokens(value) {
    return String(value || '')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  }

  // Exact words plus common inflections and compound suffixes (overwrite,
  // deleted, updates, running), without letting a short root like "set"
  // match an unrelated noun like "settings".
  function toolTokenIsWrite(token) {
    if (!token) return false;
    if (TOOL_WRITE_WORDS.has(token)) return true;
    for (const word of TOOL_WRITE_WORDS) {
      if (word.length >= 3 && token.length > word.length && token.endsWith(word)) return true;
    }
    const bases = [];
    if (token.endsWith('ies')) bases.push(token.slice(0, -3) + 'y');
    if (token.endsWith('es')) bases.push(token.slice(0, -2));
    if (token.endsWith('s')) bases.push(token.slice(0, -1));
    if (token.endsWith('ied')) bases.push(token.slice(0, -3) + 'y');
    if (token.endsWith('ed')) {
      const stem = token.slice(0, -2);
      bases.push(stem, token.slice(0, -1));
      if (/([b-df-hj-np-tv-z])\1$/.test(stem)) bases.push(stem.slice(0, -1));
    }
    if (token.endsWith('ing')) {
      const stem = token.slice(0, -3);
      bases.push(stem, stem + 'e');
      if (/([b-df-hj-np-tv-z])\1$/.test(stem)) bases.push(stem.slice(0, -1));
    }
    return bases.some((base) => TOOL_WRITE_WORDS.has(base));
  }

  // Normalize a Snap risk answer. Unknown risk fails closed: the agent asks
  // for confirmation rather than assuming an unassessed action is safe.
  function normalizeRisk(value) {
    const risk = typeof value === 'boolean' ? (value ? 1 : 0) : value;
    const riskKnown = typeof risk === 'number' && Number.isFinite(risk) && risk >= 0 && risk <= 1;
    return {
      risk: riskKnown ? risk : null,
      riskKnown,
      risky: !riskKnown || risk >= 0.5,
    };
  }

  function clean(value, max = 240) {
    return String(value == null ? '' : value)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);
  }

  // Values that are typed into a page (or matched against an option label)
  // keep newlines, tabs, and internal spacing. Only control/bidi characters
  // are neutralized and the length is capped.
  function cleanValue(value, max = 4000) {
    return String(value == null ? '' : value)
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
      .slice(0, max);
  }

  function jsonQuote(value, max = 180) {
    return JSON.stringify(clean(value, max));
  }

  function shortUrl(url, max = 160) {
    try {
      const parsed = new URL(url);
      return (parsed.origin + parsed.pathname).slice(0, max);
    } catch (_) {
      return clean(url, max);
    }
  }

  // The model may wrap JSON in prose or fences. Take the first balanced object.
  function firstJsonObject(text) {
    const source = String(text || '');
    const start = source.indexOf('{');
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < source.length; i += 1) {
      const char = source[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
        continue;
      }
      if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    return null;
  }

  function parsePlan(text) {
    const source = String(text || '');
    let from = 0;
    while (from < source.length) {
      const raw = firstJsonObject(source.slice(from));
      if (!raw) break;
      try {
        const parsed = JSON.parse(raw);
        // A balanced object without an action is prose noise, not a plan.
        if (parsed && typeof parsed === 'object' && 'action' in parsed) return validatePlan(parsed);
      } catch (_) {
        // Not JSON; keep looking.
      }
      from = source.indexOf(raw, from) + raw.length;
    }
    return { ok: false, error: 'The planner did not return usable JSON.' };
  }

  function safeHttpUrl(value) {
    try {
      const url = new URL(String(value || ''));
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
    } catch (_) {
      return '';
    }
  }

  function sensitiveField(input = {}) {
    const haystack = [input.key, input.label, input.name, input.type, input.autocomplete]
      .filter(Boolean).join(' ');
    const type = String(input.type || '').toLowerCase();
    const autocomplete = String(input.autocomplete || '').toLowerCase();
    return type === 'password' || autocomplete.startsWith('cc-') || SENSITIVE_RE.test(haystack);
  }

  function validatePlan(data) {
    if (!data || typeof data !== 'object') return { ok: false, error: 'The planner returned an empty plan.' };
    const plan = Array.isArray(data.plan)
      ? data.plan.map((item) => clean(item, 120)).filter(Boolean).slice(0, 6)
      : [];
    const raw = data.action;
    if (!raw || typeof raw !== 'object') return { ok: false, error: 'The plan has no action.' };
    const kind = String(raw.kind || '').toLowerCase();
    if (!KINDS.includes(kind)) return { ok: false, error: 'Unknown action: ' + kind };

    const action = {
      kind,
      intent: clean(raw.intent, 180) || kind,
      target: clean(raw.target, 220),
      value: cleanValue(raw.value, 4000),
      url: clean(raw.url, 500),
      question: clean(raw.question, 240),
      reason: clean(raw.reason, 240),
      fields: Array.isArray(raw.fields)
        ? (() => {
          const seen = new Set();
          return raw.fields.slice(0, MAX_PLAN_FIELDS * 2).map((field) => ({
            key: clean(field && field.key, 40),
            label: clean(field && field.label, 80),
            type: clean(field && field.type, 30) || 'text',
            sensitive: Boolean(field && field.sensitive),
          })).filter((field) => {
            if (!field.key || !field.label) return false;
            if (!/^[a-z][a-zA-Z0-9_]{0,39}$/.test(field.key) || seen.has(field.key)) return false;
            seen.add(field.key);
            return true;
          }).slice(0, MAX_PLAN_FIELDS);
        })()
        : [],
    };

    action.url = safeHttpUrl(action.url);

    if (ELEMENT_KINDS.has(kind) && !action.target) return { ok: false, error: 'That action needs a target description.' };
    if ((kind === 'type' || kind === 'select') && !action.value) return { ok: false, error: 'That action needs a value.' };
    if (kind === 'navigate' && !action.url) return { ok: false, error: 'Only http(s) navigation is allowed.' };
    if (kind === 'ask' && !action.fields.length) return { ok: false, error: 'The question has no fields.' };

    const findings = Array.isArray(data.findings)
      ? data.findings.map((item) => clean(item, 200)).filter(Boolean).slice(0, 8)
      : [];

    return { ok: true, plan, action, findings };
  }

  function isRiskyText(...values) {
    return RISKY_RE.test(values.filter(Boolean).join(' '));
  }

  // True only when a tool is unambiguously read-only by its local name. Remote
  // read-only hints and destructive hints can only force confirmation; they
  // never whitelist a tool. This keeps a server's self-description from
  // opening a hole whenever a write verb is missing from the denylist.
  function toolIsReadOnly(tool) {
    if (!tool || typeof tool !== 'object') return false;
    const tokens = toolNameTokens(tool.name);
    if (!tokens.length) return false;
    // A read-looking compound such as get_and_store must not be able to hide
    // an unlisted write verb behind a connector.
    if (tokens.some((token) => token === 'and' || token === 'or' || token === 'then')) return false;
    if (tokens.some(toolTokenIsWrite)) return false;
    if (tool.destructive === true || tool.destructiveHint === true) return false;
    const notes = tool.annotations || (tool.inputSchema && tool.inputSchema.annotations);
    if (notes && (notes.destructiveHint === true || notes.destructive === true)) return false;
    if (tool.readOnly === false || tool.readonly === false) return false;
    if (notes && (notes.readOnlyHint === false || notes.readOnly === false)) return false;
    return TOOL_READ_WORDS.has(tokens[0]);
  }

  function elementLine(element) {
    const bits = ['[' + element.id + ']', '<' + element.tag + '>'];
    if (element.role) bits.push('role=' + jsonQuote(element.role, 40));
    if (element.type) bits.push('type=' + jsonQuote(element.type, 40));
    if (element.name) bits.push('name=' + jsonQuote(element.name, 60));
    if (element.label) bits.push('label=' + jsonQuote(element.label, 120));
    if (element.placeholder) bits.push('placeholder=' + jsonQuote(element.placeholder, 80));
    if (element.autocomplete) bits.push('autocomplete=' + jsonQuote(element.autocomplete, 60));
    if (element.href) bits.push('href=' + jsonQuote(element.href, 120));
    if (element.checked != null) bits.push('checked=' + element.checked);
    if (element.required) bits.push('required');
    if (element.options && element.options.length) bits.push('options=' + jsonQuote(element.options.join(' | '), 160));
    if (element.inDialog) bits.push('in_dialog');
    if (!element.inViewport) bits.push('off_screen');
    bits.push('area=' + (element.area || 0) + 'px');
    return bits.join(' ');
  }

  const FIELD_HINTS = {
    fullName: /full name|your name|^name$/i,
    firstName: /first name|given name/i,
    lastName: /last name|family name|surname/i,
    email: /e-?mail/i,
    phone: /phone|mobile|\btel\b/i,
    address1: /street|address line 1|address/i,
    address2: /apt|suite|address line 2/i,
    city: /city|town/i,
    region: /state|province|region/i,
    postalCode: /zip|postal/i,
    country: /country/i,
    company: /company|organi[sz]ation/i,
    password: /password/i,
    cardNumber: /card number/i,
    cardExpiry: /expir/i,
    cardCvc: /cvc|cvv|security code/i,
  };

  const AUTOCOMPLETE_MAP = {
    email: 'email',
    name: 'fullName',
    'given-name': 'firstName',
    'family-name': 'lastName',
    tel: 'phone',
    'street-address': 'address1',
    'address-line1': 'address1',
    'address-line2': 'address2',
    'address-level2': 'city',
    'address-level1': 'region',
    'postal-code': 'postalCode',
    country: 'country',
    organization: 'company',
    'cc-number': 'cardNumber',
    'cc-exp': 'cardExpiry',
    'cc-csc': 'cardCvc',
  };

  function guessFieldKey({ label, type, autocomplete, name } = {}) {
    if (autocomplete && AUTOCOMPLETE_MAP[autocomplete]) return AUTOCOMPLETE_MAP[autocomplete];
    if (type === 'email') return 'email';
    if (type === 'tel') return 'phone';
    if (type === 'password') return 'password';
    const haystack = [label, name, type].filter(Boolean).join(' ');
    for (const [key, re] of Object.entries(FIELD_HINTS)) {
      if (re.test(haystack)) return key;
    }
    return '';
  }

  globalThis.SideSavantActions = {
    MAX_ELEMENTS,
    MAX_STEPS,
    TASK_TTL_MS,
    RESUME_RECENT_MS,
    MAX_PLAN_FIELDS,
    KINDS,
    ELEMENT_KINDS,
    clean,
    cleanValue,
    jsonQuote,
    shortUrl,
    firstJsonObject,
    parsePlan,
    validatePlan,
    isRiskyText,
    normalizeRisk,
    toolIsReadOnly,
    safeHttpUrl,
    sensitiveField,
    elementLine,
    guessFieldKey,
    FIELD_HINTS,
  };
})();
