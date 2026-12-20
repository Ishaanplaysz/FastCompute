'use strict';
// App-wide pieces around the pages:
// - top bar: the status light (dot + word), the "Update" button and Help; known-problem banners under it, and the
//   "view only" banner (this version can't rent or share any more: Update);
// - updates: the popup, its progress, and "What's new" after an update;
// - Help: questions and answers, Report a problem, Email us; and "Report" on rentals (FC.reportUser);
// - two notices over the whole window (nothing else can be clicked): this version is out of support, and the hub
//   refused this account or internet connection (state.blocked). Out of support wins: an update can fix the rest.
// FC.system.update(state) runs on every state change (topbar.js).
(function () {
  const { h, setText, show, num, clamp, ui } = FC;
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const str = (v) => (v === null || v === undefined ? '' : String(v).trim());
  const SUPPORT_EMAIL = 'Support.FastCompute@gmail.com';
  const vname = (v) => (str(v) ? `V${str(v).replace(/^v/i, '')}` : '');
  const quiet = (method, params) => FC.call(method, params || {}, { quiet: true });
  let supportEmail = SUPPORT_EMAIL;

  // Plain text with its line breaks kept (update notes, answers).
  const notesBox = (text, id) => h('div', { class: 'notes-text', id, tabIndex: 0, text: String(text || '').trim() });

  // A footer row like FC.dialog's, for dialogs whose buttons change while they are open.
  function footer(d) {
    const el = h('div', { class: 'dialog-actions' });
    d.el.appendChild(el);
    return el;
  }
  const btn = (label, kind, id, onClick, icon) => {
    const b = ui.button(label, { kind, id, icon });
    if (onClick) b.addEventListener('click', () => onClick(b));
    return b;
  };
  function errorLine(id) {
    const el = h('p', { class: 'field-error', id, role: 'alert', hidden: true });
    return {
      el,
      set(text) {
        setText(el, text || '');
        show(el, !!text);
      },
    };
  }

  // ---------------------------------------------------------------- top bar
  const STATUS = {
    ok: ['Working', 'FastCompute is working.'],
    connecting: ['Connecting', 'Connecting to FastCompute…'],
    down: ['Offline', "Can't reach FastCompute right now"],
    old: ['Updating', 'FastCompute is being updated. Some things may not work for a few minutes.'],
  };
  function hubStatus(s) {
    const hub = obj(s.hub);
    if (Object.prototype.hasOwnProperty.call(STATUS, hub.status)) return hub.status;
    if (hub.connected === true) return 'ok';
    if (hub.connected === false) return 'down';
    return 'connecting';
  }

  let bar = null;
  function mountBar() {
    if (bar) return;
    const word = h('span', { class: 'status-word', id: 'status-word' });
    const more = h('span', { class: 'sr-only' });
    const light = h('span', { class: 'status-light', id: 'status-light', role: 'status' },
      h('span', { class: 'status-dot', aria: { hidden: 'true' } }), word, more);
    const pill = ui.button('Update', { kind: 'soft', size: 'sm', icon: 'download', id: 'btn-update' });
    pill.classList.add('update-pill');
    pill.hidden = true;
    pill.addEventListener('click', () => openUpdate());
    const help = h('button', { class: 'icon-btn icon-btn-sm titlebar-help', type: 'button', id: 'btn-help', title: 'Help', aria: { label: 'Help' } }, FC.icon('help'));
    help.addEventListener('click', () => FC.openHelp());
    const titlebar = document.getElementById('titlebar');
    titlebar.append(h('div', { class: 'titlebar-tools' }, light, pill, help));
    const notices = h('div', { class: 'notices', id: 'notices', hidden: true });
    // View only (hub v15): this version can't rent or share any more. A calm banner with Update, no X (it stays until
    // the update).
    const viewOnlyBtn = ui.button('Update', { kind: 'primary', size: 'sm', icon: 'download', id: 'btn-view-only-update' });
    viewOnlyBtn.addEventListener('click', () => updateFromBanner(viewOnlyBtn));
    const viewOnlyText = h('span', { class: 'notice-text', id: 'view-only-text', text: VIEW_ONLY });
    const viewOnly = h('div', { class: 'notices', id: 'view-only', hidden: true },
      h('div', { class: 'notice-bar view-only-bar', role: 'status', data: { level: 'info' } },
        h('span', { class: 'notice-icon', aria: { hidden: 'true' } }, FC.icon('info')), viewOnlyText, viewOnlyBtn));
    titlebar.after(viewOnly, notices);
    bar = { light, word, more, pill, help, notices, viewOnly, viewOnlyText };
  }

  function paintLight(s) {
    const st = hubStatus(s);
    const [word, title] = STATUS[st];
    if (bar.light.dataset.status !== st) bar.light.dataset.status = st;
    setText(bar.word, word);
    setText(bar.more, `: ${title}`);
    if (bar.light.title !== title) bar.light.title = title;
  }

  // Known problems: one thin banner each (warn amber, info blue), X hides it (notices.dismiss).
  const hiding = new Set();
  let noticeKey = null;
  function paintNotices(s) {
    const all = (Array.isArray(s.notices) ? s.notices : []).filter((n) => n && str(n.id) && str(n.text));
    for (const id of [...hiding]) if (!all.some((n) => str(n.id) === id)) hiding.delete(id);
    const list = all.filter((n) => !hiding.has(str(n.id)));
    const key = list.map((n) => `${n.id}|${n.level}|${n.text}`).join('\n');
    if (key === noticeKey) return;
    noticeKey = key;
    bar.notices.replaceChildren(...list.map(noticeRow));
    show(bar.notices, list.length > 0);
  }
  function noticeRow(n) {
    const id = str(n.id);
    const level = n.level === 'warn' ? 'warn' : 'info';
    const x = h('button', { class: 'notice-x', type: 'button', title: 'Hide this message', aria: { label: 'Hide this message' } }, FC.icon('x'));
    const row = h('div', { class: 'notice-bar', role: 'status', data: { id, level } },
      h('span', { class: 'notice-icon', aria: { hidden: 'true' } }, FC.icon(level === 'warn' ? 'alert' : 'info')),
      h('span', { class: 'notice-text', text: str(n.text) }), x);
    x.addEventListener('click', async () => {
      hiding.add(id);
      noticeKey = null;
      paintNotices(FC.state);
      try {
        await FC.call('notices.dismiss', { id });
      } catch (_) {
        hiding.delete(id); // toast already shown; the banner comes back
        noticeKey = null;
        if (FC.state) paintNotices(FC.state);
      }
    });
    return row;
  }

  // View only (hub v15, state.rentShareBlocked): renting and sharing stop until FastCompute is updated; the rest works.
  const VIEW_ONLY = "This version can't rent or share any more. Update to rent and share again.";
  function paintViewOnly(s) {
    const b = obj(s.rentShareBlocked);
    show(bar.viewOnly, !!(s.ready && str(b.message)));
    if (bar.viewOnlyText.title !== str(b.message)) bar.viewOnlyText.title = str(b.message);
  }
  // Update: the update popup. No update found yet (or the last check failed): look for it first.
  async function updateFromBanner(button) {
    let u = updateOf(FC.state);
    if (u.state === 'none' || (u.state === 'error' && !u.version)) {
      let res;
      try {
        res = await ui.busy(button, () => quiet('update.check'), 'Checking…');
      } catch (e) {
        FC.toast('error', `Could not check for updates. ${e.message}`);
        return;
      }
      if (res && typeof res === 'object' && FC.state) FC.patchState({ update: Object.assign({}, obj(FC.state.update), res) });
      u = updateOf({ update: res && typeof res === 'object' ? res : FC.state && FC.state.update });
      if (u.state === 'none') {
        FC.toast('info', 'The new version is not ready yet. Please try again a bit later.');
        return;
      }
    }
    openUpdate();
  }

  // ---------------------------------------------------------------- updates
  const UPDATE_STATES = ['checking', 'available', 'downloading', 'ready', 'waiting', 'installing', 'error'];
  const OFFER = ['available', 'ready'];
  function updateOf(s) {
    const u = obj(s && s.update);
    return {
      state: UPDATE_STATES.includes(u.state) ? u.state : 'none',
      version: str(u.version),
      notes: u.notes === null || u.notes === undefined ? '' : String(u.notes).trim(),
      sizeMb: Math.max(0, num(u.sizeMb)),
      progress: Math.round(clamp(num(u.progress), 0, 100)),
      message: str(u.message),
      later: u.later === true,
      busy: Math.max(0, Math.round(num(u.busyHosting))),
    };
  }
  const busyText = (n) => (n === 1
    ? '1 person is using your PC right now. Updating now stops their PC (Trust Score -5).'
    : `${n} people are using your PC right now. Updating now stops their PCs (Trust Score -5 each).`);
  const downloadText = (u) => `Downloading the update… ${u.progress}%`;
  const INSTALLING = 'Updating… FastCompute will open again by itself.';
  const WAITING = 'FastCompute will update when nobody is using your PC.';

  // update.install: when 'now' | 'when_free'. Errors show in errEl (or a toast).
  async function install(when, button, err) {
    if (err) err.set('');
    try {
      const res = await ui.busy(button, () => quiet('update.install', { when }), 'Starting…');
      if (res && typeof res === 'object' && UPDATE_STATES.concat('none').includes(res.state) && FC.state) {
        FC.patchState({ update: Object.assign({}, obj(FC.state.update), res) });
      }
      return true;
    } catch (e) {
      if (err) err.set(e.message);
      else FC.toast('error', e.message);
      return false;
    }
  }

  // A progress bar with its words ("Downloading the update… 40%").
  function progressBox(id) {
    const fill = h('span', { class: 'progress-fill' });
    const track = h('div', { class: 'progress', role: 'progressbar', aria: { valuemin: '0', valuemax: '100', label: 'Download' } }, fill);
    const text = h('p', { class: 'update-progress-text', id });
    return {
      el: h('div', { class: 'update-progress' }, text, track),
      set(u) {
        setText(text, downloadText(u));
        fill.style.width = `${u.progress}%`;
        track.setAttribute('aria-valuenow', String(u.progress));
      },
    };
  }
  const spinnerLine = (text, id) => h('div', { class: 'update-wait' }, h('span', { class: 'spinner spinner-sm', aria: { hidden: 'true' } }), h('p', { id, text }));

  let upd = null; // the open update dialog
  let autoOpened = null; // the version whose popup opened by itself (once)
  function openUpdate() {
    if (upd) return upd.d;
    const body = h('div', { class: 'update-body', id: 'update-body' });
    let phase = '';
    let saidLater = false;
    const d = FC.dialog({
      title: 'Update',
      body,
      className: 'dialog-small dialog-update',
      onClose: () => {
        upd = null;
        // Closing the popup of a new version counts as Later (no popup again; the Update button stays).
        const u = updateOf(FC.state);
        if (!saidLater && OFFER.includes(u.state) && !u.later) later(null);
        if (FC.state) paintUpdate(FC.state, layerShown());
      },
    });
    const foot = footer(d);
    const titleEl = d.el.querySelector('.dialog-title');
    const err = errorLine('update-error');
    let live = null; // in-place updates within one phase

    async function later(button) {
      saidLater = true;
      try {
        await (button ? ui.busy(button, () => quiet('update.later'), 'Later') : quiet('update.later'));
        if (FC.state) FC.patchState({ update: Object.assign({}, obj(FC.state.update), { later: true }) });
      } catch (_) {
        // not important: the popup just stays closed for now
      }
      d.close('later');
    }

    function build(u, s) {
      live = null;
      err.set('');
      const parts = [];
      const buttons = [];
      if (OFFER.includes(u.state)) {
        setText(titleEl, `FastCompute ${vname(u.version) || 'update'} is ready`);
        if (u.notes) parts.push(h('p', { class: 'field-label', text: 'What is new:' }), notesBox(u.notes, 'update-notes'));
        const size = u.state === 'ready' ? 'It is downloaded and ready to install.' : u.sizeMb ? `Size: ${Math.round(u.sizeMb)} MB` : '';
        if (size) parts.push(h('p', { class: 'dialog-note', id: 'update-size', text: size }));
        if (u.busy > 0) {
          parts.push(h('div', { class: 'flash flash-warn update-busy', id: 'update-busy', text: busyText(u.busy) }));
          buttons.push(btn('Later', 'soft', 'btn-update-later', (b) => later(b)),
            btn('Update now', 'danger', 'btn-update-now', (b) => install('now', b, err)),
            btn("Update when they're done", 'primary', 'btn-update-when-free', (b) => install('when_free', b, err)));
        } else {
          buttons.push(btn('Later', 'soft', 'btn-update-later', (b) => later(b)),
            btn('Install now', 'primary', 'btn-update-install', (b) => install('now', b, err)));
        }
      } else if (u.state === 'downloading') {
        setText(titleEl, 'Downloading the update');
        const p = progressBox('update-progress-text');
        live = (x) => p.set(x);
        parts.push(p.el, h('p', { class: 'dialog-note', text: 'You can close this. The download keeps going.' }));
        buttons.push(btn('Close', 'primary', 'btn-update-close', () => d.close('close')));
      } else if (u.state === 'waiting') {
        setText(titleEl, 'The update is waiting');
        parts.push(h('p', { class: 'dialog-text', id: 'update-waiting', text: WAITING }));
        if (u.busy > 0) {
          const warn = h('div', { class: 'flash flash-warn update-busy', id: 'update-busy' });
          live = (x) => setText(warn, busyText(x.busy));
          parts.push(warn);
          buttons.push(btn('Update now', 'danger', 'btn-update-now', (b) => install('now', b, err)));
        }
        buttons.push(btn('Close', 'primary', 'btn-update-close', () => d.close('close')));
      } else if (u.state === 'installing') {
        setText(titleEl, 'Updating FastCompute');
        parts.push(spinnerLine(INSTALLING, 'update-installing'));
      } else if (u.state === 'error' && !u.version) {
        // The check itself failed (no update was found or offered): try the check again, not an install.
        setText(titleEl, 'Check for updates');
        parts.push(h('p', { class: 'dialog-text', id: 'update-error-text', text: u.message || "Can't check for updates right now." }));
        buttons.push(btn('Close', 'soft', 'btn-update-close', () => d.close('close')),
          btn('Try again', 'primary', 'btn-update-recheck', async (b) => {
            err.set('');
            try {
              await ui.busy(b, () => quiet('update.check'), 'Checking…');
            } catch (e) {
              err.set(e.message);
            }
          }));
      } else if (u.state === 'error') {
        setText(titleEl, 'The update did not work');
        parts.push(h('p', { class: 'dialog-text', id: 'update-error-text', text: u.message || 'Something went wrong while updating.' }));
        buttons.push(btn('Close', 'soft', 'btn-update-close', () => d.close('close')),
          btn('Try again', 'primary', 'btn-update-retry', (b) => install('now', b, err)));
      } else if (u.state === 'checking') {
        setText(titleEl, 'Checking for updates');
        parts.push(spinnerLine('Checking for updates…', 'update-checking'));
        buttons.push(btn('Close', 'soft', 'btn-update-close', () => d.close('close')));
      } else {
        setText(titleEl, 'You have the newest version');
        const v = vname(obj(s.app).version);
        parts.push(h('p', { class: 'dialog-text', id: 'update-none', text: v ? `FastCompute ${v} is the newest version.` : 'This is the newest version of FastCompute.' }));
        buttons.push(btn('OK', 'primary', 'btn-update-ok', () => d.close('ok')));
      }
      parts.push(err.el);
      body.replaceChildren(...parts);
      foot.replaceChildren(...buttons);
      show(foot, buttons.length > 0);
    }

    // The main button gets the focus when the dialog opens and whenever its buttons change under the focus.
    const focusMain = () => {
      const first = foot.querySelector('.btn-primary') || foot.querySelector('.btn') || d.el.querySelector('.dialog-x');
      if (first && !first.hidden) first.focus();
    };
    function paint(s) {
      const u = updateOf(s);
      // The demo "opens again" after installing: the popup has done its job.
      if (u.state === 'none' && phase.startsWith('installing|')) {
        d.close('done');
        return;
      }
      if (OFFER.includes(u.state)) autoOpened = u.version;
      const key = `${u.state}|${u.version}|${u.busy > 0}|${u.notes.length}|${u.message}`;
      if (key !== phase) {
        const hadFocus = d.el.contains(document.activeElement);
        phase = key;
        build(u, s);
        if (hadFocus && !d.el.contains(document.activeElement)) focusMain();
      }
      if (live) live(u);
    }

    upd = { d, paint };
    paint(FC.state || {});
    setTimeout(() => {
      if (upd && upd.d === d && !foot.contains(document.activeElement)) focusMain();
    }, 40);
    return d;
  }

  function paintUpdate(s, blocking) {
    const u = updateOf(s);
    if (upd) upd.paint(s);
    else if (!blocking && s.ready && OFFER.includes(u.state) && !u.later && autoOpened !== u.version && !FC.dialogCount()) {
      autoOpened = u.version;
      openUpdate();
    }
    const pill = bar.pill;
    // A failed check (no version known) is not a failed update: no button for it in the top bar.
    const showPill = !upd && !blocking && ((OFFER.includes(u.state) && (u.later || autoOpened === u.version))
      || ['downloading', 'waiting', 'installing'].includes(u.state) || (u.state === 'error' && !!u.version));
    show(pill, showPill);
    if (!showPill) return;
    const label = u.state === 'downloading' ? `Update ${u.progress}%` : u.state === 'installing' ? 'Updating…' : 'Update';
    ui.setLabel(pill, label);
    const titles = {
      downloading: downloadText(u),
      waiting: WAITING,
      installing: INSTALLING,
      error: 'The update did not work. Click to try again.',
    };
    const title = titles[u.state] || `FastCompute ${vname(u.version) || 'update'} is ready. Click to see it.`;
    if (pill.title !== title) pill.title = title;
    pill.classList.toggle('is-error', u.state === 'error');
  }

  // Settings > About > Check for updates.
  FC.checkForUpdates = async function (button, textEl) {
    setText(textEl, '');
    let res;
    try {
      res = await ui.busy(button, () => quiet('update.check'), 'Checking…');
    } catch (e) {
      setText(textEl, `Could not check for updates. ${e.message}`);
      return;
    }
    if (res && typeof res === 'object' && FC.state) FC.patchState({ update: Object.assign({}, obj(FC.state.update), res) });
    const u = updateOf({ update: res && typeof res === 'object' ? res : FC.state && FC.state.update });
    if (u.state === 'none' || u.state === 'checking') setText(textEl, 'You have the newest version.');
    else if (u.state === 'error') setText(textEl, u.message || 'Could not check for updates.');
    else openUpdate();
  };

  // "What's new in V0.0.1.4" once after an update (whatsNew.seen hides it).
  let newsOpen = false;
  let newsShown = null;
  function checkWhatsNew(s, blocking) {
    const w = s.whatsNew && typeof s.whatsNew === 'object' ? s.whatsNew : null;
    if (!w || newsOpen || blocking || !s.ready || FC.dialogCount()) return;
    const key = `${str(w.version)}|${str(w.notes).length}`;
    if (newsShown === key) return;
    newsShown = key;
    newsOpen = true;
    const d = FC.dialog({
      title: w.version ? `What's new in ${vname(w.version)}` : "What's new",
      body: w.notes ? notesBox(w.notes, 'whats-new-notes') : h('p', { class: 'dialog-text', text: 'FastCompute was updated.' }),
      className: 'dialog-small dialog-whats-new',
      actions: [{ label: 'OK', kind: 'primary', value: true, id: 'btn-whats-new-ok' }],
    });
    d.closed.then(() => {
      newsOpen = false;
      quiet('whatsNew.seen').catch(() => {});
    });
  }

  // "Important notice" once after a hotfix: an important fix that went in by itself (what was fixed), or one that was
  // taken back out because FastCompute did not run well with it (hotfix.noticeSeen hides it).
  let hotfixOpen = false;
  let hotfixShown = null;
  function checkHotfixNotice(s, blocking) {
    const n = s.hotfixNotice && typeof s.hotfixNotice === 'object' ? s.hotfixNotice : null;
    if (!n || hotfixOpen || blocking || !s.ready || FC.dialogCount()) return;
    const key = `${str(n.kind)}|${str(n.number)}|${str(n.notes).length}`;
    if (hotfixShown === key) return;
    hotfixShown = key;
    hotfixOpen = true;
    const v = vname(obj(s.app).version);
    const fix = `hotfix ${num(n.number) || ''}`.trim();
    const body = n.kind === 'rolled-back'
      ? h('div', { class: 'hotfix-notice-body' },
        h('p', { class: 'dialog-text', id: 'hotfix-notice-text', text: `An important fix for FastCompute (${fix}${v ? ` for ${v}` : ''}) did not work well on this PC, so FastCompute went back to how it was before. Nothing was lost.` }),
        h('p', { class: 'dialog-text', text: 'The fix will come again in the next update.' }))
      : h('div', { class: 'hotfix-notice-body' },
        h('p', { class: 'dialog-text', id: 'hotfix-notice-text', text: `FastCompute got an important fix (${fix}${v ? ` for ${v}` : ''}). It was put in by itself, and FastCompute started again for it.` }),
        h('p', { class: 'dialog-text hotfix-notice-what', text: 'What was fixed:' }),
        notesBox(str(n.notes) || 'Bug fixes.', 'hotfix-notice-notes'));
    const d = FC.dialog({
      title: 'Important notice',
      body,
      className: 'dialog-small dialog-hotfix-notice',
      actions: [{ label: 'OK', kind: 'primary', value: true, id: 'btn-hotfix-notice-ok' }],
    });
    d.closed.then(() => {
      hotfixOpen = false;
      quiet('hotfix.noticeSeen').catch(() => {});
    });
  }

  // ---------------------------------------------------------------- Email us
  FC.emailUs = async function (button, ticket) {
    try {
      await ui.busy(button, () => quiet('support.emailUs', ticket ? { ticket } : {}), 'Opening…');
      FC.toast('info', `Your mail app should open now. If it doesn't, write to ${supportEmail}.`);
    } catch (_) {
      FC.toast('error', `Could not open your mail app. Please write to ${supportEmail}.`);
    }
  };

  // ---------------------------------------------------------------- Help
  let help = null;
  FC.openHelp = function () {
    if (help) return help;
    const body = h('div', { class: 'help-body', id: 'help-body' });
    const d = FC.dialog({ title: 'Help', body, className: 'dialog-help', onClose: () => {
      help = null;
      lower();
    } });
    help = d;
    raise(d);
    const foot = footer(d);
    const titleEl = d.el.querySelector('.dialog-title');
    const emailNote = h('p', { class: 'dialog-note', id: 'help-email', text: `Our email: ${supportEmail}` });
    const faq = h('div', { class: 'faq', id: 'help-faq' }, ui.skeleton(4, { avatar: false }));
    let problemText = '';
    let includeLogs = true;

    function faqItem(x, i) {
      const id = `faq-a-${i}`;
      const q = h('button', { class: 'faq-q', type: 'button', id: `faq-q-${i}`, aria: { expanded: 'false', controls: id } },
        h('span', { class: 'faq-q-text', text: str(x.q) }),
        h('span', { class: 'faq-chev', aria: { hidden: 'true' } }, FC.icon('chevron')));
      const a = h('div', { class: 'faq-a', id, role: 'region', aria: { labelledby: `faq-q-${i}` }, hidden: true, text: String(x.a).trim() });
      q.addEventListener('click', () => {
        const open = q.getAttribute('aria-expanded') !== 'true';
        q.setAttribute('aria-expanded', open ? 'true' : 'false');
        a.hidden = !open;
      });
      return h('div', { class: 'faq-item' }, q, a);
    }
    quiet('support.help').then((res) => {
      const r = obj(res);
      if (/@/.test(str(r.email))) supportEmail = str(r.email);
      setText(emailNote, `Our email: ${supportEmail}`);
      const list = (Array.isArray(r.faq) ? r.faq : []).filter((x) => x && str(x.q) && str(x.a));
      faq.replaceChildren(...(list.length ? list.map(faqItem) : [h('p', { class: 'muted', text: 'No questions here yet.' })]));
    }).catch((e) => {
      faq.replaceChildren(h('p', { class: 'muted', id: 'help-faq-error', text: `Could not load the questions. ${e.message}` }));
    });

    function viewFaq() {
      setText(titleEl, 'Help');
      body.replaceChildren(
        h('p', { class: 'dialog-text', text: 'Click a question to see the answer.' }),
        faq,
        h('div', { class: 'help-contact' },
          h('p', { class: 'field-label', text: 'Still need help?' }),
          h('div', { class: 'help-contact-actions' },
            btn('Report a problem', 'soft', 'btn-help-report', viewReport, 'alert'),
            btn('Email us', 'soft', 'btn-help-email', (b) => FC.emailUs(b))),
          emailNote));
      foot.replaceChildren(btn('Close', 'primary', 'btn-help-close', () => d.close('close')));
    }

    function viewReport() {
      setText(titleEl, 'Report a problem');
      const text = h('textarea', { class: 'text-input text-area', id: 'help-problem-text', rows: 5, maxLength: 4000,
        placeholder: 'For example: the Rent page stays empty after I sign in.' });
      text.value = problemText;
      text.addEventListener('input', () => {
        problemText = text.value;
      });
      const logs = ui.checkbox({ label: "Add the app's notes (they help us fix it; no passwords or files)", id: 'help-include-logs', checked: includeLogs,
        onChange: (v) => {
          includeLogs = v;
        } });
      const err = errorLine('help-problem-error');
      body.replaceChildren(
        h('label', { class: 'field-label', htmlFor: 'help-problem-text', text: 'What went wrong?' }),
        text, logs.el, err.el);
      const send = btn('Send', 'primary', 'btn-help-send', async (b) => {
        const words = text.value.trim();
        if (!words) {
          err.set('Please write what went wrong.');
          text.focus();
          return;
        }
        err.set('');
        try {
          const res = await ui.busy(b, () => quiet('support.reportProblem', { text: words, includeLogs: logs.get() }), 'Sending…');
          problemText = '';
          viewThanks(str(obj(res).ticket));
        } catch (e) {
          err.set(e.message);
        }
      }, 'send');
      foot.replaceChildren(btn('Back', 'soft', 'btn-help-back', viewFaq), send);
      setTimeout(() => text.focus(), 30);
    }

    function viewThanks(ticket) {
      setText(titleEl, 'Thanks!');
      body.replaceChildren(h('p', { class: 'dialog-text', id: 'help-ticket-text' },
        ticket ? 'Thanks! Your ticket number is ' : 'Thanks! We got your message. ',
        ticket ? h('strong', { class: 'ticket', text: ticket }) : null,
        ticket ? '. We will email you.' : 'We will email you.'));
      const done = btn('Done', 'primary', 'btn-help-done', () => d.close('done'));
      foot.replaceChildren(btn('Email us about it', 'soft', 'btn-help-email-ticket', (b) => FC.emailUs(b, ticket || undefined)), done);
      setTimeout(() => done.focus(), 30);
    }

    viewFaq();
    return d;
  };

  // ---------------------------------------------------------------- report a host or a renter
  const REASONS = [
    ['illegal', 'Illegal stuff'],
    ['deepfake', 'Harmful AI deepfakes'],
    ['mining', 'Crypto-mining'],
    ['rude', 'Rude or harmful'],
    ['other', 'Something else'],
  ];
  // row: a rental (side 'host': I rent from them) or a hosting row (side 'renter': they rent from me).
  FC.reportUser = function (row, side) {
    if (!row || !row.id) return null;
    const who = side === 'renter' ? 'renter' : 'host';
    const name = str(who === 'renter' ? row.renter : row.host);
    let reason = '';
    let d = null;
    const err = errorLine('report-error');
    const text = h('textarea', { class: 'text-input text-area', id: 'report-text', rows: 3, maxLength: 2000, placeholder: 'What happened? (you can skip this)' });
    const send = btn('Send report', 'primary', 'btn-report-send', async (b) => {
      if (!reason) return;
      err.set('');
      try {
        const res = await ui.busy(b, () => quiet('support.reportUser', { rentalId: row.id, reason, text: text.value.trim() }), 'Sending…');
        thanks(str(obj(res).ticket));
      } catch (e) {
        err.set(e.message);
      }
    });
    send.disabled = true;
    const inputs = [];
    const choices = h('fieldset', { class: 'os-row report-reasons', id: 'report-reasons' },
      h('legend', { class: 'field-label', text: name ? `What did ${name} do?` : 'What happened?' }),
      ...REASONS.map(([value, label]) => {
        const id = `report-reason-${value}`;
        const input = h('input', { class: 'os-input', type: 'radio', name: 'report-reason', id, value });
        input.addEventListener('change', () => {
          reason = value;
          send.disabled = false;
        });
        inputs.push(input);
        return h('label', { class: 'os-choice report-choice', htmlFor: id }, input, h('span', { class: 'report-choice-text', text: label }));
      }));
    const body = h('div', { class: 'report-body' }, choices,
      h('label', { class: 'field-label', htmlFor: 'report-text', text: 'Tell us more (you can skip this)' }), text,
      h('p', { class: 'dialog-note', text: 'We never tell them who reported them.' }), err.el);
    d = FC.dialog({ title: `Report this ${who}`, body, className: 'dialog-small dialog-report', initialFocus: inputs[0] });
    const foot = footer(d);
    foot.append(btn('Cancel', 'soft', 'btn-report-cancel', () => d.close(false)), send);

    function thanks(ticket) {
      setText(d.el.querySelector('.dialog-title'), 'Thanks for telling us');
      body.replaceChildren(
        h('p', { class: 'dialog-text', id: 'report-ticket-text' },
          ticket ? 'We got your report. Your ticket number is ' : 'We got your report.',
          ticket ? h('strong', { class: 'ticket', text: ticket }) : null, ticket ? '.' : null),
        h('p', { class: 'dialog-text', text: 'We never tell them who reported them.' }));
      const done = btn('Done', 'primary', 'btn-report-done', () => d.close(true));
      foot.replaceChildren(done);
      setTimeout(() => done.focus(), 30);
    }
    return d;
  };
  // The small "Report" text button on rental and hosting rows.
  FC.reportButton = function (onClick, title) {
    const b = h('button', { class: 'link-btn report-link', type: 'button', data: { act: 'report' }, text: 'Report', title });
    b.addEventListener('click', onClick);
    return b;
  };

  // ---------------------------------------------------------------- notices over the whole window
  let layer = null;
  let layerKey = '';
  let blockedClosed = '';
  let inerted = [];
  let raisedDialog = null;
  const layerShown = () => !!layer && !layer.hidden;

  function blockedOf(s) {
    const b = s.blocked;
    if (typeof b === 'string' && b.trim()) return { kind: 'account', message: b.trim() };
    if (b && typeof b === 'object' && str(b.message)) return { kind: b.kind === 'ip' ? 'ip' : 'account', message: str(b.message) };
    return null;
  }
  const outOfSupport = (s) => obj(s.support).state === 'out_of_support';

  function setInert(on) {
    for (const el of inerted) el.inert = false;
    inerted = [];
    if (!on) return;
    for (const el of document.body.children) {
      if (el === layer || el.id === 'toasts' || el.inert || el.tagName === 'SCRIPT') continue;
      if (raisedDialog && el.id === 'dialog-layer') continue;
      el.inert = true;
      inerted.push(el);
    }
  }
  // Help opens above the notice (the notice's own Help link); the dialogs under the notice stay hidden.
  function raise(d) {
    if (!layerShown()) return;
    raisedDialog = d;
    d.el.parentElement.classList.add('is-raised');
    document.body.classList.add('block-raised');
    setInert(true);
  }
  function lower() {
    if (!raisedDialog) return;
    raisedDialog = null;
    document.body.classList.remove('block-raised');
    if (layerShown()) {
      setInert(true);
      const first = layer.querySelector('.btn-primary') || layer.querySelector('button');
      if (first) first.focus();
    }
  }

  function supportCard(s, u) {
    const sup = obj(s.support);
    const v = vname(obj(s.app).version);
    const latest = vname(sup.latest);
    const msg = str(sup.message) || `This version of FastCompute${v ? ` (${v})` : ''} is out of support.${latest ? ` Please update to ${latest}.` : ' Please update it.'}`;
    const err = errorLine('support-error');
    const parts = [
      h('div', { class: 'block-head' },
        h('span', { class: 'block-icon block-icon-info', aria: { hidden: 'true' } }, FC.icon('download', 20)),
        h('h2', { class: 'block-title', id: 'block-title', text: 'Please update FastCompute' })),
      h('p', { class: 'block-text', id: 'block-text', text: msg }),
    ];
    let live = null;
    const updateBtn = btn(u.state === 'error' ? 'Try again' : 'Update now', 'primary', 'btn-support-update', (b) => install('now', b, err));
    if (u.state === 'downloading') {
      const p = progressBox('support-progress-text');
      live = (x) => p.set(x);
      parts.push(p.el);
    } else if (u.state === 'installing') parts.push(spinnerLine(INSTALLING, 'support-installing'));
    else if (u.state === 'waiting') parts.push(h('p', { class: 'dialog-text', text: WAITING }));
    else if (u.state === 'checking') parts.push(spinnerLine('Checking for updates…', 'support-checking'));
    else if (u.state === 'error') parts.push(h('p', { class: 'field-error', id: 'support-update-error', text: u.message || 'The update did not work.' }));
    parts.push(err.el);
    const helpLink = h('button', { class: 'link-btn', type: 'button', id: 'btn-support-help', text: 'Help' });
    helpLink.addEventListener('click', () => FC.openHelp());
    const working = ['downloading', 'installing', 'checking'].includes(u.state);
    parts.push(h('div', { class: 'block-actions' }, helpLink, working ? null : updateBtn));
    return { card: h('div', { class: 'block-card', id: 'support-card' }, ...parts), live };
  }

  function blockedRow(a, signedIn) {
    const name = str(a.name) || str(a.email) || 'this account';
    const label = signedIn ? `Switch to ${name}` : `Continue as ${name}`;
    const nameEl = h('span', { class: 'saved-account-name', text: label });
    const row = h('button', { class: 'blocked-account-row', type: 'button', data: { id: a.id }, title: [a.name, a.email].filter(Boolean).join('\n') },
      h('img', { class: 'avatar-img', src: FC.avatarSrc(a), alt: '' }),
      h('span', { class: 'saved-account-texts' }, nameEl, a.email ? h('span', { class: 'saved-account-email', text: a.email }) : null),
      h('span', { class: 'saved-account-go', aria: { hidden: 'true' } }, FC.icon('chevron')));
    row.addEventListener('click', async () => {
      if (row.disabled) return;
      row.disabled = true;
      row.classList.add('is-busy');
      row.setAttribute('aria-busy', 'true');
      setText(nameEl, signedIn ? `Switching to ${name}…` : `Signing in as ${name}…`);
      try {
        await FC.switchAccount(a, { confirm: false }); // errors show as toasts
      } catch (_) {
        // toast already shown
      }
      row.disabled = false;
      row.classList.remove('is-busy');
      row.removeAttribute('aria-busy');
      setText(nameEl, label);
    });
    return row;
  }

  function blockedCard(s, b) {
    const signedIn = !!s.user;
    const others = (s.accounts || []).filter((a) => a && a.id && !a.current && (!signedIn || a.id !== s.user.id));
    let main;
    if (signedIn) {
      main = ui.button('Sign out', { kind: 'primary', icon: 'signout', id: 'btn-blocked-signout' });
      main.addEventListener('click', () => FC.signOut(main, { confirm: false }));
    } else {
      main = ui.button('Close', { kind: 'primary', id: 'btn-blocked-close' });
      main.addEventListener('click', () => {
        blockedClosed = b.message;
        layerKey = '';
        hideLayer();
      });
    }
    const email = btn('Email us', 'soft', 'btn-blocked-email', (x) => FC.emailUs(x));
    const who = signedIn ? [s.user.name, s.user.email].filter(Boolean).join(' · ') : '';
    const card = h('div', { class: 'block-card', id: 'blocked-card', data: { kind: b.kind } },
      h('div', { class: 'block-head' },
        h('span', { class: 'block-icon', aria: { hidden: 'true' } }, FC.icon('alert', 20)),
        h('h2', { class: 'block-title', id: 'block-title', text: b.kind === 'ip' ? 'This internet connection is blocked' : 'This account is blocked' })),
      h('p', { class: 'block-text', id: 'blocked-text', text: b.message }),
      who ? h('p', { class: 'blocked-who', id: 'blocked-who', text: `Signed in as ${who}`, title: who }) : null,
      others.length ? h('div', { class: 'blocked-switch', id: 'blocked-switch', role: 'group', aria: { labelledby: 'blocked-switch-title' } },
        h('p', { class: 'blocked-switch-title', id: 'blocked-switch-title', text: signedIn ? 'Or use another account on this PC:' : 'Use another account on this PC:' }),
        ...others.map((a) => blockedRow(a, signedIn))) : null,
      h('div', { class: 'block-actions' }, email, main));
    return { card, live: null };
  }

  let layerLive = null;
  function paintLayer(s) {
    const u = updateOf(s);
    let what = null;
    if (outOfSupport(s)) what = { kind: 'support', key: `support|${str(obj(s.support).message)}|${obj(s.app).version}|${u.state}|${u.message}` };
    else {
      const b = blockedOf(s);
      if (b && !(!s.user && blockedClosed === b.message)) {
        what = { kind: 'blocked', b, key: ['blocked', b.kind, b.message, s.user ? s.user.id : '', ...(s.accounts || []).map((a) => [a.id, a.current, a.name, a.email].join(':'))].join('|') };
      }
      if (!b) blockedClosed = '';
      else if (s.user) blockedClosed = '';
    }
    if (!what) {
      hideLayer();
      return false;
    }
    if (!layer) {
      layer = h('div', { class: 'block-layer', id: 'block-layer', role: 'alertdialog', hidden: true, aria: { modal: 'true', labelledby: 'block-title' } });
      document.body.appendChild(layer);
    }
    if (what.key !== layerKey || layer.hidden) {
      layerKey = what.key;
      const hadFocus = layer.contains(document.activeElement);
      const built = what.kind === 'support' ? supportCard(s, u) : blockedCard(s, what.b);
      layerLive = built.live;
      const wasHidden = layer.hidden;
      layer.dataset.kind = what.kind;
      layer.setAttribute('aria-describedby', what.kind === 'support' ? 'block-text' : 'blocked-text');
      layer.replaceChildren(built.card);
      if (wasHidden) {
        if (FC.closePopover) FC.closePopover();
        layer.hidden = false;
      }
      setInert(true);
      if (!raisedDialog && (wasHidden || hadFocus || !layer.contains(document.activeElement))) {
        setTimeout(() => {
          if (layer.hidden || raisedDialog || layer.contains(document.activeElement)) return;
          const first = layer.querySelector('.btn-primary') || layer.querySelector('button');
          if (first) first.focus();
        }, 0);
      }
    }
    if (layerLive) layerLive(u);
    return true;
  }
  function hideLayer() {
    layerKey = '';
    layerLive = null;
    if (!layer || layer.hidden) return;
    layer.hidden = true;
    layer.replaceChildren();
    if (raisedDialog) {
      raisedDialog = null;
      document.body.classList.remove('block-raised');
    }
    setInert(false);
  }

  // While a notice shows (and Help is not open above it), Escape does nothing and Tab stays inside it.
  window.addEventListener('keydown', (e) => {
    if (!layerShown() || raisedDialog) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key !== 'Tab') return;
    const items = [...layer.querySelectorAll('button:not(:disabled)')];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : (i < 0 || i === items.length - 1 ? 0 : i + 1);
    e.preventDefault();
    e.stopPropagation();
    items[next].focus();
  }, true);

  FC.system = {
    update(s) {
      mountBar();
      paintLight(s);
      paintViewOnly(s);
      paintNotices(s);
      const blocking = paintLayer(s);
      paintUpdate(s, blocking);
      checkWhatsNew(s, blocking);
      checkHotfixNotice(s, blocking);
    },
    supportEmail: () => supportEmail,
  };
})();
