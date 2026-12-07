'use strict';
// Boots the UI: builds the tabs, connects to the API, keeps FC.state and re-renders on every push.
(function () {
  const { h, show, setText } = FC;
  FC.tabs = FC.tabs || {};
  FC.live = new Set();
  FC.state = null;

  const TABS = [
    { id: 'home', icon: 'home', label: 'Home', title: 'Home', sub: 'Your credits, and everything you share and rent.' },
    { id: 'rent', icon: 'cart', label: 'Rent & Share', title: 'Rent & Share', sub: 'Rent from others, or share your PC and its parts.' },
    { id: 'computer', icon: 'cpu', label: 'Add to My Computer', title: 'Add to My Computer', sub: 'Rent RAM, CPU, GPU or storage as parts. Your PC sends them work packages and gets the results back.' },
    { id: 'mystuff', icon: 'box', label: 'My stuff', title: 'My stuff', sub: 'What you rent, your files, and what you host.' },
    { id: 'turbo', icon: 'turbo', label: 'Turbo', title: 'Turbo', sub: 'Heavy work runs on another computer. Results come back to you.', divider: true },
  ];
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

  // A shared part (Share a part): prices always objects, plus extra nested objects (e.g. used).
  function sharedPart(v, nested) {
    const p = obj(v);
    const out = Object.assign({}, p, { prices: obj(p.prices) });
    for (const key of nested || []) out[key] = obj(p[key]);
    return out;
  }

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
    const parts = obj(sharing.parts);
    const max = obj(sharing.max);
    const maxParts = obj(max.parts);
    const privacy = obj(s.privacy);
    const myStorage = obj(s.storage);
    const turbo = obj(s.turbo);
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
        parts: { ram: sharedPart(parts.ram, ['used']), cpu: sharedPart(parts.cpu, ['used']), gpu: sharedPart(parts.gpu), storage: sharedPart(parts.storage) },
        // The most each amount can be set to right now (empty objects when the engine does not say).
        max: {
          minipc: obj(max.minipc),
          storage: obj(max.storage),
          parts: { ram: obj(maxParts.ram), cpu: obj(maxParts.cpu), storage: obj(maxParts.storage) },
        },
      }),
      rentals: rows(s.rentals, 'rental', withSpecUsage),
      hosting: rows(s.hosting, 'hosting', (x) => ({ spec: obj(x.spec), usage: obj(x.usage) })),
      storage: Object.assign({}, myStorage, { files: rows(myStorage.files, 'file', (f) => ({ name: str(f.name) })) }),
      turbo: Object.assign({}, turbo, { jobs: rows(turbo.jobs, 'job', (j) => ({ name: str(j.name), message: str(j.message) })) }),
      settings: obj(s.settings),
    });
  }

  function setState(s) {
    if (!s || typeof s !== 'object') return;
    FC.state = normalize(s);
    scheduleRender();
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

  function render() {
    const s = FC.state;
    if (!s) return;
    const ready = !!s.ready;
    document.body.classList.toggle('is-loading', !ready);
    document.body.dataset.ready = ready ? '1' : '0';
    const parts = [() => FC.topbar.update(s)];
    for (const tab of TABS) parts.push(() => FC.tabs[tab.id].update(s));
    for (const fn of FC.live) parts.push(() => fn(s));
    for (const part of parts) {
      try {
        part();
      } catch (e) {
        console.error(e);
      }
    }
    show(document.getElementById('net-banner'), ready && s.hub.connected === false);
  }

  // FC.goTab(id, { view }) opens a page. view opens one part of it, e.g.
  // FC.goTab('rent', { view: 'market' | 'share-pc' | 'share-part' }). The old id 'share' still works.
  FC.goTab = function (tabId, opts) {
    const moved = MOVED[tabId];
    const id = moved ? moved.tab : tabId;
    const view = (opts && opts.view) || (moved && moved.view);
    if (!FC.tabs[id]) return;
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
        class: 'tab nav-item', type: 'button', role: 'tab', id: `tab-${tab.id}`,
        data: { tab: tab.id }, aria: { selected: 'false', controls: `panel-${tab.id}` },
      }, h('span', { class: 'nav-icon' }, FC.icon(tab.icon)), h('span', { class: 'nav-label', text: tab.label }));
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
        h('p', { class: 'page-sub', text: tab.sub })));
      main.appendChild(panel);
      panels.set(tab.id, panel);
      FC.tabs[tab.id].mount(panel);
    }
    bar.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const i = TABS.findIndex((t) => t.id === current);
      const next = TABS[(i + (e.key === 'ArrowDown' ? 1 : TABS.length - 1)) % TABS.length];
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
    FC.goTab('home');

    const slowTimer = setTimeout(() => loadingText('Still starting… this can take a minute the first time.'), 12000);
    for (let attempt = 0; !FC.state; attempt++) {
      try {
        setState(await FC.call('app.getState', {}, { quiet: true }));
      } catch (_) {
        await new Promise((r) => setTimeout(r, Math.min(5000, 1000 + attempt * 500)));
      }
    }
    const done = setInterval(() => {
      if (FC.state && FC.state.ready) {
        clearTimeout(slowTimer);
        clearInterval(done);
      }
    }, 500);
  }

  window.addEventListener('error', () => {
    if (document.body.classList.contains('is-loading') && !FC.state) {
      loadingText('Something went wrong while starting. Please restart FastCompute.');
    }
  });

  start();
})();
