'use strict';
// Rent & Share page. Two big tabs at the top: "Rent" (the marketplace below) and "Share your PC" (tab-share.js).
// The last tab is remembered.
// Rent: a marketplace of everything hosts offer. Search + categories + filters run in the page; the list comes
// from market.list({ kind: 'all' }) and refreshes every 15 s while the Rent tab is open.
(function () {
  const { h, setText, show, num, fmt, ui, debounce } = FC;
  FC.tabs = FC.tabs || {};
  FC.views = FC.views || {};

  const VIEWS = [
    { value: 'market', label: 'Rent' },
    { value: 'share-pc', label: 'Share your PC' },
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
  let lastPrivate = null;
  const privateOn = (s = FC.state) => !!(s && s.settings && s.settings.privateMode);

  // A PC split into places (slots, hub v11): one person can never rent more than one place (slotCap).
  const capOf = (o) => {
    const c = o.cap && typeof o.cap === 'object' ? o.cap : {};
    const s = o.slotCap && typeof o.slotCap === 'object' ? o.slotCap : null;
    if (!s) return c;
    const out = Object.assign({}, c);
    for (const k of ['cores', 'ramGb', 'diskGb']) if (out[k] !== undefined && s[k] !== undefined) out[k] = Math.min(num(out[k]), num(s[k]));
    return out;
  };
  // A PC shared with more than one person at the same time (hub v11 places): "1 place left" only when one is left
  // (PCs with no free place are not listed).
  const placesText = (o) => (o.kind === 'minipc' && num(o.slots) > 1 && num(o.slotsFree) === 1 ? '1 place left' : '');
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

  // The last list of offers: My cart reads host names, graphics card names and the most you can pick from it.
  FC.offerById = (offerId) => (offerId ? offers.find((o) => o.offerId === offerId) || null : null);
  FC.loadOffers = () => (offers.length ? Promise.resolve() : load(false));
  const hostLabel = (o) => o.hostName || o.host || 'Host';

  function specText(o) {
    const c = capOf(o);
    if (o.kind === 'storage') return `${fmt.gb(c.gb)} free`;
    if (o.kind === 'gpu') return [o.gpuName || 'Graphics card', c.slots ? fmt.plural(num(c.slots), 'slot', 'slots') : ''].filter(Boolean).join(' · ');
    return [c.cores !== undefined ? fmt.plural(num(c.cores), 'core', 'cores') : '', c.ramGb !== undefined ? `${num(c.ramGb)} GB RAM` : '', c.diskGb !== undefined ? `${num(c.diskGb)} GB disk` : '', placesText(o)].filter(Boolean).join(' · ');
  }

  function haystack(o) {
    const words = [o.host, o.hostName, KIND_NAME[o.kind], o.gpuName, o.cpuModel, specText(o)];
    if (o.kind === 'minipc') words.push('mini-pc minipc cpu ram memory computer vm');
    if (o.kind === 'storage') words.push('storage disk files space');
    if (o.kind === 'gpu') words.push('gpu graphics card');
    if (o.fast) words.push('fast whpx');
    if (takesHours(o)) words.push('bonus hours');
    if (hasDesktop(o)) words.push('desktop ubuntu linux', ...FC.UBUNTUS.filter((u) => canPick(o, u.os)).map((u) => u.name.replace(/^Ubuntu /, '')));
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

  // The number boxes (Min cores ... Max credits/hour) open with the Filters button.
  function openNums(open) {
    show(t.fNums, open);
    t.fMore.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function numFilter(id, label, key, step) {
    const input = h('input', { class: 'text-input filter-num', type: 'number', id, min: '0', step: String(step || 1), placeholder: 'Any' });
    input.addEventListener('input', debounce(() => {
      f[key] = Math.max(0, num(input.value, 0));
      paint();
    }, 200));
    return { input, el: h('label', { class: 'filter-field', htmlFor: id }, h('span', { class: 'filter-label', text: label }), input) };
  }

  // ---------------------------------------------------------------- page: the two tabs
  // A small picture in front of each tab's word (the svg is aria-hidden, so the word stays the tab's name).
  function addIcons(el, id, icons) {
    for (const [value, name] of Object.entries(icons)) {
      const b = el.querySelector(`#${id}-${value}`);
      const svg = b ? FC.icon(name) : null;
      if (svg) b.prepend(h('span', { class: 'seg-icon' }, svg));
    }
  }
  // What each offer is, as a small coloured tile (PC, GPU or storage).
  const KIND_ICON = { minipc: 'cpu', gpu: 'gpu', storage: 'storage' };
  const kindIcon = (kind) => h('span', { class: 'kind-icon', data: { kind: kind || '' } }, FC.icon(KIND_ICON[kind] || 'server', 14));

  function mount(panel) {
    t.views = ui.segmented({ id: 'rent-view', label: 'Rent or share', options: VIEWS, value: view, onChange: (v) => setView(v) });
    t.views.el.classList.add('segmented-big');
    addIcons(t.views.el, 'rent-view', { market: 'cart', 'share-pc': 'share' });
    t.panes = {};
    for (const v of VIEWS) {
      const pane = h('div', { class: 'rent-pane', id: `rent-pane-${v.value}`, role: 'tabpanel', aria: { labelledby: `rent-view-${v.value}` } });
      t.views.el.querySelector(`#rent-view-${v.value}`).setAttribute('aria-controls', pane.id);
      t.panes[v.value] = pane;
    }
    mountMarket(t.panes.market);
    FC.views.sharePc.mount(t.panes['share-pc']);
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
    addIcons(t.cats.el, 'rent-cat', { all: 'list', cpu: 'cpu', ram: 'ram', gpu: 'gpu', storage: 'storage' });

    t.fOnline = ui.checkbox({ label: 'Online now', id: 'rent-f-online', checked: true, onChange: (v) => { f.online = v; paint(); } });
    t.fFast = ui.checkbox({ label: 'Fast', id: 'rent-f-fast', onChange: (v) => { f.fast = v; paint(); } });
    t.fCores = numFilter('rent-f-cores', 'Min cores', 'minCores');
    t.fRam = numFilter('rent-f-ram', 'Min RAM (GB)', 'minRam');
    t.fDisk = numFilter('rent-f-disk', 'Min storage (GB)', 'minDisk', 10);
    t.fPrice = numFilter('rent-f-price', 'Max credits/hour', 'maxPrice', 0.5);
    t.fNums = h('div', { class: 'filter-nums', id: 'rent-f-nums', hidden: true }, t.fCores.el, t.fRam.el, t.fDisk.el, t.fPrice.el);
    t.fMore = ui.button('Filters', { kind: 'soft', size: 'sm', icon: 'filter', id: 'rent-f-more', onClick: () => openNums(t.fNums.hidden) });
    t.fMore.classList.add('filter-more');
    t.fMore.setAttribute('aria-controls', t.fNums.id);
    t.fMore.setAttribute('aria-expanded', 'false');
    t.clear = h('button', { class: 'link-btn', type: 'button', id: 'rent-f-clear', text: 'Clear filters', on: { click: () => clearFilters() } });

    // How many hosts match: for screen readers only.
    t.count = h('div', { class: 'sr-only', id: 'rent-count', aria: { live: 'polite' } });
    t.recList = h('div', { class: 'recommended-list', id: 'rent-recommended-list' });
    t.rec = h('section', { class: 'recommended', id: 'rent-recommended', hidden: true },
      h('div', { class: 'recommended-head' }, h('span', { class: 'recommended-icon' }, FC.icon('sparkle')), h('h2', { class: 'recommended-title', text: 'Recommended' })),
      t.recList);
    t.list = h('div', { class: 'market', id: 'rent-results', role: 'table', aria: { label: 'Available hosts' } });
    t.head = h('div', { class: 'market-head', role: 'row' },
      h('span', { text: 'Host' }), h('span', { text: 'What you get' }), h('span', { class: 'col-num', text: 'Trust' }), h('span', { class: 'col-num', text: 'Price per hour' }), h('span'));
    t.msg = h('div', { class: 'offers-msg', hidden: true });
    t.skel = ui.skeleton(4, { chip: true, label: 'Looking for hosts…', id: 'rent-loading' });
    t.skel.hidden = true;
    const clearBtn = ui.button('Clear filters', { kind: 'soft', onClick: () => clearFilters() });
    t.empty = ui.empty({ icon: 'search', title: 'No hosts match', text: 'Try fewer filters.', actions: [clearBtn] });
    // Private mode on: the engine leaves out PCs that can only be reached on the direct line (they would see the IP).
    t.privNote = h('div', { class: 'market-note', id: 'rent-private-note', hidden: true },
      h('span', { text: 'Private mode is on, so you only see PCs you can reach without showing your IP. ' }),
      h('button', { class: 'link-btn', type: 'button', text: 'Settings', on: { click: () => FC.openSettings() } }));

    panel.append(
      h('div', { class: 'market-toolbar' }, searchBox, refresh),
      h('div', { class: 'market-cats' }, t.cats.el, t.count),
      h('div', { class: 'filter-bar', id: 'rent-filters' },
        h('div', { class: 'filter-checks' }, t.fOnline.el, t.fFast.el),
        t.fMore,
        t.clear,
        t.fNums),
      t.privNote,
      t.rec,
      h('div', { class: 'market-box' }, t.head, t.list, t.skel, t.msg),
      t.empty,
    );
    paint();
  }

  // "1.20 credits" (per hour; the column and the card say so). Storage is paid once: "2.00 credits per GB".
  function priceText(o) {
    if (o.kind === 'storage') return `${fmt.credits(gbPrice(pricesOf(o)))} per GB`;
    return `${fmt.credits(perHour(o))} credits`;
  }
  const recPriceText = (o) => (o.kind === 'storage' ? `${fmt.credits(gbPrice(pricesOf(o)))} credits per GB (paid once)` : `${priceText(o)} / hour`);

  // Hosts can let renters pay with Bonus hours (never for storage: credits only).
  const takesHours = (o) => !!o.acceptCashHours && o.kind !== 'storage';
  const HOURS_BADGE = ['Takes Bonus hours', 'blue'];
  // Mini-PCs that can start an Ubuntu (24.04, 26.04 or 26.10): it is ready there (starts in about a minute), or that PC
  // is getting it ready right now (the renter watches it get ready, free until it starts). FC.deskOf reads each one.
  const deskOf = (o, os) => (o.kind === 'minipc' ? FC.deskOf(o, os) : FC.deskOf(null, os));
  const canPick = (o, os) => {
    const d = deskOf(o, os);
    return d.ready || d.soon;
  };
  const desktopReady = (o) => FC.UBUNTUS.some((u) => deskOf(o, u.os).ready);
  const desktopSoon = (o) => !desktopReady(o) && FC.UBUNTUS.some((u) => deskOf(o, u.os).soon);
  const hasDesktop = (o) => desktopReady(o) || desktopSoon(o);
  const DESKTOP_BADGE = ['Ubuntu', 'grey'];
  const DESKTOP_SOON_BADGE = ['Ubuntu soon', 'grey'];
  // That host has Private mode on: this PC reaches it through Tor (slower).
  const TOR_BADGE = ['Private: slower', 'grey'];
  const desktopBadge = (o) => (desktopReady(o) ? badge(...DESKTOP_BADGE) : desktopSoon(o) ? badge(...DESKTOP_SOON_BADGE) : null);

  function trustBadge(o) {
    return h('span', { class: 'badge trust-badge', data: { tone: num(o.trust) > 0 ? 'blue' : 'grey' }, title: 'Trust Score for this kind of sharing' },
      FC.icon('star'), h('span', { class: 'num', text: String(num(o.trust)) }));
  }

  function createRec(o) {
    const btn = ui.button('Add to cart', { kind: 'primary', size: 'sm', icon: 'cart', data: { act: 'add' } });
    const el = h('div', { class: 'rec-card', data: { offer: o.offerId || '' } });
    btn.addEventListener('click', () => addToCart(el.fcOffer, btn));
    el.fcBtn = btn;
    return el;
  }

  function updateRec(el, o) {
    el.fcOffer = o;
    setCartButton(el.fcBtn, o);
    const sig = JSON.stringify([o.host, o.hostName, o.kind, o.trust, specText(o), perHour(o), takesHours(o), desktopReady(o), desktopSoon(o), !!o.viaTor]);
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;
    const name = `${hostLabel(o)} · ${KIND_NAME[o.kind] || 'Offer'}`;
    const tags = [desktopBadge(o), takesHours(o) ? badge(...HOURS_BADGE) : null, o.viaTor ? badge(...TOR_BADGE) : null].filter(Boolean);
    // (No null children here: replaceChildren would show the word "null".)
    el.replaceChildren(
      h('div', { class: 'rec-card-top' }, kindIcon(o.kind), h('span', { class: 'rec-card-host', text: name, title: name }), trustBadge(o)),
      h('span', { class: 'rec-card-spec', text: specText(o) }),
      ...(tags.length ? [h('span', { class: 'rec-card-tags' }, ...tags)] : []),
      h('div', { class: 'rec-card-bottom' }, h('span', { class: 'rec-card-price num', text: recPriceText(o) }), el.fcBtn));
  }

  function createRow() {
    const host = h('span', { class: 'market-host' });
    const kind = h('span', { class: 'market-kind' });
    const badges = h('span', { class: 'market-badges' });
    const spec = h('span', { class: 'market-spec' });
    const sub = h('span', { class: 'market-sub' });
    const rel = h('span', { class: 'col-num market-rel' });
    const price = h('span', { class: 'col-num market-price' });
    const add = ui.button('Add to cart', { kind: 'primary', size: 'sm', icon: 'cart', data: { act: 'add' } });
    // Renting one thing right away (and paying with Bonus hours) still works; the cart is the main way.
    const btn = h('button', { class: 'link-btn market-rent-now', type: 'button', text: 'Rent now', data: { act: 'rent' } });
    const kicon = h('span', { class: 'kind-icon' });
    const el = h('div', { class: 'market-row offer', role: 'row' },
      h('div', { class: 'market-cell market-cell-host' }, kicon, host, h('div', { class: 'market-line' }, kind, badges)),
      h('div', { class: 'market-cell' }, spec, sub),
      rel, price, h('div', { class: 'market-action' }, add, btn));
    el.fcRefs = { host, kind, badges, spec, sub, rel, price, btn, add, kicon };
    btn.addEventListener('click', () => openRentDialog(el.fcOffer));
    add.addEventListener('click', () => addToCart(el.fcOffer, add));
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
    setText(r.host, hostLabel(o));
    setText(r.kind, KIND_NAME[o.kind] || 'Offer');
    const iconName = KIND_ICON[o.kind] || 'server';
    if (r.kicon.dataset.icon !== iconName) {
      r.kicon.dataset.icon = iconName;
      // (No null children: replaceChildren would show the word "null".)
      r.kicon.replaceChildren(...[FC.icon(iconName, 14)].filter(Boolean));
    }
    if (r.kicon.dataset.kind !== (o.kind || '')) r.kicon.dataset.kind = o.kind || '';
    const key = `${online}|${!!o.fast}|${o.kind}|${takesHours(o)}|${desktopReady(o)}|${desktopSoon(o)}|${!!o.viaTor}`;
    if (r.badges.dataset.key !== key) {
      r.badges.dataset.key = key;
      const list = [online ? badge('Online', 'green') : badge('Offline', 'grey')];
      if (o.fast) list.push(badge('Fast', 'blue'));
      if (hasDesktop(o)) list.push(desktopBadge(o));
      if (takesHours(o)) list.push(badge(...HOURS_BADGE));
      if (o.viaTor) list.push(badge(...TOR_BADGE));
      r.badges.replaceChildren(...list);
    }
    setText(r.spec, specText(o));
    // The CPU's name shows in the Add to cart window, and when you point at the specs.
    const cpu = o.kind === 'minipc' ? String(o.cpuModel || '') : '';
    if (r.spec.title !== cpu) r.spec.title = cpu;
    setText(r.sub, o.kind === 'storage' ? 'Kept on 2 computers' : '');
    const relKey = `${num(o.trust)}`;
    if (r.rel.dataset.key !== relKey) {
      r.rel.dataset.key = relKey;
      r.rel.replaceChildren(trustBadge(o));
    }
    setText(r.price, priceText(o));
    r.btn.disabled = !online;
    show(r.btn, online);
    setCartButton(r.add, o);
    el.dataset.kind = o.kind || '';
    el.dataset.offer = o.offerId || '';
    el.classList.toggle('is-offline', !online);
  }

  function paint() {
    if (!t.list) return;
    show(t.privNote, privateOn());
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
    const nums = [f.minCores, f.minRam, f.minDisk, f.maxPrice].filter((v) => v > 0).length;
    ui.setLabel(t.fMore, nums ? `Filters (${nums})` : 'Filters');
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
    // My cart shows names and the most you can pick from this list.
    if (FC.tabs.cart && FC.state) FC.tabs.cart.update(FC.state);
  }

  // ---------------------------------------------------------------- Add to cart
  // PC = the brain (cores + memory + disk from one host), GPU, or storage. Only one PC fits in a cart.
  const CART_KIND = { minipc: 'pc', gpu: 'gpu', storage: 'storage' };
  const cartNow = () => (FC.cartOf ? FC.cartOf(FC.state) : { items: [] });
  const inCart = (o) => !!o.offerId && cartNow().items.some((it) => it.offerId === o.offerId);
  function setCartButton(btn, o) {
    const added = inCart(o);
    const online = o.online !== false;
    const label = added ? 'In your cart' : 'Add to cart';
    if (btn.dataset.state !== `${added}|${online}`) {
      btn.dataset.state = `${added}|${online}`;
      ui.setLabel(btn, label);
      btn.classList.toggle('btn-primary', !added);
      btn.classList.toggle('btn-soft', added);
      btn.classList.toggle('is-added', added);
      btn.title = added ? 'Open My cart' : online ? 'Add this to your cart' : 'This host is offline';
    }
    btn.disabled = !online && !added;
  }
  let cartSig = '';
  function cartChanged(s) {
    const sig = FC.cartOf ? FC.cartOf(s).items.map((it) => it.offerId).join(',') : '';
    if (sig === cartSig) return;
    cartSig = sig;
    paint();
  }

  async function addToCart(o, btn) {
    if (!o) return;
    if (!FC.requireAccount('Sign in to fill your cart.')) return;
    if (inCart(o)) {
      FC.goTab('cart');
      return;
    }
    const kind = CART_KIND[o.kind];
    if (!kind) return;
    if (kind === 'gpu') {
      await sendAdd({ offerId: o.offerId, kind }, btn);
      return;
    }
    if (kind === 'pc' && cartNow().items.some((it) => it.kind === 'pc')) {
      const ok = await FC.confirm({
        title: 'Replace the PC in your cart?',
        text: 'The brain (CPU) and the memory (RAM) of a computer have to be in the same PC. So your cart can have only one PC.',
        yes: 'Replace it',
        no: 'Keep the old one',
      });
      if (!ok) return;
    }
    openAddDialog(o, kind);
  }

  async function sendAdd(params, btn) {
    try {
      await ui.busy(btn, () => FC.call('cart.add', params), 'Adding…');
    } catch (_) {
      return false;
    }
    FC.toast('success', 'Added to your cart.');
    return true;
  }

  const gbPrice = (p) => (p.storageGb !== undefined ? num(p.storageGb) : p.storageGbDay !== undefined ? num(p.storageGbDay) * 10 : 2);

  // How much of this host's PC (or how much storage) goes into the cart.
  function openAddDialog(o, kind) {
    const c = capOf(o);
    const p = pricesOf(o);
    const steps = FC.cartSteps || { RAM_STEPS, DISK_STEPS, GB_STEPS };
    const est = h('div', { class: 'estimate', id: 'cart-add-estimate' });
    const body = h('div', { class: 'form rent-form' });
    let params;
    let title;
    if (kind === 'pc') {
      title = `Add a PC from ${hostLabel(o)}`;
      const coreList = [];
      for (let i = 1; i <= Math.max(1, Math.floor(num(c.cores, 1))); i++) coreList.push(i);
      const ramList = (FC.cartChoices || ((l) => l))(steps.RAM_STEPS, Math.max(1, Math.floor(num(c.ramGb, 1))));
      const diskList = (FC.cartChoices || ((l) => l))(steps.DISK_STEPS, Math.max(1, Math.floor(num(c.diskGb, 10))));
      // Start from the whole package the host offers, like the Rent window; the renter can pick less. (It started at
      // 4 cores, 8 GB and 40 GB before: a host sharing 18 cores, 16 GB and 120 GB looked like it shared less, 9 Dec 2026.)
      const last = (l) => l[l.length - 1];
      const cores = selectRow('cart-add-cores', 'Cores (the brain)', coreList, '', last(coreList));
      const ram = selectRow('cart-add-ram', 'Memory', ramList, 'GB', last(ramList));
      const disk = selectRow('cart-add-disk', 'Disk', diskList, 'GB', last(diskList));
      const calc = () => {
        const need = { cores: num(cores.sel.value), ramGb: num(ram.sel.value), diskGb: num(disk.sel.value) };
        const v = num(p.cpuCoreHour) * need.cores + num(p.ramGbHour) * need.ramGb + (num(p.diskGbDay) * need.diskGb) / 24;
        setText(est, `About ${fmt.credits(v)} credits per hour`);
        params = Object.assign({ offerId: o.offerId, kind }, need);
      };
      for (const s of [cores.sel, ram.sel, disk.sel]) s.addEventListener('change', calc);
      calc();
      body.append(
        h('p', { class: 'dialog-note', text: [o.cpuModel, specText(o)].filter(Boolean).join(' · ') }),
        h('p', { class: 'dialog-note', text: 'This is the brain (CPU), the memory (RAM) and the disk of your computer.' }),
        cores.el, ram.el, disk.el, est);
    } else {
      title = 'Add storage';
      const list = (FC.cartChoices || ((l) => l))(steps.GB_STEPS, Math.max(5, Math.floor(num(c.gb, 10))));
      const amount = selectRow('cart-add-gb', 'How much', list, 'GB', pickDefault(list, 10));
      const calc = () => {
        const gb = num(amount.sel.value);
        setText(est, `${fmt.credits(gbPrice(p) * gb)} credits, paid once`);
        params = { offerId: o.offerId, kind, gb };
      };
      amount.sel.addEventListener('change', calc);
      calc();
      body.append(h('p', { class: 'dialog-note', text: 'Your files are kept on 2 computers, so they stay safe if one goes offline.' }), amount.el, est);
    }
    FC.dialog({
      title,
      body,
      className: 'dialog-small dialog-rent dialog-cart-add',
      actions: [
        { label: 'Cancel', kind: 'soft', value: false, id: 'cart-add-cancel' },
        { label: 'Add to cart', kind: 'primary', value: true, id: 'cart-add-confirm', icon: 'cart', onClick: (b) => sendAdd(params, b) },
      ],
    });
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

  // "What kind of PC?" A terminal, or one of the Ubuntu desktops (each needs 2 GB of RAM or more, on a PC that has that
  // Ubuntu ready or is getting it ready right now: then the renter watches it get ready, free until it starts).
  const UBUNTU_MIN_RAM = 2;
  const OS_SUB = {
    terminal: 'A command line. Small and fast.',
    ubuntu: 'A desktop with Firefox. Starts the fastest.',
    ubuntu2604: 'The newest, with long support. Updates until 2031.',
    ubuntu2610: 'The very newest. Updates until mid-2027.',
  };
  // Why an Ubuntu can't be picked on this offer, or what happens when it is picked while it gets ready ('' = it is ready).
  function ubuntuNote(o, os, fits) {
    const name = FC.osName(os);
    const d = deskOf(o, os);
    if (!fits) return `This host does not have the ${UBUNTU_MIN_RAM} GB of RAM Ubuntu needs.`;
    if (d.ready) return '';
    if (d.soon) {
      const pct = d.pct === null ? '' : ` (${Math.floor(d.pct)}%)`;
      return `This PC is getting ${name} ready${pct}. You can pick it: you watch it get ready, and it's free until your computer starts.`;
    }
    if (d.state === 'idle') return `This PC gets ${name} ready later. Pick another one for now.`;
    return `This PC can't run ${name} right now. Pick another one, or another PC.`;
  }
  function osRow(maxRam, o) {
    const make = (value, title, sub, disabled) => {
      const input = h('input', { class: 'os-input', type: 'radio', name: 'rent-os', id: `rent-os-${value}`, value });
      input.disabled = !!disabled;
      const el = h('label', { class: 'os-choice', htmlFor: `rent-os-${value}`, data: { os: value } }, input,
        h('span', { class: 'os-texts' }, h('span', { class: 'os-title', text: title }), h('span', { class: 'os-sub', text: sub })));
      if (disabled) el.classList.add('is-disabled');
      return { input, el };
    };
    const fits = maxRam >= UBUNTU_MIN_RAM;
    const choices = [make('terminal', 'Terminal', OS_SUB.terminal)];
    for (const u of FC.UBUNTUS) {
      const note = ubuntuNote(o, u.os, fits);
      choices.push(make(u.os, u.name, note || OS_SUB[u.os], !fits || !canPick(o, u.os)));
    }
    choices[0].input.checked = true;
    const el = h('fieldset', { class: 'os-row', id: 'rent-os' },
      h('legend', { class: 'field-label', text: 'What kind of PC?' }),
      h('div', { class: 'os-choices' }, ...choices.map((c) => c.el)));
    const inputs = choices.map((c) => c.input);
    return { el, inputs, get: () => (inputs.find((i) => i.checked && !i.disabled) || inputs[0]).value };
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
      const osPick = osRow(last(ramList), o);
      const ramNote = h('p', { class: 'dialog-note', id: 'rent-ram-note', hidden: true });
      const calc = () => {
        // Every Ubuntu needs 2 GB of RAM or more: smaller amounts can't be picked, and a smaller pick goes up to 2 GB.
        const ubuntu = FC.isDesktopOs(osPick.get());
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
        setText(est, `${fmt.credits(gbPrice(p) * gb)} credits, paid once`);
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
    // The share tab is kept up to date even when hidden, so switching to it is instant.
    update(s) {
      cartChanged(s);
      // Private mode turned on or off: the engine lists other PCs now, so load the list again.
      const priv = privateOn(s);
      if (priv !== lastPrivate) {
        const changed = lastPrivate !== null;
        lastPrivate = priv;
        if (t.privNote) show(t.privNote, priv);
        if (changed && visible) load(false);
      }
      for (const v of [FC.views.sharePc]) {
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
