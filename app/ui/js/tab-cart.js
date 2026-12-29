'use strict';
// My cart: the parts of a new computer (one PC = the brain, graphics cards, storage), their prices and Assemble.
// Assemble: no PC -> "Add a PC first"; GPUs -> explicit remote jobs choice; warnings -> "Your computer is a bit small"; then "Pick a system"
// (Terminal / Alpine Linux / Ubuntu 26.04 or 26.10 + Keep my files); for an Ubuntu "Desktop or Server?" (V0.0.2.1,
// on PCs that can make Ubuntu Server); then "Why are you renting this?" (V0.0.2.1, Skip is fine); then the FastCompute
// rules; then cart.assemble.
(function () {
  const { h, setText, show, num, fmt, ui } = FC;
  FC.tabs = FC.tabs || {};
  const t = {};

  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const arr = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
  const RENT_OFF = 'Update FastCompute to rent again.';
  FC.gpuJobNote = 'These GPUs run short remote jobs only. They don’t give games or Linux apps a graphics card.';
  FC.gpuBillingNote = `${FC.gpuJobNote} Each paid GPU is billed separately per minute of use.`;
  const BACKUP_MOVES = `If the host leaves, the backup PC takes over and its own price counts. If it costs over ${FC.BACKUP.maxExtra}% more, we ask you first.`;
  FC.gpuReplacement = (id) => ui.checkbox({
    id, checked: true, label: 'Find a similar GPU if the host leaves',
    sub: 'Closest match from the same brand first. Another brand only if no eligible match is available. The rate won’t go above the one you picked. '
      + 'We keep looking for a closer match between jobs. Interrupted jobs won’t restart.',
  });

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

  // Check both prospective additions and saved carts. One host can offer several distinct cards.
  FC.gpuCartReason = function (s, offer) {
    const cards = FC.cartOf(s).items.filter((it) => it.kind === 'gpu');
    if (offer) {
      if (!offer.offerId) return 'Refresh the list to check this GPU.';
      if (cards.some((it) => it.offerId === offer.offerId)) return 'Already in My cart. Remove it there to switch.';
      cards.push(offer);
    }
    if (cards.length < 2) return '';
    if (new Set(cards.map((it) => it.offerId)).size !== cards.length) return 'Remove the duplicate GPU from My cart.';
    if (s.multiGpu === true) return '';
    return offer ? 'One GPU per PC. Remove the other GPU in My cart first.' : 'One GPU per PC. Remove extra GPUs to assemble.';
  };
  const APPROVAL_BLOCK = 'This PC now needs host approval. Use Ask host on the Rent page to request it without a cart.';
  function assembleBlock(s) {
    if (s?.rentShareBlocked) return RENT_OFF;
    const pc = FC.cartOf(s).items.find((it) => it.kind === 'pc');
    return pc && offerOf(pc)?.requireApproval ? APPROVAL_BLOCK : FC.gpuCartReason(s);
  }

  // The offer an item came from (the Rent page keeps the last list), for names and the most you can pick.
  const offerOf = (it) => (FC.offerById ? FC.offerById(it.offerId) : null);
  const hostText = (it) => {
    const o = offerOf(it);
    return (o && o.hostName) || it.hostName || it.host || '';
  };

  // "PC" / "4 cores, 8 GB RAM, 40 GB disk - from Host #30BB"
  FC.cartItemText = function (it) {
    const from = hostText(it) ? ` - from ${hostText(it)}` : '';
    if (it.kind === 'pc') {
      return { title: 'PC', icon: 'cpu', spec: `${fmt.plural(num(it.cores), 'core', 'cores')}, ${num(it.ramGb)} GB RAM, ${num(it.diskGb)} GB disk${from}` };
    }
    if (it.kind === 'gpu') {
      const title = it.gpuName || offerOf(it)?.gpuName || 'Graphics card';
      return { title, icon: 'gpu', spec: `Remote GPU jobs${from} · ${priceText(it)}` };
    }
    const copies = arr(it.copies);
    const space = it.use === 'os';
    const detail = !copies.length ? 'Refresh price to see hosts and copies'
      : space ? 'the folder extra-space on your PC' : `${fmt.plural(copies.length, 'copy', 'copies')} · ${fmt.copies(copies)}`;
    return { title: space ? 'Extra space' : 'Storage', icon: 'storage', spec: `${num(it.gb)} GB · ${detail}` };
  };

  function priceText(it) {
    if (it.free) return it.friendOnly ? 'Free · shared with you' : 'Free';
    if (it.kind === 'storage') return it.copies?.length ? fmt.storagePrice(it.oneTime) : 'Refresh price';
    if (it.kind === 'gpu') return `${fmt.price(num(it.perHour) / 60)} credits per GPU-minute`;
    return `${FC.shortCredits(it.perHour)} credits per hour`;
  }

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
      text: `Sign in to fill your cart and build a computer. ${FC.welcomeGift}`,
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
      fields.ramGb = amountField(`cart-${it.id}-ram`, 'RAM');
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
    x.remove.title = `Remove ${it.kind === 'storage' ? words.title.toLowerCase() : words.title} from your cart`;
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
    const reason = assembleBlock(s);
    const locked = !!reason;
    if (locked || t.assemble.dataset.locked === 'true') {
      t.assemble.dataset.locked = String(locked);
      t.assemble.disabled = locked;
      t.assemble.title = reason;
    }
    if (!signedIn || !count) return;
    FC.syncList(t.list, cart.items, (it) => it.id, createItem, updateItem);
    const notes = cart.warnings.filter((w) => w.part !== 'pc' || !cart.items.some((it) => it.kind === 'pc'));
    const blockedPart = reason === APPROVAL_BLOCK ? 'pc' : 'gpu';
    if (reason && !s.rentShareBlocked && !notes.some((w) => w.part === blockedPart && w.level === 'block')) {
      notes.unshift({ level: 'block', part: blockedPart, text: reason });
    }
    if (cart.items.some((it) => it.kind === 'gpu') && !notes.some((w) => w.part === 'gpu' && w.level === 'info')) {
      notes.push({ level: 'info', part: 'gpu', text: FC.gpuBillingNote });
    }
    const key = JSON.stringify(notes.map((w) => [w.level, w.text]));
    if (t.notes.dataset.key !== key) {
      t.notes.dataset.key = key;
      t.notes.replaceChildren(...notes.map(noteRow));
    }
    show(t.notes, notes.length > 0);
    const storage = cart.items.filter((it) => it.kind === 'storage');
    const compute = cart.items.filter((it) => it.kind !== 'storage');
    setText(t.perHour, compute.length && compute.every((it) => it.free) ? 'Free' : `${FC.shortCredits(cart.perHour)} credits per hour`);
    setText(t.backup, cart.withBackupPerHour > cart.perHour
      ? `${FC.shortCredits(cart.withBackupPerHour)} credits per hour with ${FC.keepSafe}. ${BACKUP_MOVES}` : '');
    setText(t.oneTime, storage.some((it) => !it.copies?.length) ? 'Refresh storage prices'
      : storage.every((it) => it.free) ? 'Free' : fmt.storagePrice(cart.oneTime));
    show(t.oneTimeRow, storage.length > 0);
    const costs = cart.items.map((it) => [FC.cartItemText(it).title, priceText(it)]);
    const costKey = JSON.stringify(costs);
    if (t.costList.dataset.key !== costKey) {
      t.costList.dataset.key = costKey;
      t.costList.replaceChildren(...costs.map(([name, price]) => h('div', { class: 'cart-cost' },
        h('span', { class: 'cart-cost-name', text: name }), h('span', { class: 'cart-cost-num num', text: price }))));
    }
    setText(t.balance, `You have ${fmt.credits(s.user.credits)} credits.${fmt.walletLeft(s.user)}`);
  }

  // ---------------------------------------------------------------- Assemble
  // Text-only systems first, then Ubuntu versions with an edition choice.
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
      os: 'ubuntu2604', name: 'Ubuntu 26.04', icon: 'desktop', short: 'The newest, with long support.',
      what: 'Choose Desktop for windows and Firefox, or Server for commands. It gets updates until 2031.',
      good: 'Good for browsing the web and apps with windows.',
    },
    {
      os: 'ubuntu2610', name: 'Ubuntu 26.10', icon: 'desktop', short: 'The very newest.',
      what: 'Choose Desktop or Server. This version gets updates until about mid-2027.',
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
      body: h('p', { class: 'dialog-text', text: 'A PC is the brain of your computer. Pick one on the Rent page.' }),
      actions: [
        { label: 'Close', kind: 'soft', value: false, id: 'assemble-nopc-close' },
        { label: 'Go to Rent', kind: 'primary', value: true, id: 'assemble-go-rent' },
      ],
    });
    if ((await d.closed) === true) goRentPcs();
  }

  function askGraphics() {
    return FC.dialog({
      title: 'No graphics card inside this PC',
      className: 'dialog-small',
      body: [
        h('p', { class: 'dialog-text', text: "This PC can't put its graphics card inside your computer. Nothing was rented or charged. Take the graphics card out of your cart to rent the PC without it." }),
        h('p', { class: 'dialog-note', text: FC.gpuJobNote }),
      ],
      actions: [
        { label: 'Back to cart', kind: 'primary', autofocus: true, id: 'assemble-gpu-back' },
        { label: 'Short remote jobs only', kind: 'soft', value: 'jobs', id: 'assemble-gpu-jobs' },
      ],
    }).closed;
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

  // "Pick a system": 4 big cards (a radio group: arrows move, click or Enter/Space picks). The box under them
  // tells about the card under the mouse or with the keyboard focus (else the picked one).
  // Each Ubuntu needs a PC that has that Ubuntu ready or is getting it ready right now (desks from systemsOf:
  // { ubuntu2604: { ready, soon, pct, state }, ubuntu2610: ... }; soon = the renter watches it get ready,
  // free until it starts). The desktop needs 2 GB of memory; V0.0.2.1: a Server (servers, same shape plus offered) needs
  // no desktop, so 1 GB is enough. Resolves { os, keepFiles } or null. prev: the last pick (after Back).
  function pickSystem(pc, desks, servers, prev, cart) {
    const bigEnough = num(pc.ramGb) >= 2;
    let picked = null;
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
      if (!FC.isDesktopOs(sys.os) || d.ready || !d.soon) return '';
      const pct = d.pct === null || d.pct === undefined ? '' : ` (${Math.floor(num(d.pct))}%)`;
      return `This PC is getting ${sys.name} ready${pct}. You can watch it start.`;
    };
    const notReady = (sys) => (deskFor(sys.os).fullOnly ? 'Change RAM to at least 4 GB in My cart for this desktop.'
      : deskFor(sys.os).state === 'idle'
      ? `This PC gets ${sys.name} ready later. Pick another one for now.`
      : `This PC can't run ${sys.name} right now. Pick Alpine, or another PC.`);
    // Only the Server fits (1 GB of memory, or the desktop is not ready on this PC).
    const serverOnly = (sys) => (deskFor(sys.os).fullOnly ? `Only ${sys.name} Server fits. The full desktop needs 4 GB of RAM.`
      : bigEnough ? `This PC can run ${sys.name} Server now, but not the desktop.`
      : `Your PC has ${num(pc.ramGb)} GB of RAM, so only ${sys.name} Server fits. The desktop needs 2 GB.`);
    function paintInfo() {
      const sys = sysOf(showing || picked);
      show(info, !!sys);
      if (!sys) return;
      setText(infoName, sys.name);
      const onlyServer = FC.isDesktopOs(sys.os) && !deskOk(sys.os) && serverOk(sys.os);
      setText(infoWhat, onlyServer ? 'Server opens a terminal for commands, without a desktop.' : sys.what);
      const start = onlyServer ? '' : startText(sys);
      setText(infoStart, start);
      show(infoStart, !!start);
      setText(infoGood, onlyServer ? '' : sys.good);
      let no = '';
      if (blocked(sys.os)) no = bigEnough || deskFor(sys.os).fullOnly ? notReady(sys) : `Your PC has ${num(pc.ramGb)} GB of RAM. Change it to 2 GB or more in My cart to pick Ubuntu.`;
      else if (onlyServer) no = serverOnly(sys);
      setText(infoNo, no);
      show(infoNo, !!no);
      info.dataset.os = sys.os;
    }
    function pick(os) {
      if (blocked(os)) return;
      picked = os;
      build.disabled = !picked;
      for (const c of cards) {
        const on = c.dataset.os === os;
        c.setAttribute('aria-checked', on ? 'true' : 'false');
        c.tabIndex = on || (!picked && c === cards[0]) ? 0 : -1;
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
      h('span', { class: 'sys-short', text: off ? (deskFor(sys.os).fullOnly ? 'Needs 4 GB of RAM' : bigEnough ? "Can't run on this PC now" : 'Needs 2 GB of RAM') : sys.short }));
      if (off) card.classList.add('is-off');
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
    const hasStorage = cart.items.some((it) => it.kind === 'storage' && it.use !== 'os');
    const keep = ui.checkbox({
      label: pc.free ? 'Keep my files' : FC.keepSafe,
      sub: (pc.free ? 'This free PC has no backup PC.' : FC.keepSafeText) + (hasStorage
        ? ' When you stop the PC, your storage stays and renews every 30 days. Turn this off to stop it with the PC.'
        : cart.items.some((it) => it.use === 'os') ? ' When you stop the PC, its disk and its extra space are gone.' : ' When you stop the PC, its disk is gone.'),
      id: 'assemble-keep-files',
      checked: prev ? !!prev.keepFiles : true,
    });
    show(keep.el, !pc.free || hasStorage);
    const limit = ui.computerLimit('assemble-limit', prev?.computerLimit);
    show(limit.el, FC.state.hub.version >= 16 && cart.items.some((it) => it.kind !== 'storage' && !it.free));
    const previous = prev && !blocked(prev.os) ? prev.os : null;
    const body = h('div', { class: 'sys-pick' },
      h('p', { class: 'dialog-text', text: 'Pick a system. For Ubuntu, choose Desktop or Server next.' }),
      group, info, keep.el, limit.el);
    const d = FC.dialog({
      title: 'Pick a system',
      className: 'dialog-cart-system',
      body,
      initialFocus: cards.find((c) => c.dataset.os === previous) || cards[0],
      actions: [
        { label: 'Back', kind: 'soft', value: false, id: 'assemble-back' },
        { label: 'Next', kind: 'primary', value: true, id: 'assemble-build', onClick: () => !!picked && limit.valid() },
      ],
    });
    const build = d.el.querySelector('#assemble-build');
    pick(previous);
    return d.closed.then((v) => (v === true ? { os: picked, keepFiles: keep.get(), computerLimit: limit.get() } : null));
  }

  // Always ask for Ubuntu, even if only one edition is available. Back returns to the system picker.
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
          : 'Windows, mouse and apps, like a normal computer. Needs more RAM.',
        off: desk.fullOnly && !full ? 'Needs 4 GB of RAM' : num(ramGb) < 2 ? 'Needs 2 GB of RAM' : !desk.ready && !desk.soon ? offText(desk) : '',
        soon: !desk.ready && desk.soon ? soonText(desk, `the ${name} desktop`) : '',
      },
      {
        value: 'server', icon: 'server', title: 'Server',
        text: 'No desktop, just the terminal. Light and fast.',
        off: !server.offered ? 'This PC does not offer Server' : !server.ready && !server.soon ? offText(server) : '',
        soon: !server.ready && server.soon ? soonText(server, `${name} Server`) : '',
      },
    ];
    let d = null;
    const notes = [];
    const cards = choices.map((c) => {
      const card = h('button', {
        class: 'sys-card', type: 'button', id: `edition-${c.value}`,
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
    if (desk.fullOnly && !full) notes.push('Only the full desktop is ready here. It needs 4 GB of RAM.');
    else if (num(ramGb) < 2) notes.push(`Your PC has ${num(ramGb)} GB of RAM. The desktop needs 2 GB or more.`);
    else if (hasReal && !full && !choices[0].off) {
      notes.push(real ? 'The full Ubuntu Desktop needs 4 GB of RAM, so you get the light desktop.'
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
      tip: ['This PC has no graphics card. AI will be slow.', 'Your rented graphics card runs short remote jobs only. PyTorch can’t use it.'] },
    { value: 'gaming', icon: 'mouse', title: 'Gaming', text: 'Play games.',
      tip: ['This PC has no graphics card. Most games will be too slow.', 'Your rented graphics card runs short remote jobs only. Games can’t use it.'] },
    { value: 'render', icon: 'play', title: 'Video / 3D render', text: 'Make videos or 3D pictures.',
      tip: ['This PC has no graphics card. Videos and 3D pictures take longer.', 'Your rented graphics card runs short remote jobs only. Video and 3D apps can’t use it.'] },
    { value: 'general', icon: 'box', title: 'General', text: 'Coding, the web, anything else.', tip: [] },
  ];
  // jobs: a graphics card for remote jobs is rented too. (A PC with its own graphics card never asks this.)
  function askUseReason(jobs = false) {
    let d = null;
    const cards = REASONS.map((r) => {
      const card = h('button', { class: 'sys-card', type: 'button', id: `reason-${r.value}`, data: { reason: r.value } },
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
      const tip = r.tip[jobs ? 1 : 0];
      if (tip) FC.toast('info', tip);
      return r.value;
    });
  }
  FC.askEdition = askEdition;
  FC.askUseReason = askUseReason;

  let assembling = false;
  // Can the cart's PC start each Ubuntu? A fresh look at the market (the Rent page's list if that fails):
  // desks { ubuntu2604: { ready, soon, pct, state }, ubuntu2610: ... } (FC.deskOf; soon: that PC is getting it ready
  // right now) and servers, the same for each Ubuntu Server (FC.serverOf, V0.0.2.1). Older hosts say nothing about these.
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
      desks[u.os] = FC.deskOf(o, u.os, pc.ramGb);
      servers[u.os] = FC.serverOf(o, u.os);
      real[u.os] = FC.realDeskReady(o, u.os);
    }
    return { desks, servers, real, requireApproval: o?.requireApproval };
  }
  async function assemble(btn) {
    if (assembling) return;
    if (!FC.requireAccount('Sign in to build a computer.')) return;
    const reason = assembleBlock(FC.state);
    if (reason) {
      FC.toast('info', reason);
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
      const paid = cart.items.some((it) => it.kind !== 'storage' && !it.free);
      const poor = FC.lowCredits?.(Math.max(paid ? 1 : 0, num(cart.oneTime)), 'build this computer');
      if (poor) {
        await FC.dialog({ title: 'Not enough credits', className: 'dialog-small', body: h('p', { class: 'dialog-text', text: poor }),
          actions: [{ label: 'OK', kind: 'primary', value: true, id: 'assemble-poor-ok' }] }).closed;
        return;
      }
      const cards = cart.items.filter((it) => it.kind === 'gpu');
      const graphics = cards.length ? await askGraphics() : false;
      if (cards.length && graphics !== 'jobs') return;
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
      const warns = cart.warnings.filter((w) => w.level === 'warn' && w.part !== 'storage');
      if (warns.length) {
        const answer = await tooSmall(warns, cart.warnings.filter((w) => w.level === 'info'));
        if (answer === 'more') goRentPcs();
        if (answer !== 'build') return;
      }
      const systems = await systemsOf(pc);
      if (systems.requireApproval) {
        FC.toast('warn', APPROVAL_BLOCK);
        return;
      }
      let choice = null;
      let edition = null;
      for (;;) {
        choice = await pickSystem(pc, systems.desks, systems.servers, choice, cart);
        if (!choice) return;
        edition = null;
        if (!FC.isDesktopOs(choice.os)) break;
        edition = await askEdition({ os: choice.os, ramGb: pc.ramGb, desk: systems.desks[choice.os],
          server: systems.servers[choice.os], real: systems.real[choice.os] });
        if (edition) break;
      }
      const useReason = await askUseReason(cards.length > 0);
      // The FastCompute rules, every time before a computer starts.
      const computePrice = pc.free && cards.every((it) => it.free) ? 'Free'
        : fmt.computePrice(cart.perHour, choice.keepFiles && !pc.free ? cart.withBackupPerHour : null);
      const charges = [FC.osName(choice.os, edition), computePrice,
        pc.free ? 'The PC is free. It has no backup PC.' : FC.pcBilling];
      if (choice.keepFiles && !pc.free) charges.push(FC.backupBilling);
      if (cards.length) {
        charges.push(cards.every((it) => it.free) ? FC.gpuJobNote : `${FC.gpuBillingNote} The hourly estimate includes full GPU use.`);
        for (const it of cards) {
          const { title, spec } = FC.cartItemText(it);
          charges.push(`${title} · ${spec}`);
        }
      }
      if (choice.computerLimit != null) charges.push(`Computer limit: ${fmt.credits(choice.computerLimit)} credits. Storage is separate.`);
      const space = storage.find((it) => it.use === 'os');
      const files = storage.filter((it) => it.use !== 'os');
      if (space) charges.push(`Extra space: ${FC.cartItemText(space).spec}. ${priceText(space)}.`, FC.spaceNote);
      if (files.length) {
        for (const it of files) charges.push(FC.cartItemText(it).spec);
        if (files.every((it) => it.free)) {
          charges.push(choice.keepFiles ? 'Free storage renews every 30 days until you stop each copy in My stuff.'
            : 'Free storage stops with the computer. Download your files first.');
        } else {
          charges.push(`Storage: ${fmt.storagePrice(files.reduce((a, it) => a + num(it.oneTime), 0))}.`, FC.storageStopText(choice.keepFiles ? 'keep' : 'end'));
        }
        if (choice.keepFiles) charges.push('If no host is online, only the computer starts. Review storage later.');
      }
      const replacement = FC.state.hub.version >= 17 && cards.some((it) => it.gpuReplaceable)
        ? FC.gpuReplacement('assemble-gpu-replace') : null;
      const rules = await FC.askRules(charges, replacement?.el);
      if (!rules) return;
      if (FC.state.user?.id !== userId || FC.cartOf(FC.state).revision !== cart.revision) {
        FC.toast('warn', 'Your cart changed. Review the prices and try again.');
        return;
      }
      const currentBlock = assembleBlock(FC.state);
      if (currentBlock) {
        FC.toast('warn', currentBlock);
        return;
      }
      try {
        await ui.busy(btn, () => FC.call('cart.assemble', {
          ...choice, edition, useReason, graphics, revision: cart.revision, agreeRules: rules, autoReplace: replacement?.get() ?? false,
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
