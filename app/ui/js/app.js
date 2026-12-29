'use strict';
// Boots the UI: builds the tabs, connects to the API, keeps FC.state and re-renders on every push.
(function () {
  const { h, show, setText } = FC;
  FC.tabs = FC.tabs || {};
  FC.live = new Set();
  FC.state = null;

  const TABS = [
    { id: 'home', icon: 'home', label: 'Home', title: 'Home' },
    { id: 'rent', icon: 'globe', label: 'Rent & Share', title: 'Rent & Share' },
    { id: 'cart', icon: 'cart', label: 'My cart', title: 'My cart', sub: 'Press Assemble to build your computer.' },
    { id: 'mystuff', icon: 'box', label: 'My stuff', title: 'My stuff' },
    { id: 'rented', icon: 'rented', label: 'Rented', title: 'Rented', sub: 'See live who rents which PC, who hosts it and who is the backup.',
      count: (s) => FC.rentedCount(s), waiting: (s) => FC.rentedWaiting(s) },
    { id: 'mods', icon: 'shield', label: 'Mod', title: 'Mod', sub: 'Find a person. Then choose what to do.',
      only: (s) => !!(s.user && s.user.role) },
  ];
  // tab.only: a page that only some people see.
  const allowed = (tab, s) => !tab.only || (!!s && tab.only(s));
  // Pages that now live inside another page: FC.goTab('share') opens Rent & Share -> Share your PC.
  const MOVED = { share: { tab: 'rent', view: 'share-pc' } };
  const panels = new Map();
  const tabButtons = [];
  let current = null;
  let queued = false;

  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const arr = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
  const str = (v) => (v === null || v === undefined ? '' : String(v));

  // Rows from the engine may miss fields (usage before a rental boots, ids from older hubs...).
  function rows(v, prefix, extra) {
    return arr(v).map((x, i) => Object.assign({}, x, { id: str(x.id) || `${prefix}-${i}` }, extra ? extra(x) : null));
  }
  const withSpecUsage = (x) => ({ spec: obj(x.spec), usage: obj(x.usage), host: str(x.host), message: str(x.message) });

  // Accounts saved on this PC, most recently used first (older engines send none). stopsRentals: how many of the
  // current account's rentals from this PC stop when it leaves (0 on the others).
  function accounts(v, user) {
    const me = user ? str(user.id) : '';
    return arr(v).map((a, i) => {
      const id = str(a.id) || `account-${i}`;
      const current = !!user && (a.current === true || (!!me && id === me));
      const stops = Number(a.stopsRentals);
      return {
        id, name: str(a.name).trim(), email: a.email ? str(a.email) : null, avatar: typeof a.avatar === 'string' ? a.avatar : null,
        current, switching: a.switching === true, stopsRentals: current && Number.isFinite(stops) && stops > 0 ? Math.round(stops) : 0,
      };
    });
  }

  // Fill in missing pieces so every screen can read nested fields safely (the engine may send nulls,
  // e.g. machine before it is ready).
  function normalize(s) {
    const sharing = obj(s.sharing);
    const minipc = obj(sharing.minipc);
    const storage = obj(sharing.storage);
    const gpu = obj(sharing.gpu);
    const max = obj(sharing.max);
    const privacy = obj(s.privacy);
    const myStorage = obj(s.storage);
    const user = s.user && typeof s.user === 'object' ? s.user : null;
    return Object.assign({}, s, {
      hub: obj(s.hub),
      user,
      accounts: accounts(s.accounts, user),
      privacy: Object.assign({}, privacy, { tor: obj(privacy.tor) }),
      machine: obj(s.machine),
      sharing: Object.assign({}, sharing, {
        minipc: Object.assign({}, minipc, { prices: obj(minipc.prices), used: obj(minipc.used) }),
        storage: Object.assign({}, storage, { prices: obj(storage.prices) }),
        gpu: Object.assign({}, gpu, { prices: obj(gpu.prices) }),
        // The most each amount can be set to right now (empty objects when the engine does not say).
        max: { minipc: obj(max.minipc), storage: obj(max.storage) },
      }),
      rentals: rows(s.rentals, 'rental', withSpecUsage),
      hosting: rows(s.hosting, 'hosting', (x) => ({ spec: obj(x.spec), usage: obj(x.usage) })),
      storage: Object.assign({}, myStorage, { files: rows(myStorage.files, 'file', (f) => ({ name: str(f.name) })) }),
      settings: obj(s.settings),
    });
  }

  function setState(s) {
    if (!s || typeof s !== 'object') return;
    FC.state = normalize(s);
    openNewBoots(FC.state);
    scheduleRender();
  }

  // ---- The "Starting your computer" window (opened by app/main/main.js; the window itself is boot.html + js/boot.js)

  // Computers opened here (Open terminal / Open desktop) since their "Starting" window last opened: that window's
  // automatic open must not pop them up again after the user closed them. Its own Open button still works.
  const openedHere = new Set();
  FC.noteComputerOpened = (id) => {
    if (id) openedHere.add(String(id));
  };

  // FC.openBoot(rental): opens (or brings to the front) the window that shows a mini-PC while it starts.
  FC.openBoot = function (rental, opts) {
    if (!rental || !rental.id) return;
    openedHere.delete(String(rental.id));
    FC.appWindow('openBoot', { rentalId: String(rental.id) }).then((ok) => {
      if (!ok && !(opts && opts.auto)) FC.toast('info', 'Your computer is starting. You can watch it here in My stuff.');
    }, () => {});
  };

  // Right after this window starts a mini-PC (Assemble in My cart, or renting a PC on the Rent page), its window opens
  // by itself as soon as the new computer shows up in the state.
  const bootSoon = new Map(); // rentalId -> when it was rented (ms)
  const plainCall = FC.call;
  FC.call = async function (method, callParams, opts) {
    const result = await plainCall(method, callParams, opts);
    if (result && typeof result === 'object' && (method === 'cart.assemble' || method === 'rent.minipc')) {
      const ids = method === 'cart.assemble' ? (Array.isArray(result.rentalIds) ? result.rentalIds : []) : [result.rentalId];
      for (const id of ids) if (typeof id === 'string' && id) bootSoon.set(id, Date.now());
      if (FC.state) openNewBoots(FC.state);
    }
    return result;
  };

  function openNewBoots(s) {
    for (const [id, at] of bootSoon) {
      const r = s.rentals.find((x) => x.id === id);
      if (!r) {
        if (Date.now() - at > 60000) bootSoon.delete(id);
        continue;
      }
      if (r.state === 'requested' && r.payWith === 'platform') continue;
      bootSoon.delete(id);
      if (r.kind === 'minipc' && (r.start || ['requested', 'starting', 'booting'].includes(r.state))) FC.openBoot(r, { auto: true });
    }
  }

  // That window says the computer is ready: open it here, like its Open terminal / Open desktop button.
  let openWanted = null;
  function openWantedComputer() {
    if (!openWanted || !FC.state || !FC.state.ready) return;
    if (openWanted.auto && openedHere.has(openWanted.id)) {
      openWanted = null;
      return;
    }
    const r = FC.state.rentals.find((x) => x.id === openWanted.id);
    if (!r || r.state !== 'active' || r.start) {
      if (Date.now() - openWanted.at > 60000 || (r && ['ended', 'out_of_credit', 'denied', 'error'].includes(r.state))) openWanted = null;
      return;
    }
    openWanted = null;
    if (FC.hasDesktop(r) && FC.openDesktop) FC.openDesktop(r);
    else if (FC.openTerminal) FC.openTerminal(r);
  }

  FC.patchState = function (partial) {
    if (!FC.state) return;
    setState(Object.assign({}, FC.state, partial));
  };

  FC.requireAccount = function (reason) {
    if (FC.state && FC.state.user) return true;
    FC.showRegisterPrompt(reason);
    return false;
  };

  function scheduleRender() {
    if (queued) return;
    queued = true;
    const run = () => {
      if (!queued) return;
      queued = false;
      render();
    };
    requestAnimationFrame(run);
    setTimeout(run, 120);
  }

  // The small number next to a page's name. Amber: something there waits for an answer.
  function showCount(tab, s) {
    const el = document.getElementById(`tab-${tab.id}-count`);
    const n = tab.count(s);
    setText(el, n > 99 ? '99+' : n);
    show(el, n > 0);
    el.classList.toggle('is-waiting', tab.waiting(s));
  }

  // ---- The start screen: until it is known who is signed in

  const SIGNED_IN = 'fc-signed-in';
  const SIGN_IN_MS = 15000; // the hub answers for this long and there is still no account: it won't come
  const OFFLINE_MS = 10000;
  const openedAt = Date.now();
  let accountKnown = false;
  let onlineSince = 0;

  // Somebody was signed in when FastCompute closed, but the account is not here yet. Showing the pages now would show
  // the sign-in page (and zeros) to a person who is signed in.
  function waitsForAccount(s, signedInBefore, onlineMs) {
    if (s.user || s.blocked || s.hub.status === 'old' || (s.support && s.support.state === 'out_of_support')) return false;
    return signedInBefore && onlineMs < SIGN_IN_MS;
  }

  // Older versions didn't note it: then an account saved on this PC counts.
  function signedInBefore(s) {
    try {
      const noted = localStorage.getItem(SIGNED_IN);
      return noted === null ? s.accounts.length > 0 : noted === '1';
    } catch (_) {
      return s.accounts.length > 0;
    }
  }

  function updateStart(s) {
    if (s.hub.connected === false) onlineSince = 0;
    else if (!onlineSince) onlineSince = Date.now();
    const wait = !accountKnown && !FC.isMock && waitsForAccount(s, signedInBefore(s), onlineSince ? Date.now() - onlineSince : 0);
    const ready = !!s.ready && !wait;
    if (ready) {
      accountKnown = true;
      try {
        if (!FC.isMock) localStorage.setItem(SIGNED_IN, s.user ? '1' : '0');
      } catch (_) {
        // only for the next start
      }
    } else if (s.ready) {
      loadingText(onlineSince || Date.now() - openedAt < OFFLINE_MS ? 'Starting…' : "Can't reach FastCompute. Trying again…");
    }
    document.body.classList.toggle('is-loading', !ready);
    document.body.dataset.ready = ready ? '1' : '0';
    return ready;
  }

  function showPages(s) {
    for (const tab of TABS) if (tab.only) show(document.getElementById(`tab-${tab.id}`), allowed(tab, s));
    if (!allowed(TABS.find((t) => t.id === current) || TABS[0], s)) FC.goTab('home');
  }

  function render() {
    const s = FC.state;
    if (!s) return;
    const ready = updateStart(s);
    const parts = [() => showPages(s), () => FC.topbar.update(s)];
    for (const tab of TABS) parts.push(() => FC.tabs[tab.id].update(s));
    for (const tab of TABS) if (tab.count) parts.push(() => showCount(tab, s));
    for (const fn of FC.live) parts.push(() => fn(s));
    for (const part of parts) {
      try {
        part();
      } catch (e) {
        console.error(e);
      }
    }
    show(document.getElementById('net-banner'), ready && s.hub.connected === false);
    openWantedComputer();
  }

  // FC.goTab(id, { view }) opens a page. view opens one part of it, e.g.
  // FC.goTab('rent', { view: 'market' | 'share-pc' }). The old id 'share' still works.
  FC.goTab = function (tabId, opts) {
    const moved = MOVED[tabId];
    const id = moved ? moved.tab : tabId;
    const view = (opts && opts.view) || (moved && moved.view);
    if (!FC.tabs[id] || !allowed(TABS.find((t) => t.id === id) || TABS[0], FC.state)) return;
    if (view && FC.tabs[id].setView) FC.tabs[id].setView(view);
    if (id === current) return;
    const prev = current;
    current = id;
    document.body.dataset.tab = id;
    for (const btn of tabButtons) {
      const on = btn.dataset.tab === id;
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      btn.tabIndex = on ? 0 : -1;
    }
    for (const [tid, panel] of panels) show(panel, tid === id);
    document.getElementById('panels').scrollTop = 0;
    if (prev && FC.tabs[prev].onHide) FC.tabs[prev].onHide();
    if (FC.tabs[id].onShow) FC.tabs[id].onShow();
  };
  FC.showTab = FC.goTab;
  FC.currentTab = () => current;

  function buildTabs() {
    const bar = document.getElementById('tabs');
    const main = document.getElementById('panels');
    for (const tab of TABS) {
      const btn = h('button', {
        class: 'tab nav-item', type: 'button', role: 'tab', id: `tab-${tab.id}`, hidden: !!tab.only,
        data: { tab: tab.id }, aria: { selected: 'false', controls: `panel-${tab.id}` },
      }, h('span', { class: 'nav-icon' }, FC.icon(tab.icon)), h('span', { class: 'nav-label', text: tab.label }),
      tab.count ? h('span', { class: 'nav-count', id: `tab-${tab.id}-count`, hidden: true }) : null);
      btn.addEventListener('click', () => FC.goTab(tab.id));
      if (tab.divider) bar.appendChild(h('div', { class: 'nav-divider', role: 'presentation' }));
      bar.appendChild(btn);
      tabButtons.push(btn);
      const panel = h('section', {
        class: 'panel', id: `panel-${tab.id}`, role: 'tabpanel', hidden: true,
        data: { panel: tab.id }, aria: { labelledby: `tab-${tab.id}` },
      });
      panel.appendChild(h('header', { class: 'page-head' },
        h('h1', { class: 'page-title', text: tab.title }),
        tab.sub ? h('p', { class: 'page-sub', text: tab.sub }) : null));
      main.appendChild(panel);
      panels.set(tab.id, panel);
      FC.tabs[tab.id].mount(panel);
    }
    bar.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const shown = TABS.filter((t) => allowed(t, FC.state));
      const i = shown.findIndex((t) => t.id === current);
      const next = shown[(i + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length];
      FC.goTab(next.id);
      document.getElementById(`tab-${next.id}`).focus();
    });
  }

  function loadingText(text) {
    setText(document.getElementById('loading-text'), text);
  }

  async function start() {
    // Never let a dropped file navigate the window away from the app.
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());

    try {
      await FC.apiReady;
    } catch (e) {
      loadingText(`Could not start: ${e.message}`);
      return;
    }
    FC.topbar.mount(document.getElementById('topbar'));
    buildTabs();
    FC.on('state', setState);
    FC.on('toast', (t) => {
      if (t && t.text) FC.toast(t.kind, t.text);
    });
    FC.on('app.openComputer', (m) => {
      if (!m || typeof m.rentalId !== 'string') return;
      openWanted = { id: m.rentalId, at: Date.now(), auto: m.auto === true };
      openWantedComputer();
    });
    FC.goTab('home');

    const slowTimer = setTimeout(() => {
      if (!FC.state || !FC.state.ready) loadingText('Still starting… this can take a minute the first time.');
    }, 12000);
    for (let attempt = 0; !FC.state; attempt++) {
      try {
        setState(await FC.call('app.getState', {}, { quiet: true }));
      } catch (_) {
        await new Promise((r) => setTimeout(r, Math.min(5000, 1000 + attempt * 500)));
      }
    }
    const done = setInterval(() => {
      if (!FC.state || !FC.state.ready) return;
      clearTimeout(slowTimer);
      // Time passes without a new state too (offline, or no account comes).
      if (document.body.dataset.ready !== '1') render();
      if (document.body.dataset.ready === '1') clearInterval(done);
    }, 500);
  }

  window.addEventListener('error', () => {
    if (document.body.classList.contains('is-loading') && !FC.state) {
      loadingText('Something went wrong while starting. Please restart FastCompute.');
    }
  });

  start();
})();
