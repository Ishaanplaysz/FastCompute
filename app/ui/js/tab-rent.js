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
  const f = { q: '', cat: 'all', online: true, fast: false, favorites: false, minCores: 0, minRam: 0, minDisk: 0, maxPrice: 0 };
  let favoriteKey = null;
  let favorites = new Set();
  let offers = [];
  let state = 'loading';
  let visible = false;
  let polling = false;
  let timer = 0;
  let lastPrivate = null;
  let lastSignedIn = null;
  // View only (hub v15, state.rentShareBlocked): this version can't rent any more. The buttons stay, turned off.
  const viewOnly = (s = FC.state) => !!(s && s.rentShareBlocked);
  const RENT_OFF = 'Update FastCompute to rent again.';
  let lastViewOnly = null;

  // A PC split into places (slots, hub v11): one person can never rent more than one place (slotCap).
  // Whole numbers, because only whole cores and GB can be rented: the row says the size both windows start with.
  const capOf = (o) => {
    const out = Object.assign({}, o.cap && typeof o.cap === 'object' ? o.cap : {});
    const s = o.slotCap && typeof o.slotCap === 'object' ? o.slotCap : {};
    for (const k of ['cores', 'ramGb', 'diskGb']) {
      if (out[k] !== undefined) out[k] = Math.floor(s[k] === undefined ? num(out[k]) : Math.min(num(out[k]), num(s[k])));
    }
    return out;
  };
  // A PC shared with more than one person at the same time (hub v11 places): "1 place left" only when one is left
  // (PCs with no free place are not listed).
  const placesText = (o) => (o.kind === 'minipc' && num(o.slots) > 1 && num(o.slotsFree) === 1 ? '1 place left' : '');
  const pricesOf = (o) => (o.prices && typeof o.prices === 'object' ? o.prices : {});
  // The whole PC of an offer: the size in its row, and the size both windows start with.
  const wholePc = (o) => {
    const c = capOf(o);
    return { cores: Math.max(1, num(c.cores, 1)), ramGb: Math.max(1, num(c.ramGb, 1)), diskGb: Math.max(1, num(c.diskGb, 10)) };
  };
  // Credits per hour for a PC of this size. The rows, the cards and both windows all use this one sum, so they show the
  // same price. (The hub's estPerHour is the price of one small PC, not of the PC in the row.)
  const pcPerHour = (p, size) => num(p.cpuCoreHour) * size.cores + num(p.ramGbHour) * size.ramGb + (num(p.diskGbDay) * size.diskGb) / 24;
  const gpuMinute = (o) => num(pricesOf(o).gpuMinute ?? num(o.estPerHour) / 60);
  // For the order of the list and the hourly filter. (Storage: one GB over its 30-day term.)
  function perHour(o) {
    if (o.free) return 0;
    if (o.kind === 'storage') return gbPrice(pricesOf(o)) / (30 * 24);
    if (o.kind === 'gpu') return gpuMinute(o) * 60;
    return pcPerHour(pricesOf(o), wholePc(o));
  }
  // Prices show two decimals, and four when they are very small.
  const neat = (v, small = 0.1) => Number(num(v).toFixed(v < small ? 4 : 2));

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

  // The public device alias is shared by all its offers. A display name can change.
  const favoritesFor = (s) => s.user?.id ? `fc.favoriteHosts.${s.hub.mode}.${s.user.id}` : null;
  function loadFavorites(key) {
    favoriteKey = key;
    favorites = new Set();
    if (key) {
      try {
        const saved = JSON.parse(localStorage.getItem(key) || '[]');
        if (!Array.isArray(saved) || !saved.every((x) => typeof x === 'string')) throw new Error('Invalid favorites');
        favorites = new Set(saved);
      } catch (e) {
        FC.toast('warn', 'Could not read your favorite hosts on this PC.');
      }
    }
    f.favorites = false;
    t.fFavorites.set(false);
    show(t.fFavorites.el, !!key);
  }

  function favoriteButton(row) {
    return h('button', { type: 'button', class: 'icon-btn icon-btn-sm host-favorite', data: { act: 'favorite' }, on: {
      click: () => {
        const host = row.fcOffer.host;
        if (!favoriteKey || favoriteKey !== favoritesFor(FC.state) || !host) {
          FC.toast('warn', 'Sign in and refresh the host list first.');
          return;
        }
        const next = new Set(favorites);
        if (next.has(host)) next.delete(host);
        else next.add(host);
        try {
          if (next.size) localStorage.setItem(favoriteKey, JSON.stringify([...next]));
          else localStorage.removeItem(favoriteKey);
        } catch (e) {
          FC.toast('warn', 'Could not save your favorite hosts on this PC.');
          return;
        }
        favorites = next;
        paint();
        if (!row.isConnected) t.fFavorites.input.focus();
      },
    } }, FC.icon('heart'));
  }

  function updateFavorite(btn, o) {
    show(btn, !!favoriteKey && !!o.host);
    const saved = favorites.has(o.host);
    btn.setAttribute('aria-pressed', String(saved));
    btn.setAttribute('aria-label', `Favorite host: ${hostLabel(o)}`);
    btn.title = saved ? `Remove ${hostLabel(o)} from favorites` : `Save ${hostLabel(o)} to favorites`;
  }

  function specText(o) {
    const c = capOf(o);
    if (o.kind === 'storage') return `${fmt.gb(c.gb)} free`;
    if (o.kind === 'gpu') return [o.gpuName || 'Graphics card', o.blender && `Blender preview (${o.blender})`,
      c.slots ? fmt.plural(num(c.slots), 'slot', 'slots') : ''].filter(Boolean).join(' · ');
    return [c.cores !== undefined ? fmt.plural(num(c.cores), 'core', 'cores') : '', c.ramGb !== undefined ? `${num(c.ramGb)} GB RAM` : '', c.diskGb !== undefined ? `${num(c.diskGb)} GB disk` : '', placesText(o)].filter(Boolean).join(' · ');
  }

  function haystack(o) {
    const words = [o.host, o.hostName, KIND_NAME[o.kind], o.gpuName, o.cpuModel, specText(o)];
    if (o.kind === 'minipc') words.push('mini-pc minipc cpu ram memory computer vm');
    if (o.kind === 'storage') words.push('storage disk files space');
    if (o.kind === 'gpu') words.push('gpu graphics card');
    if (o.free) words.push('free');
    if (o.friendOnly) words.push('friend shared with you');
    if (o.fast) words.push('fast whpx');
    if (takesHours(o)) words.push('bonus hours');
    if (hasDesktop(o)) words.push('desktop');
    if (FC.UBUNTUS.some((u) => canStartServer(o, u.os))) words.push('server');
    for (const u of FC.UBUNTUS) if (canPick(o, u.os)) words.push('linux', u.name);
    words.push(o.online === false ? 'offline' : 'online');
    return words.filter(Boolean).join(' ').toLowerCase();
  }

  function matches(o) {
    if (f.cat === 'cpu' || f.cat === 'ram') {
      if (o.kind !== 'minipc') return false;
    } else if (f.cat !== 'all' && o.kind !== f.cat) return false;
    if (f.online && o.online === false) return false;
    if (f.fast && !o.fast) return false;
    if (f.favorites && !favorites.has(o.host)) return false;
    const c = capOf(o);
    if (f.minCores && !(o.kind === 'minipc' && num(c.cores) >= f.minCores)) return false;
    if (f.minRam && !(o.kind === 'minipc' && num(c.ramGb) >= f.minRam)) return false;
    if (f.minDisk && !(num(o.kind === 'storage' ? c.gb : c.diskGb) >= f.minDisk)) return false;
    if (f.maxPrice && neat(perHour(o)) > f.maxPrice) return false;
    const q = f.q.trim().toLowerCase();
    if (q) {
      if (q === 'free' && !o.free) return false;
      const hay = haystack(o);
      for (const word of q.split(/\s+/)) if (!hay.includes(word.replace(/^#/, ''))) return false;
    }
    return true;
  }

  function sorted(list) {
    const by = (fn) => list.slice().sort((a, b) => (b.online !== false) - (a.online !== false)
      || Number(!!b.friendOnly) - Number(!!a.friendOnly) || fn(a, b));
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
    return !!(f.q || f.fast || f.favorites || f.minCores || f.minRam || f.minDisk || f.maxPrice || !f.online);
  }

  function clearFilters() {
    Object.assign(f, { q: '', online: true, fast: false, favorites: false, minCores: 0, minRam: 0, minDisk: 0, maxPrice: 0 });
    t.search.value = '';
    t.fOnline.set(true);
    t.fFast.set(false);
    t.fFavorites.set(false);
    for (const n of [t.fCores, t.fRam, t.fDisk, t.fPrice]) {
      n.input.value = '';
      n.input.removeAttribute('aria-invalid');
    }
    paint();
  }

  // The number boxes (Min cores ... Max credits/hour) open with the Filters button.
  function openNums(open) {
    show(t.fNums, open);
    t.fMore.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  // (Text boxes, like the prices: a number box turns "1,5" into 15. No number: a red box, and no filter.)
  function numFilter(id, label, key) {
    const input = h('input', { class: 'text-input filter-num', type: 'text', inputMode: 'decimal', autocomplete: 'off', id, placeholder: 'Any' });
    input.addEventListener('input', debounce(() => {
      const v = input.value.trim() ? FC.readNumber(input.value) : 0;
      if (v === null) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
      f[key] = v || 0;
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

  // ---------------------------------------------------------------- Rent: the marketplace
  function mountMarket(panel) {
    t.search = h('input', { class: 'text-input search-input', type: 'search', id: 'rent-search', placeholder: 'Search hosts, CPUs, GPUs…', autocomplete: 'off', aria: { label: 'Search' } });
    t.search.spellcheck = false;
    t.search.addEventListener('input', debounce(() => {
      f.q = t.search.value;
      paint();
    }, 120));
    const refresh = ui.button('Refresh', { kind: 'soft', icon: 'refresh', id: 'rent-refresh' });
    let updated = 0;
    refresh.addEventListener('click', async () => {
      if (!FC.requireAccount('Sign in to rent computer power.')) return;
      clearTimeout(updated);
      ui.setLabel(refresh, 'Refresh');
      // (Half a second at least: a list that comes at once looked like a button that does nothing.)
      const done = await ui.busy(refresh, async () => (await Promise.all([load(true), new Promise((r) => setTimeout(r, 500))]))[0], 'Refreshing…');
      if (!done) return;
      ui.setLabel(refresh, 'Updated just now');
      updated = setTimeout(() => ui.setLabel(refresh, 'Refresh'), 2500);
    });
    const searchBox = h('div', { class: 'search-box' }, h('span', { class: 'search-icon' }, FC.icon('search')), t.search);
    t.cats = ui.segmented({ id: 'rent-cat', label: 'Category', options: CATS, value: f.cat, onChange: (v) => {
      f.cat = v;
      paint();
    } });
    addIcons(t.cats.el, 'rent-cat', { all: 'list', cpu: 'cpu', ram: 'ram', gpu: 'gpu', storage: 'storage' });

    t.fOnline = ui.checkbox({ label: 'Online now', id: 'rent-f-online', checked: true, onChange: (v) => { f.online = v; paint(); } });
    t.fFast = ui.checkbox({ label: 'Fast', id: 'rent-f-fast', onChange: (v) => { f.fast = v; paint(); } });
    t.fFavorites = ui.checkbox({ label: 'Favorites', id: 'rent-f-favorites', onChange: (v) => { f.favorites = v; paint(); } });
    t.fFavorites.el.hidden = true;
    t.fCores = numFilter('rent-f-cores', 'Min cores', 'minCores');
    t.fRam = numFilter('rent-f-ram', 'Min RAM (GB)', 'minRam');
    t.fDisk = numFilter('rent-f-disk', 'Min storage (GB)', 'minDisk');
    t.fPrice = numFilter('rent-f-price', 'Max credits/hour', 'maxPrice');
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
      h('span', { text: 'Host' }), h('span', { text: 'What you get' }), h('span', { class: 'col-num', text: 'Trust' }), h('span', { class: 'col-num', text: 'Price' }), h('span'));
    t.msg = h('div', { class: 'offers-msg', hidden: true });
    t.skel = ui.skeleton(4, { chip: true, label: 'Looking for hosts…', id: 'rent-loading' });
    t.skel.hidden = true;
    const clearBtn = ui.button('Clear filters', { kind: 'soft', onClick: () => clearFilters() });
    t.empty = ui.empty({ icon: 'search', title: 'No hosts match', text: 'Try fewer filters.', actions: [clearBtn] });
    t.signedOut = ui.empty({
      icon: 'user', title: 'Sign in to rent', text: `Sign in to see the PCs you can rent. ${FC.welcomeGift}`,
      actions: [ui.button('Sign in', { kind: 'primary', id: 'rent-sign-in', onClick: () => FC.showRegisterPrompt() })],
    });
    t.signedOut.hidden = true;
    for (const el of [t.list, t.recList]) el.addEventListener('pointerdown', pressDown);
    for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, pressUp, true);
    // Private mode on: the engine leaves out PCs that can only be reached on the direct line (they would see the IP).
    t.privNote = h('div', { class: 'market-note', id: 'rent-private-note', hidden: true },
      h('span', { text: 'Private mode is on, so you only see PCs you can reach without showing your IP. ' }),
      h('button', { class: 'link-btn', type: 'button', text: 'Settings', on: { click: () => FC.openSettings() } }));
    t.gpuNote = h('div', { class: 'market-note', id: 'rent-gpu-note', text: FC.gpuBillingNote, hidden: true });

    panel.append(
      h('div', { class: 'market-toolbar' }, searchBox, refresh),
      h('div', { class: 'market-cats' }, t.cats.el, t.count),
      h('div', { class: 'filter-bar', id: 'rent-filters' },
        h('div', { class: 'filter-checks' }, t.fOnline.el, t.fFast.el, t.fFavorites.el),
        t.fMore,
        t.clear,
        t.fNums),
      t.privNote,
      t.gpuNote,
      t.rec,
      h('div', { class: 'market-box' }, t.head, t.list, t.skel, t.msg),
      t.empty,
      t.signedOut,
    );
    paint();
  }

  const gpuMinuteText = (o) => fmt.price(neat(gpuMinute(o), 1)); // (small prices: four decimals below 1)
  function priceText(o) {
    if (o.free) return o.friendOnly ? 'Free · shared with you' : 'Free';
    if (o.kind === 'storage') return `${fmt.price(neat(gbPrice(pricesOf(o))))} credits per GB`;
    if (o.kind === 'gpu') return `${gpuMinuteText(o)} credits per minute`;
    return `${fmt.price(neat(perHour(o)))} credits per hour`;
  }
  const recPriceText = (o) => o.kind === 'storage' && !o.free ? `${priceText(o)} per copy every 30 days` : priceText(o);

  // Hosts can let renters pay with Bonus hours (never for storage: credits only).
  const takesHours = (o) => !!o.acceptCashHours && o.kind !== 'storage';
  const HOURS_BADGE = ['Takes Bonus hours', 'blue'];
  const APPROVAL_BADGE = ['Host approval', 'amber'];
  // Mini-PCs that can start an Ubuntu (26.04 or 26.10): it is ready there (starts in about a minute), or that PC
  // is getting it ready right now (the renter watches it get ready, free until it starts). FC.deskOf reads each one.
  const deskOf = (o, os) => (o.kind === 'minipc' ? FC.deskOf(o, os, capOf(o).ramGb) : FC.deskOf(null, os));
  const canStartServer = (o, os) => {
    const s = FC.serverOf(o, os);
    return s.ready || s.soon;
  };
  const canPick = (o, os) => {
    const d = deskOf(o, os);
    return canStartServer(o, os) || (num(capOf(o).ramGb) >= DESKTOP_MIN_RAM && (d.ready || d.soon));
  };
  const desktopReady = (o) => FC.UBUNTUS.some((u) => deskOf(o, u.os).ready);
  const desktopSoon = (o) => !desktopReady(o) && FC.UBUNTUS.some((u) => deskOf(o, u.os).soon);
  const hasDesktop = (o) => desktopReady(o) || desktopSoon(o);
  const DESKTOP_BADGE = ['Ubuntu', 'grey'];
  const DESKTOP_SOON_BADGE = ['Ubuntu soon', 'grey'];
  const TOR_BADGE = ['Tor: slower', 'grey'];
  const CARD_BADGE = ['With graphics card', 'blue']; // a PC that can have its real graphics card inside right now
  const cardReady = (o) => FC.cardChoice(o, num(capOf(o).ramGb))?.why === '';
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
    el.fcFavorite = favoriteButton(el);
    return el;
  }

  function updateRec(el, o) {
    el.fcOffer = o;
    const reason = setCartButton(el.fcBtn, o);
    updateFavorite(el.fcFavorite, o);
    const sig = JSON.stringify([o.host, o.hostName, o.kind, o.trust, specText(o), recPriceText(o), takesHours(o), o.requireApproval, desktopReady(o), desktopSoon(o), !!o.viaTor, cardReady(o), reason]);
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;
    const name = `${hostLabel(o)} · ${KIND_NAME[o.kind] || 'Offer'}`;
    const tags = [desktopBadge(o), cardReady(o) ? badge(...CARD_BADGE) : null, o.requireApproval ? badge(...APPROVAL_BADGE) : null,
      takesHours(o) ? badge(...HOURS_BADGE) : null, o.viaTor ? badge(...TOR_BADGE) : null].filter(Boolean);
    // (No null children here: replaceChildren would show the word "null".)
    el.replaceChildren(
      h('div', { class: 'rec-card-top' }, kindIcon(o.kind), h('span', { class: 'rec-card-host', text: name, title: name }), trustBadge(o), el.fcFavorite),
      h('span', { class: 'rec-card-spec', text: specText(o) }),
      ...(reason ? [h('span', { class: 'market-sub', text: reason })] : []),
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
    const favorite = favoriteButton(el);
    host.after(favorite);
    el.fcRefs = { host, kind, badges, spec, sub, rel, price, btn, add, kicon, favorite };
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
    updateFavorite(r.favorite, o);
    setText(r.kind, KIND_NAME[o.kind] || 'Offer');
    const iconName = KIND_ICON[o.kind] || 'server';
    if (r.kicon.dataset.icon !== iconName) {
      r.kicon.dataset.icon = iconName;
      // (No null children: replaceChildren would show the word "null".)
      r.kicon.replaceChildren(...[FC.icon(iconName, 14)].filter(Boolean));
    }
    if (r.kicon.dataset.kind !== (o.kind || '')) r.kicon.dataset.kind = o.kind || '';
    const key = `${online}|${!!o.fast}|${o.kind}|${takesHours(o)}|${!!o.requireApproval}|${desktopReady(o)}|${desktopSoon(o)}|${!!o.viaTor}|${cardReady(o)}`;
    if (r.badges.dataset.key !== key) {
      r.badges.dataset.key = key;
      const list = [online ? badge('Online', 'green') : badge('Offline', 'grey')];
      if (o.fast) list.push(badge('Fast', 'blue'));
      if (hasDesktop(o)) list.push(desktopBadge(o));
      if (cardReady(o)) list.push(badge(...CARD_BADGE));
      if (o.requireApproval) list.push(badge(...APPROVAL_BADGE));
      if (takesHours(o)) list.push(badge(...HOURS_BADGE));
      if (o.viaTor) list.push(badge(...TOR_BADGE));
      r.badges.replaceChildren(...list);
    }
    setText(r.spec, specText(o));
    // The CPU's name shows in the Add to cart window, and when you point at the specs.
    const cpu = o.kind === 'minipc' ? String(o.cpuModel || '') : '';
    if (r.spec.title !== cpu) r.spec.title = cpu;
    const relKey = `${num(o.trust)}`;
    if (r.rel.dataset.key !== relKey) {
      r.rel.dataset.key = relKey;
      r.rel.replaceChildren(trustBadge(o));
    }
    setText(r.price, priceText(o));
    const off = !online || viewOnly();
    r.btn.disabled = off;
    if (r.btn.title !== (online && off ? RENT_OFF : '')) r.btn.title = online && off ? RENT_OFF : '';
    show(r.btn, online && !o.requireApproval);
    const reason = setCartButton(r.add, o);
    setText(r.sub, o.kind === 'storage' && !o.free ? 'Per copy, every 30 days' : reason);
    el.dataset.kind = o.kind || '';
    el.dataset.offer = o.offerId || '';
    el.classList.toggle('is-offline', !online);
  }

  // Favorites belong to the host, but even identical cards from that host are separate offers.
  const offerKey = (o) => o.offerId || (o.kind === 'gpu' ? `gpu|${offers.indexOf(o)}` : `${o.host}|${o.kind}`);

  // A redraw can move the button somebody is pressing, and then the browser drops the click. So redraws nobody asked for
  // (a new list came, the cart changed) wait until the button is up again, but never longer than 3 s.
  const press = { until: 0, waiting: false, timer: 0 };
  function repaint() {
    clearTimeout(press.timer);
    const left = press.until - Date.now();
    press.waiting = left > 0;
    if (press.waiting) press.timer = setTimeout(repaint, left);
    else paint();
  }
  const pressDown = () => { press.until = Date.now() + 3000; };
  function pressUp() {
    press.until = 0;
    if (press.waiting) setTimeout(repaint, 0); // (the click comes first)
  }

  function paint() {
    if (!t.list) return;
    show(t.privNote, FC.privateModeOn());
    const list = sorted(offers.filter(matches));
    show(t.gpuNote, list.some((o) => o.kind === 'gpu'));
    FC.syncList(t.list, list, offerKey, createRow, updateRow);
    const recs = recommended(list);
    FC.syncList(t.recList, recs, offerKey, createRec, updateRec);
    show(t.rec, recs.length > 0);
    setText(t.count, state === 'ready' || offers.length ? `${list.length} available` : '');
    // Signed out, the hub gives no list: that is not a broken connection.
    const signIn = !offers.length && !!FC.state && !FC.state.user;
    show(t.signedOut, signIn);
    let msg = '';
    if (signIn) msg = '';
    else if (state === 'loading' && !offers.length) msg = 'Looking for hosts…';
    else if (state === 'error' && !offers.length) msg = "Couldn't load hosts. Check your connection and press Refresh.";
    // While the first list loads: grey placeholder rows instead of a sentence.
    const loading = !signIn && state === 'loading' && !offers.length;
    show(t.skel, loading);
    setText(t.msg, loading ? '' : msg);
    show(t.msg, !!msg && !loading);
    const nothing = !signIn && !msg && !list.length;
    if (nothing) {
      setText(t.empty.querySelector('.empty-title'), f.favorites ? 'No matching favorites' : 'No hosts match');
      setText(t.empty.querySelector('.empty-text'), f.favorites
        ? favorites.size ? 'Check your filters or try again when a saved host is available.' : 'Press the heart next to a host to save it here.'
        : 'Try fewer filters.');
    }
    show(t.empty, nothing);
    show(t.head, list.length > 0);
    show(t.list.parentElement, !nothing && !signIn);
    show(t.clear, filtersActive());
    const nums = [f.minCores, f.minRam, f.minDisk, f.maxPrice].filter((v) => v > 0).length;
    ui.setLabel(t.fMore, nums ? `Filters (${nums})` : 'Filters');
  }

  let loadSeq = 0;
  // Resolves to true when the list on the page is the new one.
  async function load(loud) {
    const my = ++loadSeq;
    let next = null;
    try {
      const res = await FC.call('market.list', { kind: 'all', limit: 50 }, { quiet: !loud });
      next = Array.isArray(res) ? res.filter((o) => o && typeof o === 'object') : [];
    } catch (_) {
      next = null;
    }
    if (my !== loadSeq) return false; // a newer load is on its way
    if (next) {
      offers = next;
      state = 'ready';
    } else state = 'error';
    repaint();
    // My cart shows names and the most you can pick from this list.
    if (FC.tabs.cart && FC.state) FC.tabs.cart.update(FC.state);
    return !!next;
  }

  // ---------------------------------------------------------------- Add to cart
  // PC = the brain (cores + memory + disk from one host), GPU, or storage. Only one PC fits in a cart.
  const CART_KIND = { minipc: 'pc', gpu: 'gpu', storage: 'storage' };
  const cartNow = () => (FC.cartOf ? FC.cartOf(FC.state) : { items: [] });
  const inCart = (o) => !!o.offerId && cartNow().items.some((it) => it.offerId === o.offerId && it.use !== 'os');
  const addingGpus = new Set();
  function gpuReason(o) {
    if (o.kind !== 'gpu') return '';
    const pending = addingGpus.has(o.offerId) || (addingGpus.size && FC.state?.multiGpu !== true);
    return FC.gpuCartReason(FC.state, o) || (pending ? 'Adding a GPU…' : '');
  }
  function setCartButton(btn, o) {
    const added = !o.requireApproval && inCart(o);
    const online = o.online !== false;
    const locked = viewOnly();
    const reason = gpuReason(o);
    const label = o.requireApproval ? 'Ask host' : added ? 'In your cart' : 'Add to cart';
    const sig = `${label}|${online}|${locked}|${reason}`;
    if (btn.dataset.state !== sig) {
      btn.dataset.state = sig;
      btn.dataset.act = o.requireApproval ? 'ask' : 'add';
      const icon = btn.querySelector('.btn-icon');
      if (icon) show(icon, !o.requireApproval);
      ui.setLabel(btn, label);
      btn.classList.toggle('btn-primary', !added);
      btn.classList.toggle('btn-soft', added);
      btn.classList.toggle('is-added', added);
      btn.title = reason || (added ? 'Open My cart' : locked ? RENT_OFF : !online ? 'This host is offline'
        : o.requireApproval ? 'Request this PC on its own, without a cart' : 'Add this to your cart');
    }
    btn.disabled = !!reason || ((!online || locked) && !added);
    return reason;
  }
  let cartSig = '';
  function cartChanged(s) {
    const sig = JSON.stringify([s.multiGpu === true, FC.cartOf?.(s).items.map((it) => [it.kind, it.offerId])]);
    if (sig === cartSig) return;
    cartSig = sig;
    repaint();
  }

  async function addToCart(o, btn) {
    if (!o) return;
    if (o.requireApproval) return openRentDialog(o);
    if (!FC.requireAccount('Sign in to fill your cart.')) return;
    const reason = gpuReason(o);
    if (reason) {
      FC.toast('info', reason);
      return;
    }
    if (inCart(o)) {
      FC.goTab('cart');
      return;
    }
    if (viewOnly()) {
      FC.toast('info', RENT_OFF);
      return;
    }
    const kind = CART_KIND[o.kind];
    if (!kind) return;
    if (kind === 'gpu') {
      // The same GPU can be clicked in Recommended and the full list before the next cart update.
      addingGpus.add(o.offerId);
      try {
        await sendAdd({ offerId: o.offerId, kind }, btn);
      } finally {
        addingGpus.delete(o.offerId);
        delete btn.dataset.state;
        paint();
      }
      return;
    }
    if (kind === 'pc' && cartNow().items.some((it) => it.kind === 'pc')) {
      const ok = await FC.confirm({
        title: 'Replace the PC in your cart?',
        text: 'The brain (CPU) and the RAM of a computer have to be in the same PC. So your cart can have only one PC.',
        yes: 'Replace it',
        no: 'Keep the old one',
      });
      if (!ok) return;
    }
    if (kind === 'storage') openStorage(o, true);
    else openAddDialog(o, kind);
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

  const withCopy = (perHour) => perHour * (1 + FC.BACKUP.copyExtra / 100);
  const gbPrice = (p) => (p.storageGb !== undefined ? num(p.storageGb) : p.storageGbDay !== undefined ? num(p.storageGbDay) * 10 : 2);

  // "What is this storage for?" comes first, alone. Resolves { use, offer } (offer: the storage of the PC in the cart, for
  // more space in that PC) or null (Back).
  function askUse() {
    let d = null;
    let offer = null;
    const choices = [
      { use: 'files', icon: 'folder', title: 'Keep my own files here', text: 'Photos, videos and more, locked. You find them in My safe files.' },
      { use: 'os', icon: 'desktop', title: 'Give my rented PC more space', text: 'A new folder on your PC with lots of room.',
        off: FC.state.extraSpace ? 'Checking the PC in your cart…' : 'Coming soon' },
    ];
    const cards = choices.map((c) => {
      const short = h('span', { class: 'sys-short' });
      const card = h('button', { type: 'button', id: `use-${c.use}`, data: { use: c.use } },
        h('span', { class: 'sys-icon', aria: { hidden: 'true' } }, FC.icon(c.icon)),
        h('span', { class: 'sys-name', text: c.title }), short);
      c.paint = () => {
        card.className = `sys-card sys-card-small${c.off ? ' is-off' : ''}`;
        card.setAttribute('aria-disabled', c.off ? 'true' : 'false');
        setText(short, c.off || c.text);
      };
      c.paint();
      card.addEventListener('click', () => {
        if (!c.off) d.close(c.use);
      });
      return card;
    });
    if (FC.state.extraSpace) {
      const os = choices[1];
      FC.call('cart.space', {}, { quiet: true }).then((r) => {
        offer = r.offer;
        os.off = r.reason;
      }, (err) => { os.off = err.message; }).then(os.paint);
    }
    d = FC.dialog({
      title: 'What is this storage for?',
      className: 'dialog-cart-system dialog-cart-edition',
      body: h('div', { class: 'sys-pick', id: 'use-pick' },
        h('div', { class: 'sys-cards', role: 'group', aria: { label: 'What is this storage for?' } }, ...cards)),
      initialFocus: cards[0],
      actions: [{ label: 'Back', kind: 'soft', value: null, id: 'use-back' }],
    });
    return d.closed.then((v) => (choices.some((c) => c.use === v) ? { use: v, offer } : null));
  }

  // Both Rent and Add to cart use the same quote. An older reply must never replace a newer selection.
  async function openStorage(o, add, waiting) {
    const picked = waiting ? { use: 'files' } : await askUse();
    if (!picked || !FC.state.user) return;
    const { use } = picked;
    // More space comes from the PC in the cart and goes into the cart with it, also when Rent was clicked.
    const space = use === 'os';
    const toCart = space && !add;
    if (space) {
      o = picked.offer;
      add = true;
    }
    const user = FC.state.user;
    const prefix = add ? 'cart-add' : 'rent';
    const list = waiting ? [waiting.spec.gb] : FC.cartChoices(GB_STEPS, Math.floor(capOf(o).gb));
    const amount = selectRow(`${prefix}-gb`, 'Amount', list, 'GB', pickDefault(list, 10));
    const hosts = h('p', { class: 'dialog-text' });
    const est = h('div', { class: 'estimate', id: `${prefix}-estimate`, role: 'status' });
    const billing = h('p', { class: 'dialog-note' });
    const balance = h('p', { class: 'dialog-note', id: `${prefix}-balance`, text: `You have ${fmt.credits(user.credits)} credits.${fmt.walletLeft(user)}` });
    const low = h('p', { class: 'field-error', id: `${prefix}-low-credits`, role: 'alert', hidden: true });
    const tooPoor = () => {
      const why = !add && quote?.total > 0 ? FC.lowCredits(quote.total, 'rent this storage') : '';
      setText(low, why);
      show(low, !!why);
      return why;
    };
    const retry = ui.button('Check again', { kind: 'soft', size: 'sm', onClick: refresh });
    let quote = null;
    let request = 0;
    const dialog = FC.dialog({
      title: space ? 'More space for your PC' : add ? 'Add storage' : 'Rent storage',
      className: `dialog-small dialog-rent${add ? ' dialog-cart-add' : ''}`,
      body: h('div', { class: 'form rent-form' }, amount.el, hosts, est, low, retry, balance, billing,
        space && h('p', { class: 'dialog-note', id: 'cart-add-space-note', text: FC.spaceNote })),
      actions: [
        { label: 'Cancel', kind: 'soft', value: false, id: `${prefix}-cancel` },
        { label: add ? 'Add to cart' : 'Rent', kind: 'primary', value: true, id: `${prefix}-confirm`, onClick: checkout },
      ],
    });
    const confirm = dialog.el.querySelector(`#${prefix}-confirm`);
    amount.sel.addEventListener('change', refresh);
    refresh();

    async function refresh() {
      const seq = ++request;
      quote = null;
      confirm.disabled = true;
      show(retry, false);
      setText(hosts, '');
      setText(billing, '');
      setText(est, 'Checking hosts and prices…');
      tooPoor();
      try {
        const q = await FC.call('rent.quoteStorage', { gb: num(amount.sel.value), offerId: o?.offerId, use }, { quiet: true });
        if (seq !== request) return;
        if (o?.friendOnly && !q.friendOnly) throw new Error('This offer is no longer private. Review storage again.');
        quote = q;
        show(balance, q.total > 0);
        setText(hosts, space ? `Your PC gets a new folder: extra-space (${q.gb} GB)`
          : `${q.copies.length === 1 ? 'Only 1 copy (no second host)' : '2 copies'}: ${fmt.copies(q.copies)}`);
        setText(est, q.friendOnly ? 'Free · shared with you' : q.total === 0 ? 'Free' : fmt.storagePrice(q.total));
        setText(billing, q.total === 0 ? 'This storage renews every 30 days at no charge.' : (add ? 'You pay when you assemble. ' : '') + FC.storageBilling);
        tooPoor();
        confirm.disabled = false;
      } catch (err) {
        if (seq !== request) return;
        setText(est, err.message);
        show(retry, true);
      }
    }

    async function checkout(btn) {
      const q = quote;
      if (!q) return false;
      const why = tooPoor();
      if (why) {
        FC.toast('warn', why);
        return false;
      }
      const rules = add ? null : await FC.askRules([`${q.gb} GB · ${hosts.textContent}`, est.textContent, billing.textContent]);
      if (!add && !rules) return false;
      if (q !== quote || FC.state.user?.id !== user.id) {
        FC.toast('warn', 'Your selection or account changed. Open storage again.');
        return false;
      }
      amount.sel.disabled = true;
      try {
        if (add) {
          if (await sendAdd({ kind: 'storage', use, offerId: o.offerId, gb: q.gb, copies: q.copies }, btn)) {
            if (toCart) setTimeout(() => FC.goTab('cart'), 0);
            return true;
          }
        } else {
          await ui.busy(btn, () => FC.call('rent.storage', { copies: q.copies, use, agreeRules: rules, waitingId: waiting?.id }), 'Renting…');
          setTimeout(() => FC.goTab('mystuff'), 0);
          return true;
        }
      } catch (_) {
        // FC.call showed the reason. Never buy a replacement with the previous approval.
      }
      amount.sel.disabled = false;
      refresh();
      return false;
    }
  }
  FC.reviewStorage = (waiting) => openStorage(null, false, waiting);

  // How much of this host's PC goes into the cart.
  function openAddDialog(o, kind) {
    const whole = wholePc(o);
    const p = pricesOf(o);
    const steps = FC.cartSteps || { RAM_STEPS, DISK_STEPS, GB_STEPS };
    const est = h('div', { class: 'estimate', id: 'cart-add-estimate' });
    const body = h('div', { class: 'form rent-form' });
    let params;
    const title = `Add a PC from ${hostLabel(o)}`;
    {
      const coreList = [];
      for (let i = 1; i <= whole.cores; i++) coreList.push(i);
      const ramList = (FC.cartChoices || ((l) => l))(steps.RAM_STEPS, whole.ramGb);
      const diskList = (FC.cartChoices || ((l) => l))(steps.DISK_STEPS, whole.diskGb);
      // Start from the whole package the host offers, like the Rent window; the renter can pick less. (It started at
      // 4 cores, 8 GB and 40 GB before: a host sharing 18 cores, 16 GB and 120 GB looked like it shared less, 9 Dec 2026.)
      const last = (l) => l[l.length - 1];
      const cores = selectRow('cart-add-cores', 'Cores (the brain)', coreList, '', last(coreList));
      const ram = selectRow('cart-add-ram', 'RAM', ramList, 'GB', last(ramList));
      const disk = selectRow('cart-add-disk', 'Disk', diskList, 'GB', last(diskList));
      const calc = () => {
        const need = { cores: num(cores.sel.value), ramGb: num(ram.sel.value), diskGb: num(disk.sel.value) };
        const v = pcPerHour(p, need);
        setText(est, o.free ? priceText(o) : fmt.computePrice(neat(v), neat(withCopy(v))));
        params = Object.assign({ offerId: o.offerId, kind }, need);
      };
      for (const s of [cores.sel, ram.sel, disk.sel]) s.addEventListener('change', calc);
      calc();
      body.append(
        h('p', { class: 'dialog-note', text: [o.cpuModel, specText(o)].filter(Boolean).join(' · ') }),
        h('p', { class: 'dialog-note', text: 'This is the brain (CPU), the RAM and the disk of your computer.' }),
        ...(cardReady(o) ? [h('p', { class: 'dialog-note', id: 'cart-add-card-note', text: 'Do you want its graphics card too? Then close this and click Rent now.' })] : []),
        cores.el, ram.el, disk.el, est);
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
    show(why, !!reason && !o.free);
    const el = h('div', { class: 'field-row' },
      h('label', { class: 'field-texts', htmlFor: 'rent-pay' }, h('span', { class: 'field-label', text: 'Pay with' })),
      h('div', { class: 'select-wrap' }, sel));
    show(el, !o.free);
    return { el, why, sel, get: () => (sel.value === 'cash_hours' && !reason && !o.free ? 'cash_hours' : 'platform') };
  }
  const HOURS_NOTE = 'The host has 10 minutes to say yes. You can see the answer in My stuff.';
  const APPROVAL_NOTE = 'Request this PC on its own, without a cart. Nothing starts or costs credits before approval. The host has 10 minutes to answer. Check My stuff or cancel there.';

  // A terminal, or an Ubuntu version followed by its available editions.
  const DESKTOP_MIN_RAM = 2;
  const OS_SUB = {
    terminal: 'A command line. Small and fast.',
    ubuntu2604: 'The newest, with long support. Updates until 2031.',
    ubuntu2610: 'The very newest. Updates until mid-2027.',
  };
  // Why an Ubuntu can't be picked on this offer, or what happens when it is picked while it gets ready ('' = it is ready).
  function ubuntuNote(o, os, fits) {
    const name = FC.osName(os);
    const d = deskOf(o, os);
    if (canStartServer(o, os) && (!fits || (!d.ready && !d.soon))) return 'Server only: a terminal without a desktop.';
    if (d.fullOnly && !d.ready) return 'The full desktop needs 4 GB of RAM. This host does not offer Server.';
    if (!fits) return `The desktop needs ${DESKTOP_MIN_RAM} GB of RAM. This host does not offer Server.`;
    if (d.ready) return '';
    if (d.soon) {
      const pct = d.pct === null ? '' : ` (${Math.floor(d.pct)}%)`;
      return `This PC is getting ${name} ready${pct}. You can watch it start.`;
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
    const fits = maxRam >= DESKTOP_MIN_RAM;
    const choices = [make('terminal', 'Terminal', OS_SUB.terminal)];
    for (const u of FC.UBUNTUS) {
      const note = ubuntuNote(o, u.os, fits);
      choices.push(make(u.os, u.name, note || OS_SUB[u.os], !canPick(o, u.os)));
    }
    const el = h('fieldset', { class: 'os-row', id: 'rent-os' },
      h('legend', { class: 'field-label', text: 'Pick a system. For Ubuntu, choose Desktop or Server next.' }),
      h('div', { class: 'os-choices' }, ...choices.map((c) => c.el)));
    const inputs = choices.map((c) => c.input);
    return { el, inputs, get: () => inputs.find((i) => i.checked && !i.disabled)?.value };
  }

  // V0.0.3.0 "Use the graphics card": some Ubuntu Desktops (offer.cardSystems) can have the PC's real card inside
  // (offer.cardInPc). It is free on a friend's PC. On any other PC it costs offer.cardHour on top.
  // { why } says why it can't be picked ('' = it can). null: this PC has no card to lend, so nothing new is shown.
  const cardSystems = (o) => (o.cardSystems?.length ? o.cardSystems : ['ubuntu2604']);
  const CARD_MIN_RAM = 4;
  FC.cardChoice = function (o, maxRam) {
    if (o.kind !== 'minipc' || !['ready', 'busy'].includes(o.cardInPc) || !o.gpuName || (o.friendOnly && !o.free)) return null;
    if (o.cardInPc === 'busy') return { why: o.friendOnly ? "Your friend's graphics card is in use right now." : 'The graphics card of this PC is in use right now.' };
    if (!o.friendOnly && o.cardHour == null) return null;
    if (o.requireApproval) return { why: 'This PC asks for approval first. That does not work with the graphics card yet.' };
    if (maxRam < CARD_MIN_RAM) return { why: `This needs ${CARD_MIN_RAM} GB of memory. ${o.friendOnly ? 'Your friend' : 'This host'} shares less.` };
    return { why: '' };
  };

  FC.openRentDialog = openRentDialog;
  function openRentDialog(o) {
    if (!o) return;
    if (!FC.requireAccount('Sign in to rent computer power.')) return;
    if (viewOnly()) {
      FC.toast('info', RENT_OFF);
      return;
    }
    if (o.kind === 'storage') return openStorage(o, false);
    const whole = wholePc(o);
    const p = pricesOf(o);
    const body = h('div', { class: 'form rent-form' });
    const est = h('div', { class: 'estimate', id: 'rent-estimate' });
    const u = (FC.state && FC.state.user) || {};
    const balance = h('p', { class: 'dialog-note', id: 'rent-balance',
      text: `You have ${fmt.credits(u.credits)} credits and ${fmt.cashHours(u.cashHours)}.${fmt.walletLeft(u)}` });
    show(balance, !o.free);
    // Said here at once, not only by the hub after all the questions.
    const low = h('p', { class: 'field-error', id: 'rent-low-credits', role: 'alert', hidden: true });
    const tooPoor = () => {
      const why = (o.free && !cardCosts()) || pay.get() === 'cash_hours' ? '' : FC.lowCredits(1, o.kind === 'gpu' ? 'use this graphics card' : 'rent this PC');
      setText(low, why);
      show(low, !!why);
      return why;
    };
    const billing = () => (o.free && !cardCosts() ? 'You won’t spend credits or Bonus hours on this PC.' : FC.pcBilling);
    const billingNote = h('p', { class: 'dialog-note' });
    const hoursNote = h('p', { class: 'dialog-note rent-hours-note', id: 'rent-hours-note', text: HOURS_NOTE, hidden: true });
    let pay = null;
    let limit = null;
    let osPick = null;
    let card = null;
    const cardCosts = () => !!card?.get() && num(o.cardHour) > 0; // (in a friend's PC it is free)
    let params;
    let method;
    let title;
    if (o.kind === 'minipc') {
      title = o.requireApproval ? `Ask ${hostLabel(o)} to approve` : `Rent from ${o.host || 'this host'}`;
      method = 'rent.minipc';
      // Start from the whole package the host offers; the renter can pick less.
      const upTo = (steps, cap) => [...steps.filter((v) => v < cap), cap];
      const last = (l) => l[l.length - 1];
      const coreList = [];
      for (let i = 1; i <= whole.cores; i++) coreList.push(i);
      const ramList = upTo(RAM_STEPS, whole.ramGb);
      const diskList = upTo(DISK_STEPS, whole.diskGb);
      const cores = selectRow('rent-cores', 'CPU cores', coreList, '', last(coreList));
      const ram = selectRow('rent-ram', 'RAM', ramList, 'GB', last(ramList));
      const disk = selectRow('rent-disk', 'Disk', diskList, 'GB', last(diskList));
      const backup = ui.checkbox({ label: FC.keepSafe, sub: FC.keepSafeText, id: 'rent-backup', checked: true });
      limit = ui.computerLimit('rent-limit');
      pay = payRow(o, u);
      osPick = osRow(last(ramList), o);
      const ramNote = h('p', { class: 'dialog-note', id: 'rent-ram-note', hidden: true });
      const cardChoice = FC.cardChoice(o, last(ramList));
      const cardNote = h('p', { class: 'dialog-note', id: 'rent-card-note', text: cardChoice?.why, hidden: !cardChoice?.why });
      if (cardChoice && o.cardInPc === 'ready') {
        card = ui.checkbox({ label: 'Use the graphics card', sub: o.gpuName, id: 'rent-card' });
        card.input.disabled = !!cardChoice.why;
      }
      const calc = () => {
        const os = osPick.get();
        // Another system was picked after the card: the card goes, the new system stays.
        if (card?.get() && !cardSystems(o).includes(os)) {
          card.set(false);
          setText(cardNote, `The graphics card works only with ${cardSystems(o).map((x) => FC.osName(x)).join(' and ')}.`);
        }
        const withCard = !!card?.get();
        if (withCard) setText(cardNote, `You get ${FC.osName(os, 'desktop')} with this graphics card. If the card does not work, the PC stops by itself.`
          + (o.friendOnly ? '' : ` ${cardCosts() ? `The card costs ${fmt.credits(o.cardHour)} credits per hour. That is already in the price below.` : 'The card is free.'} There is no backup copy. The PC turns off while FastCompute is closed here, and its files stay.`));
        const server = !withCard && canStartServer(o, os);
        const desktopOnly = FC.isDesktopOs(os) && !server;
        const minimum = withCard ? CARD_MIN_RAM : deskOf(o, os).fullOnly ? 4 : DESKTOP_MIN_RAM;
        for (const opt of ram.sel.options) opt.disabled = desktopOnly && Number(opt.value) < minimum;
        const small = num(ram.sel.value) < minimum;
        if (small && desktopOnly) ram.sel.value = String(minimum);
        show(ramNote, small && FC.isDesktopOs(os));
        setText(ramNote, server ? `Only Server fits in ${ram.sel.value} GB. The desktop needs at least ${minimum} GB.`
          : withCard ? `The graphics card needs ${minimum} GB of RAM, so your PC now gets ${minimum} GB.`
            : `This host offers only the desktop, so your PC now gets ${minimum} GB of RAM.`);
        const need = { cores: num(cores.sel.value), ramGb: num(ram.sel.value), diskGb: num(disk.sel.value) };
        if (withCard) pay.sel.value = 'platform'; // (Bonus hours can't pay for the card)
        show(pay.el, !o.free && !withCard);
        show(pay.why, !o.free && !withCard && !!pay.why.textContent);
        const hoursPay = pay.get() === 'cash_hours';
        show(backup.el, !hoursPay && !o.free && !withCard);
        show(limit.el, !hoursPay && !o.free && FC.state.hub.version >= 16);
        show(hoursNote, hoursPay && !o.requireApproval);
        show(balance, !o.free || cardCosts());
        setText(billingNote, billing());
        if (o.free && !cardCosts()) setText(est, priceText(o));
        else if (hoursPay) setText(est, 'Uses 1 Bonus hour for every hour you use it');
        else {
          const v = pcPerHour(p, need) + (withCard ? num(o.cardHour) : 0);
          setText(est, fmt.computePrice(neat(v), backup.get() && !withCard ? neat(withCopy(v)) : null));
        }
        tooPoor();
        params = Object.assign({ offerId: o.offerId, backup: !hoursPay && !o.free && !withCard && backup.get(), payWith: pay.get(), os,
          expectedApproval: !!o.requireApproval }, need, withCard ? { graphics: 'hcs-gpu-v1', ...(o.friendOnly ? {} : { expectedCardHour: o.cardHour }) } : null);
      };
      for (const s of [cores.sel, ram.sel, disk.sel, pay.sel, ...osPick.inputs]) s.addEventListener('change', calc);
      backup.input.addEventListener('change', calc);
      card?.input.addEventListener('change', () => {
        if (card.get() && !cardSystems(o).includes(osPick.get())) osPick.inputs.find((i) => i.value === cardSystems(o)[0]).checked = true;
        setText(cardNote, '');
        show(cardNote, card.get());
        calc();
      });
      calc();
      body.append(h('p', { class: 'dialog-note', text: [o.cpuModel, specText(o)].filter(Boolean).join(' · ') }), low,
        ...(o.requireApproval ? [h('p', { class: 'dialog-text', id: 'rent-approval-note', text: APPROVAL_NOTE })] : []),
        h('p', { class: 'dialog-note', id: 'rent-net-note', text: 'Your rented PC uses your internet.' }),
        osPick.el, cores.el, ram.el, ramNote, ...(card ? [card.el] : []), ...(cardChoice ? [cardNote] : []), disk.el, pay.el, pay.why, backup.el, limit.el, est, hoursNote, balance,
        billingNote);
    } else {
      title = `Remote GPU jobs from ${hostLabel(o)}`;
      method = 'rent.gpu';
      pay = payRow(o, u);
      const preview = h('p', { class: 'dialog-note', hidden: true });
      const replacement = FC.gpuReplacement('rent-gpu-replace');
      const calc = () => {
        const hoursPay = pay.get() === 'cash_hours';
        const eligible = !hoursPay && o.gpuReplaceable === true;
        show(replacement.el, eligible);
        show(hoursNote, hoursPay);
        show(preview, !!o.blender);
        if (o.blender) setText(preview, hoursPay ? 'Blender previews need a credit rental.'
          : `Blender preview (${o.blender}) in My stuff. The host can see the shapes you send.`);
        setText(est, o.free ? priceText(o) : hoursPay ? 'Uses 1 Bonus hour for every hour you use it' : `${gpuMinuteText(o)} credits per GPU-minute, billed separately`);
        tooPoor();
        params = { offerId: o.offerId, graphics: 'jobs', payWith: pay.get(), expectedGpuName: o.gpuName, autoReplace: eligible && replacement.get() };
      };
      pay.sel.addEventListener('change', calc);
      replacement.input.addEventListener('change', calc);
      calc();
      body.append(h('p', { class: 'dialog-text', text: o.gpuName || 'Graphics card' }), low,
        h('p', { class: 'dialog-note', text: FC.gpuJobNote }), pay.el, pay.why, est, replacement.el, preview, hoursNote, balance);
    }
    const d = FC.dialog({
      title,
      body,
      className: 'dialog-small dialog-rent',
      initialFocus: osPick?.inputs[0],
      actions: [
        { label: 'Cancel', kind: 'soft', value: false, id: 'rent-cancel' },
        {
          label: osPick ? 'Next' : 'Rent for remote jobs', kind: 'primary', value: true, id: 'rent-confirm',
          onClick: async (b) => {
            const why = tooPoor();
            if (why) {
              FC.toast('warn', why);
              return false;
            }
            const asking = o.requireApproval || params.payWith === 'cash_hours';
            let send = { ...params, expectedPrices: p, expectedFriendOnly: o.friendOnly };
            if (method === 'rent.minipc') {
              if (!send.os || !limit.valid()) return false;
              const computerLimit = limit.get();
              let edition = send.graphics ? 'desktop' : null;
              if (!edition && FC.isDesktopOs(send.os)) {
                edition = await FC.askEdition({ os: send.os, ramGb: send.ramGb, desk: FC.deskOf(o, send.os, send.ramGb),
                  server: FC.serverOf(o, send.os), real: FC.realDeskReady(o, send.os) });
                if (!edition) return false;
              }
              // (Its tips say a rented GPU only runs remote jobs: not true for a PC with the card inside.)
              const useReason = FC.askUseReason && !send.graphics ? await FC.askUseReason() : null;
              const charges = [FC.osName(send.os, edition), est.textContent, billing()];
              if (send.graphics) charges.splice(1, 0, `Graphics card: ${o.gpuName}${o.friendOnly ? '' : '. There is no backup copy.'}`);
              if (o.requireApproval) charges.push(APPROVAL_NOTE);
              if (send.backup) charges.push(FC.backupBilling);
              if (computerLimit != null) charges.push(`Computer limit: ${fmt.credits(computerLimit)} credits.`);
              const rules = await FC.askRules(charges);
              if (!rules) return false;
              send = { ...send, edition, useReason, computerLimit, agreeRules: rules };
            }
            if (FC.state.user?.id !== u.id) {
              FC.toast('warn', 'Your account changed. Open Rent again.');
              return false;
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
    if (osPick) {
      const next = d.el.querySelector('#rent-confirm');
      const allow = () => { next.disabled = !osPick.get(); };
      next.disabled = true;
      osPick.el.addEventListener('change', allow);
      card?.input.addEventListener('change', allow); // (it can pick an Ubuntu)
    }
  }

  FC.tabs.rent = {
    mount,
    setView,
    // The share tab is kept up to date even when hidden, so switching to it is instant.
    update(s) {
      if (s.gpuPvDesktop && !t.gpuPreview) {
        t.gpuPreview = FC.gpuPv.desktopCard();
        t.panes.market.prepend(t.gpuPreview.el);
      }
      t.gpuPreview?.update(s);
      const key = favoritesFor(s);
      if (key !== favoriteKey) {
        loadFavorites(key);
        ++loadSeq;
        offers = [];
        state = 'loading';
        paint();
        if (polling) load(false);
      }
      if (!!s.user !== lastSignedIn) {
        lastSignedIn = !!s.user;
        paint();
      }
      cartChanged(s);
      // View only turned on or off: the Add to cart and Rent now buttons follow.
      const locked = viewOnly(s);
      if (locked !== lastViewOnly) {
        lastViewOnly = locked;
        repaint();
      }
      // Private mode turned on or off: the engine lists other PCs now, so load the list again.
      const priv = FC.privateModeOn(s);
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
