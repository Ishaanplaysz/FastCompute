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

  // The most any price can be (credits). The engine and the hub refuse higher prices too.
  const PRICE_MAX = 100;
  const TOO_HIGH = `That price is too high. The most is ${PRICE_MAX} credits.`;
  // Price keys: [label, decimals].
  const PRICES = {
    cpuCoreHour: ['Per core, per hour', 2],
    ramGbHour: ['Per GB of RAM, per hour', 2],
    diskGbDay: ['Per GB of disk, per day', 3],
    storageGb: ['Per GB every 30 days', 2],
    gpuMinute: ['Per GPU-minute', 2],
  };

  // One thing you share ({ kind }). Its element ids start with share-<kind>-.
  // A change that fails (e.g. "Nothing is left to share here: ...") shows in the card's red error box, not a toast.
  function target({ kind }) {
    const error = ui.status({ id: `share-${kind}-error` });
    return {
      id: kind,
      kind,
      error,
      where: () => ({ kind }),
      cfg: () => FC.state.sharing[kind],
      async update(patch) {
        try {
          const ok = await FC.sharingUpdate(kind, patch, undefined, { quiet: true });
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

  // A price box with "Most: 100" next to it. A higher price is refused: the box goes back to the saved price and
  // a red line says why (it shows while typing, too).
  function priceField(tg, key, id) {
    const [label, decimals] = PRICES[key];
    const tooHigh = h('span', { class: 'field-error price-too-high', id: `${id}-too-high`, role: 'alert', hidden: true });
    let field = null;
    const check = (v) => {
      const bad = num(v) > PRICE_MAX;
      setText(tooHigh, bad ? TOO_HIGH : '');
      show(tooHigh, bad);
      field.input.setAttribute('aria-invalid', bad ? 'true' : 'false');
      return !bad;
    };
    field = ui.numberField({
      id, label, unit: 'credits', min: 0.01, max: 1e6, step: decimals === 3 ? 0.001 : 0.01, decimals, compact: true,
      onInput: (v) => check(v),
      onCommit: (v) => (check(v) ? tg.update({ prices: Object.assign({}, tg.cfg().prices, { [key]: v }) }) : false),
    });
    // The arrows stop at the most; a typed higher number is refused by check().
    field.input.max = String(PRICE_MAX);
    field.input.setAttribute('aria-describedby', `${id}-most`);
    field.el.querySelector('.num-wrap').appendChild(h('span', { class: 'price-most', id: `${id}-most`, text: `Most: ${PRICE_MAX}` }));
    field.el.appendChild(tooHigh);
    return field;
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
      pick(30, storage ? 'In 30 minutes (no Trust Score loss)' : 'In 30 minutes (-2 Trust Score)', 'stop-notice-30'),
      pick(10, storage ? 'In 10 minutes (no Trust Score loss)' : 'In 10 minutes (-4 Trust Score)', 'stop-notice-10'),
      pick('now', storage ? 'Right now (-1 Trust Score)' : 'Right now (-5 Trust Score)', 'stop-notice-now', true),
      h('p', { class: 'dialog-note', text: 'Until then, no one new can rent it. The people using it move to another host by themselves.' }));
    d = FC.dialog({
      title: 'Stop sharing?',
      body,
      className: 'dialog-small dialog-stop-notice',
      initialFocus: first,
      actions: [{ label: 'Cancel', kind: 'soft', value: false, id: 'stop-notice-cancel' }],
    });
    return d.closed.then((v) => ([60, 30, 10, 'now'].includes(v) ? v : null));
  }

  // The switch was turned off. With people using it, ask when it should stop: "Right now" turns it off,
  // a notice keeps it on until then (false puts the switch back on).
  async function switchOff(tg) {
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
    FC.toast('info', `Sharing stops at ${fmt.time(res.stoppingAt)}. No one new can rent it until then.${lost ? ` Your Trust Score went down by ${lost}.` : ''}`);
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
    const agreeHost = await FC.askHost();
    if (agreeHost === null) return false;
    return tg.update(agreeHost ? { enabled: true, agreeHost } : { enabled: true });
  }

  // Card with the on/off switch in its head; the engine's status line, a running stop notice and the last failed
  // change on top of its body.
  function section(tg, icon, title, sub) {
    const toggle = ui.toggle({ label: title, id: `share-${tg.id}-toggle`, compact: true,
      onChange: (on) => (on ? switchOn(tg) : switchOff(tg)) });
    const card = ui.card({ icon, title, sub, extra: toggle.el, className: 'share-card' });
    const status = ui.status({ id: `share-${tg.id}-status` });
    const notice = stopNotice(tg);
    card.body.append(status.el, notice.el, tg.error.el);
    return { card, toggle, status, notice };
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
    const what = `${fmt.plural(e.cores, 'core', 'cores')}, ${e.ramGb} GB memory and ${e.diskGb} GB disk.`;
    setText(t.mpEach, people === 1 ? `One person at a time gets up to ${what}` : `Each person gets up to ${what}`);
  }

  // ---------------------------------------------------------------- the Ubuntu desktops for renters
  // One line per Ubuntu this PC makes for renters (state.sharing.minipc.desktops: ubuntu = 24.04, ubuntu2604, ubuntu2610;
  // each { state, progress, text, step, label, detail }). Older engines send only desktop (24.04): one line, as before.
  // V0.0.2.1: the Ubuntu Servers too ('ubuntu-server', ...: "Ubuntu 26.04 Server"), after the desktops.
  const isWaiting = (d) => d.state === 'idle' || (d.state === 'building' && /wait/i.test(String(d.detail || '')));
  function desktopRows(mp) {
    const all = mp.desktops && typeof mp.desktops === 'object' ? mp.desktops : null;
    const kinds = [...FC.UBUNTUS.map((u) => ({ key: u.os, name: u.name })),
      ...FC.UBUNTUS.map((u) => ({ key: `${u.os}-server`, name: `${u.name} Server` }))];
    let rows = all ? kinds.filter((u) => all[u.key] && typeof all[u.key] === 'object').map((u) => ({ key: u.key, name: u.name, d: all[u.key] })) : [];
    if (!rows.length && mp.desktop && typeof mp.desktop === 'object') rows = [{ key: 'desktop', name: 'Ubuntu desktop', d: mp.desktop, only: true }];
    // The one getting ready now gets the live bar (the others wait for their turn).
    const building = rows.filter((x) => x.d.state === 'building');
    const now = building.find((x) => !isWaiting(x.d)) || building.sort((a, b) => num(b.d.progress) - num(a.d.progress))[0];
    for (const x of rows) x.now = x === now;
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
    if (d.state === 'building') return x.now || x.only ? `${x.name}: getting ready (${pct}%)` : `${x.name}: waiting for its turn`;
    if (d.state === 'ready') return `${x.name}: ready`;
    if (d.state === 'error') return `${x.name}: ${d.text || 'it could not get ready.'}`;
    if (d.state === 'unsupported') return d.text || 'Mini-PCs need a 64-bit Intel or AMD processor.';
    if (d.state === 'idle' && !x.only) return `${x.name}: waiting for its turn`;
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
    // The old single-desktop ids, for the one line of an older engine.
    if (x.only) {
      text.id = 'share-minipc-desktop-text';
      bar.id = 'share-minipc-desktop-bar';
      detail.id = 'share-minipc-desktop-detail';
    }
    el.fcRefs = { text, fill, bar, detail };
    return el;
  }
  function updateDeskRow(el, x) {
    const r = el.fcRefs;
    const d = x.d;
    const live = d.state === 'building' && (x.now || x.only);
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
        t.whpxRestart = !!(r && r.ok);
        FC.toast(t.whpxRestart ? 'success' : 'warn', t.whpxRestart ? 'It is on! Restart your PC, then you can share mini-PCs.' : 'It was not turned on.');
        if (FC.state) update(FC.state);
      }, 'Asking Windows…').catch(() => {});
    });
    t.mpCores = ui.selectField({ id: 'share-cores', label: 'CPU cores', onCommit: (v) => PC.minipc.update({ cores: num(v) }) });
    t.mpRam = ui.selectField({ id: 'share-ram', label: 'Memory', onCommit: (v) => PC.minipc.update({ ramGb: num(v) }) });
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
    // The Ubuntu desktops renters can pick (24.04, 26.04 and 26.10): made once on this PC, one at a time, with a live
    // bar under the one getting ready. One line each ("Ubuntu 26.04: ready").
    t.mpDesktop = h('div', { class: 'share-desk-list', id: 'share-minipc-desktop' });
    t.mpDesktopBox = h('div', { class: 'share-desk', id: 'share-minipc-desktop-box', hidden: true }, t.mpDesktop);
    t.mpUsing = h('div', { class: 'stat-line', id: 'share-minipc-using' });
    t.mpPrices = h('div', { class: 'field-group', id: 'share-minipc-prices' },
      h('div', { class: 'field-group-title' }, FC.hasIcon('coin') ? FC.icon('coin') : null, h('span', { text: 'Your prices' })),
      h('div', { class: 'price-grid' }, t.mpPriceCore.el, t.mpPriceRam.el, t.mpPriceDisk.el));
    t.mpHours = cashHoursBox(PC.minipc);
    for (const [f, icon] of [[t.mpCores, 'cpu'], [t.mpRam, 'ram'], [t.mpDisk, 'storage'], [t.mpPeople, 'user']]) rowIcon(f.el, icon);
    t.mp.card.body.append(t.mpNote, t.mpWhpx, t.mpCores.el, t.mpRam.el, t.mpDisk.el, t.mpPeople.el, t.mpEach, t.mpPrices, t.mpHours.el, t.mpNet, t.mpDesktopBox, t.mpUsing);

    // Storage
    t.st = section(PC.storage, 'storage', 'Storage', 'Others keep files in a folder you choose.');
    t.stFolder = folderRow('share-folder');
    t.stGb = ui.selectField({ id: 'share-storage-gb', label: 'Space to share', sub: 'Taken from your free disk space', onCommit: (v) => PC.storage.update({ gb: num(v) }) });
    t.stPrice = priceField(PC.storage, 'storageGb', 'share-price-storage');
    t.stPriceNote = h('p', { class: 'card-note', id: 'share-storage-price-note', text: 'Renters pay for 30 days at a time. You earn your share each day.' });
    t.stUsed = ui.meter({ label: 'Used by others' });
    rowIcon(t.stFolder.el, 'folder');
    rowIcon(t.stGb.el, 'storage');
    t.st.card.body.append(t.stFolder.el, t.stGb.el, h('div', { class: 'price-grid price-grid-1' }, t.stPrice.el), t.stPriceNote, t.stUsed.el);

    // GPU
    t.gp = section(PC.gpu, 'gpu', 'Graphics card', 'Others run short GPU tasks on your graphics card.');
    t.gpName = gpuRow('share-gpu-name');
    t.gpUnsupported = h('div', { class: 'flash flash-warn', id: 'share-gpu-unsupported', hidden: true, text: GPU_UNSUPPORTED });
    t.gpPrice = priceField(PC.gpu, 'gpuMinute', 'share-price-gpu');
    t.gpPro = h('p', { class: 'card-note', id: 'share-gpu-pro', hidden: true });
    t.gpBusy = h('div', { class: 'stat-line', id: 'share-gpu-busy' });
    t.gpHours = cashHoursBox(PC.gpu);
    rowIcon(t.gpName.el, 'gpu');
    t.gp.card.body.append(t.gpName.el, t.gpUnsupported, h('div', { class: 'price-grid price-grid-1' }, t.gpPrice.el), t.gpPro, t.gpHours.el, t.gpBusy);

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
    const canShare = !limited || (maxCores >= 1 && maxRam >= 1);
    // View only: a share that is off can't be turned on (Update first). One that is on is paused (the engine's status
    // line says so) and can still be turned off.
    const viewOnly = !!s.rentShareBlocked;
    t.mp.toggle.set(!!mp.enabled, { disabled: (!canShare || viewOnly) && !mp.enabled });
    lockTitle(t.mp, viewOnly && !mp.enabled);
    t.mp.status.set(mp.status);
    t.mp.notice.set(mp.enabled ? mp.stoppingAt : null);
    let note = '';
    const noWhpx = m.accel === 'tcg';
    if (noWhpx) {
      note = t.whpxRestart
        ? 'Restart your PC to finish turning on Windows Hypervisor Platform. Then you can share mini-PCs.'
        : 'To share mini-PCs, this PC needs Windows Hypervisor Platform: it keeps people safely inside their mini-PC. Turn it on (Windows asks for permission), then restart your PC. You can share storage and your graphics card without it.';
    } else if (known && pcCores < 1) note = 'This PC needs at least 2 CPU cores to share.';
    else if (known && pcRam < 1) note = 'This PC needs more than 5 GB of RAM to share.';
    setText(t.mpNote, note);
    show(t.mpNote, !!note);
    show(t.mpWhpx, noWhpx && !t.whpxRestart);
    const coresNow = Math.max(1, Math.round(num(mp.cores, 1)));
    const ramNow = Math.max(1, Math.round(num(mp.ramGb, 1)));
    const diskNow = Math.round(num(mp.diskGb, 20));
    t.mpCores.set(coresNow, { options: withCurrent(range(1, Math.max(1, maxCores)), coresNow).map((v) => ({ value: v, label: fmt.plural(v, 'core', 'cores') })), disabled: !canShare });
    t.mpRam.set(ramNow, { options: opt(withCurrent(range(1, Math.max(1, maxRam)), ramNow), 'GB'), disabled: !canShare });
    t.mpDisk.set(diskNow, { options: opt(choices(DISK_STEPS, maxDisk, diskNow), 'GB'), disabled: !canShare });
    const peopleNow = Math.max(1, Math.round(num(mp.slots, 1)));
    const peopleList = withCurrent(range(1, peopleMax(coresNow, ramNow, diskNow)), peopleNow);
    t.mpPeople.set(peopleNow, { options: peopleList.map((v) => ({ value: v, label: fmt.plural(v, 'person', 'people') })), disabled: !canShare });
    paintEach();
    t.mpPriceCore.set(num(mp.prices.cpuCoreHour), { disabled: !canShare });
    t.mpPriceRam.set(num(mp.prices.ramGbHour), { disabled: !canShare });
    t.mpPriceDisk.set(num(mp.prices.diskGbDay), { disabled: !canShare });
    t.mpHours.set(mp.acceptCashHours);
    for (const el of [t.mpCores.el, t.mpRam.el, t.mpDisk.el, t.mpPeople.el, t.mpEach, t.mpPrices, t.mpHours.el, t.mpNet]) show(el, canShare);
    // The Ubuntu desktops that renters can pick (made once on this PC). While one gets ready, its bar and numbers move
    // about every second (the engine sends a new state each time).
    const desks = desktopRows(mp);
    FC.syncList(t.mpDesktop, desks, (x) => x.key, createDeskRow, updateDeskRow);
    show(t.mpDesktopBox, canShare && desks.length > 0);
    const used = mp.used;
    const busyStatus = mp.status && mp.status.text && (mp.status.kind === 'busy' || mp.status.kind === 'error');
    let using = 'Sharing is off.';
    if (mp.enabled) {
      using = num(used.cores) > 0
        ? `Others are using ${num(used.cores)} of ${fmt.plural(num(mp.cores), 'core', 'cores')} and ${num(used.ramGb)} of ${num(mp.ramGb)} GB RAM.`
        : viewOnly ? '' : 'Ready. Waiting for someone to use it.';
    }
    setText(t.mpUsing, busyStatus ? '' : using);
    show(t.mpUsing, !busyStatus && !!using);
    t.mp.card.el.classList.toggle('is-on', !!mp.enabled);

    // Storage
    const st = sh.storage;
    t.st.toggle.set(!!st.enabled, { disabled: viewOnly && !st.enabled });
    lockTitle(t.st, viewOnly && !st.enabled);
    t.st.status.set(st.status);
    t.st.notice.set(st.enabled ? st.stoppingAt : null);
    t.stFolder.set(st.folder);
    const maxStorage = has(mx.storage.gb) ? Math.floor(num(mx.storage.gb)) : Math.max(5, Math.floor(num(m.diskFreeGb)) - 10);
    const gbNow = Math.round(num(st.gb, 10));
    t.stGb.set(gbNow, { options: opt(choices(STORAGE_STEPS, maxStorage, gbNow), 'GB') });
    t.stPrice.set(num(st.prices.storageGb));
    const shareGb = Math.max(0, num(st.gb));
    t.stUsed.set(shareGb ? (num(st.usedGb) / shareGb) * 100 : 0, `${fmt.gb(st.usedGb)} of ${fmt.gb(shareGb)}`);
    t.st.card.el.classList.toggle('is-on', !!st.enabled);

    // GPU
    const g = sh.gpu;
    const supported = m.gpuSupported !== false;
    t.gpName.set(m);
    show(t.gpUnsupported, !supported);
    t.gp.toggle.set(!!g.enabled && supported, { disabled: (!supported || viewOnly) && !g.enabled });
    lockTitle(t.gp, viewOnly && supported && !g.enabled);
    t.gp.status.set(g.status);
    t.gp.notice.set(g.enabled ? g.stoppingAt : null);
    t.gpPrice.set(num(g.prices.gpuMinute), { disabled: !supported });
    show(t.gpPrice.el.parentElement, supported);
    const pro = supported ? gpuProText(s) : '';
    setText(t.gpPro, pro);
    show(t.gpPro, !!pro);
    t.gpHours.set(g.acceptCashHours);
    show(t.gpHours.el, supported);
    let busy = 'Sharing is off.';
    if (g.enabled) busy = g.busy ? 'Busy: someone is using your graphics card right now.' : viewOnly ? '' : 'Ready. Waiting for work.';
    setText(t.gpBusy, busy);
    show(t.gpBusy, supported && !!busy && !(g.status && g.status.text && (g.status.kind === 'busy' || g.status.kind === 'error')));
    t.gp.card.el.classList.toggle('is-on', !!g.enabled && supported);
  }

  FC.views.sharePc = { mount, update };
})();
