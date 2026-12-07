'use strict';
// Rent & Share -> "Share your PC": others rent your whole mini-PC (cores + RAM + disk), your storage folder and
// your graphics card from the Rent tab. One card per kind: switch, amounts (dropdowns), prices (number inputs)
// and the engine's status line. FC.shareUi holds the pieces that "Share a part" (tab-share-part.js) uses too.
(function () {
  const { h, setText, show, num, clamp, fmt, ui } = FC;
  FC.views = FC.views || {};
  const t = {};

  // Saves a change. target: 'minipc' | 'storage' | 'gpu' (Share your PC) or { part: 'ram' | 'cpu' | 'gpu' | 'storage' }.
  // opts.quiet: no toast when it fails (the caller shows the error itself).
  FC.sharingUpdate = async function (target, patch, reason, opts) {
    if (!FC.requireAccount(reason || 'Sign in to share and earn credits.')) return false;
    const where = typeof target === 'string' ? { kind: target } : { part: target.part };
    const who = FC.state && FC.state.user ? FC.state.user.id : null;
    const sharing = await FC.call('sharing.update', Object.assign(where, patch), opts);
    // Only use the answer if the same account is still signed in (a switch stops sharing).
    const still = FC.state && FC.state.user && FC.state.user.id === who;
    if (still && sharing && typeof sharing === 'object' && (where.kind ? sharing[where.kind] : sharing.parts)) FC.patchState({ sharing });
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
  const GPU_BOTH = 'Your GPU is shared in both tabs, so each tab takes up to 2 jobs at once.';

  // Price keys: [label, decimals].
  const PRICES = {
    cpuCoreHour: ['Per core, per hour', 2],
    ramGbHour: ['Per GB of RAM, per hour', 2],
    diskGbDay: ['Per GB of disk, per day', 3],
    storageGbDay: ['Per GB, per day', 3],
    gpuMinute: ['Per GPU-minute', 2],
  };
  const PRICE_KEYS = { minipc: ['cpuCoreHour', 'ramGbHour', 'diskGbDay'], storage: ['storageGbDay'], gpu: ['gpuMinute'], ram: ['ramGbHour'], cpu: ['cpuCoreHour'] };

  // One thing you share: a Share your PC kind ({ kind }) or a part ({ part }). Its element ids start with share-<id>-.
  // A change that fails (e.g. "Nothing is left to share here: ...") shows in the card's red error box, not a toast.
  function target({ kind, part }) {
    const name = part || kind;
    const id = part ? `part-${part}` : kind;
    const error = ui.status({ id: `share-${id}-error` });
    return {
      id,
      kind,
      part,
      keys: PRICE_KEYS[name],
      error,
      where: () => (part ? { part } : { kind }),
      cfg: () => (part ? FC.state.sharing.parts[part] : FC.state.sharing[kind]),
      async update(patch) {
        try {
          const ok = await FC.sharingUpdate(part ? { part } : kind, patch, undefined, { quiet: true });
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

  function priceField(tg, key, id) {
    const [label, decimals] = PRICES[key];
    return ui.numberField({
      id, label, unit: 'credits', min: 0.01, max: 100, step: decimals === 3 ? 0.001 : 0.01, decimals, compact: true,
      onCommit: (v) => tg.update({ prices: Object.assign({}, tg.cfg().prices, { [key]: v }) }),
    });
  }

  // How many people use a share right now: its running main rentals in state.hosting (backups do not count).
  const RUNNING_MAIN = (x) => x.role === 'main' && !['ended', 'requested', 'denied'].includes(x.state);
  function usersOf(tg) {
    const s = FC.state || {};
    return (s.hosting || []).filter((x) => RUNNING_MAIN(x)
      && (tg.part ? x.shareAs === tg.part : (!x.shareAs || x.shareAs === 'pc') && x.kind === tg.kind)).length;
  }

  // "People are using this. When should it stop?" Resolves 60 | 30 | 10 | 'now', or null (Cancel).
  function askWhenToStop() {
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
      pick(30, 'In 30 minutes (-2 Trust Score)', 'stop-notice-30'),
      pick(10, 'In 10 minutes (-4 Trust Score)', 'stop-notice-10'),
      pick('now', 'Right now (-5 Trust Score)', 'stop-notice-now', true),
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
    const when = await askWhenToStop();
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
    const el = h('div', { class: 'flash flash-warn stop-notice', id: `share-${tg.id}-notice`, hidden: true }, text, keep);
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
      sub: 'You say yes or no first. You get Trust Score instead of credits.',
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

  // One small grey line under an amount, e.g. "8 GB is already shared in Share a part."
  function sharedNote(field, id) {
    const el = h('span', { class: 'field-sub', id, hidden: true });
    field.el.querySelector('.field-texts').appendChild(el);
    return {
      el,
      set(text) {
        setText(el, text);
        show(el, !!text);
      },
    };
  }
  const round1 = (v) => Math.round(num(v) * 10) / 10;
  const alreadyCores = (n, where) => (n > 0 ? `${fmt.plural(round1(n), 'core is', 'cores are')} already shared in ${where}.` : '');
  const alreadyGb = (n, where) => (n > 0 ? `${round1(n)} GB is already shared in ${where}.` : '');

  // What each tab gives out right now (only shares that are on). A RAM part also gives 1 core per 8 GB to run
  // it (parts.ram.cores when the engine says), a CPU part gives ramPerCoreGb of RAM with every core.
  function sharedAmounts(sh) {
    const p = sh.parts;
    const pc = { cores: 0, ramGb: 0, diskGb: 0 };
    if (sh.minipc.enabled) {
      pc.cores += num(sh.minipc.cores);
      pc.ramGb += num(sh.minipc.ramGb);
      pc.diskGb += num(sh.minipc.diskGb);
    }
    if (sh.storage.enabled) pc.diskGb += num(sh.storage.gb);
    const part = { cores: 0, ramGb: 0, diskGb: 0 };
    if (p.ram.enabled) {
      part.ramGb += num(p.ram.ramGb);
      part.cores += has(p.ram.cores) ? num(p.ram.cores) : Math.max(1, Math.ceil(num(p.ram.ramGb) / 8));
    }
    if (p.cpu.enabled) {
      part.cores += num(p.cpu.cores);
      part.ramGb += num(p.cpu.cores) * (has(p.cpu.ramPerCoreGb) ? num(p.cpu.ramPerCoreGb) : 2);
    }
    if (p.storage.enabled) part.diskGb += num(p.storage.gb);
    return { pc, part };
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

  FC.shareUi = {
    has, choices, target, section, priceField, cashHoursBox, sharedNote, sharedAmounts, alreadyCores, alreadyGb, folderRow, gpuRow,
    GPU_UNSUPPORTED, GPU_BOTH,
  };

  // ---------------------------------------------------------------- the Share your PC view
  const DISK_STEPS = [5, 10, 20, 40, 60, 80, 120, 160, 200, 300, 500, 1000];
  const STORAGE_STEPS = [5, 10, 20, 50, 100, 200, 500, 1000, 2000];
  let PC = null;

  function mount(panel) {
    PC = { minipc: target({ kind: 'minipc' }), storage: target({ kind: 'storage' }), gpu: target({ kind: 'gpu' }) };
    t.lead = h('p', { class: 'page-sub', id: 'share-pc-lead', text: 'People rent your whole mini-PC from the Rent tab.' });
    t.earned = h('p', { class: 'earned-line', id: 'share-earned' });

    // CPU and RAM: the whole mini-PC (cores + RAM + disk) in a private, locked space on this PC
    t.mp = section(PC.minipc, 'server', 'CPU and RAM', 'Others use your spare cores and memory in a private, locked space.');
    t.mpNote = h('div', { class: 'flash flash-warn', id: 'share-minipc-note', hidden: true });
    t.mpCores = ui.selectField({ id: 'share-cores', label: 'CPU cores', sub: 'How many cores others can use', onCommit: (v) => PC.minipc.update({ cores: num(v) }) });
    t.mpRam = ui.selectField({ id: 'share-ram', label: 'Memory', sub: 'How much RAM others can use', onCommit: (v) => PC.minipc.update({ ramGb: num(v) }) });
    t.mpDisk = ui.selectField({ id: 'share-disk', label: 'Disk space', sub: 'Space for the mini-PCs you host', onCommit: (v) => PC.minipc.update({ diskGb: num(v) }) });
    t.mpCoresShared = sharedNote(t.mpCores, 'share-cores-shared');
    t.mpRamShared = sharedNote(t.mpRam, 'share-ram-shared');
    t.mpDiskShared = sharedNote(t.mpDisk, 'share-disk-shared');
    t.mpPriceCore = priceField(PC.minipc, 'cpuCoreHour', 'share-price-core');
    t.mpPriceRam = priceField(PC.minipc, 'ramGbHour', 'share-price-ram');
    t.mpPriceDisk = priceField(PC.minipc, 'diskGbDay', 'share-price-disk');
    t.mpNet = h('p', { class: 'card-note', id: 'share-minipc-net', text: 'Renters use their own internet. Your internet is never used.' });
    t.mpDesktop = h('p', { class: 'card-note', id: 'share-minipc-desktop', hidden: true });
    t.mpUsing = h('div', { class: 'stat-line', id: 'share-minipc-using' });
    t.mpPrices = h('div', { class: 'field-group', id: 'share-minipc-prices' }, h('div', { class: 'field-group-title', text: 'Your prices' }),
      h('div', { class: 'price-grid' }, t.mpPriceCore.el, t.mpPriceRam.el, t.mpPriceDisk.el));
    t.mpHours = cashHoursBox(PC.minipc);
    t.mp.card.body.append(t.mpNote, t.mpCores.el, t.mpRam.el, t.mpDisk.el, t.mpPrices, t.mpHours.el, t.mpNet, t.mpDesktop, t.mpUsing);

    // Storage
    t.st = section(PC.storage, 'storage', 'Storage', 'Others keep files in a folder you choose.');
    t.stFolder = folderRow('share-folder');
    t.stGb = ui.selectField({ id: 'share-storage-gb', label: 'Space to share', sub: 'Taken from your free disk space', onCommit: (v) => PC.storage.update({ gb: num(v) }) });
    t.stGbShared = sharedNote(t.stGb, 'share-storage-gb-shared');
    t.stPrice = priceField(PC.storage, 'storageGbDay', 'share-price-storage');
    t.stUsed = ui.meter({ label: 'Used by others' });
    t.st.card.body.append(t.stFolder.el, t.stGb.el, h('div', { class: 'price-grid price-grid-1' }, t.stPrice.el), t.stUsed.el);

    // GPU
    t.gp = section(PC.gpu, 'gpu', 'Graphics card', 'Others run short GPU tasks on your graphics card.');
    t.gpName = gpuRow('share-gpu-name');
    t.gpUnsupported = h('div', { class: 'flash flash-warn', id: 'share-gpu-unsupported', hidden: true, text: GPU_UNSUPPORTED });
    t.gpPrice = priceField(PC.gpu, 'gpuMinute', 'share-price-gpu');
    t.gpBoth = h('p', { class: 'card-note', id: 'share-gpu-both', hidden: true, text: GPU_BOTH });
    t.gpBusy = h('div', { class: 'stat-line', id: 'share-gpu-busy' });
    t.gpHours = cashHoursBox(PC.gpu);
    t.gp.card.body.append(t.gpName.el, t.gpUnsupported, h('div', { class: 'price-grid price-grid-1' }, t.gpPrice.el), t.gpHours.el, t.gpBoth, t.gpBusy);

    panel.append(t.lead, t.earned, t.mp.card.el, t.st.card.el, t.gp.card.el);
  }

  function update(s) {
    const m = s.machine;
    const sh = s.sharing;
    const mx = sh.max;
    const known = has(m.cores);
    const inParts = sharedAmounts(sh).part;
    setText(t.earned, s.user ? `Earned today: ${fmt.credits(sh.earnedToday)} credits · All time: ${fmt.credits(sh.earnedTotal)} credits` : 'Sign in to share and earn credits.');

    // CPU and RAM. Limits come from state.sharing.max (what Share a part uses is already taken off),
    // or from this PC alone when the engine does not send max.
    const mp = sh.minipc;
    const pcCores = Math.floor(num(m.cores)) - 1;
    const pcRam = Math.floor(num(m.ramGb)) - 4;
    const limited = known || has(mx.minipc.cores);
    const maxCores = has(mx.minipc.cores) ? Math.floor(num(mx.minipc.cores)) : pcCores;
    const maxRam = has(mx.minipc.ramGb) ? Math.floor(num(mx.minipc.ramGb)) : pcRam;
    const maxDisk = has(mx.minipc.diskGb) ? Math.floor(num(mx.minipc.diskGb)) : Math.max(5, Math.floor(num(m.diskFreeGb)) - 10);
    const canShare = !limited || (maxCores >= 1 && maxRam >= 1);
    t.mp.toggle.set(!!mp.enabled, { disabled: !canShare && !mp.enabled });
    t.mp.status.set(mp.status);
    t.mp.notice.set(mp.enabled ? mp.stoppingAt : null);
    let note = '';
    if (known && pcCores < 1) note = 'This PC needs at least 2 CPU cores to share.';
    else if (known && pcRam < 1) note = 'This PC needs more than 5 GB of RAM to share.';
    else if (limited && maxCores < 1) note = 'All your spare CPU cores are shared in Share a part. Share fewer there first.';
    else if (limited && maxRam < 1) note = 'All your spare RAM is shared in Share a part. Share less there first.';
    setText(t.mpNote, note);
    show(t.mpNote, !!note);
    const coresNow = Math.max(1, Math.round(num(mp.cores, 1)));
    const ramNow = Math.max(1, Math.round(num(mp.ramGb, 1)));
    const diskNow = Math.round(num(mp.diskGb, 20));
    t.mpCores.set(coresNow, { options: withCurrent(range(1, Math.max(1, maxCores)), coresNow).map((v) => ({ value: v, label: fmt.plural(v, 'core', 'cores') })), disabled: !canShare });
    t.mpRam.set(ramNow, { options: opt(withCurrent(range(1, Math.max(1, maxRam)), ramNow), 'GB'), disabled: !canShare });
    t.mpDisk.set(diskNow, { options: opt(choices(DISK_STEPS, maxDisk, diskNow), 'GB'), disabled: !canShare });
    t.mpCoresShared.set(alreadyCores(inParts.cores, 'Share a part'));
    t.mpRamShared.set(alreadyGb(inParts.ramGb, 'Share a part'));
    t.mpDiskShared.set(alreadyGb(inParts.diskGb, 'Share a part'));
    t.mpPriceCore.set(num(mp.prices.cpuCoreHour), { disabled: !canShare });
    t.mpPriceRam.set(num(mp.prices.ramGbHour), { disabled: !canShare });
    t.mpPriceDisk.set(num(mp.prices.diskGbDay), { disabled: !canShare });
    t.mpHours.set(mp.acceptCashHours);
    for (const el of [t.mpCores.el, t.mpRam.el, t.mpDisk.el, t.mpPrices, t.mpHours.el, t.mpNet]) show(el, canShare);
    // The Ubuntu desktop that renters can pick (made once on this PC).
    const desk = mp.desktop && typeof mp.desktop === 'object' ? mp.desktop : {};
    let deskText = '';
    if (desk.state === 'building') deskText = `Ubuntu desktop: getting ready (${Math.round(clamp(num(desk.progress), 0, 100))}%)`;
    else if (desk.state === 'ready') deskText = 'Ubuntu desktop: ready';
    else if (desk.state === 'error') deskText = `Ubuntu desktop: ${desk.text || 'it could not get ready.'}`;
    setText(t.mpDesktop, deskText);
    t.mpDesktop.dataset.state = desk.state || '';
    show(t.mpDesktop, canShare && !!deskText);
    const used = mp.used;
    const busyStatus = mp.status && mp.status.text && (mp.status.kind === 'busy' || mp.status.kind === 'error');
    let using = 'Sharing is off.';
    if (mp.enabled) {
      using = num(used.cores) > 0
        ? `Others are using ${num(used.cores)} of ${fmt.plural(num(mp.cores), 'core', 'cores')} and ${num(used.ramGb)} of ${num(mp.ramGb)} GB RAM.`
        : 'Ready. Waiting for someone to use it.';
    }
    setText(t.mpUsing, busyStatus ? '' : using);
    show(t.mpUsing, !busyStatus);
    t.mp.card.el.classList.toggle('is-on', !!mp.enabled);

    // Storage
    const st = sh.storage;
    t.st.toggle.set(!!st.enabled);
    t.st.status.set(st.status);
    t.st.notice.set(st.enabled ? st.stoppingAt : null);
    t.stFolder.set(st.folder);
    const maxStorage = has(mx.storage.gb) ? Math.floor(num(mx.storage.gb)) : Math.max(5, Math.floor(num(m.diskFreeGb)) - 10);
    const gbNow = Math.round(num(st.gb, 10));
    t.stGb.set(gbNow, { options: opt(choices(STORAGE_STEPS, maxStorage, gbNow), 'GB') });
    t.stGbShared.set(alreadyGb(inParts.diskGb, 'Share a part'));
    t.stPrice.set(num(st.prices.storageGbDay));
    const shareGb = Math.max(0, num(st.gb));
    t.stUsed.set(shareGb ? (num(st.usedGb) / shareGb) * 100 : 0, `${fmt.gb(st.usedGb)} of ${fmt.gb(shareGb)}`);
    t.st.card.el.classList.toggle('is-on', !!st.enabled);

    // GPU
    const g = sh.gpu;
    const supported = m.gpuSupported !== false;
    t.gpName.set(m);
    show(t.gpUnsupported, !supported);
    t.gp.toggle.set(!!g.enabled && supported, { disabled: !supported && !g.enabled });
    t.gp.status.set(g.status);
    t.gp.notice.set(g.enabled ? g.stoppingAt : null);
    t.gpPrice.set(num(g.prices.gpuMinute), { disabled: !supported });
    show(t.gpPrice.el.parentElement, supported);
    t.gpHours.set(g.acceptCashHours);
    show(t.gpHours.el, supported);
    show(t.gpBoth, supported && !!g.enabled && !!sh.parts.gpu.enabled);
    let busy = 'Sharing is off.';
    if (g.enabled) busy = g.busy ? 'Busy: someone is using your graphics card right now.' : 'Ready. Waiting for work.';
    setText(t.gpBusy, busy);
    show(t.gpBusy, supported && !(g.status && g.status.text && (g.status.kind === 'busy' || g.status.kind === 'error')));
    t.gp.card.el.classList.toggle('is-on', !!g.enabled && supported);
  }

  FC.views.sharePc = { mount, update };
})();
