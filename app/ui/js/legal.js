'use strict';
// Terms and Privacy, the FastCompute rules, the host rules and the open-source licenses.
// - FC.askTerms(): before every Google sign-in or test login. Resolves { version, ageGroup } or null (Cancel).
// - Blocking Terms: when the signed-in account has not agreed to this version (state.legal.termsNeeded).
// - FC.askRules(): before every PC start (renting a PC or storage, building a computer from the cart).
//   Resolves the rules version or null (Cancel). Asked every time.
// - FC.askHost(): every time a share is turned on (Share your PC). Resolves the host rules version or null.
// - FC.showTerms() / FC.showRules() / FC.showLicenses(): read-only, from Settings.
// The texts come from the engine (legal.get): plain text, lines starting with "  - " are bullets.
(function () {
  const { h, setText, ui } = FC;
  let cache = null;
  let cacheKey = '';

  // legal.get, fetched again when the engine's versions change (e.g. new Terms while the app is open).
  function load() {
    const l = legalState();
    const key = [l.termsVersion, l.rulesVersion, l.hostVersion].join('|');
    if (cache && key !== cacheKey) cache = null;
    if (!cache) {
      cacheKey = key;
      cache = FC.call('legal.get', {}, { quiet: true }).then((r) => (r && typeof r === 'object' ? r : {}));
      cache.catch(() => {
        cache = null;
      });
    }
    return cache;
  }
  async function loadOrSay() {
    try {
      return await load();
    } catch (e) {
      FC.toast('error', `Could not load the text. ${e.message}`);
      return null;
    }
  }
  const legalState = () => (FC.state && FC.state.legal && typeof FC.state.legal === 'object' ? FC.state.legal : {});

  // A bullet. "Label: text" bullets (e.g. "Hosts: Users who ...") show the label in bold; the words stay the same.
  function bulletItem(text) {
    const m = /^([A-Z][^:.!?]{0,38}[^\s:.!?]:)(\s+\S[\s\S]*)$/.exec(text);
    return m ? h('li', null, h('strong', { class: 'legal-term', text: m[1] }), m[2]) : h('li', { text });
  }

  // Plain text to paragraphs, headings ("1. ..."), short sub-headings and bullet lists ("  - ...", deeper = nested).
  function textBox(text, id, label) {
    const box = h('div', { class: 'legal-text', id, tabIndex: 0, role: 'document', aria: { label } });
    let list = null;
    let item = null;
    let sub = null;
    for (const raw of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
      const bullet = /^([ \t]+)-\s+(.*)$/.exec(raw);
      if (bullet) {
        if (bullet[1].replace(/\t/g, '    ').length > 3 && item) {
          if (!sub) {
            sub = h('ul', { class: 'legal-list legal-sublist' });
            item.appendChild(sub);
          }
          sub.appendChild(bulletItem(bullet[2]));
          continue;
        }
        if (!list) {
          list = h('ul', { class: 'legal-list' });
          box.appendChild(list);
        }
        item = bulletItem(bullet[2]);
        list.appendChild(item);
        sub = null;
        continue;
      }
      list = null;
      item = null;
      sub = null;
      const line = raw.trim();
      if (!line) continue;
      let cls = 'legal-para';
      if (/^\d+\.\s+\S/.test(line)) cls = 'legal-heading';
      else if (!box.childElementCount && !/[.:,;!?)]$/.test(line)) cls = 'legal-doc-title';
      else if (line.length <= 60 && /^[A-Z]/.test(line) && /\s/.test(line) && !/[.:,;!?)]$/.test(line) && !/^Version\b/i.test(line)) cls = 'legal-subheading';
      box.appendChild(h('p', { class: cls, text: line }));
    }
    return box;
  }

  // A promise text (rules, host rules) may start with its own title line: it is already the dialog title.
  function promiseBody(title, text, id, label) {
    const t = String(title || '').trim();
    let body = String(text || '');
    const lines = body.replace(/\r\n?/g, '\n').split('\n');
    if (t && lines.length && lines[0].trim() === t) body = lines.slice(1).join('\n');
    return textBox(body, id, label);
  }
  const rulesBody = (legal) => promiseBody(legal.rulesTitle, legal.rulesText, 'rules-text', 'The FastCompute rules');
  const hostBody = (legal) => promiseBody(legal.hostTitle, legal.hostText, 'host-text', 'Rules for sharing this PC');

  // The age choices (none picked at first). "I am under 13" can't agree: FastCompute is for 13 and older, and the
  // hub only knows the two other answers. onPick(null) then.
  function ageChoices(onPick) {
    const note = h('p', { class: 'dialog-text terms-under13', id: 'terms-age-under13-note', text: 'Sorry, FastCompute is only for people who are 13 or older. You can\'t make an account yet.' });
    note.hidden = true;
    const make = (value, id, text) => {
      const input = h('input', { class: 'os-input', type: 'radio', name: 'terms-age', id, value });
      input.addEventListener('change', () => {
        note.hidden = value !== 'under13';
        onPick(value === 'under13' ? null : value);
      });
      return h('label', { class: 'os-choice terms-choice', htmlFor: id }, input, h('span', { class: 'os-texts' }, h('span', { class: 'terms-choice-text', text })));
    };
    return h('fieldset', { class: 'os-row terms-choices', id: 'terms-age' },
      h('legend', { class: 'sr-only', text: 'Your age' }),
      make('adult', 'terms-age-adult', 'I am 18 or older. I agree to the Terms and the Privacy Notice.'),
      make('minor_with_parent', 'terms-age-minor', 'I am 13 to 17. My parent or guardian read this with me and agrees for me.'),
      make('under13', 'terms-age-under13', 'I am under 13.'),
      note);
  }

  function termsBody(legal, version, intro, choices) {
    return h('div', { class: 'legal-body' },
      h('p', { class: 'dialog-text', text: intro }),
      h('p', { class: 'legal-version', id: 'terms-version', text: version ? `Version ${version}` : '' }),
      textBox(legal.termsText, 'terms-text', 'Terms and Privacy'),
      choices || null);
  }

  let asking = null;
  // Before signing in: the Terms with the two age choices. "Agree and continue" works once a choice is picked.
  FC.askTerms = async function () {
    if (asking) return asking;
    asking = (async () => {
      const legal = await loadOrSay();
      if (!legal) return null;
      const version = String(legal.termsVersion || legalState().termsVersion || '');
      let age = null;
      let agree = null;
      const choices = ageChoices((v) => {
        age = v;
        if (agree) agree.disabled = !v;
      });
      const d = FC.dialog({
        title: 'Terms and Privacy',
        body: termsBody(legal, version, 'Please read this before you sign in. Scroll down to read all of it.', choices),
        className: 'dialog-terms',
        actions: [
          { label: 'Cancel', kind: 'soft', value: false, id: 'btn-terms-cancel' },
          { label: 'Agree and continue', kind: 'primary', value: true, id: 'btn-terms-agree' },
        ],
      });
      agree = d.el.querySelector('#btn-terms-agree');
      agree.disabled = true;
      const ok = await d.closed;
      return ok === true && age ? { version, ageGroup: age } : null;
    })();
    try {
      return await asking;
    } finally {
      asking = null;
    }
  };

  // One line about what is new, shown only with the version it was written for.
  const TERMS_NEWS = {
    '0.1.7': 'New: how backup PCs work and what they cost, and a friend\'s graphics card inside a rented PC.',
  };

  // Signed in, but this account has not agreed to this version: a dialog that can't be closed.
  let blocking = null;
  async function openBlocking() {
    const me = {};
    blocking = me;
    const legal = await loadOrSay();
    if (blocking !== me) return;
    if (!legal) {
      blocking = null;
      return;
    }
    const version = String(legal.termsVersion || legalState().termsVersion || '');
    let age = null;
    let agree = null;
    const choices = ageChoices((v) => {
      age = v;
      if (agree) agree.disabled = !v;
    });
    const d = FC.dialog({
      title: 'Terms and Privacy',
      body: termsBody(legal, version, ['The Terms changed, or you have not agreed to them yet. Please read them and agree to keep using FastCompute.',
        TERMS_NEWS[version]].filter(Boolean).join(' '), choices),
      className: 'dialog-terms dialog-terms-blocking',
      dismissible: false,
      actions: [
        {
          label: 'Sign out', kind: 'soft', value: 'signout', id: 'btn-terms-signout',
          onClick: async (b) => {
            await FC.signOut(b);
            return !(FC.state && FC.state.user);
          },
        },
        {
          label: 'Agree', kind: 'primary', value: true, id: 'btn-terms-agree',
          onClick: async (b) => {
            if (!age) return false;
            try {
              await ui.busy(b, () => FC.call('legal.acceptTerms', { version, ageGroup: age }), 'Saving…');
            } catch (_) {
              return false; // toast already shown
            }
            FC.toast('success', 'Thank you. You can use FastCompute now.');
            return true;
          },
        },
      ],
    });
    me.dialog = d;
    agree = d.el.querySelector('#btn-terms-agree');
    agree.disabled = true;
    d.closed.then(() => {
      if (blocking === me) blocking = null;
    });
  }
  // Called on every state change (topbar.js): opens or closes the blocking Terms.
  FC.checkTerms = function (s) {
    const need = !!(s && s.user && s.legal && s.legal.termsNeeded === true);
    if (need && !blocking) openBlocking();
    else if (!need && blocking) {
      const me = blocking;
      blocking = null;
      if (me.dialog) me.dialog.close(true);
    }
  };

  // Sharing that was on before the host rules existed waits for them (state.legal.hostNeeded). Asked once per
  // account and version while the app runs: Agree -> legal.acceptHost and the sharing starts again.
  let hostAsked = '';
  let hostAsking = false;
  FC.checkHostNeeded = function (s) {
    const l = s && s.legal;
    if (!s || !s.user || !l || l.hostNeeded !== true || l.termsNeeded === true || hostAsking) return;
    const key = `${s.user.id}|${l.hostVersion || ''}`;
    if (hostAsked === key) return;
    hostAsked = key;
    hostAsking = true;
    (async () => {
      try {
        const version = await FC.askHost({ intro: 'Your sharing is paused. To share again, please read this and click Agree.' });
        if (version === null) return;
        await FC.call('legal.acceptHost', { version: version || String(l.hostVersion || '') });
        FC.toast('success', 'Thanks! Your sharing starts again.');
      } catch (_) {
        hostAsked = ''; // toast already shown
      } finally {
        hostAsking = false;
      }
    })();
  };

  // Before every PC start. Resolves the rules version, or null for Cancel.
  FC.askRules = async function (charges = [], option = null) {
    const legal = await loadOrSay();
    if (!legal) return null;
    const version = String(legal.rulesVersion || legalState().rulesVersion || '');
    const d = FC.dialog({
      title: legal.rulesTitle || 'Before you start: the FastCompute rules',
      body: [charges.length ? h('div', { class: 'estimate', id: 'checkout-summary' },
        ...charges.map((text) => h('div', { text }))) : null, option, rulesBody(legal)],
      className: 'dialog-small dialog-rules',
      actions: [
        { label: 'Cancel', kind: 'soft', value: false, id: 'btn-rules-cancel' },
        { label: 'Agree', kind: 'primary', value: true, id: 'btn-rules-agree' },
      ],
    });
    return (await d.closed) === true ? version : null;
  };

  // Every time a share is turned ON (Share your PC). Resolves the host rules version, or null for
  // Cancel ('' when the engine has no host rules: then there is nothing to agree to).
  FC.askHost = async function (opts) {
    const legal = await loadOrSay();
    if (!legal) return null;
    const version = String(legal.hostVersion || legalState().hostVersion || '');
    if (!version && !legal.hostText) return '';
    const intro = opts && opts.intro ? h('p', { class: 'dialog-text', id: 'host-intro', text: opts.intro }) : null;
    const d = FC.dialog({
      title: legal.hostTitle || 'Before you share this PC',
      body: intro ? h('div', { class: 'legal-body' }, intro, hostBody(legal)) : hostBody(legal),
      className: 'dialog-small dialog-rules dialog-host',
      actions: [
        { label: 'Cancel', kind: 'soft', value: false, id: 'btn-host-cancel' },
        { label: 'Agree', kind: 'primary', value: true, id: 'btn-host-agree' },
      ],
    });
    return (await d.closed) === true ? version : null;
  };

  // ---------------------------------------------------------------- open-source licenses (Settings)
  // legal.licenses: [{ name, version, license, url|null, text|null, note|null }]. A searchable list on the left,
  // the picked program's license text on the right. Up/Down move through the list.
  FC.showLicenses = async function () {
    const search = h('input', { class: 'text-input', type: 'search', id: 'licenses-search', placeholder: 'Search', autocomplete: 'off', aria: { label: 'Search the list' } });
    search.spellcheck = false;
    const searchBox = h('div', { class: 'licenses-search' },
      h('span', { class: 'licenses-search-icon', aria: { hidden: 'true' } }, FC.icon('search')), search);
    const count = h('p', { class: 'licenses-count', id: 'licenses-count', aria: { live: 'polite' } });
    const list = h('div', { class: 'licenses-list', id: 'licenses-list', aria: { label: 'Open-source programs' } },
      ui.skeleton(6, { avatar: false }));
    const detail = h('div', { class: 'license-detail', id: 'license-detail' });
    const body = h('div', { class: 'licenses' },
      h('p', { class: 'dialog-text', text: 'FastCompute is built with these open-source programs. Thank you!' }),
      h('div', { class: 'licenses-panes' }, h('div', { class: 'licenses-left' }, searchBox, count, list), detail));
    const d = FC.dialog({
      title: 'Open-source licenses',
      body,
      className: 'dialog-licenses',
      initialFocus: search,
      actions: [{ label: 'Close', kind: 'primary', value: true, id: 'btn-licenses-close' }],
    });

    let items = [];
    try {
      const res = await FC.call('legal.licenses', {}, { quiet: true });
      items = (Array.isArray(res) ? res : []).filter((x) => x && typeof x === 'object' && x.name);
    } catch (e) {
      list.replaceChildren(h('p', { class: 'licenses-msg', text: `Could not load the list. ${e.message}` }));
      return d;
    }
    if (!items.length) {
      list.replaceChildren(h('p', { class: 'licenses-msg', text: 'The list is empty.' }));
      return d;
    }
    const sortName = (x) => String(x.name).replace(/^@/, '');
    items.sort((a, b) => sortName(a).localeCompare(sortName(b), 'en', { sensitivity: 'base' }));
    const str = (v) => (v === null || v === undefined ? '' : String(v).trim());
    let picked = null;
    const rows = items.map((x, i) => {
      const meta = [str(x.version), str(x.license)].filter(Boolean).join(' · ');
      const row = h('button', { class: 'license-row', type: 'button', id: `license-row-${i}`, data: { name: str(x.name) }, title: [str(x.name), meta].filter(Boolean).join('\n') },
        h('span', { class: 'license-name', text: str(x.name) }),
        meta ? h('span', { class: 'license-meta', text: meta }) : null);
      row.addEventListener('click', () => pick(x, row));
      return { x, row };
    });
    function pick(x, row) {
      if (picked) picked.removeAttribute('aria-current');
      picked = row;
      row.setAttribute('aria-current', 'true');
      const url = typeof x.url === 'string' && /^https:\/\/\S+$/i.test(x.url.trim()) ? x.url.trim() : '';
      const parts = [
        h('h3', { class: 'license-title', id: 'license-title', text: [str(x.name), str(x.version)].filter(Boolean).join(' ') }),
        h('p', { class: 'license-kind', text: str(x.license) ? `License: ${str(x.license)}` : 'License: not given' }),
      ];
      if (str(x.note)) parts.push(h('p', { class: 'license-note', text: str(x.note) }));
      if (url) {
        const web = h('button', { class: 'link-btn license-url', type: 'button', text: url, title: 'Open the website' });
        web.addEventListener('click', () => FC.call('app.openExternal', { url }).catch(() => {}));
        parts.push(web);
      }
      parts.push(str(x.text)
        ? h('pre', { class: 'license-text', id: 'license-text', tabIndex: 0, aria: { labelledby: 'license-title' }, text: String(x.text) })
        : h('p', { class: 'license-msg', id: 'license-text', text: url ? 'The full text is not included in the app. Open the website to read it.' : 'The full text is not included in the app.' }));
      detail.replaceChildren(...parts);
      const box = detail.querySelector('.license-text');
      if (box) box.scrollTop = 0;
    }
    let visible = rows;
    function filter() {
      const q = search.value.trim().toLowerCase();
      visible = rows.filter(({ x }) => !q || `${str(x.name)} ${str(x.license)}`.toLowerCase().includes(q));
      list.replaceChildren(...(visible.length ? visible.map((r) => r.row) : [h('p', { class: 'licenses-msg', text: 'Nothing found.' })]));
      setText(count, q ? `${visible.length} of ${rows.length}` : `${rows.length} programs`);
    }
    function move(from, step) {
      if (!visible.length) return;
      const i = visible.findIndex((r) => r.row === from);
      const next = visible[Math.max(0, Math.min(visible.length - 1, i < 0 ? 0 : i + step))];
      next.row.focus();
      pick(next.x, next.row);
    }
    search.addEventListener('input', filter);
    search.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'Enter') {
        e.preventDefault();
        move(null, 0);
      }
    });
    list.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      move(document.activeElement, e.key === 'ArrowDown' ? 1 : -1);
    });
    filter();
    pick(rows[0].x, rows[0].row);
    return d;
  };

  // Read-only (Settings).
  FC.showTerms = async function () {
    const legal = await loadOrSay();
    if (!legal) return;
    const version = String(legal.termsVersion || legalState().termsVersion || '');
    FC.dialog({
      title: 'Terms and Privacy',
      body: termsBody(legal, version, 'What you agreed to when you signed in.'),
      className: 'dialog-terms dialog-terms-read',
      actions: [{ label: 'Close', kind: 'primary', value: true, id: 'btn-terms-close' }],
    });
  };
  FC.showRules = async function () {
    const legal = await loadOrSay();
    if (!legal) return;
    const d = FC.dialog({
      title: legal.rulesTitle || 'The FastCompute rules',
      body: rulesBody(legal),
      className: 'dialog-small dialog-rules dialog-rules-read',
      actions: [{ label: 'Close', kind: 'primary', value: true, id: 'btn-rules-close' }],
    });
    setText(d.el.querySelector('.dialog-title'), legal.rulesTitle || 'The FastCompute rules');
  };
  FC.showHost = async function () {
    const legal = await loadOrSay();
    if (!legal) return;
    FC.dialog({
      title: legal.hostTitle || 'Rules for sharing',
      body: hostBody(legal),
      className: 'dialog-small dialog-rules dialog-host dialog-host-read',
      actions: [{ label: 'Close', kind: 'primary', value: true, id: 'btn-host-close' }],
    });
  };
})();
