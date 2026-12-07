'use strict';
// Rent & Share -> "Share a part": RAM, CPU cores, the graphics card and disk space, each shared on its own.
// People add these parts to their own PC in "Add to My Computer"; their work runs in a locked mini-PC on this PC.
// Every part has its own switch, amount and prices. The engine never gives the same RAM out twice:
// state.sharing.max.parts says how much each part can still use. The pieces come from FC.shareUi (tab-share.js).
(function () {
  const { h, setText, show, num, fmt, ui } = FC;
  FC.views = FC.views || {};
  const t = {};
  const RAM_STEPS = [1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 96, 128];
  const CORE_STEPS = [1, 2, 4, 6, 8, 12, 16, 24, 32];
  const GB_STEPS = [5, 10, 20, 50, 100, 200, 500, 1000];
  const round1 = (v) => Math.round(num(v) * 10) / 10;
  const people = (n) => (num(n) > 0 ? `, ${fmt.plural(num(n), 'person', 'people')}` : '');
  const priceGrid = (field) => h('div', { class: 'price-grid price-grid-1' }, field.el);

  // A part card: switch + status (section), a warning when it can't be shared, the amount dropdown with its
  // "already shared in Share your PC" line, the price and the live use line.
  function card(part, icon, title, sub, amount) {
    const S = FC.shareUi;
    const tg = S.target({ part });
    const c = Object.assign({ tg }, S.section(tg, icon, title, sub));
    if (amount) {
      c.note = h('div', { class: 'flash flash-warn', id: `share-part-${part}-note`, hidden: true });
      c.amount = ui.selectField({ id: `share-part-${part}-amount`, label: amount.label, sub: amount.sub, onCommit: (v) => tg.update({ [amount.key]: num(v) }) });
      c.shared = S.sharedNote(c.amount, `share-part-${part}-shared`);
    }
    c.price = S.priceField(tg, tg.keys[0], `share-part-${part}-price`);
    // Storage is paid with credits only.
    c.hours = part === 'storage' ? null : S.cashHoursBox(tg);
    c.use = h('div', { class: 'stat-line', id: `share-part-${part}-use` });
    return c;
  }

  function mount(panel) {
    const S = FC.shareUi;
    t.lead = h('p', { class: 'page-sub', id: 'share-part-lead',
      text: "People add these parts to their own PC in 'Add to My Computer'. Their work runs in a locked mini-PC on your PC, just like Share your PC." });

    t.ram = card('ram', 'ram', 'RAM', 'Others use your spare memory for their work.',
      { key: 'ramGb', label: 'How much RAM', sub: 'They also get 1 CPU core to run it, for free.' });
    t.ram.card.body.append(t.ram.note, t.ram.amount.el, priceGrid(t.ram.price), t.ram.hours.el, t.ram.use);

    t.cpu = card('cpu', 'cpu', 'CPU', 'Others use your spare CPU cores for their work.',
      { key: 'cores', label: 'How many cores', sub: 'Each core comes with 2 GB of your RAM.' });
    t.cpuSub = t.cpu.amount.el.querySelector('.field-sub');
    t.cpu.card.body.append(t.cpu.note, t.cpu.amount.el, priceGrid(t.cpu.price), t.cpu.hours.el, t.cpu.use);

    t.gpu = card('gpu', 'gpu', 'GPU', 'Others run short GPU tasks on your graphics card.');
    t.gpuName = S.gpuRow('share-part-gpu-name');
    t.gpuUnsupported = h('div', { class: 'flash flash-warn', id: 'share-part-gpu-unsupported', hidden: true, text: S.GPU_UNSUPPORTED });
    t.gpuBoth = h('p', { class: 'card-note', id: 'share-part-gpu-both', hidden: true, text: S.GPU_BOTH });
    t.gpu.card.body.append(t.gpuName.el, t.gpuUnsupported, priceGrid(t.gpu.price), t.gpu.hours.el, t.gpuBoth, t.gpu.use);

    t.storage = card('storage', 'storage', 'Storage', 'Others keep locked files in a folder you choose.',
      { key: 'gb', label: 'How much space', sub: 'Taken from your free disk space' });
    t.folder = S.folderRow('share-part-storage-folder', 'Uses the same folder as Share your PC');
    t.storage.card.body.append(t.storage.note, t.folder.el, t.storage.amount.el, priceGrid(t.storage.price), t.storage.use);

    panel.append(t.lead, t.ram.card.el, t.cpu.card.el, t.gpu.card.el, t.storage.card.el);
  }

  // Live use line: the numbers while someone uses the part, the idle text when the engine has no status line,
  // nothing while the status shows it is getting ready or has a problem.
  function paintUse(c, cfg, inUse, idle, visible) {
    const st = cfg.status && cfg.status.text ? cfg.status : null;
    let text = 'Sharing is off.';
    if (cfg.enabled) text = inUse || (st ? '' : idle);
    if (st && (st.kind === 'busy' || st.kind === 'error')) text = '';
    setText(c.use, text);
    show(c.use, visible !== false && !!text);
  }

  // o: { max, steps, now, label(v), shared, tooSmall, full, inUse }
  function paintAmountCard(c, cfg, o) {
    const can = !o.tooSmall && o.max >= 1;
    c.toggle.set(!!cfg.enabled, { disabled: !can && !cfg.enabled });
    c.status.set(cfg.status);
    c.notice.set(cfg.enabled ? cfg.stoppingAt : null);
    const warning = o.tooSmall || (can ? '' : o.full);
    setText(c.note, warning);
    show(c.note, !!warning);
    c.amount.set(o.now, { options: FC.shareUi.choices(o.steps, o.max, o.now).map((v) => ({ value: v, label: o.label(v) })), disabled: !can });
    show(c.amount.el, !o.tooSmall);
    c.shared.set(o.shared);
    c.price.set(num(cfg.prices[c.tg.keys[0]]), { disabled: !can });
    show(c.price.el.parentElement, can);
    if (c.hours) {
      c.hours.set(cfg.acceptCashHours);
      show(c.hours.el, can);
    }
    paintUse(c, cfg, o.inUse, 'Ready. Waiting for someone to use it.');
    c.card.el.classList.toggle('is-on', !!cfg.enabled);
  }

  function update(s) {
    const S = FC.shareUi;
    const m = s.machine;
    const sh = s.sharing;
    const p = sh.parts;
    const mx = sh.max.parts;
    const known = S.has(m.cores);
    const pc = S.sharedAmounts(sh).pc;
    // What this PC could spare with nothing else shared (used only when the engine does not send max).
    const pcCores = Math.floor(num(m.cores)) - 1;
    const pcRam = Math.floor(num(m.ramGb)) - 4;
    const pcDisk = Math.floor(num(m.diskFreeGb)) - 5;
    const limit = (v, fallback) => (S.has(v) ? Math.floor(num(v)) : known ? fallback : Infinity);

    // RAM
    const r = p.ram;
    paintAmountCard(t.ram, r, {
      max: limit(mx.ram.ramGb, pcCores >= 1 ? pcRam : 0),
      steps: RAM_STEPS,
      now: Math.max(1, Math.round(num(r.ramGb, 8))),
      label: (v) => `${v} GB`,
      shared: S.alreadyGb(pc.ramGb, 'Share your PC'),
      tooSmall: known && pcRam < 1 ? 'This PC needs more than 5 GB of RAM to share.' : known && pcCores < 1 ? 'This PC needs at least 2 CPU cores to share.' : '',
      full: 'All your spare RAM is shared already. Share less somewhere else first.',
      inUse: num(r.guests) > 0 || num(r.used.ramGb) > 0 ? `In use: ${round1(r.used.ramGb)} of ${num(r.ramGb)} GB${people(r.guests)}` : '',
    });

    // CPU
    const cp = p.cpu;
    const perCore = S.has(cp.ramPerCoreGb) ? num(cp.ramPerCoreGb) : 2;
    setText(t.cpuSub, `Each core comes with ${perCore} GB of your RAM.`);
    paintAmountCard(t.cpu, cp, {
      max: limit(mx.cpu.cores, Math.min(pcCores, Math.floor(pcRam / perCore))),
      steps: CORE_STEPS,
      now: Math.max(1, Math.round(num(cp.cores, 2))),
      label: (v) => fmt.plural(v, 'core', 'cores'),
      shared: S.alreadyCores(pc.cores, 'Share your PC'),
      tooSmall: known && pcCores < 1 ? 'This PC needs at least 2 CPU cores to share.'
        : known && pcRam < perCore ? `This PC needs more RAM to share cores. Each core comes with ${perCore} GB of RAM.` : '',
      full: 'All your spare cores or RAM are shared already. Share less somewhere else first.',
      inUse: num(cp.guests) > 0 || num(cp.used.cores) > 0 ? `In use: ${round1(cp.used.cores)} of ${fmt.plural(num(cp.cores), 'core', 'cores')}${people(cp.guests)}` : '',
    });

    // GPU
    const g = p.gpu;
    const supported = m.gpuSupported !== false;
    t.gpuName.set(m);
    show(t.gpuUnsupported, !supported);
    t.gpu.toggle.set(!!g.enabled && supported, { disabled: !supported && !g.enabled });
    t.gpu.status.set(g.status);
    t.gpu.notice.set(g.enabled ? g.stoppingAt : null);
    t.gpu.price.set(num(g.prices.gpuMinute), { disabled: !supported });
    show(t.gpu.price.el.parentElement, supported);
    t.gpu.hours.set(g.acceptCashHours);
    show(t.gpu.hours.el, supported);
    show(t.gpuBoth, supported && !!g.enabled && !!sh.gpu.enabled);
    const gpuInUse = g.busy ? 'Running a job right now.' : num(g.guests) > 0 ? `In use: ${fmt.plural(num(g.guests), 'person', 'people')}` : '';
    paintUse(t.gpu, g, gpuInUse, 'Ready. Waiting for work.', supported);
    t.gpu.card.el.classList.toggle('is-on', !!g.enabled && supported);

    // Storage (same folder as Share your PC)
    const sp = p.storage;
    t.folder.set(sh.storage.folder);
    paintAmountCard(t.storage, sp, {
      max: limit(mx.storage.gb, pcDisk),
      steps: GB_STEPS,
      now: Math.max(1, Math.round(num(sp.gb, 10))),
      label: (v) => `${v} GB`,
      shared: S.alreadyGb(pc.diskGb, 'Share your PC'),
      tooSmall: S.has(m.diskFreeGb) && pcDisk < 1 ? 'This PC needs more free disk space to share.' : '',
      full: 'All your spare disk space is shared already. Share less somewhere else first.',
      inUse: num(sp.usedGb) > 0 || num(sp.guests) > 0 ? `Used: ${fmt.gb(sp.usedGb)} of ${fmt.gb(sp.gb)}${people(sp.guests)}` : '',
    });
  }

  FC.views.sharePart = { mount, update };
})();
