'use strict';
// Rent & Share -> "Share your PC": others rent your whole mini-PC (cores + RAM + disk), your storage folder and
// your graphics card from the Rent tab. One card per kind: switch, amounts (dropdowns), prices (number inputs)
// and the engine's status line.
(function () {
  const { h, setText, show, num, clamp, fmt, ui } = FC;
  FC.views = FC.views || {};
  const t = {};

  // Saves a change. kind: 'minipc' | 'storage' | 'gpu'.
  // opts.quiet: no toast when it fails (the caller shows the error itself).
  FC.sharingUpdate = async function (kind, patch, reason, opts) {
    if (!FC.requireAccount(reason || 'Sign in to share and earn credits.')) return false;
    const who = FC.state && FC.state.user ? FC.state.user.id : null;
    const sharing = await FC.call('sharing.update', Object.assign({ kind }, patch), opts);
    // Only use the answer if the same account is still signed in (a switch stops sharing).
    const still = FC.state && FC.state.user && FC.state.user.id === who;
    if (still && sharing && typeof sharing === 'object' && sharing[kind]) FC.patchState({ sharing });
    return true;
  };

  FC.chooseStorageFolder = async function (btn) {
    try {
      const r = await ui.busy(btn, () => FC.call('sharing.chooseFolder', {}), 'Choosing…');
      if (r && r.folder && FC.state) {
        const sharing = Object.assign({}, FC.state.sharing, { storage: Object.assign({}, FC.state.sharing.storage, { folder: r.folder }) });
        FC.patchState({ sharing });
        FC.toast('success', 'Folder changed.');
      }
    } catch (_) {
      // toast already shown
    }
  };

  const has = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
  const range = (lo, hi) => {
    const out = [];
    for (let i = lo; i <= hi; i++) out.push(i);
    return out;
  };
  const steps = (list, hi) => list.filter((v) => v <= hi);
  const opt = (values, unit) => values.map((v) => ({ value: v, label: unit ? `${v} ${unit}` : String(v) }));
  const withCurrent = (values, current) => (values.includes(current) || !current ? values : values.concat(current).sort((a, b) => a - b));
  // Dropdown choices: the steps up to max (all of them when max is unknown), plus the current value.
  function choices(list, max, current) {
    const out = withCurrent(Number.isFinite(max) ? steps(list, max) : list.slice(), current);
    return out.length ? out : list.slice(0, 1);
  }

  const GPU_UNSUPPORTED = "This graphics card can't be shared yet. You can still rent one in the Rent tab.";

  // Price keys: [label, decimals].
  const PRICES = {
    cpuCoreHour: ['Per core, per hour', 2],
    ramGbHour: ['Per GB of RAM, per hour', 2],
    diskGbDay: ['Per GB of disk, per day', 3],
    storageGb: ['Per GB every 30 days', 2],
    gpuMinute: ['Per GPU-hour', 2],
  };

  // One thing you share ({ kind }). Its element ids start with share-<id>- (id: the kind, or a second place for it).
  // A change that fails (e.g. "Nothing is left to share here: ...") shows in the card's red error box, not a toast.
  function target({ kind, id = kind }) {
    const error = ui.status({ id: `share-${id}-error` });
    return {
      id,
      kind,
      error,
      where: () => ({ kind }),
      cfg: () => FC.state.sharing[kind],
      async update(patch, to = kind) {
        try {
          const ok = await FC.sharingUpdate(to, patch, undefined, { quiet: true });
          if (ok) error.set(null);
          return ok;
        } catch (e) {
          error.set({ kind: 'error', text: e.message });
          const r = error.el.getBoundingClientRect();
          const box = document.getElementById('panels').getBoundingClientRect();
          if (r.top < box.top || r.bottom > box.bottom) error.el.scrollIntoView({ block: 'nearest' });
          throw e;
        }
      },
    };
  }

  // GPU settings and quotes stay per minute for older apps. Hosts edit the hourly rate.
  function priceField(tg, key, id) {
    const [label, decimals] = PRICES[key];
    const gpu = key === 'gpuMinute';
    const most = h('span', { class: 'price-most', id: `${id}-most` });
    const max = () => FC.state?.sharing?.priceLimits?.[gpu ? 'gpuHour' : key] ?? (gpu ? 250 : key === 'cpuCoreHour' ? 20 : 100);
    const field = ui.numberField({
      id, label, unit: 'credits', min: 0.01, decimals, compact: true,
      problem(v, typing) {
        if (v > max()) return `That price is too high. The most is ${max()} credits.${typing ? '' : ' Your old price stays.'}`;
        if (typing) return '';
        if (!v) return 'Please type a price, like 1.50. Your old price stays.';
        return v < 0.01 ? 'That price is too low. The least is 0.01 credits. Your old price stays.' : '';
      },
      onCommit: (v) => tg.update({ prices: { [key]: gpu ? v / 60 : v } }),
    });
    field.input.setAttribute('aria-describedby', `${id}-most ${id}-hint`);
    field.el.querySelector('.num-wrap').appendChild(most);
    return {
      el: field.el,
      set(v, options) {
        setText(most, `Most: ${max()}`);
        field.set(gpu ? v * 60 : v, options);
      },
    };
  }

  async function chooseFriend(tg) {
    if (!FC.requireAccount('Sign in to share with a friend.')) return false;
    const user = FC.state.user.id;
    const id = `share-${tg.id}-friend-name`;
    const name = h('input', { class: 'text-input', id, type: 'text', maxLength: 20, placeholder: 'FastCompute username', autocomplete: 'off' });
    const error = ui.status({ id: `${id}-error` });
    const d = FC.dialog({
      title: 'Share to a friend',
      className: 'dialog-small',
      initialFocus: name,
      body: h('div', {},
        h('p', { class: 'dialog-text', text: 'Only this account can rent it, for free. Check the username before turning sharing on.' }),
        h('label', { class: 'field-label', htmlFor: id, text: 'Friend’s FastCompute username' }), name, error.el),
      actions: [
        { label: 'Cancel', kind: 'soft', value: false },
        { label: 'Choose friend', kind: 'primary', value: true, id: `${id}-save`, onClick: async (btn) => {
          if (FC.state.user?.id !== user || tg.cfg().enabled) return false;
          try {
            return await ui.busy(btn, () => tg.update({ shareMode: 'friend', friendName: name.value.trim() }), 'Checking…');
          } catch (e) {
            error.set({ kind: 'error', text: e.message });
            return false;
          }
        } },
      ],
    });
    return (await d.closed) === true;
  }

  function audience(tg) {
    const mode = ui.selectField({
      id: `share-${tg.id}-mode`, label: 'Who can rent this?',
      onCommit: (shareMode) => shareMode === 'friend' ? chooseFriend(tg) : tg.update({ shareMode }),
    });
    const options = [
      { value: 'paid', label: 'Everyone · paid' },
      { value: 'free', label: 'Everyone · free' },
      { value: 'friend', label: 'Share to a friend' },
    ];
    const note = h('p', { class: 'card-note', id: `share-${tg.id}-mode-note` });
    const change = ui.button('Change friend', { kind: 'soft', size: 'sm', id: `share-${tg.id}-friend-change` });
    change.addEventListener('click', () => chooseFriend(tg));
    const el = h('div', {}, mode.el, note, change);
    return {
      el,
      set(s, supported = true) {
        const cfg = s.sharing[tg.kind];
        const value = cfg.shareMode || 'paid';
        const paid = value === 'paid';
        const locked = cfg.enabled || !!s.rentShareBlocked;
        show(el, supported && (s.sharing.freeSharing || !paid));
        mode.set(value, { options, disabled: locked });
        show(change, !locked && value === 'friend' && s.sharing.freeSharing);
        const friend = cfg.friendName ? `@${cfg.friendName}` : 'your chosen friend';
        const description = value === 'friend' ? `Only ${friend} can rent this. No credits or Bonus hours.`
          : value === 'free' ? 'Anyone can rent this. No credits or Bonus hours.' : '';
        setText(note, [description, cfg.enabled ? 'Stop sharing to change this option.' : ''].filter(Boolean).join(' '));
        show(note, !!note.textContent);
        return paid;
      },
    };
  }

  // How many people use a share right now: its running main rentals in state.hosting (backups do not count).
  const RUNNING_MAIN = (x) => x.role === 'main' && !['ended', 'requested', 'denied'].includes(x.state);
  function usersOf(tg) {
    const s = FC.state || {};
    return (s.hosting || []).filter((x) => RUNNING_MAIN(x) && (!x.shareAs || x.shareAs === 'pc') && x.kind === tg.kind).length;
  }

  // "People are using this. When should it stop?" Resolves 60 | 30 | 10 | 'now', or null (Cancel).
  // Storage costs less Trust Score: nothing with any notice, at most 1 point right now.
  function askWhenToStop(kind) {
    const storage = kind === 'storage';
    let d = null;
    const pick = (value, label, id, danger) => {
      const b = ui.button(label, { kind: danger ? 'danger' : 'soft', block: true, id });
      b.addEventListener('click', () => d.close(value));
      return b;
    };
    const first = pick(60, 'In 60 minutes (no Trust Score loss)', 'stop-notice-60');
    const body = h('div', { class: 'stop-choices' },
      h('p', { class: 'dialog-text', text: 'People are using this. When should it stop?' }),
      first,
      pick(30, storage ? 'In 30 minutes (no Trust Score loss)' : 'In 30 minutes (-2 Trust Score for each renter)', 'stop-notice-30'),
      pick(10, storage ? 'In 10 minutes (no Trust Score loss)' : 'In 10 minutes (-4 Trust Score for each renter)', 'stop-notice-10'),
      pick('now', storage ? 'Right now (-1 Trust Score for each renter)' : 'Right now (-5 Trust Score for each renter)', 'stop-notice-now', true),
      h('p', { class: 'dialog-note', text: kind === 'gpu' ? 'Running GPU jobs stop when sharing ends.'
        : FC.state.sharing[kind].shareMode === 'friend'
        ? 'Ask your friend to save their files before sharing stops. No backup copy goes to another host.'
        : 'Until then, no one new can rent it. A rented PC can move if a suitable host is available.' }));
    d = FC.dialog({
      title: 'Stop sharing?',
      body,
      className: 'dialog-small dialog-stop-notice',
      initialFocus: first,
      actions: [{ label: 'Cancel', kind: 'soft', value: false, id: 'stop-notice-cancel' }],
    });
    return d.closed.then((v) => ([60, 30, 10, 'now'].includes(v) ? v : null));
  }

  // Before the card goes away from rented PCs. (A PC that has the card is a PC rental: usersOf does not count it for the card.)
  const cardMayStop = async (then = 'That PC stops if you turn this off. Its files stay.') => FC.state.gpuPc?.state !== 'busy' || FC.confirm({
    title: 'Stop sharing your graphics card?', yes: 'Stop sharing', danger: true, text: `A rented PC is using it right now. ${then}`,
  });

  // The switch was turned off. With people using it, ask when it should stop: "Right now" turns it off,
  // a notice keeps it on until then (false puts the switch back on). First: what it costs to leave as a backup PC.
  async function switchOff(tg) {
    const leaving = FC.backupLeaveWarning(FC.state, tg.kind);
    if (leaving && !await FC.confirm({ title: 'Stop sharing?', text: leaving, yes: 'Stop sharing', danger: true })) return false;
    if (tg.kind === 'gpu' && !await cardMayStop()) return false;
    if (!usersOf(tg)) return tg.update({ enabled: false });
    const when = await askWhenToStop(tg.kind);
    if (!when) return false;
    if (when === 'now') return tg.update({ enabled: false });
    let res;
    try {
      res = await FC.call('sharing.stopWithNotice', Object.assign(tg.where(), { minutes: when }));
    } catch (_) {
      return false; // toast already shown
    }
    // Nobody was using it any more: it turned off at once.
    if (!res || !res.stoppingAt) {
      FC.toast('info', 'Sharing is off.');
      return true;
    }
    const lost = Math.abs(num(res.trustChange));
    FC.toast('info', `Sharing stops at ${fmt.time(res.stoppingAt)}. No one new can rent it until then.${lost ? ` Your Trust Score goes down by ${lost} when it stops.` : ''}`);
    return false;
  }

  // While a stop notice runs: "Stopping at 2:30 PM." and Keep sharing (turns the notice off).
  function stopNotice(tg) {
    const text = h('span', { class: 'stop-notice-text', id: `share-${tg.id}-stopping` });
    const keep = ui.button('Keep sharing', { kind: 'soft', size: 'sm', id: `share-${tg.id}-keep` });
    keep.addEventListener('click', () => {
      ui.busy(keep, () => tg.update({ enabled: true }), 'Keeping…')
        .then(() => FC.toast('success', 'Sharing keeps going.'))
        .catch(() => {});
    });
    const el = h('div', { class: 'flash flash-warn stop-notice', id: `share-${tg.id}-notice`, hidden: true },
      FC.hasIcon('clock') ? FC.icon('clock') : null, text, keep);
    return {
      el,
      set(at) {
        const time = at ? fmt.time(at) : '';
        setText(text, time ? `Stopping at ${time}. No one new can rent it.` : '');
        show(el, !!time);
      },
    };
  }

  // The switch was turned on. A share that is off needs the host rules first (every time): Cancel puts the switch
  // back off. A share that is already on (a stop notice runs) needs nothing.
  async function switchOn(tg) {
    if (!FC.requireAccount('Sign in to share and earn credits.')) return false;
    const cfg = tg.cfg();
    if (cfg && cfg.enabled) return tg.update({ enabled: true });
    const user = FC.state.user.id;
    const current = () => FC.state.user?.id === user && !tg.cfg().enabled && !FC.state.rentShareBlocked
      && (tg.kind === 'storage' || !privateReservation(FC.state))
      && (tg.kind !== 'minipc' || !t.mpPv?.selected())
      && (tg.kind !== 'gpu' || FC.state.machine.gpuSupported !== false);
    if (!current()) return false;
    const agreeHost = await FC.askHost({ intro: tg.kind === 'gpu' ? FC.gpuPv.shareIntro : '' });
    if (agreeHost === null || !current()) return false;
    return tg.update(agreeHost ? { enabled: true, agreeHost } : { enabled: true });
  }

  // Card with the on/off switch in its head; the engine's status line, a running stop notice and the last failed
  // change on top of its body.
  function section(tg, icon, title, sub) {
    const toggle = ui.toggle({ label: title, id: `share-${tg.id}-toggle`, compact: true, confirmOn: tg.kind === 'gpu',
      onChange: (on) => (on ? switchOn(tg) : switchOff(tg)) });
    const card = ui.card({ icon, title, sub, extra: toggle.el, className: 'share-card', id: `share-${tg.id}-card` });
    card.el.tabIndex = -1;
    const status = ui.status({ id: `share-${tg.id}-status` });
    const notice = stopNotice(tg);
    const who = audience(tg);
    card.body.append(status.el, notice.el, tg.error.el, who.el);
    return { card, toggle, status, notice, who };
  }

  // "Let people pay with Bonus hours" (not for storage: storage is credits only). While a change is being saved,
  // state pushes do not flip the box back; if saving fails it goes back to how it was.
  function cashHoursBox(tg) {
    let saving = false;
    const box = ui.checkbox({
      label: 'Let people pay with Bonus hours', id: `share-${tg.id}-cash-hours`,
      onChange: async (v) => {
        saving = true;
        try {
          if (!(await tg.update({ acceptCashHours: v }))) box.input.checked = !v;
        } catch (_) {
          box.input.checked = !v;
        } finally {
          saving = false;
        }
      },
    });
    box.el.classList.add('cash-hours-check');
    return {
      el: box.el,
      input: box.input,
      set(v) {
        if (!saving) box.set(!!v);
      },
    };
  }

  function pcAdmission(tg) {
    const hours = h('span', { class: 'field-sub', id: 'share-minipc-window' });
    const edit = ui.button('Set hours', { size: 'sm', id: 'share-minipc-hours', onClick: editHours });
    const approval = ui.toggle({
      id: 'share-minipc-approval', label: 'Approve each new PC rental',
      sub: 'Answer on Home within 10 minutes. Bonus hours always need your approval.',
      onChange: (requireApproval) => tg.update({ requireApproval }),
    });
    const el = h('div', { class: 'field-group', hidden: true },
      h('div', { class: 'field-row' }, h('div', { class: 'field-texts' },
        h('span', { class: 'field-label', text: 'New PC rentals' }), hours), edit), approval.el);

    function editHours() {
      if (!FC.requireAccount('Sign in to change sharing hours.')) return;
      const user = FC.state.user.id;
      const current = tg.cfg().dailyWindow;
      const start = h('input', { type: 'time', class: 'text-input', id: 'share-hours-start', required: true, value: current?.start || '09:00' });
      const end = h('input', { type: 'time', class: 'text-input', id: 'share-hours-end', required: true, value: current?.end || '17:00' });
      const error = ui.status({ id: 'share-hours-error' });
      let saving = false;
      async function save(btn, remove) {
        if (saving || FC.state.user?.id !== user) return false;
        if (!remove && (!start.reportValidity() || !end.reportValidity())) return false;
        const dailyWindow = remove ? null : { start: start.value, end: end.value };
        saving = true;
        try {
          return await ui.busy(btn, () => FC.sharingUpdate('minipc', { dailyWindow }, undefined, { quiet: true }), 'Saving…');
        } catch (e) {
          error.set({ kind: 'error', text: e.message });
          return false;
        } finally {
          saving = false;
        }
      }
      FC.dialog({
        title: 'Daily sharing hours', className: 'dialog-small', initialFocus: start,
        body: h('div', { class: 'form' },
          h('p', { class: 'dialog-note', text: 'Use this PC’s local time. An earlier end time means the next day.' }),
          h('label', { class: 'field-label', htmlFor: start.id, text: 'Allow new rentals from' }), start,
          h('label', { class: 'field-label', htmlFor: end.id, text: 'Until' }), end,
          h('p', { class: 'dialog-note', text: 'This never turns sharing on or stops existing rentals. Storage and GPU sharing stay the same.' }),
          error.el),
        actions: [
          { label: 'Cancel', value: false },
          current && { label: 'Any time', id: 'share-hours-remove', onClick: (btn) => save(btn, true) },
          { label: 'Save hours', kind: 'primary', id: 'share-hours-save', onClick: (btn) => save(btn, false) },
        ],
      });
    }
    return {
      el,
      set(s, canShare) {
        const { dailyWindow: w, requireApproval } = s.sharing.minipc;
        const supported = s.sharing.hostControls === true;
        show(el, canShare && (supported || !!w || !!requireApproval));
        setText(hours, w ? `${w.start} to ${w.end}${w.end < w.start ? ' next day' : ''} · this PC’s time` : 'Any time while sharing is on');
        ui.setLabel(edit, w ? 'Edit hours' : 'Set hours');
        edit.disabled = !supported || !!s.rentShareBlocked;
        approval.set(!!requireApproval, { disabled: edit.disabled });
      },
    };
  }

  // "Folder  C:\...  [Change]" for shared storage.
  function folderRow(id, sub) {
    const path = h('span', { class: 'folder-path', id: `${id}-path` });
    const btn = ui.button('Change', { kind: 'soft', size: 'sm', icon: 'folder', id: `${id}-btn` });
    btn.addEventListener('click', () => FC.chooseStorageFolder(btn));
    const el = h('div', { class: 'field-row' },
      h('div', { class: 'field-texts' }, h('span', { class: 'field-label', text: 'Folder' }), sub ? h('span', { class: 'field-sub', text: sub }) : null, path),
      btn);
    return {
      el,
      set(folder) {
        setText(path, folder || 'Not chosen yet');
        if (path.title !== (folder || '')) path.title = folder || '';
      },
    };
  }

  // A small picture in front of a row's label (decoration only, hidden from screen readers).
  function rowIcon(row, name) {
    if (FC.hasIcon(name)) row.prepend(h('span', { class: 'share-row-icon', aria: { hidden: 'true' } }, FC.icon(name)));
    return row;
  }

  // "Your graphics card   NVIDIA ..."
  function gpuRow(id) {
    const name = h('span', { class: 'field-value', id });
    return {
      el: h('div', { class: 'field-row' }, h('div', { class: 'field-texts' }, h('span', { class: 'field-label', text: 'Your graphics card' })), name),
      set(m) {
        setText(name, m.gpuName || (m.gpuSupported === undefined ? 'Checking…' : 'None found'));
      },
    };
  }

  function extraGpuControls() {
    const terms = 'Extra cards run short WebGPU tasks only, not Blender previews. Each uses the same sharing option and rate, up to its price limit. Sharing them stops when you sign out or close FastCompute.';
    const find = ui.button('Find other cards', { id: 'share-gpu-find', size: 'sm' });
    const list = h('div', { class: 'form', id: 'share-gpu-adapters' });
    const status = ui.status({ id: 'share-gpu-adapter-status' });
    const el = h('div', { class: 'field-group', id: 'share-gpu-extra', role: 'group', aria: { label: 'Other graphics cards' }, hidden: true },
      find, h('p', { class: 'card-note', text: terms }), list, status.el);
    let session = null;
    let nextId = 0;
    const owner = (s) => s.sharing.gpu.enabled && Array.isArray(s.sharing.gpu.extraAdapters) ? s.user?.id : null;
    const canStart = (s) => !s.rentShareBlocked && s.machine.gpuSupported !== false && !s.sharing.gpu.stoppingAt;

    function reset() {
      session?.dialog?.close(false);
      session = null;
      list.replaceChildren();
      status.set(null);
      show(el, false);
    }
    if (FC.onAccount) FC.onAccount(reset);

    function createRow({ key }) {
      const name = h('span', { class: 'field-value' });
      const button = ui.button('Share', { id: `share-gpu-adapter-${++nextId}`, size: 'sm' });
      const row = h('div', { class: 'field-row' }, name, button);
      row.fcRefs = { name, button };
      button.addEventListener('click', () => run({ key, name: name.textContent, enabled: !row.fcRefs.on }));
      return row;
    }

    function set(s) {
      const id = owner(s);
      if (session && session.id !== id) reset();
      if (!id) return;
      if (!session) session = { id, found: [], busy: false };
      show(el, true);
      find.disabled = session.busy || !canStart(s);
      // A scan never overrides the engine's enabled list, including cards that weren't rediscovered.
      const active = s.sharing.gpu.extraAdapters;
      const cards = new Map(session.found.map((x) => [x.key, x]));
      for (const x of active) cards.set(x.key, x);
      show(list, cards.size > 0);
      let index = 0;
      FC.syncList(list, cards.values(), (x) => x.key, createRow, (row, x) => {
        const { name, button } = row.fcRefs;
        const on = active.some((a) => a.key === x.key);
        row.fcRefs.on = on;
        const action = on ? 'Stop sharing' : 'Share';
        setText(name, `Extra card ${++index}: ${x.name}`);
        ui.setLabel(button, action);
        button.setAttribute('aria-label', `${action} ${name.textContent}`);
        button.disabled = session.busy || (!on && !canStart(s));
      });
    }

    async function run(change) {
      const current = session;
      const valid = () => current && current === session && current.id === owner(FC.state);
      if (!valid() || current.busy || (change?.enabled !== false && !canStart(FC.state))) return;
      current.busy = true;
      try {
        if (change?.enabled) {
          current.dialog = FC.dialog({
            title: 'Share this graphics card?',
            body: h('div', { class: 'form' }, h('p', { class: 'dialog-text', text: change.name }), h('p', { class: 'dialog-note', text: terms })),
            actions: [
              { label: 'Cancel', id: 'share-gpu-cancel', value: false, autofocus: true },
              { label: 'Share this card', id: 'share-gpu-confirm', kind: 'primary', value: true },
            ],
          });
          const yes = await current.dialog.closed;
          current.dialog = null;
          if (yes !== true || !valid() || !canStart(FC.state)) return;
        }
        if (!change) current.found = [];
        status.set({ kind: 'busy', text: change ? 'Updating sharing…' : 'Checking for other graphics cards…' });
        set(FC.state);
        const cards = change
          ? await FC.call('gpu.shareAdapter', { key: change.key, enabled: change.enabled }, { quiet: true })
          : await FC.call('gpu.listAdapters', {}, { quiet: true });
        if (!valid()) return;
        if (!Array.isArray(cards)) throw new Error('Could not check the graphics cards. Please try again.');
        if (change) {
          const { sharing } = FC.state;
          FC.patchState({ sharing: { ...sharing, gpu: { ...sharing.gpu, extraAdapters: cards } } });
          if (cards.some((x) => x.key === change.key) !== change.enabled) throw new Error('Sharing did not change. Please try again.');
        } else current.found = cards;
        status.set(!change && !cards.length ? { kind: 'info', text: 'No other WebGPU cards were confirmed.' } : null);
      } catch (e) {
        if (valid()) status.set({ kind: 'error', text: e.message });
      } finally {
        current.busy = false;
        if (valid()) set(FC.state);
      }
    }

    find.addEventListener('click', () => run());
    return { el, set };
  }

  function blenderControls() {
    const status = h('p', { class: 'card-note', role: 'status' });
    const start = ui.button('Set up Blender previews', { id: 'share-blender-start', size: 'sm' });
    const stop = ui.button('Stop Blender previews', { id: 'share-blender-stop', size: 'sm' });
    const el = h('div', { class: 'form', id: 'share-blender', hidden: true }, status, start, stop);
    start.addEventListener('click', async () => {
      const account = FC.state.user?.id;
      const backend = ui.select({
        id: 'share-blender-backend', label: 'Graphics card for Blender', value: 'auto',
        options: [
          { value: 'auto', label: 'Choose automatically' },
          { value: 'CUDA', label: 'NVIDIA (CUDA)' },
          { value: 'ONEAPI', label: 'Intel (oneAPI)' },
        ],
      });
      const yes = await FC.dialog({
        title: 'Share Blender previews?',
        body: h('div', { class: 'form' },
          h('p', { class: 'dialog-text', text: 'First, Blender 5.2 draws a test picture for free. If it works, renters can send small 3D shapes for your GPU to draw at your usual price.' }),
          h('label', { class: 'field-label', htmlFor: 'share-blender-backend', text: 'Graphics card for Blender' }), backend.el,
          h('p', { class: 'dialog-note', text: 'Local test only. Blender runs on this PC, not in a separate PC. Use only with people you trust. Sharing stops when you turn it off, sign out or quit.' })),
        actions: [
          { label: 'Cancel', value: false, autofocus: true },
          { label: 'Test and share', kind: 'primary', id: 'share-blender-confirm', value: true },
        ],
      }).closed;
      if (!yes || !account || FC.state.user?.id !== account) return;
      try {
        await ui.busy(start, () => FC.call('gpu.shareBlender', { backend: backend.select.value }), 'Testing…');
      } catch (_) { /* FC.call shows the message. */ }
    });
    stop.addEventListener('click', () => ui.busy(stop, () => FC.call('gpu.shareBlender', { backend: null })).catch(() => {}));
    return {
      el,
      set(gpu, allowed) {
        const p = gpu.blenderPreview;
        show(el, !!p && gpu.enabled);
        if (!p) return;
        const on = !!p.backend || p.checking;
        show(start, !on);
        start.disabled = !allowed || gpu.busy || !!gpu.stoppingAt;
        show(stop, on);
        ui.setLabel(stop, p.checking ? 'Cancel test' : 'Stop Blender previews');
        setText(status, p.checking ? 'Testing Blender on this PC. No credits are spent.'
          : p.backend ? `Sharing Blender previews on ${p.name} (${p.backend}).`
            : 'Blender previews are off. Local testing only.');
      },
    };
  }

  // ---------------------------------------------------------------- the graphics card in a rented PC
  // V0.0.3.0 (state.gpuPc): people who rent this PC can use its real graphics card there: one friend, for free, or everyone
  // (while state.gpuPc.canAll). One switch on the CPU and RAM card shares this PC and its card with them, then gets Windows
  // ready. Many owners share both with everyone already: strangers get the card only if the owner chose that (cardForAll).
  const CARD_RAM = 4; // GB for each person
  // Windows' own PowerShell sets up our helper after the one Yes: people must know that name before Windows asks.
  FC.helperNote = (will) => `Windows ${will} ask about "Windows PowerShell": that is FastCompute setting up its graphics helper. You may need to restart Windows afterwards.`;
  const sameName = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  // The friend a share is open for right now, or null.
  const friendOf = (x) => (x.enabled && !x.stoppingAt && x.shareMode === 'friend' && x.friendName) || null;
  const openToAll = (x) => !!x.enabled && !x.stoppingAt && x.shareMode !== 'friend';
  // Is a share open for the right people already? name: a friend, '' (any friend) or null (everyone).
  const openFor = (name) => (x) => (name === null ? openToAll(x) : !!friendOf(x) && (!name || sameName(friendOf(x), name)));
  // Both shared with the same friend (the engine's own rule): that friend can use the card in the rented PC.
  const cardFriend = ({ gpu, minipc }) => (sameName(friendOf(gpu), friendOf(minipc)) ? friendOf(minipc) : null);
  // Who the card is for: { friend }, { all: true } or null. (gpuPc.who says it only once all is ready.)
  function cardUsers({ sharing, gpuPc: p }) {
    const friend = cardFriend(sharing) || (p?.who === 'friend' && friendOf(sharing.minipc));
    if (friend) return { friend };
    return p?.canAll === true && sharing.minipc.cardForAll === true ? { all: true } : null;
  }

  // The card is for everyone, but a share it needs is not open to everyone: what to do, or ''.
  function cardLacks(sharing) {
    const kind = ['minipc', 'gpu'].find((k) => !openToAll(sharing[k]));
    if (!kind) return '';
    const name = kind === 'gpu' ? '"Graphics card" below' : '"CPU and RAM"';
    const { enabled, stoppingAt } = sharing[kind];
    return !enabled ? `Turn on ${name} too. Then people can use it.`
      : stoppingAt ? `This stops at ${fmt.time(stoppingAt)}.`
        : `${name} is only for a friend now. Share it with everyone, then people can use it.`;
  }

  // The "Graphics card" row. null: this PC has no graphics card. why: what this PC needs first. error: what the last
  // set-up here answered (only for when the engine gives no reason of its own).
  FC.gpuPcView = function (s, { why = '', error = '' } = {}) {
    const m = s.machine;
    if (!m.gpuName) return null;
    const p = s.gpuPc && typeof s.gpuPc === 'object' ? s.gpuPc : { state: 'off' };
    const { gpu, minipc } = s.sharing;
    const users = cardUsers(s);
    const no = [p, p.windows].find((x) => x?.state === 'no');
    const problem = p.reason || error;
    const view = { name: m.gpuName, on: !!users && !no, disabled: false, note: '', cards: '', status: null, button: '' };
    if (!view.on) {
      const connecting = ['connecting', 'down'].includes(s.hub?.status);
      const stop = s.rentShareBlocked ? SHARE_OFF
        : no ? no.reason || problem || "This PC can't do this."
          : m.gpuSupported === false ? GPU_UNSUPPORTED
            : !s.sharing.freeSharing ? (connecting ? 'Connecting… Try again in a moment.' : 'This works after the next online update.')
              : why || (p.windows === null ? 'Checking your graphics card…' : '');
      view.disabled = !!stop;
      view.note = stop || (gpu.enabled && gpu.stoppingAt && gpu.shareMode === 'friend' ? `This stops at ${fmt.time(gpu.stoppingAt)}.`
        : p.canAll === true ? 'Turn this on to let people use it in the PC they rent from you.'
          : 'Turn this on to let a friend use it in the PC they rent from you. It is free for your friend.');
      if (!stop && p.windows?.state === 'setup' && p.windows.reason) view.status = { kind: 'warn', text: p.windows.reason };
      return view;
    }
    const friend = users.friend && `@${users.friend}`;
    const paid = !friend && [minipc, gpu].some((x) => x.shareMode !== 'free');
    view.note = `${friend ? `Only ${friend} can use it.` : 'For everyone who rents this PC.'} ${paid ? 'You earn credits, and there is no backup.' : 'Free, and no backup.'}`
      + (friend && p.canAll === true ? ' To let everyone use it, turn this off and on again.' : '');
    const cards = (Array.isArray(p.cards) ? p.cards : []).filter((x) => typeof x === 'string' && x);
    const whose = friend ? "Your friend's PC" : 'A rented PC';
    // (Windows lends every card it can share, never just one.)
    if (cards.length > 1) view.cards = `${whose} can use all of your graphics cards: ${cards.join(', ')}.`;
    else if (cards.length && cards[0] !== m.gpuName) view.cards = `${whose} can use this graphics card: ${cards[0]}.`;
    const lacks = friend ? '' : cardLacks(s.sharing);
    if (lacks) {
      view.status = { kind: 'warn', text: lacks };
      return view;
    }
    const tooSmall = has(minipc.ramGb) && num(minipc.ramGb) / Math.max(1, num(minipc.slots, 1)) < CARD_RAM;
    view.status = {
      off: problem ? { kind: 'warn', text: problem } : { kind: 'busy', text: 'Checking your graphics card…' },
      setup: problem ? { kind: 'warn', text: problem }
        : { kind: 'info', text: "One step is left. Windows asks you for a Yes once (on a child's account a grown-up types their password)." },
      restart: { kind: 'warn', text: 'Restart Windows once, then open FastCompute.' },
      building: { kind: 'busy', text: 'Getting ready. You can keep using this PC.', progress: p.percent },
      ready: tooSmall ? { kind: 'warn', text: `Each person needs ${CARD_RAM} GB of RAM to use it. Pick more RAM, or fewer people.` }
        : minipc.requireApproval ? { kind: 'warn', text: `Turn off "Approve each new PC rental" below. Then ${friend || 'people'} can use it.` }
          : { kind: 'info', text: `Ready! ${friend || 'Anyone'} can use it when renting this PC.` },
      busy: { kind: 'info', text: `${friend || 'Someone'}'s PC is using it now.` },
    }[p.state] || null;
    if (p.state === 'setup') view.button = problem ? 'Try again' : FC.gpuPv.SET_UP;
    return view;
  };

  // What the CPU and RAM share must change for it: 4 GB of RAM for each person, no "Approve each new PC rental", and whether
  // everyone gets the card (all).
  function cardRoom(mp, all = false) {
    const ramGb = Math.max(CARD_RAM, Math.floor(num(mp.ramGb)));
    const slots = Math.min(Math.max(1, num(mp.slots, 1)), Math.floor(ramGb / CARD_RAM));
    return {
      ...(ramGb !== num(mp.ramGb) ? { ramGb } : {}),
      ...(slots !== Math.max(1, num(mp.slots, 1)) ? { slots } : {}),
      ...(mp.requireApproval ? { requireApproval: false } : {}),
      ...(!!mp.cardForAll !== all ? { cardForAll: all } : {}),
    };
  }

  // Shares this PC and its card with one friend and nobody else, or (name null) with everyone. If a step fails, all goes
  // back to how it was: a share is never left open for other people than before.
  async function shareBoth(name, agreeHost, room) {
    const was = { gpu: { ...FC.state.sharing.gpu }, minipc: { ...FC.state.sharing.minipc } };
    const on = agreeHost ? { enabled: true, agreeHost } : { enabled: true };
    const send = async (kind, patch) => {
      if (!await FC.sharingUpdate(kind, patch, undefined, { quiet: true })) throw new Error('Please sign in first.');
    };
    const roomBefore = {};
    // (cardForAll was off, or this version no longer takes it: off is right both times.)
    for (const key of Object.keys(room)) roomBefore[key] = key === 'cardForAll' ? false : was.minipc[key] ?? (key === 'slots' ? 1 : false);
    let lost = false;
    async function putBack(kind) {
      const old = was[kind];
      const mode = old.shareMode || 'paid';
      const back = kind === 'minipc' ? { ...roomBefore } : {};
      if (mode !== 'friend') back.shareMode = mode;
      else if (old.friendName) Object.assign(back, { shareMode: mode, friendName: old.friendName });
      try {
        // (A step can fail after the engine saved it, so this never trusts what the page shows. "Everyone" goes off first:
        // it must not stay on when the rest fails.)
        await send(kind, { enabled: false, ...('cardForAll' in back ? { cardForAll: false } : {}) });
        await send(kind, { ...back, ...(old.enabled ? on : {}) });
      } catch (_) {
        lost = lost || !!old.enabled;
      }
    }
    // A share that is off goes first: a wrong name then changes nothing that people use.
    const todo = ['gpu', 'minipc'].filter((kind) => !openFor(name)(was[kind]))
      .sort((a, b) => Number(!!was[a].enabled) - Number(!!was[b].enabled));
    const undo = [];
    try {
      for (const kind of todo) {
        undo.unshift(() => putBack(kind));
        if (was[kind].enabled) await send(kind, { enabled: false });
        const who = name === null ? { shareMode: was[kind].shareMode === 'free' ? 'free' : 'paid' } : { shareMode: 'friend', friendName: name };
        await send(kind, { ...(kind === 'minipc' ? room : {}), ...who, ...on });
      }
      if (!todo.includes('minipc') && Object.keys(room).length) {
        undo.unshift(() => send('minipc', roomBefore).catch(() => { lost = true; }));
        await send('minipc', room);
      }
    } catch (e) {
      for (const back of undo) await back();
      // (The hub changes who a share is for only when nobody rents it any more.)
      const why = /finish existing rentals/.test(e.message) ? 'Someone is still renting from you: wait until they are done, then try again.' : e.message;
      throw new Error(lost ? `${why} Check your sharing switches: one may have changed.` : why);
    }
  }

  function gpuPcControls() {
    const card = target({ kind: 'gpu', id: 'gpu-pc' });
    const line = (id) => h('p', { class: 'field-sub', id: `share-gpu-pc-${id}`, hidden: true });
    const name = h('span', { class: 'gpu-pc-name', id: 'share-gpu-pc-name' });
    const note = line('note');
    const cards = line('cards');
    const ask = line('ask');
    const status = ui.status({ id: 'share-gpu-pc-status' });
    const go = ui.button(FC.gpuPv.SET_UP, { id: 'share-gpu-pc-setup', size: 'sm' });
    const toggle = ui.toggle({ label: 'Graphics card', id: 'share-gpu-pc-toggle', compact: true, confirmOn: true, confirmOff: true,
      onChange: (on) => (on ? turnOn() : turnOff()) });
    const el = h('div', { class: 'field-row gpu-pc-row', id: 'share-gpu-pc', hidden: true },
      h('div', { class: 'field-texts' }, h('span', { class: 'field-label', text: 'Graphics card' }), name, note, cards, status.el, ask, go, card.error.el),
      toggle.el);

    // Someone uses a share that must change for this (they would lose it): the sentence for that, or ''.
    function inUse(fits) {
      const { gpu, minipc } = FC.state.sharing;
      const used = (kind, x) => x.enabled && (!!x.stoppingAt || !!x.busy || usersOf({ kind }) > 0);
      const { ramGb, slots } = cardRoom(minipc);
      const what = used('minipc', minipc) && (!fits(minipc) || ramGb || slots) ? 'PC' : used('gpu', gpu) && !fits(gpu) ? 'graphics card' : '';
      return what && `Someone is using your ${what} right now. Turn this on when they are done.`;
    }

    // Resolves 'all', 'friend' or null (Cancel).
    function askWho() {
      const { gpu, minipc } = FC.state.sharing;
      const free = [gpu, minipc].every((x) => x.shareMode === 'free');
      let d = null;
      const choice = (value, icon, title, text) => {
        const b = h('button', { class: 'sys-card', type: 'button', id: `share-gpu-pc-who-${value}` },
          h('span', { class: 'sys-icon', aria: { hidden: 'true' } }, FC.icon(icon)),
          h('span', { class: 'sys-name', text: title }), h('span', { class: 'sys-short', text }));
        b.addEventListener('click', () => d.close(value));
        return b;
      };
      const everyone = choice('all', 'globe', 'Everyone', free ? 'Anyone can use it, for free.' : 'Anyone can use it. You earn credits.');
      d = FC.dialog({
        title: 'Who can use it?',
        className: 'dialog-cart-system dialog-cart-edition', // (the big cards of "Desktop or Server?")
        initialFocus: everyone,
        body: h('div', { class: 'sys-pick' },
          h('p', { class: 'dialog-text', text: 'Pick who can use your graphics card in the PC they rent from you.' }),
          h('div', { class: 'sys-cards', role: 'group', aria: { label: 'Who can use it?' } },
            everyone, choice('friend', 'user', 'Only a friend', 'One friend can use it, for free.'))),
        actions: [{ label: 'Cancel', kind: 'soft', value: null, id: 'share-gpu-pc-who-cancel' }],
      });
      return d.closed.then((v) => (v === 'all' || v === 'friend' ? v : null));
    }

    async function turnOn() {
      if (!FC.requireAccount('Sign in to share your graphics card.')) return false;
      const user = FC.state.user.id;
      const who = FC.state.gpuPc?.canAll === true ? await askWho() : 'friend';
      if (!who || FC.state.user?.id !== user) return false;
      const all = who === 'all';
      const { gpu, minipc } = FC.state.sharing;
      const fixed = all ? null : friendOf(minipc); // (this PC is shared with a friend already: that friend gets the card)
      const fits = openFor(all ? null : fixed || '');
      const busy = inUse(fits);
      if (busy) {
        FC.toast('info', busy);
        return false;
      }
      const id = 'share-gpu-pc-friend';
      const input = all || fixed ? null : h('input', { class: 'text-input', id, type: 'text', maxLength: 21, placeholder: 'FastCompute username', autocomplete: 'off' });
      if (input) input.value = [minipc, gpu].map((x) => x.shareMode === 'friend' && x.friendName).find(Boolean) || '';
      const error = ui.status({ id: `${id}-error` });
      const fail = (text) => {
        error.set({ kind: 'error', text });
        error.el.scrollIntoView?.({ block: 'nearest' }); // (in a small window this box scrolls)
        return false;
      };
      const room = cardRoom(minipc, all);
      const moves = ['minipc', 'gpu'].filter((kind) => !fits(FC.state.sharing[kind])); // (the shares that must change)
      const lent = FC.state.gpuPc?.cards || [];
      const freePc = minipc.shareMode === 'free';
      const freeCard = gpu.shareMode === 'free';
      const rules = [
        ...(all ? [
          freePc && freeCard ? "It's free for everyone. You get no credits for it."
            : freePc ? 'Your PC is free, so people pay only your graphics card price.'
              : freeCard ? 'Your graphics card is free, so people pay only your PC price.'
                : 'People pay your PC price plus your graphics card price. You earn credits from both.',
          moves.length ? `This also shares your ${moves.map((kind) => (kind === 'gpu' ? 'graphics card' : 'PC')).join(' and your ')} with everyone.` : '',
          'Only one person at a time can use your graphics card.',
          'There is no backup copy of their files.',
          'You can turn this off at any time.',
        ] : [
          fixed ? '' : 'Only this friend can rent your PC then. Nobody else can.',
          "It's free. You get no credits for it.",
          "There is no backup copy of your friend's files.",
        ]),
        `${all ? 'Each person' : 'Your friend'} needs ${CARD_RAM} GB of RAM or more in the PC.`,
        room.ramGb ? `So your PC shares ${room.ramGb} GB of RAM now.` : '',
        room.slots ? `So ${room.slots === 1 ? 'only 1 person' : `only ${room.slots} people`} can use your PC at the same time.` : '',
        'requireApproval' in room ? `Your PC won't ask you first when ${all ? 'someone' : 'your friend'} rents it.` : '',
        lent.length > 1 ? `Windows lends all of your graphics cards: ${lent.join(', ')}.` : '',
        all ? '' : 'It uses your real graphics card, so only pick a friend you trust.',
        ...new Set(moves.filter((kind) => FC.state.sharing[kind].enabled).map((kind) => FC.backupLeaveWarning(FC.state, kind))),
      ].filter(Boolean);
      const windows = FC.state.gpuPc?.windows?.state;
      let agreed = null; // (one Agree is enough, also for a second try with another name)
      const d = FC.dialog({
        title: all ? 'Let everyone use your graphics card?' : 'Let a friend use your graphics card?',
        className: 'dialog-small',
        ...(input ? { initialFocus: input } : {}),
        body: h('div', { class: 'form' },
          input ? h('label', { class: 'field-label', htmlFor: id, text: 'Which friend? Type their FastCompute username.' })
            : h('p', { class: 'dialog-text', text: all ? 'Anyone can rent your PC with your graphics card in it.' : `@${fixed} can use it in the PC they rent from you.` }),
          input, all ? null : error.el,
          h('ul', { class: 'legal-list', id: 'share-gpu-pc-rules' }, ...rules.map((text) => h('li', { text }))),
          !all ? null : h('div', { class: 'flash flash-warn', id: 'share-gpu-pc-warning' },
            h('strong', { text: 'Read this first' }),
            h('ul', { class: 'legal-list' }, ...[
              "Don't turn this on if important things are on this PC. The card's driver works deep inside Windows. A very skilled bad person could use a mistake in it to get into your real PC and your files.",
              'A bad program can freeze your screen or make your PC restart. Save your work.',
              'Your PC can get slow.',
              "We can't check that the card forgets everything before the next person.",
            ].map((text) => h('li', { text })))),
          windows === 'on' ? null : h('p', { class: 'dialog-note',
            text: `Press Yes once when Windows asks (on a child's account a grown-up types their password). ${FC.helperNote('will')}` }),
          all ? error.el : null),
        actions: [
          { label: 'Cancel', kind: 'soft', value: false, id: 'share-gpu-pc-cancel', autofocus: all },
          { label: 'Turn it on', kind: 'primary', value: true, id: 'share-gpu-pc-on', onClick: async (btn) => {
            const friend = all ? null : fixed || input.value.trim().replace(/^@/, '');
            if (!all && !/^\w{3,20}$/.test(friend)) return fail("Type your friend's username: 3 to 20 letters, numbers or _.");
            error.set(null);
            if (agreed === null) {
              agreed = !moves.length ? '' : await FC.askHost({ intro: `${all ? 'People' : 'Your friend'} can use your graphics card in the PC they rent, and run short jobs on it. `
                + 'Those jobs get extra priority. You can keep using your PC, but games may slow down.' });
              if (agreed === null) return false;
            }
            // (Anything can have changed while the questions were open.)
            const now = FC.state;
            const changed = all ? now.gpuPc?.canAll !== true || ['minipc', 'gpu'].some((kind) => !fits(now.sharing[kind]) && !moves.includes(kind))
              : !sameName(fixed || friend, friendOf(now.sharing.minipc) || friend);
            if (changed || now.user?.id !== user || now.rentShareBlocked || t.mpPv?.selected() || privateReservation(now)) {
              return fail('Something changed. Close this and try again.');
            }
            const wait = inUse(openFor(friend));
            if (wait) return fail(wait);
            try {
              await ui.busy(btn, () => shareBoth(friend, agreed, room), 'Turning on…');
              return true;
            } catch (e) {
              return fail(e.message);
            }
          } },
        ],
      });
      if ((await d.closed) !== true) return false;
      card.error.set(null);
      setUp(); // (not awaited: Windows' question and the progress show in this row)
      return true;
    }

    // Everyone: only the card stops, both shares stay as they are. A friend: the card's own share goes off.
    async function turnOff() {
      const users = cardUsers(FC.state);
      if (users?.all) {
        // (the engine gives an hour of notice: that rental ends, and its files go with it)
        if (!await cardMayStop('It gets 1 hour, so the person can save their files. Then it stops.')) return false;
        const off = await card.update({ cardForAll: false }, 'minipc');
        if (off && FC.state.sharing.minipc.enabled) FC.toast('info', 'People can still rent your PC, but without your graphics card.');
        return off;
      }
      const off = await switchOff(card);
      if (off && users && !card.cfg().enabled) FC.toast('info', `Your graphics card is off. @${users.friend} can still rent this PC.`);
      // (An older "Everyone" must not come back when both are shared with everyone again.)
      if (off && FC.state.sharing.minipc.cardForAll) await card.update({ cardForAll: false }, 'minipc');
      return off;
    }

    let tried = null; // { user, error }: who set it up here, and why it did not work
    let last = null;
    let again = false; // the button says "Try again": that person knows the question already
    async function setUp() {
      await ui.busy(go, async () => {
        tried = { user: FC.state.user?.id, error: null };
        tried.error = await FC.gpuPv.setUp({ shared: true });
      }, 'Asking Windows…').catch(() => {});
      if (last) set(...last);
    }
    async function start() {
      if (again || await FC.gpuPv.askSetUp() === true) await setUp();
    }
    go.addEventListener('click', start);
    function set(s, opts = {}) {
      last = [s, opts];
      const mine = tried && tried.user === s.user?.id ? tried : null;
      if (mine && !['off', 'setup', 'no'].includes(s.gpuPc?.state)) mine.error = null; // (it went on, so the old error is over)
      const v = opts.hidden ? null : FC.gpuPcView(s, { why: opts.why, error: mine?.error });
      show(el, !!v);
      if (!v) return;
      for (const [p, text] of [[name, v.name], [note, v.note], [cards, v.cards]]) {
        setText(p, text);
        show(p, !!text);
      }
      toggle.set(v.on, { disabled: v.disabled });
      status.set(v.status);
      again = v.button === 'Try again';
      setText(ask, FC.helperNote(again ? 'may' : 'will')); // (a second try often needs no new Yes)
      show(ask, !!v.button);
      show(go, !!v.button);
      if (!v.button || go.classList.contains('is-busy')) return;
      ui.setLabel(go, v.button);
      if (!again && el.offsetParent !== null && FC.gpuPv.mayAsk()) start(); // (offsetParent: this page is open)
    }
    return { el, set };
  }
  FC.gpuPcControls = gpuPcControls; // (also used by the tests)

  // V0.0.2.1 "Windows 11 Pro bonus": while the hub gives graphics cards on Windows 11 Pro a lower fee
  // (state.hub.fees.gpuPro), such a PC says how much more it keeps. Other PCs and older hubs show nothing new.
  function gpuProText(s) {
    const fees = s.hub && s.hub.fees && typeof s.hub.fees === 'object' ? s.hub.fees : {};
    if (s.machine.win11Pro !== true || !has(fees.gpuPro)) return '';
    const base = [fees.platform, s.user && s.user.fee].find(has);
    const mine = Math.round((1 - num(fees.gpuPro)) * 100);
    const others = Math.round((1 - (base === undefined ? 0.5 : num(base))) * 100);
    if (!(mine > others) || mine > 100 || others < 0) return '';
    return `Windows 11 Pro bonus: you keep ${mine}% for your graphics card (others keep ${others}%).`;
  }

  // ---------------------------------------------------------------- the Share your PC view
  const DISK_STEPS = [5, 10, 20, 40, 60, 80, 120, 160, 200, 300, 500, 1000];
  const DESKTOP_DISK_STEPS = [4, 5, 8, 10, 16, 20, 32, 40, 48, 60, 64];
  const STORAGE_STEPS = [5, 10, 20, 50, 100, 200, 500, 1000, 2000];
  const PEOPLE_MAX = 4;
  let PC = null;

  // What one person gets when the PC is split between `people` (like the hub: whole cores and GB, at least 1 each).
  function eachGets(cores, ramGb, diskGb, people) {
    const part = (v) => Math.max(1, Math.floor(num(v) / Math.max(1, people)));
    return { cores: part(cores), ramGb: part(ramGb), diskGb: part(diskGb) };
  }
  // Each person needs at least 1 core, 1 GB of memory and 1 GB of disk, so never more people than that (and 4 at most).
  const peopleMax = (cores, ramGb, diskGb) => Math.max(1, Math.min(PEOPLE_MAX, Math.floor(num(cores, 1)), Math.floor(num(ramGb, 1)), Math.floor(num(diskGb, 1))));

  // "Each person gets up to 4 cores, 8 GB memory and 50 GB disk." Follows the dropdowns right away (before saving).
  function paintEach() {
    if (!t.mpEach) return;
    const people = Math.max(1, Math.round(num(t.mpPeople.get(), 1)));
    const e = eachGets(t.mpCores.get(), t.mpRam.get(), t.mpDisk.get(), people);
    const what = `${fmt.plural(e.cores, 'core', 'cores')}, ${e.ramGb} GB RAM and ${e.diskGb} GB disk.`;
    setText(t.mpEach, people === 1 ? `One person at a time gets up to ${what}` : `Each person gets up to ${what}`);
  }

  function privateReservation(s) {
    const pc = s.gpuPvDesktop;
    return pc?.configurable && (pc.share || pc.choice);
  }

  // Swap the inputs, not the listing. The private draft has no sharing.update handlers.
  function privatePc() {
    const gpu = ui.selectField({ id: 'share-pv', label: 'GPU', sub: 'Intel Arc uses GPU-PV for a free, offline PC only you can use.' });
    const options = [{ value: 'none', label: 'None' }, { value: 'arc', label: 'Intel Arc' }];
    rowIcon(gpu.el, 'gpu');
    const edition = ui.selectField({ id: 'share-pv-edition', label: 'Ubuntu', sub: 'Desktop opens apps and windows. Server opens a terminal.' });
    rowIcon(edition.el, 'desktop');
    const status = ui.status({ id: 'share-pv-status' });
    const toggle = ui.toggle({ label: 'Share a private Ubuntu PC with Intel Arc', compact: true, id: 'share-pv-toggle',
      confirmOn: true, confirmOff: true, onChange: change });
    const note = h('p', { class: 'card-note', id: 'share-pv-note' });
    const go = ui.button('Go to Rent', { id: 'share-pv-rent', onClick: viewOffer });
    const fields = [
      { key: 'cores', min: 2, max: 64, initial: 4, icon: 'cpu', label: 'CPU cores' },
      { key: 'ramGb', min: 4, max: 256, initial: 8, icon: 'ram', label: 'RAM' },
      { key: 'diskGb', min: 4, max: 64, initial: 20, icon: 'storage', label: 'Temporary storage' },
    ];
    const selected = () => ({ desktop: edition.get(), ...Object.fromEntries(fields.map(({ key, field }) => [key, num(field.get())])) });
    let draft = {};
    let handoff = null;
    let active = false;
    t.mp.toggle.el.after(toggle.el);
    t.mpCores.el.before(status.el, gpu.el, edition.el);
    edition.select.addEventListener('change', () => {
      draft.desktop = edition.get();
      status.set(null);
      set(FC.state);
    });
    for (const item of fields) {
      const field = item.field = ui.selectField({ id: `share-pv-${item.icon}`, label: item.label });
      rowIcon(field.el, item.icon);
      t.mpCores.el.before(field.el);
      field.select.addEventListener('change', () => {
        draft[item.key] = num(field.get());
        status.set(null);
        set(FC.state);
      });
    }
    t.mpCores.el.before(note, go);
    gpu.select.addEventListener('change', () => {
      active = gpu.get() === 'arc';
      status.set(null);
      update(FC.state);
    });
    FC.onAccount(() => {
      active = false;
      draft = {};
      handoff = null;
      for (const { field } of fields) field.set('', { options: [], disabled: true });
      toggle.set(false, { disabled: true });
      status.set(null);
    });

    function viewOffer() {
      FC.goRent();
      document.getElementById('pv-desktop')?.focus();
    }

    function problem(s, size) {
      if (!FC.gpuPv.available(s)) return s.rentShareBlocked ? SHARE_OFF : 'Reconnect to FastCompute to host Ubuntu.';
      if (s.sharing.minipc.enabled || s.sharing.gpu.enabled) return 'Turn off regular PC and graphics card sharing first.';
      const max = s.sharing.max.minipc;
      if (fields.some(f => !Number.isSafeInteger(size[f.key]) || !Number.isFinite(max[f.key])
        || size[f.key] < f.min || size[f.key] > Math.min(f.max, max[f.key]))) {
        return 'Ubuntu needs at least 2 available cores, 4 GB of RAM and 4 GB of storage.';
      }
      return '';
    }

    async function change(on) {
      const pc = FC.state.gpuPvDesktop;
      if (!active || !pc?.configurable || !FC.requireAccount('Sign in to host your own Ubuntu PC.')) return false;
      const userId = FC.state.user.id;
      const ownerDraft = draft;
      const size = selected();
      const current = () => {
        const s = FC.state;
        const values = selected();
        return active && draft === ownerDraft && s.user?.id === userId && s.gpuPvDesktop?.configurable && s.gpuPvDesktop.state === 'idle'
          && !problem(s, values) && Object.keys(size).every(k => size[k] === values[k]);
      };
      handoff = null;
      status.set(null);
      try {
        if (!on) {
          if (pc.state !== 'shared' || !pc.share?.id) return false;
          await FC.call('gpuPv.stop', { shareId: pc.share.id }, { quiet: true });
          return true;
        }
        if (!current()) return false;
        const result = await FC.gpuPv.hostDesktop(size, status, current);
        if (draft !== ownerDraft || FC.state.user?.id !== userId) return false;
        status.set(null);
        if (!result?.shareId) return false;
        // The RPC reply and the state containing the offer can arrive in either order.
        handoff = { userId, share: { id: result.shareId, ...size } };
        set(FC.state);
        return true;
      } catch (e) {
        if (draft === ownerDraft && FC.state.user?.id === userId) status.set({ kind: 'error', text: e.message });
        return false;
      }
    }

    function set(s) {
      const pc = s.gpuPvDesktop;
      if (handoff && (pc?.state !== 'idle' || !pc.configurable || s.user?.id !== handoff.userId)) {
        const match = s.user?.id === handoff.userId && pc?.configurable && pc.state === 'shared'
          && FC.gpuPv.sameOffer(pc.share, handoff.share);
        handoff = null;
        if (match) viewOffer();
      }
      const shared = pc?.state === 'shared' && !!pc.share?.id;
      const idle = pc?.state === 'idle';
      const unavailable = pc?.state === 'unavailable';
      const reserved = privateReservation(s);
      const busy = s.sharing.minipc.enabled || s.sharing.gpu.enabled;
      if (!pc?.configurable || unavailable || pc.state === 'blocked' || busy) active = false;
      else if (reserved || handoff) active = true;
      show(gpu.el, !!pc?.configurable);
      gpu.set(active ? 'arc' : 'none', {
        options: unavailable ? [{ value: 'none', label: 'Not available on this PC' }] : options, disabled: !idle || busy || !!handoff,
      });
      show(edition.el, active);
      show(toggle.el, active);
      show(go, active && (shared || !!pc.choice));
      if (!active) {
        status.set(null);
        for (const { field } of fields) show(field.el, false);
        const why = unavailable ? pc.message : pc?.state === 'blocked' ? 'GPU-PV is paused. See Rent for cleanup details.'
          : busy ? 'Turn off PC and graphics card sharing to select Intel Arc.' : '';
        setText(note, why);
        show(note, !!pc?.configurable && !!why);
        return false;
      }
      edition.set(reserved?.desktop ?? draft.desktop ?? 'gnome', { options: FC.gpuPv.editionOptions, disabled: !idle || !!handoff });
      for (const { key, min, max, initial, field } of fields) {
        const available = s.sharing.max.minipc[key];
        const limit = Number.isFinite(available) ? Math.min(max, Math.floor(available)) : 0;
        const value = reserved?.[key] ?? Math.min(draft[key] ?? initial, limit);
        const values = reserved ? [reserved[key]] : limit < min ? []
          : key === 'diskGb' ? withCurrent(steps(DESKTOP_DISK_STEPS, limit), value) : range(min, limit);
        field.set(value, { options: opt(values, key === 'cores' ? '' : 'GB'), disabled: !idle || !!handoff || !values.length });
        show(field.el, !!reserved || (idle && !!values.length));
      }
      const reason = idle && problem(s, selected());
      const sub = idle ? reason || (handoff ? 'Waiting for your offer...' : 'Choose Desktop or Server and the amounts, then switch on CPU and RAM.')
        : shared ? 'Ready to rent. Nothing has started yet. Switch off to withdraw the offer.'
        : pc.message || 'Check Rent for the PC status.';
      setText(note, sub);
      show(note, true);
      toggle.set(!!reserved, { disabled: !!handoff || (!shared && (!idle || !!reason)) });
      return true;
    }
    function focus() {
      if (!gpu.select.disabled) {
        active = true;
        update(FC.state);
        gpu.select.focus();
      } else t.mp.card.el.focus();
    }
    return { set, focus, selected: () => active };
  }

  // "Ready! Waiting for someone to rent." stands once on a card: the line below it says that. Only the rest stays here
  // (like " Backup for 1.").
  function readyOnce(status) {
    const text = String(status?.text || '').replace(/^Ready! Waiting for someone to [^.]*\.\s*/, '');
    return text ? { ...status, text } : null;
  }

  // ---------------------------------------------------------------- the Ubuntu desktops for renters
  // One line per Ubuntu this PC makes for renters (state.sharing.minipc.desktops: ubuntu2604, ubuntu2610; each
  // { state, progress, text, step, label, detail }).
  // V0.0.2.1: the Ubuntu Servers too ('ubuntu-server', ...: "Ubuntu 26.04 Server"), after the desktops.
  const isWaiting = (d) => d.state === 'idle' || (d.state === 'building' && /wait/i.test(String(d.detail || '')));
  function desktopRows(mp) {
    const all = mp.desktops && typeof mp.desktops === 'object' ? mp.desktops : null;
    const kinds = [...FC.UBUNTUS.map((u) => ({ key: u.os, name: u.name })),
      ...FC.UBUNTUS.map((u) => ({ key: `${u.os}-server`, name: `${u.name} Server` }))];
    let rows = all ? kinds.filter((u) => all[u.key] && typeof all[u.key] === 'object').map((u) => ({ key: u.key, name: u.name, d: all[u.key] })) : [];
    // The one getting ready now gets the live bar (the others wait for their turn).
    const building = rows.filter((x) => x.d.state === 'building');
    const now = building.find((x) => !isWaiting(x.d)) || building.sort((a, b) => num(b.d.progress) - num(a.d.progress))[0];
    for (const x of rows) x.now = x === now;
    // Nothing waits for its turn while the share is off.
    if (!mp.enabled) rows = rows.filter((x) => !isWaiting(x.d));
    // The same problem for several Ubuntus is one line ("Ubuntu: Not enough free disk space...").
    const errs = rows.filter((x) => x.d.state === 'error');
    if (errs.length > 1 && errs.every((x) => String(x.d.text || '') === String(errs[0].d.text || ''))) {
      errs[0].name = 'Ubuntu';
      rows = rows.filter((x) => !errs.includes(x) || x === errs[0]);
    }
    // "This PC can't make Ubuntu" is said once, not once per Ubuntu.
    const out = [];
    for (const x of rows) {
      x.text = deskLine(x);
      if (x.text && !out.some((y) => y.text === x.text)) out.push(x);
    }
    return out;
  }
  function deskLine(x) {
    const d = x.d;
    const pct = Math.floor(clamp(num(d.progress), 0, 100));
    if (d.state === 'building') return x.now ? `${x.name}: getting ready (${pct}%)` : `${x.name}: waiting for its turn`;
    if (d.state === 'ready') return `${x.name}: ready`;
    if (d.state === 'error') return `${x.name}: ${d.text || 'it could not get ready.'}`;
    if (d.state === 'unsupported') return d.text || 'Sharing CPU and RAM needs a 64-bit Intel or AMD processor.';
    if (d.state === 'idle') return `${x.name}: waiting for its turn`;
    return '';
  }
  function createDeskRow(x) {
    const text = h('p', { class: 'card-note share-desk-line' });
    const fill = h('span', { class: 'progress-fill' });
    const bar = h('div', {
      class: 'progress share-desk-bar', role: 'progressbar', hidden: true,
      aria: { valuemin: '0', valuemax: '100', valuenow: '0', label: `Getting ${x.name} ready` },
    }, fill);
    const detail = h('p', { class: 'card-note share-desk-detail', hidden: true });
    const el = h('div', { class: 'share-desk-row', data: { os: x.key } }, text, bar, detail);
    el.fcRefs = { text, fill, bar, detail };
    return el;
  }
  function updateDeskRow(el, x) {
    const r = el.fcRefs;
    const d = x.d;
    const live = d.state === 'building' && x.now;
    const pct = clamp(num(d.progress), 0, 100);
    setText(r.text, x.text);
    if (el.dataset.state !== (d.state || '')) el.dataset.state = d.state || '';
    show(r.bar, live);
    if (live) {
      r.fill.style.width = `${pct}%`;
      r.bar.setAttribute('aria-valuenow', String(Math.floor(pct)));
      r.bar.setAttribute('aria-valuetext', `${d.label || 'Getting ready'}, ${Math.floor(pct)}%`);
    }
    const detail = live ? String(d.detail || d.label || '') : '';
    setText(r.detail, detail);
    show(r.detail, !!detail);
  }

  function mount(panel) {
    PC = { minipc: target({ kind: 'minipc' }), storage: target({ kind: 'storage' }), gpu: target({ kind: 'gpu' }) };

    // CPU and RAM: the whole mini-PC (cores + RAM + disk) in a private, locked space on this PC
    t.mp = section(PC.minipc, 'server', 'CPU and RAM');
    t.mpNote = h('div', { class: 'flash flash-warn', id: 'share-minipc-note', hidden: true });
    // No Windows Hypervisor Platform: the engine does not share mini-PCs (they would be kept apart from this PC less well).
    t.mpWhpx = ui.button('Turn on Windows Hypervisor Platform', { kind: 'soft', id: 'btn-share-whpx' });
    t.mpWhpx.hidden = true;
    t.mpWhpx.addEventListener('click', () => {
      ui.busy(t.mpWhpx, async () => {
        const r = await FC.call('settings.enableSpeedBoost', {});
        const on = !!(r && r.ok);
        t.whpxRestart = on && !!r.rebootNeeded;
        t.whpxOn = on && !t.whpxRestart;
        FC.toast(on ? 'success' : 'warn', t.whpxRestart ?         'It is on! Restart your PC, then you can share it.'
                  : on ? 'It is on! Your PC is ready to share.' : 'It was not turned on.');
        if (FC.state) update(FC.state);
      }, 'Asking Windows…').catch(() => {});
    });
    t.mpCores = ui.selectField({ id: 'share-cores', label: 'CPU cores', onCommit: (v) => PC.minipc.update({ cores: num(v) }) });
    t.mpRam = ui.selectField({ id: 'share-ram', label: 'RAM', onCommit: (v) => PC.minipc.update({ ramGb: num(v) }) });
    t.mpDisk = ui.selectField({ id: 'share-disk', label: 'Disk space', onCommit: (v) => PC.minipc.update({ diskGb: num(v) }) });
    // "People at the same time": the cores, memory and disk are split equally between them (hub v11 places).
    t.mpPeople = ui.selectField({ id: 'share-people', label: 'People at the same time', onCommit: (v) => PC.minipc.update({ slots: num(v) }) });
    t.mpEach = h('p', { class: 'card-note', id: 'share-minipc-each' });
    for (const f of [t.mpPeople, t.mpCores, t.mpRam, t.mpDisk]) f.select.addEventListener('change', paintEach);
    t.mpPriceCore = priceField(PC.minipc, 'cpuCoreHour', 'share-price-core');
    t.mpPriceRam = priceField(PC.minipc, 'ramGbHour', 'share-price-ram');
    t.mpPriceDisk = priceField(PC.minipc, 'diskGbDay', 'share-price-disk');
    t.mpNet = h('p', { class: 'card-note share-safe-note', id: 'share-minipc-net' },
      FC.hasIcon('shield') ? FC.icon('shield') : null, h('span', { text: 'Renters use their own internet. Your internet is never used.' }));
    // The Ubuntu desktops renters can pick (26.04 and 26.10): made once on this PC, one at a time, with a live
    // bar under the one getting ready. One line each ("Ubuntu 26.04: ready").
    t.mpDesktop = h('div', { class: 'share-desk-list', id: 'share-minipc-desktop' });
    t.mpDesktopBox = h('div', { class: 'share-desk', id: 'share-minipc-desktop-box', hidden: true }, t.mpDesktop);
    t.mpUsing = h('div', { class: 'stat-line', id: 'share-minipc-using' });
    t.mpPrices = h('div', { class: 'field-group', id: 'share-minipc-prices' },
      h('div', { class: 'field-group-title' }, FC.hasIcon('coin') ? FC.icon('coin') : null, h('span', { text: 'Your prices' })),
      h('div', { class: 'price-grid' }, t.mpPriceCore.el, t.mpPriceRam.el, t.mpPriceDisk.el),
      h('p', { class: 'card-note', text: 'Up to 20 credits per core-hour for your first 7 days of use, then 50. DDR4 RAM: up to 50 per GB-hour. Other RAM: 100.' }));
    t.mpHours = cashHoursBox(PC.minipc);
    t.mpAdmission = pcAdmission(PC.minipc);
    t.mpCard = gpuPcControls();
    for (const [f, icon] of [[t.mpCores, 'cpu'], [t.mpRam, 'ram'], [t.mpDisk, 'storage'], [t.mpCard, 'gpu'], [t.mpPeople, 'user']]) rowIcon(f.el, icon);
    t.mp.card.body.append(t.mpNote, t.mpWhpx, t.mpCores.el, t.mpRam.el, t.mpDisk.el, t.mpCard.el, t.mpPeople.el, t.mpEach, t.mpAdmission.el, t.mpPrices, t.mpHours.el, t.mpNet, t.mpDesktopBox, t.mpUsing);

    // Storage
    t.st = section(PC.storage, 'storage', 'Storage', 'Others keep files in a folder you choose.');
    t.stFolder = folderRow('share-folder');
    t.stSpace = h('div', { class: 'flash flash-warn', id: 'share-storage-space', hidden: true,
      text: 'Choose a shared files folder with more free space.' });
    t.stGb = ui.selectField({ id: 'share-storage-gb', label: 'Space to share', sub: 'Taken from your free disk space', onCommit: (v) => PC.storage.update({ gb: num(v) }) });
    t.stPrice = priceField(PC.storage, 'storageGb', 'share-price-storage');
    t.stPriceNote = h('p', { class: 'card-note', id: 'share-storage-price-note', text: 'Renters pay for 30 days at a time. You earn your share each day.' });
    t.stUsed = ui.meter({ label: 'Used by others' });
    rowIcon(t.stFolder.el, 'folder');
    rowIcon(t.stGb.el, 'storage');
    t.st.card.body.append(t.stFolder.el, t.stSpace, t.stGb.el, h('div', { class: 'price-grid price-grid-1' }, t.stPrice.el), t.stPriceNote, t.stUsed.el);

    // GPU
    t.gp = section(PC.gpu, 'gpu', 'Graphics card', 'Others run short GPU tasks on your graphics card.');
    t.gpName = gpuRow('share-gpu-name');
    t.gpUnsupported = h('div', { class: 'flash flash-warn', id: 'share-gpu-unsupported', hidden: true, text: GPU_UNSUPPORTED });
    t.gpPrice = priceField(PC.gpu, 'gpuMinute', 'share-price-gpu');
    t.gpPriceNote = h('p', { class: 'card-note', text: 'Up to 500 credits per GPU-hour on premium NVIDIA cards, 250 on other cards. Renters pay only for the time used.' });
    t.gpPro = h('p', { class: 'card-note', id: 'share-gpu-pro', hidden: true });
    t.gpBusy = h('div', { class: 'stat-line', id: 'share-gpu-busy' });
    t.gpHours = cashHoursBox(PC.gpu);
    t.gpExtra = extraGpuControls();
    t.gpBlender = blenderControls();
    t.gpFriend = h('p', { class: 'card-note', id: 'share-gpu-friend-note', hidden: true,
      text: 'To let someone use it inside the PC they rent, turn on "Graphics card" under CPU and RAM.' });
    rowIcon(t.gpName.el, 'gpu');
    t.gp.card.body.append(t.gpName.el, t.gpUnsupported, h('div', { class: 'price-grid price-grid-1' }, t.gpPrice.el), t.gpPriceNote, t.gpPro, t.gpHours.el, t.gpBusy, t.gpFriend, t.gpExtra.el, t.gpBlender.el);

    panel.append(t.mp.card.el, t.st.card.el, t.gp.card.el);
  }

  // View only (hub v15, state.rentShareBlocked): the switch of a share that is off says why it can't be turned on.
  const SHARE_OFF = 'Update FastCompute to share again.';
  function lockTitle(sec, locked) {
    const why = locked ? SHARE_OFF : '';
    if (sec.toggle.button.title !== why) sec.toggle.button.title = why;
  }

  function update(s) {
    const m = s.machine;
    const sh = s.sharing;
    const mx = sh.max;
    const known = has(m.cores);

    // CPU and RAM. Limits come from state.sharing.max, or from this PC alone when the engine does not send max.
    const mp = sh.minipc;
    const pcCores = Math.floor(num(m.cores)) - 1;
    const pcRam = Math.floor(num(m.ramGb)) - 4;
    const limited = known || has(mx.minipc.cores);
    const maxCores = has(mx.minipc.cores) ? Math.floor(num(mx.minipc.cores)) : pcCores;
    const maxRam = has(mx.minipc.ramGb) ? Math.floor(num(mx.minipc.ramGb)) : pcRam;
    const maxDisk = has(mx.minipc.diskGb) ? Math.floor(num(mx.minipc.diskGb)) : Math.max(5, Math.floor(num(m.diskFreeGb)) - 10);
    const noDisk = maxDisk < 1;
    const canShare = (!limited || (maxCores >= 1 && maxRam >= 1)) && !noDisk;
    const reserved = privateReservation(s);
    if (s.gpuPvDesktop?.configurable && !t.mpPv) t.mpPv = privatePc();
    const privateMode = !!t.mpPv?.set(s);
    // View only: a share that is off can't be turned on (Update first). One that is on is paused (the engine's status
    // line says so) and can still be turned off.
    const viewOnly = !!s.rentShareBlocked;
    show(t.mp.toggle.el, !privateMode);
    t.mp.toggle.set(!!mp.enabled, { disabled: (!canShare || viewOnly || reserved || privateMode) && !mp.enabled });
    lockTitle(t.mp, viewOnly && !mp.enabled);
    t.mp.status.set(privateMode ? null : viewOnly ? mp.status : readyOnce(mp.status));
    if (privateMode) PC.minipc.error.set(null);
    t.mp.notice.set(mp.enabled ? mp.stoppingAt : null);
    let note = '';
    const noWhpx = m.accel === 'tcg';
    if (noWhpx) {
      note = t.whpxRestart
        ? 'Restart your PC to finish turning on Windows Hypervisor Platform. Then you can share it.'
        : t.whpxOn ? "Windows Hypervisor Platform is on. If you still can't share this PC, restart it."
          : `To share this PC, it needs Windows Hypervisor Platform: it keeps people safely inside their own rented PC. Turn it on (Windows asks for permission). ${FC.helperNote('may')} You can share storage and your graphics card without it.`;
    } else if (known && pcCores < 1) note = 'This PC needs at least 2 CPU cores to share.';
    else if (known && pcRam < 1) note = 'This PC needs more than 5 GB of RAM to share.';
    else if (noDisk) note = 'Free up space on the Ubuntu drive, then restart FastCompute to share this PC.';
    setText(t.mpNote, note);
    show(t.mpNote, !privateMode && !!note);
    show(t.mpWhpx, !privateMode && noWhpx && !t.whpxRestart && !t.whpxOn);
    t.mpCard.set(s, {
      hidden: !!reserved || privateMode,
      why: !canShare ? "This PC can't share its CPU and RAM yet. See the note above."
        : limited && maxRam < CARD_RAM ? `The rented PC needs ${CARD_RAM} GB of RAM for this. This PC can't share that much.`
          : !noWhpx || mp.enabled ? ''
            : t.whpxRestart || t.whpxOn ? 'Restart your PC first.' : 'First press "Turn on Windows Hypervisor Platform" above.',
    });
    const coresNow = Math.max(1, Math.round(num(mp.cores, 1)));
    const ramNow = Math.max(1, Math.round(num(mp.ramGb, 1)));
    // Before sharing, show the amount the engine will actually allow on this drive.
    const savedDisk = Math.round(num(mp.diskGb, 20));
    const diskNow = mp.enabled ? savedDisk : Math.min(savedDisk, maxDisk);
    const locked = !canShare || !!reserved || privateMode;
    t.mpCores.set(coresNow, { options: withCurrent(range(1, Math.max(1, maxCores)), coresNow).map((v) => ({ value: v, label: fmt.plural(v, 'core', 'cores') })), disabled: locked });
    t.mpRam.set(ramNow, { options: opt(withCurrent(range(1, Math.max(1, maxRam)), ramNow), 'GB'), disabled: locked });
    t.mpDisk.set(diskNow, { options: opt(choices(DISK_STEPS, maxDisk, diskNow), 'GB'), disabled: locked });
    const maxPeople = peopleMax(coresNow, ramNow, diskNow);
    const peopleNow = clamp(Math.round(num(mp.slots, 1)), 1, maxPeople);
    const peopleList = range(1, maxPeople);
    t.mpPeople.set(peopleNow, { options: peopleList.map((v) => ({ value: v, label: fmt.plural(v, 'person', 'people') })), disabled: !canShare });
    paintEach();
    t.mpPriceCore.set(num(mp.prices.cpuCoreHour), { disabled: !canShare });
    t.mpPriceRam.set(num(mp.prices.ramGbHour), { disabled: !canShare });
    t.mpPriceDisk.set(num(mp.prices.diskGbDay), { disabled: !canShare });
    t.mpHours.set(mp.acceptCashHours);
    t.mpAdmission.set(s, !locked);
    const mpPaid = t.mp.who.set(s, !locked);
    show(t.mpPrices, !locked && mpPaid);
    show(t.mpHours.el, !locked && mpPaid);
    for (const el of [t.mpCores.el, t.mpRam.el, t.mpDisk.el]) show(el, !locked);
    for (const el of [t.mpPeople.el, t.mpEach, t.mpNet]) show(el, !locked);
    // The Ubuntu desktops that renters can pick (made once on this PC). While one gets ready, its bar and numbers move
    // about every second (the engine sends a new state each time).
    const desks = desktopRows(mp);
    FC.syncList(t.mpDesktop, desks, (x) => x.key, createDeskRow, updateDeskRow);
    show(t.mpDesktopBox, !locked && desks.length > 0);
    const used = mp.used;
    const busyStatus = mp.status && mp.status.text && (mp.status.kind === 'busy' || mp.status.kind === 'error');
    let using = privateMode ? 'Private Ubuntu PC. Only you can use it, for 0 credits.' : 'Sharing is off.';
    if (mp.enabled) {
      using = num(used.cores) > 0
        ? `Reserved: ${num(used.cores)} of ${fmt.plural(num(mp.cores), 'core', 'cores')} and ${num(used.ramGb)} of ${num(mp.ramGb)} GB RAM.`
        : viewOnly || mp.status?.kind === 'warn' ? '' : 'Ready. Waiting for someone to use it.';
    }
    setText(t.mpUsing, busyStatus && !privateMode ? '' : using);
    show(t.mpUsing, (privateMode || !busyStatus) && !!using);
    t.mp.card.el.classList.toggle('is-on', !!mp.enabled || !!reserved);

    // Storage
    const st = sh.storage;
    const maxStorage = has(mx.storage.gb) ? Math.floor(num(mx.storage.gb)) : Math.max(5, Math.floor(num(m.diskFreeGb)) - 10);
    const noStorage = maxStorage < 1;
    t.st.toggle.set(!!st.enabled, { disabled: (viewOnly || noStorage) && !st.enabled });
    lockTitle(t.st, viewOnly && !st.enabled);
    t.st.status.set(st.status);
    t.st.notice.set(st.enabled ? st.stoppingAt : null);
    t.stFolder.set(st.folder);
    show(t.stSpace, noStorage);
    show(t.stGb.el, !noStorage);
    const savedGb = Math.round(num(st.gb, 10));
    const gbNow = st.enabled ? savedGb : Math.min(savedGb, maxStorage);
    t.stGb.set(gbNow, { options: opt(choices(STORAGE_STEPS, maxStorage, gbNow), 'GB'), disabled: noStorage });
    t.stPrice.set(num(st.prices.storageGb));
    const stPaid = t.st.who.set(s);
    show(t.stPrice.el.parentElement, stPaid);
    show(t.stPriceNote, stPaid);
    const shareGb = Math.max(0, num(st.gb));
    t.stUsed.set(shareGb ? (num(st.usedGb) / shareGb) * 100 : 0, `${fmt.gb(st.usedGb)} of ${fmt.gb(shareGb)}`);
    t.st.card.el.classList.toggle('is-on', !!st.enabled);

    // GPU
    const g = sh.gpu;
    const supported = m.gpuSupported !== false;
    t.gpName.set(m);
    show(t.gpUnsupported, !supported);
    t.gp.toggle.set(!!g.enabled && supported, { disabled: (!supported || viewOnly || reserved) && !g.enabled });
    lockTitle(t.gp, viewOnly && supported && !g.enabled);
    t.gp.status.set(viewOnly ? g.status : readyOnce(g.status));
    t.gp.notice.set(g.enabled ? g.stoppingAt : null);
    t.gpPrice.set(num(g.prices.gpuMinute), { disabled: !supported });
    const gpPaid = t.gp.who.set(s, supported);
    show(t.gpPrice.el.parentElement, supported && gpPaid);
    show(t.gpPriceNote, supported && gpPaid);
    const pro = supported && gpPaid ? gpuProText(s) : '';
    setText(t.gpPro, pro);
    show(t.gpPro, !!pro);
    t.gpHours.set(g.acceptCashHours);
    show(t.gpHours.el, supported && gpPaid);
    t.gpExtra.set(s);
    t.gpBlender.set(g, supported && !viewOnly);
    show(t.gpFriend, supported && !t.mpCard.el.hidden && !cardUsers(s) && (g.shareMode === 'friend' || s.gpuPc?.canAll === true));
    let busy = 'Sharing is off.';
    if (g.enabled) busy = g.busy ? 'Busy: someone is using your graphics card right now.' : viewOnly ? '' : 'Ready. Waiting for work.';
    setText(t.gpBusy, busy);
    show(t.gpBusy, supported && !!busy && !g.blenderPreview?.checking && !(g.status && g.status.text && (g.status.kind === 'busy' || g.status.kind === 'error')));
    t.gp.card.el.classList.toggle('is-on', !!g.enabled && supported);
  }

  FC.views.sharePc = { mount, update, focusGpu: () => t.mpPv?.focus() };
})();
