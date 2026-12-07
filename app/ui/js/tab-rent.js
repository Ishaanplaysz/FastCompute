'use strict';
// Rent & Share page. Three big tabs at the top: "Rent" (the marketplace below), "Share your PC" (tab-share.js)
// and "Share a part" (tab-share-part.js). The last tab is remembered.
// Rent: a marketplace of everything hosts offer. Search + categories + filters run in the page; the list comes
// from market.list({ kind: 'all' }) and refreshes every 15 s while the Rent tab is open.
(function () {
  const { h, setText, show, num, fmt, ui, debounce } = FC;
  FC.tabs = FC.tabs || {};
  FC.views = FC.views || {};

  const VIEWS = [
    { value: 'market', label: 'Rent' },
    { value: 'share-pc', label: 'Share your PC' },
    { value: 'share-part', label: 'Share a part' },
  ];
  const VIEW_KEY = 'fc.rentShareView';
  const isView = (v) => VIEWS.some((x) => x.value === v);
  let view = 'market';
  try {
    const saved = localStorage.getItem(VIEW_KEY);
    if (isView(saved)) view = saved;
  } catch (_) {
    // no storage: start on Rent
  }

  const CATS = [
    { value: 'all', label: 'All' },
    { value: 'cpu', label: 'CPU' },
    { value: 'ram', label: 'RAM' },
    { value: 'gpu', label: 'GPU' },
    { value: 'storage', label: 'Storage' },
  ];
  const KIND_NAME = { minipc: 'CPU + RAM', storage: 'Storage', gpu: 'GPU' };
  const t = {};
  const f = { q: '', cat: 'all', online: true, fast: false, minCores: 0, minRam: 0, minDisk: 0, maxPrice: 0 };
  let offers = [];
  let state = 'loading';
  let visible = false;
  let polling = false;
  let timer = 0;

  const capOf = (o) => (o.cap && typeof o.cap === 'object' ? o.cap : {});
  const pricesOf = (o) => (o.prices && typeof o.prices === 'object' ? o.prices : {});
  function estimate(o, p) {
    if (o.kind === 'gpu') return num(p.gpuMinute) * 60;
    if (o.kind === 'storage') return (num(p.storageGbDay) * 10) / 24;
    return num(p.cpuCoreHour) * 2 + num(p.ramGbHour) * 4 + (num(p.diskGbDay) * 20) / 24;
  }
  // Credits per hour, used for the price column, sorting and the price filter.
  function perHour(o) {
    if (o.estPerHour !== undefined && o.estPerHour !== null && Number.isFinite(Number(o.estPerHour))) return num(o.estPerHour);
    return estimate(o, pricesOf(o));
  }

  FC.goRent = function (cat) {
    FC.goTab('rent', { view: 'market' });
    if (cat && t.cats) {
      f.cat = cat;
      t.cats.set(cat);
      paint();
    }
  };

  function specText(o) {
    const c = capOf(o);
    if (o.kind === 'storage') return `${fmt.gb(c.gb)} free`;
    if (o.kind === 'gpu') return [o.gpuName || 'Graphics card', c.slots ? fmt.plural(num(c.slots), 'slot', 'slots') : ''].filter(Boolean).join(' · ');
    return [c.cores !== undefined ? fmt.plural(num(c.cores), 'core', 'cores') : '', c.ramGb !== undefined ? `${num(c.ramGb)} GB RAM` : '', c.diskGb !== undefined ? `${num(c.diskGb)} GB disk` : ''].filter(Boolean).join(' · ');
  }

  function haystack(o) {
    const words = [o.host, KIND_NAME[o.kind], o.gpuName, o.cpuModel, specText(o)];
    if (o.kind === 'minipc') words.push('mini-pc minipc cpu ram memory computer vm');
    if (o.kind === 'storage') words.push('storage disk files space');
    if (o.kind === 'gpu') words.push('gpu graphics card');
    if (o.fast) words.push('fast whpx');
    if (takesHours(o)) words.push('bonus hours');
    if (hasDesktop(o)) words.push('desktop ubuntu linux');
    words.push(o.online === false ? 'offline' : 'online');
    return words.filter(Boolean).join(' ').toLowerCase();
  }

  function matches(o) {
    if (f.cat === 'cpu' || f.cat === 'ram') {
      if (o.kind !== 'minipc') return false;
    } else if (f.cat !== 'all' && o.kind !== f.cat) return false;
    if (f.online && o.online === false) return false;
    if (f.fast && !o.fast) return false;
    const c = capOf(o);
    if (f.minCores && !(o.kind === 'minipc' && num(c.cores) >= f.minCores)) return false;
    if (f.minRam && !(o.kind === 'minipc' && num(c.ramGb) >= f.minRam)) return false;
    if (f.minDisk && !(num(o.kind === 'storage' ? c.gb : c.diskGb) >= f.minDisk)) return false;
    if (f.maxPrice && perHour(o) > f.maxPrice) return false;
    const q = f.q.trim().toLowerCase();
    if (q) {
      const hay = haystack(o);
      for (const word of q.split(/\s+/)) if (!hay.includes(word.replace(/^#/, ''))) return false;
    }
    return true;
  }

  function sorted(list) {
    const by = (fn) => list.slice().sort((a, b) => (b.online !== false) - (a.online !== false) || fn(a, b));
    const trust = (a, b) => num(b.trust) - num(a.trust);
    if (f.cat === 'cpu') return by((a, b) => num(capOf(b).cores) - num(capOf(a).cores) || trust(a, b) || perHour(a) - perHour(b));
    if (f.cat === 'ram') return by((a, b) => num(capOf(b).ramGb) - num(capOf(a).ramGb) || trust(a, b) || perHour(a) - perHour(b));
    const order = { minipc: 0, gpu: 1, storage: 2 };
    return by((a, b) => (order[a.kind] ?? 3) - (order[b.kind] ?? 3) || trust(a, b) || perHour(a) - perHour(b));
  }

  // The most trusted online hosts for what is selected (highest Trust Score first, then cheapest).
  // For "All", the most trusted host of each kind.
  function recommended(list) {
    const best = list.filter((o) => o.online !== false)
      .sort((a, b) => num(b.trust) - num(a.trust) || perHour(a) - perHour(b));
    if (f.cat !== 'all') return best.slice(0, 3);
    return ['minipc', 'gpu', 'storage'].map((k) => best.find((o) => o.kind === k)).filter(Boolean);
  }

  function filtersActive() {
    return !!(f.q || f.fast || f.minCores || f.minRam || f.minDisk || f.maxPrice || !f.online);
  }

  function clearFilters() {
    Object.assign(f, { q: '', online: true, fast: false, minCores: 0, minRam: 0, minDisk: 0, maxPrice: 0 });
    t.search.value = '';
    t.fOnline.set(true);
    t.fFast.set(false);
    for (const n of [t.fCores, t.fRam, t.fDisk, t.fPrice]) n.input.value = '';
    paint();
  }

  function numFilter(id, label, key, step) {
    const input = h('input', { class: 'text-input filter-num', type: 'number', id, min: '0', step: String(step || 1), placeholder: 'Any' });
    input.addEventListener('input', debounce(() => {
      f[key] = Math.max(0, num(input.value, 0));
      paint();
    }, 200));
    return { input, el: h('label', { class: 'filter-field', htmlFor: id }, h('span', { class: 'filter-label', text: label }), input) };
  }

  // ---------------------------------------------------------------- page: the three tabs
  function mount(panel) {
    t.views = ui.segmented({ id: 'rent-view', label: 'Rent or share', options: VIEWS, value: view, onChange: (v) => setView(v) });
    t.views.el.classList.add('segmented-big');
    t.panes = {};
    for (const v of VIEWS) {
      const pane = h('div', { class: 'rent-pane', id: `rent-pane-${v.value}`, role: 'tabpanel', aria: { labelledby: `rent-view-${v.value}` } });
      t.views.el.querySelector(`#rent-view-${v.value}`).setAttribute('aria-controls', pane.id);
      t.panes[v.value] = pane;
    }
    mountMarket(t.panes.market);
    FC.views.sharePc.mount(t.panes['share-pc']);
    FC.views.sharePart.mount(t.panes['share-part']);
    panel.append(t.views.el, ...VIEWS.map((v) => t.panes[v.value]));
    applyView();
  }

  function setView(v) {
    if (!isView(v)) return;
    view = v;
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch (_) {
      // not remembered, that's fine
    }
    applyView();
  }

  function applyView() {
    if (!t.views) return;
    t.views.set(view);
    for (const v of VIEWS) show(t.panes[v.value], v.value === view);
    syncPolling();
  }

  // The market list only refreshes while the Rent tab of this page is on screen.
  function syncPolling() {
    const want = visible && view === 'market';
    if (want === polling) return;
    polling = want;
    clearInterval(timer);
    if (!want) return;
    load(false);
    timer = setInterval(() => {
      if (visible && view === 'market') load(false);
    }, 15000);
  }

  // Another account is now signed in (or nobody): load the hosts again for it.
  if (FC.onAccount) {
    FC.onAccount(() => {
      if (polling) load(false);
    });
  }

  // ---------------------------------------------------------------- Rent: the marketplace
  function mountMarket(panel) {
    t.search = h('input', { class: 'text-input search-input', type: 'search', id: 'rent-search', placeholder: 'Search hosts, CPUs, GPUs…', autocomplete: 'off', aria: { label: 'Search' } });
    t.search.spellcheck = false;
    t.search.addEventListener('input', debounce(() => {
      f.q = t.search.value;
      paint();
    }, 120));
    const refresh = ui.button('Refresh', { kind: 'soft', icon: 'refresh', id: 'rent-refresh' });
    refresh.addEventListener('click', () => ui.busy(refresh, () => load(true), 'Refreshing…'));
    const searchBox = h('div', { class: 'search-box' }, h('span', { class: 'search-icon' }, FC.icon('search')), t.search);
    t.cats = ui.segmented({ id: 'rent-cat', label: 'Category', options: CATS, value: f.cat, onChange: (v) => {
      f.cat = v;
      paint();
    } });

    t.fOnline = ui.checkbox({ label: 'Online now', id: 'rent-f-online', checked: true, onChange: (v) => { f.online = v; paint(); } });
    t.fFast = ui.checkbox({ label: 'Fast', id: 'rent-f-fast', onChange: (v) => { f.fast = v; paint(); } });
    t.fCores = numFilter('rent-f-cores', 'Min cores', 'minCores');
    t.fRam = numFilter('rent-f-ram', 'Min RAM (GB)', 'minRam');
    t.fDisk = numFilter('rent-f-disk', 'Min storage (GB)', 'minDisk', 10);
    t.fPrice = numFilter('rent-f-price', 'Max credits/hour', 'maxPrice', 0.5);
    t.clear = h('button', { class: 'link-btn', type: 'button', id: 'rent-f-clear', text: 'Clear filters', on: { click: () => clearFilters() } });

    t.count = h('div', { class: 'result-count', id: 'rent-count', aria: { live: 'polite' } });
    t.recList = h('div', { class: 'recommended-list', id: 'rent-recommended-list' });
    t.rec = h('section', { class: 'recommended', id: 'rent-recommended', hidden: true },
      h('div', { class: 'recommended-head' },
        h('h2', { class: 'recommended-title', text: 'Recommended' }),
        h('span', { class: 'recommended-sub', text: 'The hosts people trust most' })),
      t.recList);
    t.list = h('div', { class: 'market', id: 'rent-results', role: 'table', aria: { label: 'Available hosts' } });
    t.head = h('div', { class: 'market-head', role: 'row' },
      h('span', { text: 'Host' }), h('span', { text: 'What you get' }), h('span', { class: 'col-num', text: 'Trust' }), h('span', { class: 'col-num', text: 'Price per hour' }), h('span'));
    t.msg = h('div', { class: 'offers-msg', hidden: true });
    t.skel = ui.skeleton(4, { chip: true, label: 'Looking for hosts…', id: 'rent-loading' });
    t.skel.hidden = true;
    const clearBtn = ui.button('Clear filters', { kind: 'soft', onClick: () => clearFilters() });
    t.empty = ui.empty({ icon: 'search', title: 'No hosts match', text: 'Try fewer filters.', actions: [clearBtn] });

    panel.append(
      h('div', { class: 'market-toolbar' }, searchBox, refresh),
      h('div', { class: 'market-cats' }, t.cats.el, t.count),
      h('div', { class: 'filter-bar', id: 'rent-filters' },
        h('div', { class: 'filter-checks' }, t.fOnline.el, t.fFast.el),
        h('div', { class: 'filter-nums' }, t.fCores.el, t.fRam.el, t.fDisk.el, t.fPrice.el),
        t.clear),
      t.rec,
      h('div', { class: 'market-box' }, t.head, t.list, t.skel, t.msg),
      t.empty,
    );
    paint();
  }

  // "1.20 credits" (per hour; the column and the card say so).
  function priceText(o) {
    return `${fmt.credits(perHour(o))} credits`;
  }

  // Hosts can let renters pay with Bonus hours (never for storage: credits only).
  const takesHours = (o) => !!o.acceptCashHours && o.kind !== 'storage';
  const HOURS_BADGE = ['Takes Bonus hours', 'blue'];
  // Mini-PCs whose Ubuntu desktop is ready: it starts in about a minute (others can take 10 to 15 minutes the first time).
  const hasDesktop = (o) => o.kind === 'minipc' && o.desktopReady === true;
  const desktopOk = (o) => o.desktopReady !== false;
  const DESKTOP_BADGE = ['Desktop', 'grey'];

  function trustBadge(o) {
    return h('span', { class: 'badge trust-badge', data: { tone: num(o.trust) > 0 ? 'blue' : 'grey' }, title: 'Trust Score for this kind of sharing' },
      FC.icon('star'), h('span', { class: 'num', text: String(num(o.trust)) }));
  }

  function createRec(o) {
    const btn = ui.button('Rent', { kind: 'primary', size: 'sm', data: { act: 'rent' } });
    const el = h('div', { class: 'rec-card', data: { offer: o.offerId || '' } });
    btn.addEventListener('click', () => openRentDialog(el.fcOffer));
    el.fcBtn = btn;
    return el;
  }

  function updateRec(el, o) {
    el.fcOffer = o;
    const sig = JSON.stringify([o.host, o.kind, o.trust, specText(o), perHour(o), takesHours(o), hasDesktop(o)]);
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;
    const name = `${o.host || 'Host'} · ${KIND_NAME[o.kind] || 'Offer'}`;
    const tags = [hasDesktop(o) ? badge(...DESKTOP_BADGE) : null, takesHours(o) ? badge(...HOURS_BADGE) : null].filter(Boolean);
    // (No null children here: replaceChildren would show the word "null".)
    el.replaceChildren(
      h('div', { class: 'rec-card-top' }, h('span', { class: 'rec-card-host', text: name, title: name }), trustBadge(o)),
      h('span', { class: 'rec-card-spec', text: specText(o) }),
      ...(tags.length ? [h('span', { class: 'rec-card-tags' }, ...tags)] : []),
      h('div', { class: 'rec-card-bottom' }, h('span', { class: 'rec-card-price num', text: `${priceText(o)} / hour` }), el.fcBtn));
  }

  function createRow() {
    const host = h('span', { class: 'market-host' });
    const kind = h('span', { class: 'market-kind' });
    const badges = h('span', { class: 'market-badges' });
    const spec = h('span', { class: 'market-spec' });
    const sub = h('span', { class: 'market-sub' });
    const rel = h('span', { class: 'col-num market-rel' });
    const price = h('span', { class: 'col-num market-price' });
    const btn = ui.button('Rent', { kind: 'soft', size: 'sm', data: { act: 'rent' } });
    const el = h('div', { class: 'market-row offer', role: 'row' },
      h('div', { class: 'market-cell' }, host, h('div', { class: 'market-line' }, kind, badges)),
      h('div', { class: 'market-cell' }, spec, sub),
      rel, price, h('div', { class: 'market-action' }, btn));
    el.fcRefs = { host, kind, badges, spec, sub, rel, price, btn };
    btn.addEventListener('click', () => openRentDialog(el.fcOffer));
    return el;
  }

  function badge(text, tone) {
    const b = ui.badge();
    b.set(text, tone);
    return b.el;
  }

  function updateRow(el, o) {
    el.fcOffer = o;
    const r = el.fcRefs;
    const online = o.online !== false;
    setText(r.host, o.host || 'Host');
    setText(r.kind, KIND_NAME[o.kind] || 'Offer');
    const key = `${online}|${!!o.fast}|${o.kind}|${takesHours(o)}|${hasDesktop(o)}`;
    if (r.badges.dataset.key !== key) {
      r.badges.dataset.key = key;
      const list = [online ? badge('Online', 'green') : badge('Offline', 'grey')];
      if (o.fast) list.push(badge('Fast', 'blue'));
      if (hasDesktop(o)) list.push(badge(...DESKTOP_BADGE));
      if (takesHours(o)) list.push(badge(...HOURS_BADGE));
      r.badges.replaceChildren(...list);
    }
    setText(r.spec, specText(o));
    setText(r.sub, o.kind === 'minipc' ? o.cpuModel || '' : o.kind === 'storage' ? 'Kept on 2 computers' : '');
    const relKey = `${num(o.trust)}`;
    if (r.rel.dataset.key !== relKey) {
      r.rel.dataset.key = relKey;
      r.rel.replaceChildren(trustBadge(o));
    }
    setText(r.price, priceText(o));
    r.btn.disabled = !online;
    el.dataset.kind = o.kind || '';
    el.dataset.offer = o.offerId || '';
    el.classList.toggle('is-offline', !online);
  }

  function paint() {
    if (!t.list) return;
    const list = sorted(offers.filter(matches));
    FC.syncList(t.list, list, (o) => o.offerId || `${o.host}|${o.kind}`, createRow, updateRow);
    const recs = recommended(list);
    FC.syncList(t.recList, recs, (o) => o.offerId || `${o.host}|${o.kind}`, createRec, updateRec);
    show(t.rec, recs.length > 0);
    setText(t.count, state === 'ready' || offers.length ? `${list.length} available` : '');
    let msg = '';
    if (state === 'loading' && !offers.length) msg = 'Looking for hosts…';
    else if (state === 'error' && !offers.length) msg = "Couldn't load hosts. Check your connection and press Refresh.";
    // While the first list loads: grey placeholder rows instead of a sentence.
    const loading = state === 'loading' && !offers.length;
    show(t.skel, loading);
    setText(t.msg, loading ? '' : msg);
    show(t.msg, !!msg && !loading);
    const nothing = !msg && !list.length;
    show(t.empty, nothing);
    show(t.head, list.length > 0);
    show(t.list.parentElement, !nothing);
    show(t.clear, filtersActive());
  }

  let loadSeq = 0;
  async function load(loud) {
    const my = ++loadSeq;
    let next = null;
    try {
      const res = await FC.call('market.list', { kind: 'all', limit: 50 }, { quiet: !loud });
      next = Array.isArray(res) ? res.filter((o) => o && typeof o === 'object') : [];
    } catch (_) {
      next = null;
    }
    if (my !== loadSeq) return; // a newer load is on its way
    if (next) {
      offers = next;
      state = 'ready';
    } else state = 'error';
    paint();
  }

  // ---------------------------------------------------------------- rent dialog
  const RAM_STEPS = [1, 2, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 256];
  const DISK_STEPS = [10, 20, 40, 60, 80, 120, 160, 200, 300, 500, 1000, 2000];
  const GB_STEPS = [5, 10, 20, 50, 100, 200, 500, 1000];
  const options = (list, unit) => list.map((v) => h('option', { value: String(v), text: unit ? `${v} ${unit}` : fmt.plural(v, 'core', 'cores') }));
  const pickDefault = (list, want) => list.reduce((best, v) => (v <= want ? v : best), list[0]);

  function selectRow(id, label, list, unit, value) {
    const sel = h('select', { class: 'select', id }, options(list, unit));
    sel.value = String(value);
    return { sel, el: h('div', { class: 'field-row' }, h('label', { class: 'field-texts', htmlFor: id }, h('span', { class: 'field-label', text: label })), h('div', { class: 'select-wrap' }, sel)) };
  }

  // Bonus hours a renter needs before asking a host (15 minutes).
  const MIN_HOURS = 0.25;

  // "Pay with: Credits / Bonus hours" for mini-PCs and GPUs. Bonus hours can only be picked when the host takes them
  // and the renter has at least MIN_HOURS; the note under it says why not.
  function payRow(o, u) {
    const hours = num(u.cashHours);
    const sel = h('select', { class: 'select', id: 'rent-pay' },
      h('option', { value: 'platform', text: 'Credits' }),
      h('option', { value: 'cash_hours', text: 'Bonus hours' }));
    const why = h('p', { class: 'dialog-note', id: 'rent-pay-note' });
    let reason = '';
    if (!takesHours(o)) reason = 'This host does not take Bonus hours.';
    else if (hours < MIN_HOURS) reason = `You need at least ${MIN_HOURS} Bonus hours to pay with them. You have ${fmt.cashHours(hours)}.`;
    sel.options[1].disabled = !!reason;
    setText(why, reason);
    show(why, !!reason);
    const el = h('div', { class: 'field-row' },
      h('label', { class: 'field-texts', htmlFor: 'rent-pay' }, h('span', { class: 'field-label', text: 'Pay with' })),
      h('div', { class: 'select-wrap' }, sel));
    return { el, why, sel, get: () => (sel.value === 'cash_hours' && !reason ? 'cash_hours' : 'platform') };
  }
  const HOURS_NOTE = 'The host has 10 minutes to say yes. You can see the answer in My stuff.';

  // "What kind of PC?" A terminal, or an Ubuntu desktop (needs 2 GB of RAM or more; hosts without the desktop
  // ready yet make it the first time).
  const UBUNTU_MIN_RAM = 2;
  function osRow(maxRam, desktopReady) {
    const make = (value, title, sub, disabled) => {
      const input = h('input', { class: 'os-input', type: 'radio', name: 'rent-os', id: `rent-os-${value}`, value });
      input.disabled = !!disabled;
      const el = h('label', { class: 'os-choice', htmlFor: `rent-os-${value}` }, input,
        h('span', { class: 'os-texts' }, h('span', { class: 'os-title', text: title }), h('span', { class: 'os-sub', text: sub })));
      return { input, el };
    };
    const fits = maxRam >= UBUNTU_MIN_RAM;
    const term = make('terminal', 'Terminal', 'A command line. Small and fast.');
    let sub = 'A full Linux desktop with Firefox. Needs 2 GB of RAM or more.';
    if (!fits) sub = 'This host does not have the 2 GB of RAM Ubuntu needs.';
    // Not ready yet is fine: the host makes the desktop the first time (10 to 15 minutes).
    else if (!desktopReady) sub = 'Needs 2 GB of RAM or more. This host may need 10 to 15 minutes to get the desktop ready the first time.';
    const ubuntu = make('ubuntu', 'Ubuntu desktop', sub, !fits);
    term.input.checked = true;
    const el = h('fieldset', { class: 'os-row', id: 'rent-os' },
      h('legend', { class: 'field-label', text: 'What kind of PC?' }),
      h('div', { class: 'os-choices' }, term.el, ubuntu.el));
    return { el, inputs: [term.input, ubuntu.input], get: () => (ubuntu.input.checked ? 'ubuntu' : 'terminal') };
  }

  function openRentDialog(o) {
    if (!o) return;
    if (!FC.requireAccount('Sign in to rent computer power.')) return;
    const c = capOf(o);
    const p = pricesOf(o);
    const body = h('div', { class: 'form rent-form' });
    const est = h('div', { class: 'estimate', id: 'rent-estimate' });
    const u = (FC.state && FC.state.user) || {};
    const balance = h('p', { class: 'dialog-note', id: 'rent-balance',
      text: o.kind === 'storage' ? `You have ${fmt.credits(u.credits)} credits.` : `You have ${fmt.credits(u.credits)} credits and ${fmt.cashHours(u.cashHours)}.` });
    const hoursNote = h('p', { class: 'dialog-note rent-hours-note', id: 'rent-hours-note', text: HOURS_NOTE, hidden: true });
    let pay = null;
    let params;
    let method;
    let title;
    if (o.kind === 'minipc') {
      title = `Rent from ${o.host || 'this host'}`;
      method = 'rent.minipc';
      // Start from the whole package the host offers; the renter can pick less.
      const upTo = (steps, cap) => [...steps.filter((v) => v < cap), cap];
      const last = (l) => l[l.length - 1];
      const coreList = [];
      for (let i = 1; i <= Math.max(1, Math.floor(num(c.cores, 1))); i++) coreList.push(i);
      const ramList = upTo(RAM_STEPS, Math.max(1, Math.floor(num(c.ramGb, 1))));
      const diskList = upTo(DISK_STEPS, Math.max(1, Math.floor(num(c.diskGb, 10))));
      const cores = selectRow('rent-cores', 'CPU cores', coreList, '', last(coreList));
      const ram = selectRow('rent-ram', 'Memory', ramList, 'GB', last(ramList));
      const disk = selectRow('rent-disk', 'Disk', diskList, 'GB', last(diskList));
      const backup = ui.checkbox({ label: 'Keep a backup host (+25%)', sub: 'If this host goes offline, the backup takes over.', id: 'rent-backup', checked: true });
      pay = payRow(o, u);
      const osPick = osRow(last(ramList), desktopOk(o));
      const ramNote = h('p', { class: 'dialog-note', id: 'rent-ram-note', hidden: true });
      const calc = () => {
        // Ubuntu needs 2 GB of RAM or more: smaller amounts can't be picked, and a smaller pick goes up to 2 GB.
        const ubuntu = osPick.get() === 'ubuntu';
        for (const opt of ram.sel.options) opt.disabled = ubuntu && Number(opt.value) < UBUNTU_MIN_RAM;
        if (ubuntu && num(ram.sel.value) < UBUNTU_MIN_RAM) {
          ram.sel.value = String(ramList.find((v) => v >= UBUNTU_MIN_RAM));
          setText(ramNote, `Ubuntu needs ${UBUNTU_MIN_RAM} GB of RAM or more, so Memory is now ${ram.sel.value} GB.`);
          show(ramNote, true);
        } else if (!ubuntu) show(ramNote, false);
        const need = { cores: num(cores.sel.value), ramGb: num(ram.sel.value), diskGb: num(disk.sel.value) };
        const hoursPay = pay.get() === 'cash_hours';
        show(backup.el, !hoursPay);
        show(hoursNote, hoursPay);
        if (hoursPay) setText(est, 'Uses 1 Bonus hour for every hour you use it');
        else {
          let v = num(p.cpuCoreHour) * need.cores + num(p.ramGbHour) * need.ramGb + (num(p.diskGbDay) * need.diskGb) / 24;
          if (backup.get()) v *= 1.25;
          setText(est, `Up to ${fmt.credits(v)} credits per hour`);
        }
        params = Object.assign({ offerId: o.offerId, backup: !hoursPay && backup.get(), payWith: pay.get(), os: osPick.get() }, need);
      };
      for (const s of [cores.sel, ram.sel, disk.sel, pay.sel, ...osPick.inputs]) s.addEventListener('change', calc);
      backup.input.addEventListener('change', calc);
      calc();
      body.append(h('p', { class: 'dialog-note', text: [o.cpuModel, specText(o)].filter(Boolean).join(' · ') }),
        h('p', { class: 'dialog-note', id: 'rent-net-note', text: 'Your rented PC uses your internet.' }),
        osPick.el, cores.el, ram.el, ramNote, disk.el, pay.el, pay.why, backup.el, est, hoursNote, balance);
    } else if (o.kind === 'storage') {
      title = 'Rent safe storage';
      method = 'rent.storage';
      const list = GB_STEPS.filter((v) => v <= Math.max(5, num(c.gb, 10)));
      const amount = selectRow('rent-gb', 'Amount', list.length ? list : [5], 'GB', pickDefault(list.length ? list : [5], 10));
      const calc = () => {
        const gb = num(amount.sel.value);
        setText(est, `About ${fmt.credits(num(p.storageGbDay) * gb * 2)} credits per day`);
        params = { gb };
      };
      amount.sel.addEventListener('change', calc);
      calc();
      body.append(h('p', { class: 'dialog-note', text: 'Each file is kept on 2 computers, so it stays safe if one goes offline.' }), amount.el, est, balance);
    } else {
      title = `Rent a GPU from ${o.host || 'this host'}`;
      method = 'rent.gpu';
      pay = payRow(o, u);
      const calc = () => {
        const hoursPay = pay.get() === 'cash_hours';
        show(hoursNote, hoursPay);
        setText(est, hoursPay ? 'Uses 1 Bonus hour for every hour you use it' : `${fmt.credits(num(p.gpuMinute))} credits per GPU-minute`);
        params = { offerId: o.offerId, payWith: pay.get() };
      };
      pay.sel.addEventListener('change', calc);
      calc();
      body.append(h('p', { class: 'dialog-text', text: o.gpuName || 'Graphics card' }), pay.el, pay.why, est, hoursNote, balance);
    }
    FC.dialog({
      title,
      body,
      className: 'dialog-small dialog-rent',
      actions: [
        { label: 'Cancel', kind: 'soft', value: false, id: 'rent-cancel' },
        {
          label: 'Rent', kind: 'primary', value: true, id: 'rent-confirm',
          onClick: async (b) => {
            const asking = params.payWith === 'cash_hours';
            let send = params;
            // A PC or storage starts: the FastCompute rules first, every time.
            if (method === 'rent.minipc' || method === 'rent.storage') {
              const rules = await FC.askRules();
              if (!rules) return false;
              send = Object.assign({}, params, { agreeRules: rules });
            }
            try {
              await ui.busy(b, () => FC.call(method, send), asking ? 'Asking…' : 'Renting…');
            } catch (_) {
              return false;
            }
            // The engine tells what happens next ("Asked the host…", "Your mini-PC is starting…"); My stuff shows it.
            setTimeout(() => FC.goTab('mystuff'), 0);
            return true;
          },
        },
      ],
    });
  }

  FC.tabs.rent = {
    mount,
    setView,
    // The share tabs are kept up to date even when hidden, so switching to them is instant.
    update(s) {
      for (const v of [FC.views.sharePc, FC.views.sharePart]) {
        try {
          v.update(s);
        } catch (e) {
          console.error(e);
        }
      }
    },
    onShow() {
      visible = true;
      syncPolling();
    },
    onHide() {
      visible = false;
      syncPolling();
    },
  };
})();
