'use strict';
// My cart: the parts of a new computer (one PC = the brain, graphics cards, storage), their prices and Assemble.
// Assemble: no PC -> "Add a PC first"; warnings -> "Your computer is a bit small"; then "Pick a system"
// (Terminal / Alpine Linux / Ubuntu 24.04, 26.04 or 26.10 + Keep my files); for an Ubuntu "Desktop or Server?" (V0.0.2.1,
// on PCs that can make Ubuntu Server); then "Why are you renting this?" (V0.0.2.1, Skip is fine); then the FastCompute
// rules; then cart.assemble.
(function () {
  const { h, setText, show, num, fmt, ui } = FC;
  FC.tabs = FC.tabs || {};
  const t = {};

  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const arr = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
  const RENT_OFF = 'Update FastCompute to rent again.';

  // state.cart, safe to read (older engines send none).
  FC.cartOf = function (s) {
    const c = obj(s && s.cart);
    return {
      items: arr(c.items).filter((it) => ['pc', 'gpu', 'storage'].includes(it.kind)),
      revision: c.revision,
      perHour: num(c.perHour),
      withBackupPerHour: c.withBackupPerHour,
      oneTime: num(c.oneTime),
      warnings: arr(c.warnings).filter((w) => w.text),
    };
  };

  // The offer an item came from (the Rent page keeps the last list), for names and the most you can pick.
  const offerOf = (it) => (FC.offerById ? FC.offerById(it.offerId) : null);
  const hostText = (it) => {
    const o = offerOf(it);
    return (o && o.hostName) || it.hostName || it.host || '';
  };

  // "Brain and memory" / "4 cores, 8 GB memory, 40 GB disk - from Host #30BB"
  FC.cartItemText = function (it) {
    const from = hostText(it) ? ` - from ${hostText(it)}` : '';
    if (it.kind === 'pc') {
      return { title: 'Brain and memory', icon: 'cpu', spec: `${fmt.plural(num(it.cores), 'core', 'cores')}, ${num(it.ramGb)} GB memory, ${num(it.diskGb)} GB disk${from}` };
    }
    if (it.kind === 'gpu') {
      const o = offerOf(it);
      return { title: 'Graphics card', icon: 'gpu', spec: `${(o && o.gpuName) || 'A graphics card'}${from}` };
    }
    const copies = arr(it.copies);
    const detail = copies.length ? `${fmt.plural(copies.length, 'copy', 'copies')} · ${fmt.copies(copies)}` : 'Refresh price to see hosts and copies';
    return { title: 'Storage', icon: 'storage', spec: `${num(it.gb)} GB · ${detail}` };
  };

  const priceText = (it) => it.kind === 'storage'
    ? (it.copies?.length ? fmt.storagePrice(it.oneTime) : 'Refresh price')
    : `${fmt.price(it.perHour)} credits per hour`;

  // ---------------------------------------------------------------- amounts
  const RAM_STEPS = [1, 2, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 256];
  const DISK_STEPS = [5, 10, 20, 40, 60, 80, 120, 160, 200, 300, 500, 1000, 2000];
  const GB_STEPS = [5, 10, 20, 50, 100, 200, 500, 1000];
  // The choices up to what the host has free (and always the amount picked now).
  function choices(steps, most, now) {
    const list = steps.filter((v) => !most || v <= most);
    if (most && !list.includes(most)) list.push(most);
    if (now && !list.includes(now)) list.push(now);
    return list.sort((a, b) => a - b);
  }
  FC.cartChoices = choices;
  FC.cartSteps = { RAM_STEPS, DISK_STEPS, GB_STEPS };
  function coreChoices(most, now) {
    const out = [];
    for (let i = 1; i <= Math.max(1, most || 16, now || 1); i++) out.push(i);
    return out;
  }

  function amountField(id, label) {
    const sel = h('select', { class: 'select', id });
    const el = h('label', { class: 'cart-amount', htmlFor: id }, h('span', { class: 'cart-amount-label', text: label }), h('span', { class: 'select-wrap' }, sel));
    return { sel, el };
  }
  function fill(sel, list, unit, value) {
    const key = `${list.join(',')}|${unit}`;
    if (sel.dataset.key !== key) {
      sel.dataset.key = key;
      sel.replaceChildren(...list.map((v) => h('option', { value: String(v), text: unit ? `${v} ${unit}` : fmt.plural(v, 'core', 'cores') })));
    }
    if (document.activeElement !== sel && sel.value !== String(value)) sel.value = String(value);
  }

  // ---------------------------------------------------------------- page
  function mount(panel) {
    // The number on the "My cart" item in the sidebar.
    t.badge = h('span', { class: 'nav-badge', id: 'cart-count', hidden: true });
    const navBtn = document.getElementById('tab-cart');
    if (navBtn) navBtn.appendChild(t.badge);

    t.list = h('div', { class: 'cart-list', id: 'cart-items' });
    t.notes = h('div', { class: 'cart-notes', id: 'cart-notes' });
    t.perHour = h('div', { class: 'cart-total-num num', id: 'cart-per-hour' });
    t.oneTime = h('div', { class: 'cart-total-num num', id: 'cart-one-time' });
    t.backup = h('div', { class: 'cart-total-label', id: 'cart-with-backup' });
    t.oneTimeRow = h('div', { class: 'cart-total' }, h('span', { class: 'cart-total-label', text: 'Storage' }), t.oneTime);
    // What each part costs, under Details (the totals above stay).
    t.costList = h('div', { class: 'cart-costs', id: 'cart-costs' });
    const costs = ui.details({ id: 'cart-costs-details' });
    costs.body.append(t.costList);
    t.balance = h('p', { class: 'cart-balance', id: 'cart-balance' });
    t.assemble = ui.button('Assemble', { kind: 'primary', id: 'cart-assemble', icon: 'box', onClick: () => assemble(t.assemble) });
    t.assemble.classList.add('cart-assemble-btn');
    t.more = ui.button('Add more parts', { kind: 'soft', id: 'cart-more', icon: 'plus', onClick: () => FC.goRent('all') });
    t.summary = h('section', { class: 'card cart-summary', id: 'cart-summary', aria: { label: 'Total' } },
      h('div', { class: 'cart-summary-head' },
        h('span', { class: 'cart-summary-icon', aria: { hidden: 'true' } }, FC.icon('desktop')),
        h('h2', { class: 'cart-summary-title', text: 'Your new computer' })),
      h('div', { class: 'cart-total' }, h('span', { class: 'cart-total-label', text: 'At full use' }), t.perHour, t.backup),
      t.oneTimeRow,
      costs.el,
      h('div', { class: 'cart-balance-row' }, h('span', { class: 'cart-balance-icon', aria: { hidden: 'true' } }, FC.icon('coin')), t.balance),
      t.assemble,
      t.more);
    t.body = h('div', { class: 'cart-layout' }, h('div', { class: 'cart-main' }, t.list, t.notes), t.summary);
    t.empty = ui.empty({
      icon: 'cart',
      title: 'Your cart is empty',
      text: 'Add a PC, a graphics card or storage on the Rent page. Then press Assemble to build your computer.',
      actions: [ui.button('Go to Rent', { kind: 'primary', id: 'cart-go-rent', icon: 'search', onClick: () => FC.goRent('all') })],
    });
    t.signedOut = ui.empty({
      icon: 'user',
      title: 'Sign in to start',
      text: 'Sign in to fill your cart and build a computer. New accounts get 200 free credits.',
      actions: [ui.button('Sign in', { kind: 'primary', onClick: () => FC.showRegisterPrompt() })],
    });
    panel.append(t.body, t.empty, t.signedOut);
  }

  function createItem(it) {
    const icon = h('div', { class: 'cart-item-icon', aria: { hidden: 'true' } });
    const title = h('h3', { class: 'cart-item-title' });
    const spec = h('p', { class: 'cart-item-spec' });
    const amounts = h('div', { class: 'cart-amounts' });
    const fields = {};
    if (it.kind === 'pc') {
      fields.cores = amountField(`cart-${it.id}-cores`, 'Cores (the brain)');
      fields.ramGb = amountField(`cart-${it.id}-ram`, 'Memory');
      fields.diskGb = amountField(`cart-${it.id}-disk`, 'Disk');
    } else if (it.kind === 'storage') fields.gb = amountField(`cart-${it.id}-gb`, 'How much');
    for (const [key, f] of Object.entries(fields)) {
      amounts.appendChild(f.el);
      f.sel.addEventListener('change', () => change(el.fcItem, key, num(f.sel.value)));
    }
    if (!amounts.children.length) amounts.hidden = true;
    const remove = ui.button('Remove', { kind: 'soft', size: 'sm', icon: 'trash', data: { act: 'remove' } });
    remove.addEventListener('click', () => removeItem(el.fcItem, remove));
    const refresh = ui.button('Refresh price', { kind: 'soft', size: 'sm', data: { act: 'refresh' },
      onClick: () => ui.busy(refresh, () => change(el.fcItem), 'Checking…') });
    const el = h('article', { class: 'card cart-item', data: { kind: it.kind } },
      icon,
      h('div', { class: 'cart-item-main' }, title, spec, amounts),
      h('div', { class: 'cart-item-side' }, refresh, remove));
    el.fcRefs = { icon, title, spec, fields, remove };
    return el;
  }

  function updateItem(el, it) {
    el.fcItem = it;
    const x = el.fcRefs;
    const words = FC.cartItemText(it);
    if (x.icon.dataset.icon !== words.icon) {
      x.icon.dataset.icon = words.icon;
      x.icon.replaceChildren(FC.icon(words.icon));
    }
    setText(x.title, words.title);
    setText(x.spec, words.spec);
    x.remove.title = `Remove ${words.title.toLowerCase()} from your cart`;
    const o = offerOf(it);
    const cap = obj(o && o.cap);
    const f = x.fields;
    if (f.cores) fill(f.cores.sel, coreChoices(num(cap.cores), num(it.cores)), '', num(it.cores));
    if (f.ramGb) fill(f.ramGb.sel, choices(RAM_STEPS, num(cap.ramGb), num(it.ramGb)), 'GB', num(it.ramGb));
    if (f.diskGb) fill(f.diskGb.sel, choices(DISK_STEPS, num(cap.diskGb), num(it.diskGb)), 'GB', num(it.diskGb));
    if (f.gb) fill(f.gb.sel, choices(GB_STEPS, num(cap.gb), num(it.gb)), 'GB', num(it.gb));
  }

  async function change(it, key, value) {
    if (!it || (key && num(it[key]) === value)) return;
    try {
      await FC.call('cart.update', key ? { id: it.id, [key]: value } : { id: it.id });
    } catch (_) {
      // the toast says why; the next state push puts the old amount back
      if (FC.state) FC.tabs.cart.update(FC.state);
    }
  }

  async function removeItem(it, btn) {
    if (!it) return;
    try {
      await ui.busy(btn, () => FC.call('cart.remove', { id: it.id }), 'Removing…');
    } catch (_) {
      // toast already shown
    }
  }

  function noteRow(w) {
    const warn = w.level === 'warn' || w.level === 'block';
    return h('div', { class: `cart-note ${warn ? 'cart-note-warn' : 'cart-note-info'}`, data: { part: w.part || '' } },
      h('span', { class: 'cart-note-icon', aria: { hidden: 'true' } }, FC.icon(warn ? 'alert' : 'info')),
      h('span', { class: 'cart-note-text', text: w.text }));
  }

  function update(s) {
    const cart = FC.cartOf(s);
    const signedIn = !!s.user;
    const count = signedIn ? cart.items.length : 0;
    setText(t.badge, String(count));
    show(t.badge, count > 0);
    const nav = document.getElementById('tab-cart');
    if (nav) nav.setAttribute('aria-label', count ? `My cart, ${fmt.plural(count, 'part', 'parts')}` : 'My cart');

    show(t.signedOut, !signedIn);
    show(t.empty, signedIn && !count);
    show(t.body, signedIn && count > 0);
    // View only (hub v15): this version can't rent any more, so Assemble is off (the cart itself still works).
    const locked = !!s.rentShareBlocked;
    if (locked || t.assemble.dataset.locked === 'true') {
      t.assemble.dataset.locked = String(locked);
      t.assemble.disabled = locked;
      t.assemble.title = locked ? RENT_OFF : '';
    }
    if (!signedIn || !count) return;
    FC.syncList(t.list, cart.items, (it) => it.id, createItem, updateItem);
    const notes = cart.warnings.filter((w) => w.part !== 'pc' || !cart.items.some((it) => it.kind === 'pc'));
    const key = JSON.stringify(notes.map((w) => [w.level, w.text]));
    if (t.notes.dataset.key !== key) {
      t.notes.dataset.key = key;
      t.notes.replaceChildren(...notes.map(noteRow));
    }
    show(t.notes, notes.length > 0);
    const storage = cart.items.filter((it) => it.kind === 'storage');
    setText(t.perHour, `${fmt.price(cart.perHour)} credits per hour`);
    setText(t.backup, cart.withBackupPerHour > cart.perHour
      ? `${fmt.price(cart.withBackupPerHour)} per hour with a confirmed backup (+25% on the PC)` : '');
    setText(t.oneTime, storage.some((it) => !it.copies?.length) ? 'Refresh storage prices' : fmt.storagePrice(cart.oneTime));
    show(t.oneTimeRow, storage.length > 0);
    const costs = cart.items.map((it) => [FC.cartItemText(it).title, priceText(it)]);
    const costKey = JSON.stringify(costs);
    if (t.costList.dataset.key !== costKey) {
      t.costList.dataset.key = costKey;
      t.costList.replaceChildren(...costs.map(([name, price]) => h('div', { class: 'cart-cost' },
        h('span', { class: 'cart-cost-name', text: name }), h('span', { class: 'cart-cost-num num', text: price }))));
    }
    setText(t.balance, `You have ${fmt.credits(s.user.credits)} credits.`);
  }

  // ---------------------------------------------------------------- Assemble
  // The small ones first (row 1), then the Ubuntu desktops (row 2). Every Ubuntu needs 2 GB of memory.
  const SYSTEMS = [
    {
      os: 'terminal', name: 'Terminal', icon: 'terminal', short: 'The fastest. Text only.',
      what: 'Fastest to start. Just a text window where you type commands.',
      good: 'Good for quick jobs, scripts and learning commands.',
    },
    {
      os: 'alpine', name: 'Alpine Linux', icon: 'code', short: 'Light, with tools ready.',
      what: 'A small, light Linux with tools ready: Python, Git, nano, htop, ffmpeg and zip. Opens in a text window.',
      good: 'Good for coding and small programs.',
    },
    {
      os: 'ubuntu', name: 'Ubuntu 24.04', icon: 'desktop', short: 'A desktop. Starts the fastest.',
      what: 'A full desktop with windows and Firefox. Needs at least 2 GB of memory.',
      start: 'It starts in about a minute.',
      good: 'Good for browsing the web and apps with windows.',
    },
    {
      os: 'ubuntu2604', name: 'Ubuntu 26.04', icon: 'desktop', short: 'The newest, with long support.',
      what: 'A newer desktop with windows and Firefox. It gets updates until 2031. Needs at least 2 GB of memory.',
      good: 'Good for a desktop that stays up to date for a long time.',
    },
    {
      os: 'ubuntu2610', name: 'Ubuntu 26.10', icon: 'desktop', short: 'The very newest.',
      what: 'The very newest desktop with windows. It gets updates until about mid-2027. Needs at least 2 GB of memory.',
      good: 'Good for trying the newest things.',
    },
  ];

  function goRentPcs() {
    setTimeout(() => FC.goRent('cpu'), 0);
  }

  async function noPc() {
    const d = FC.dialog({
      title: 'Add a PC first',
      className: 'dialog-small dialog-cart-nopc',
      body: h('p', { class: 'dialog-text', text: 'Add a PC first. It is the brain of your computer.' }),
      actions: [
        { label: 'Close', kind: 'soft', value: false, id: 'assemble-nopc-close' },
        { label: 'Go to Rent', kind: 'primary', value: true, id: 'assemble-go-rent' },
      ],
    });
    if ((await d.closed) === true) goRentPcs();
  }

  // "Your computer is a bit small": 'build' | 'more' | undefined (closed).
  async function tooSmall(warns, infos) {
    const body = h('div', { class: 'cart-small' },
      h('p', { class: 'dialog-text', text: 'It will work, but:' }),
      h('ul', { class: 'cart-small-list', id: 'assemble-warnings' }, ...warns.map((w) => h('li', { text: w.text }))),
      ...(infos.length ? [h('p', { class: 'dialog-note cart-small-info', text: `Good to know: ${infos.map((w) => w.text).join(' ')}` })] : []));
    const d = FC.dialog({
      title: 'Your computer is a bit small',
      className: 'dialog-small dialog-cart-small',
      body,
      actions: [
        { label: 'Add more', kind: 'soft', value: 'more', id: 'assemble-add-more' },
        { label: 'Build it anyway', kind: 'primary', value: 'build', id: 'assemble-anyway' },
      ],
    });
    return d.closed;
  }

  // "Pick a system": 5 big cards (a radio group: arrows move, click or Enter/Space picks). The box under them
  // tells about the card under the mouse or with the keyboard focus (else the picked one).
  // Each Ubuntu needs a PC that has that Ubuntu ready or is getting it ready right now (desks from systemsOf:
  // { ubuntu: { ready, soon, pct, state }, ubuntu2604: ..., ubuntu2610: ... }; soon = the renter watches it get ready,
  // free until it starts). The desktop needs 2 GB of memory; V0.0.2.1: a Server (servers, same shape plus offered) needs
  // no desktop, so 1 GB is enough. Resolves { os, keepFiles } or null. prev: the last pick (after Back).
  function pickSystem(pc, desks, servers, prev, cart) {
    const bigEnough = num(pc.ramGb) >= 2;
    let picked = 'terminal';
    let showing = null;
    const cards = [];
    const infoName = h('div', { class: 'sys-info-name' });
    const infoWhat = h('p', { class: 'sys-info-line' });
    const infoStart = h('p', { class: 'sys-info-line' });
    const infoGood = h('p', { class: 'sys-info-line' });
    const infoNo = h('p', { class: 'sys-info-line sys-info-no', hidden: true });
    const info = h('div', { class: 'sys-info', id: 'sys-info', role: 'status', aria: { live: 'polite' } }, infoName, infoWhat, infoStart, infoGood, infoNo);
    const sysOf = (os) => SYSTEMS.find((x) => x.os === os);
    const deskFor = (os) => (desks && desks[os]) || { ready: false, soon: false, pct: null, state: '' };
    const serverFor = (os) => (servers && servers[os]) || { ready: false, soon: false, pct: null, state: '', offered: false };
    const deskOk = (os) => bigEnough && (deskFor(os).ready || deskFor(os).soon);
    const serverOk = (os) => serverFor(os).ready || serverFor(os).soon;
    const blocked = (os) => FC.isDesktopOs(os) && !deskOk(os) && !serverOk(os);
    const startText = (sys) => {
      const d = deskFor(sys.os);
      if (!FC.isDesktopOs(sys.os) || d.ready || !d.soon) return sys.start || '';
      const pct = d.pct === null || d.pct === undefined ? '' : ` (${Math.floor(num(d.pct))}%)`;
      return `This PC is getting ${sys.name} ready${pct}. You can watch it start.`;
    };
    const notReady = (sys) => (deskFor(sys.os).state === 'idle'
      ? `This PC gets ${sys.name} ready later. Pick another one for now.`
      : `This PC can't run ${sys.name} right now. Pick Alpine, or another PC.`);
    // Only the Server fits (1 GB of memory, or the desktop is not ready on this PC).
    const serverOnly = (sys) => (bigEnough ? `This PC can run ${sys.name} Server now, but not the desktop.`
      : `Your PC has ${num(pc.ramGb)} GB of memory, so only ${sys.name} Server fits. The desktop needs 2 GB.`);
    function paintInfo() {
      const sys = sysOf(showing || picked);
      setText(infoName, sys.name);
      setText(infoWhat, sys.what);
      const start = startText(sys);
      setText(infoStart, start);
      show(infoStart, !!start);
      setText(infoGood, sys.good);
      let no = '';
      if (blocked(sys.os)) no = bigEnough ? notReady(sys) : `Your PC has ${num(pc.ramGb)} GB of memory. Change it to 2 GB or more in My cart to pick Ubuntu.`;
      else if (FC.isDesktopOs(sys.os) && !deskOk(sys.os)) no = serverOnly(sys);
      setText(infoNo, no);
      show(infoNo, !!no);
      info.dataset.os = sys.os;
    }
    function pick(os) {
      if (blocked(os)) return;
      picked = os;
      for (const c of cards) {
        const on = c.dataset.os === os;
        c.setAttribute('aria-checked', on ? 'true' : 'false');
        c.tabIndex = on ? 0 : -1;
      }
      paintInfo();
    }
    for (const sys of SYSTEMS) {
      const off = blocked(sys.os);
      const card = h('button', {
        class: 'sys-card', type: 'button', id: `sys-${sys.os}`, role: 'radio',
        data: { os: sys.os }, aria: { checked: 'false', describedby: 'sys-info', disabled: off ? 'true' : 'false' },
      },
      h('span', { class: 'sys-icon', aria: { hidden: 'true' } }, FC.icon(sys.icon)),
      h('span', { class: 'sys-name', text: sys.name }),
      h('span', { class: 'sys-short', text: off ? (bigEnough ? "Can't run on this PC now" : 'Needs 2 GB of memory') : sys.short }));
      if (off) card.classList.add('is-off');
      card.classList.add(FC.isDesktopOs(sys.os) ? 'sys-card-desk' : 'sys-card-small');
      card.addEventListener('click', () => pick(sys.os));
      card.addEventListener('mouseenter', () => { showing = sys.os; paintInfo(); });
      card.addEventListener('mouseleave', () => { showing = cards.includes(document.activeElement) ? document.activeElement.dataset.os : null; paintInfo(); });
      card.addEventListener('focus', () => { showing = sys.os; paintInfo(); });
      card.addEventListener('blur', () => { showing = null; paintInfo(); });
      cards.push(card);
    }
    const group = h('div', { class: 'sys-cards', role: 'radiogroup', aria: { label: 'Pick a system' } }, ...cards);
    group.addEventListener('keydown', (e) => {
      const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
      if (!keys[e.key]) return;
      e.preventDefault();
      const i = cards.indexOf(document.activeElement);
      const next = cards[(Math.max(0, i) + keys[e.key] + cards.length) % cards.length];
      next.focus();
      pick(next.dataset.os);
    });
    const hasStorage = cart.items.some((it) => it.kind === 'storage');
    const keep = ui.checkbox({
      label: hasStorage ? 'Keep my files' : 'Keep a backup host',
      sub: 'A confirmed backup costs 25% extra on the PC.' + (hasStorage
        ? ' When you stop the PC, rented storage keeps renewing. Turn this off to stop it with the PC.' : ' It does not save your disk after you stop the PC.'),
      id: 'assemble-keep-files',
      checked: prev ? !!prev.keepFiles : true,
    });
    pick(prev && !blocked(prev.os) ? prev.os : 'terminal');
    const body = h('div', { class: 'sys-pick' },
      h('p', { class: 'dialog-text', text: 'What should your computer run? You can see more about each one here.' }),
      group, info, keep.el);
    const d = FC.dialog({
      title: 'Pick a system',
      className: 'dialog-cart-system',
      body,
      initialFocus: cards.find((c) => c.dataset.os === picked) || cards[0],
      actions: [
        { label: 'Back', kind: 'soft', value: false, id: 'assemble-back' },
        { label: 'Build my computer', kind: 'primary', value: true, id: 'assemble-build' },
      ],
    });
    return d.closed.then((v) => (v === true ? { os: picked, keepFiles: keep.get() } : null));
  }

  // ---------------------------------------------------------------- V0.0.2.1: Desktop or Server?
  // Asked after an Ubuntu is picked, on PCs that can make Ubuntu Server (FC.serverOf offered). Two big choices: click
  // one and it is picked. One that can't be used now is grey and says why. desk / server: FC.deskOf / FC.serverOf of
  // that PC. Resolves 'desktop' | 'server', or null (Back or closed).
  function askEdition({ os, ramGb, desk, server, real }) {
    const name = FC.osName(os);
    // The real Ubuntu Desktop (26.04, 26.10) when that PC has it ready and there is memory for it; else the light one.
    const hasReal = FC.REAL_DESKTOP_OSES.includes(os);
    const full = hasReal && !!real && num(ramGb) >= 4;
    const offText = (x) => (x.state === 'idle' ? 'Not ready on this PC yet' : "Can't run on this PC now");
    const soonText = (x, what) => {
      const pct = x.pct === null || x.pct === undefined ? '' : ` (${Math.floor(num(x.pct))}%)`;
      return `This PC is getting ${what} ready${pct}. You can watch it start.`;
    };
    const choices = [
      {
        value: 'desktop', icon: 'desktop', title: 'Desktop',
        text: full ? 'The full Ubuntu Desktop: windows, mouse and apps.' : hasReal ? 'Light desktop for now: windows, mouse and apps.'
          : 'Windows, mouse and apps, like a normal computer. Needs more memory.',
        off: num(ramGb) < 2 ? 'Needs 2 GB of memory' : !desk.ready && !desk.soon ? offText(desk) : '',
        soon: !desk.ready && desk.soon ? soonText(desk, `the ${name} desktop`) : '',
      },
      {
        value: 'server', icon: 'server', title: 'Server',
        text: 'No desktop, just the terminal. Light and fast.',
        off: !server.ready && !server.soon ? offText(server) : '',
        soon: !server.ready && server.soon ? soonText(server, `${name} Server`) : '',
      },
    ];
    let d = null;
    const notes = [];
    const cards = choices.map((c) => {
      const card = h('button', {
        class: 'sys-card sys-card-small', type: 'button', id: `edition-${c.value}`,
        data: { edition: c.value }, aria: { disabled: c.off ? 'true' : 'false' },
      },
      h('span', { class: 'sys-icon', aria: { hidden: 'true' } }, FC.icon(c.icon)),
      h('span', { class: 'sys-name', text: c.title }),
      h('span', { class: 'sys-short', text: c.off || c.text }));
      if (c.off) card.classList.add('is-off');
      card.addEventListener('click', () => {
        if (!c.off && d) d.close(c.value);
      });
      if (c.soon) notes.push(c.soon);
      return card;
    });
    if (num(ramGb) < 2) notes.push(`Your PC has ${num(ramGb)} GB of memory. The desktop needs 2 GB or more.`);
    else if (hasReal && !full) {
      notes.push(real ? 'The full Ubuntu Desktop needs 4 GB of memory, so you get the light desktop.'
        : 'This PC is still getting the full Ubuntu Desktop ready, so you get the light desktop for now.');
    }
    const body = h('div', { class: 'sys-pick', id: 'edition-pick' },
      h('p', { class: 'dialog-text', text: `How do you want ${name}?` }),
      h('div', { class: 'sys-cards', role: 'group', aria: { label: 'Desktop or Server' } }, ...cards),
      ...notes.map((n) => h('p', { class: 'dialog-note', text: n })));
    d = FC.dialog({
      title: 'Desktop or Server?',
      className: 'dialog-cart-system dialog-cart-edition',
      body,
      initialFocus: cards.find((c) => c.getAttribute('aria-disabled') !== 'true'),
      actions: [{ label: 'Back', kind: 'soft', value: null, id: 'edition-back' }],
    });
    return d.closed.then((v) => (v === 'desktop' || v === 'server' ? v : null));
  }

  // ---------------------------------------------------------------- V0.0.2.1: Why are you renting this?
  // One simple question before the rules: 4 big buttons and Skip. Never required: closing it is Skip too. A short,
  // honest tip comes after some answers. Resolves 'ai' | 'gaming' | 'render' | 'general', or null (Skip).
  const REASONS = [
    { value: 'ai', icon: 'sparkle', title: 'AI training / AI use', text: 'Train or run AI models.',
      tip: "Tip: PyTorch and CUDA can't use a rented graphics card yet. Your own GPU programs can." },
    { value: 'gaming', icon: 'mouse', title: 'Gaming', text: 'Play games.',
      tip: "Games can't use a rented graphics card yet." },
    { value: 'render', icon: 'play', title: 'Video / 3D render', text: 'Make videos or 3D pictures.',
      tip: "Tip: video and 3D apps can't use a rented graphics card yet. More cores make them faster." },
    { value: 'general', icon: 'box', title: 'General', text: 'Coding, the web, anything else.', tip: '' },
  ];
  function askUseReason() {
    let d = null;
    const cards = REASONS.map((r) => {
      const card = h('button', { class: 'sys-card sys-card-small', type: 'button', id: `reason-${r.value}`, data: { reason: r.value } },
        h('span', { class: 'sys-icon', aria: { hidden: 'true' } }, FC.icon(r.icon)),
        h('span', { class: 'sys-name', text: r.title }),
        h('span', { class: 'sys-short', text: r.text }));
      card.addEventListener('click', () => {
        if (d) d.close(r.value);
      });
      return card;
    });
    const body = h('div', { class: 'sys-pick', id: 'reason-pick' },
      h('p', { class: 'dialog-text', text: 'Pick one. It helps us make FastCompute better. The host never sees it.' }),
      h('div', { class: 'sys-cards', role: 'group', aria: { label: 'Why are you renting this?' } }, ...cards));
    d = FC.dialog({
      title: 'Why are you renting this?',
      className: 'dialog-cart-system dialog-cart-reason',
      body,
      initialFocus: cards[0],
      actions: [{ label: 'Skip', kind: 'soft', value: null, id: 'reason-skip' }],
    });
    return d.closed.then((v) => {
      const r = REASONS.find((x) => x.value === v);
      if (!r) return null;
      if (r.tip) FC.toast('info', r.tip);
      return r.value;
    });
  }
  FC.askEdition = askEdition;
  FC.askUseReason = askUseReason;

  let assembling = false;
  // Can the cart's PC start each Ubuntu? A fresh look at the market (the Rent page's list if that fails):
  // desks { ubuntu: { ready, soon, pct, state }, ubuntu2604: ..., ubuntu2610: ... } (FC.deskOf; soon: that PC is getting
  // it ready right now) and servers, the same for each Ubuntu Server (FC.serverOf, V0.0.2.1). Older hosts only say
  // whether 24.04 is ready, nothing about the newer ones, and nothing about Servers.
  async function systemsOf(pc) {
    let o = null;
    try {
      const list = await FC.call('market.list', { kind: 'minipc', limit: 50 }, { quiet: true });
      o = Array.isArray(list) ? list.find((x) => x && x.offerId === pc.offerId) || null : null;
    } catch (_) {
      o = FC.offerById ? FC.offerById(pc.offerId) : null;
    }
    const desks = {};
    const servers = {};
    const real = {};
    for (const u of FC.UBUNTUS) {
      desks[u.os] = FC.deskOf(o, u.os);
      servers[u.os] = FC.serverOf(o, u.os);
      real[u.os] = FC.realDeskReady(o, u.os);
    }
    return { desks, servers, real };
  }
  async function assemble(btn) {
    if (assembling) return;
    if (!FC.requireAccount('Sign in to build a computer.')) return;
    if (FC.state && FC.state.rentShareBlocked) {
      FC.toast('info', RENT_OFF);
      return;
    }
    assembling = true;
    try {
      const cart = FC.cartOf(FC.state);
      const userId = FC.state.user.id;
      const pc = cart.items.find((it) => it.kind === 'pc');
      if (!pc) {
        await noPc();
        return;
      }
      const storage = cart.items.filter((it) => it.kind === 'storage');
      if (storage.some((it) => !it.copies?.length)) {
        FC.toast('warn', 'Press Refresh price on storage to review the hosts and prices first.');
        return;
      }
      // Something the engine says must change first (not about the PC).
      const block = cart.warnings.find((w) => w.level === 'block' && w.part !== 'pc');
      if (block) {
        await FC.dialog({ title: 'Not yet', className: 'dialog-small', body: h('p', { class: 'dialog-text', text: block.text }),
          actions: [{ label: 'OK', kind: 'primary', value: true, id: 'assemble-block-ok' }] }).closed;
        return;
      }
      const warns = cart.warnings.filter((w) => w.level === 'warn');
      if (warns.length) {
        const answer = await tooSmall(warns, cart.warnings.filter((w) => w.level === 'info'));
        if (answer === 'more') goRentPcs();
        if (answer !== 'build') return;
      }
      const systems = await systemsOf(pc);
      let choice = null;
      let edition = null;
      for (;;) {
        choice = await pickSystem(pc, systems.desks, systems.servers, choice, cart);
        if (!choice) return;
        edition = null;
        if (!FC.isDesktopOs(choice.os)) break;
        const server = systems.servers[choice.os];
        // A PC with an older FastCompute can't make Ubuntu Server: its Ubuntu is the desktop, without asking.
        edition = server && server.offered
          ? await askEdition({ os: choice.os, ramGb: pc.ramGb, desk: systems.desks[choice.os], server, real: systems.real[choice.os] })
          : 'desktop';
        if (edition) break;
      }
      const useReason = await askUseReason();
      // The FastCompute rules, every time before a computer starts.
      const charges = [fmt.computePrice(cart.perHour, choice.keepFiles ? cart.withBackupPerHour : null), FC.pcBilling];
      if (choice.keepFiles) charges.push(FC.backupBilling);
      if (storage.length) {
        for (const it of storage) charges.push(FC.cartItemText(it).spec);
        charges.push(`Storage: ${fmt.storagePrice(cart.oneTime)}.`, FC.storageStopText(choice.keepFiles ? 'keep' : 'end'));
        if (choice.keepFiles) charges.push('If no host is online, only the computer starts. Review storage later to pay.');
      }
      const rules = await FC.askRules(charges);
      if (!rules) return;
      if (FC.state.user?.id !== userId || FC.cartOf(FC.state).revision !== cart.revision) {
        FC.toast('warn', 'Your cart changed. Review the prices and try again.');
        return;
      }
      try {
        await ui.busy(btn, () => FC.call('cart.assemble', {
          ...choice, edition, useReason, revision: cart.revision, agreeRules: rules,
        }), 'Building…');
      } catch (_) {
        return;
      }
      setTimeout(() => FC.goTab('mystuff'), 0);
    } finally {
      assembling = false;
    }
  }
  FC.assembleCart = () => assemble(t.assemble);

  FC.tabs.cart = {
    mount,
    update,
    onShow() {
      if (FC.loadOffers) FC.loadOffers();
    },
  };
})();
