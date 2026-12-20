'use strict';
// Demo API for the UI: implements every method in app/shared/contract.js with pretend data and live
// behaviour. js/api.js loads it for index.html?mock=1 (or when there is no window.fc) as window.fcMock.
// Optional URL parameter scenario=default|loading|fresh|busy|errors|cloud|terms|blocked|blockedout|update|updatebusy|
// downloading|oldversion|viewonly|notices|whatsnew|hotfix|hotfixback|returning|nogpu|sparse (used by scripts/ui-preview.js).
(function () {
  const SCENARIO = new URLSearchParams(location.search).get('scenario') || 'default';
  const SPEED = 30; // 1 real second = 30 billed seconds, so credits visibly move in the demo
  const GB = 1024 ** 3;
  const MB = 1024 ** 2;
  const HOME = 'C:\\Users\\you';
  const listeners = new Map();
  const calls = [];
  const failNext = new Map();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const r2 = (n) => Math.round(n * 100) / 100;
  const n = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(n(v, lo))));
  const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
  let seq = 0;
  const id = (p) => `${p}_${(++seq).toString(36)}`;
  const fail = (m) => {
    throw new Error(m);
  };

  let frozen = false;
  let neverReady = false;
  const prepared = { minipc: false, gpu: false };
  const enabledAt = {};

  function emit(event, payload) {
    for (const cb of listeners.get(event) || []) {
      try {
        cb(clone(payload));
      } catch (e) {
        console.error(e);
      }
    }
  }
  let pushTimer = 0;
  function push() {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = 0;
      emit('state', fullState());
    }, 50);
  }
  const toast = (kind, text) => emit('toast', { kind, text });

  // Updates (update.*): the demo's newer version, and how the download goes.
  const noUpdate = () => ({ state: 'none', version: null, notes: null, sizeMb: null, progress: 0, message: null, later: false, busyHosting: 0 });
  // The demo's update screens walk the real step to the public version: V0.0.1.9 -> V0.0.2.0 with its own notes.
  const NEXT = { version: '0.0.2.0', sizeMb: 386, notes: 'Faster response time: Private mode is now off at the start, so your PC and the other PC talk straight to each other. To hide your IP, turn on Private mode ("Hide my IP") in Settings.\nUse a rented graphics card from inside your computer: type curl gpu.fastcompute.internal in its terminal.\nFair free credits: the free 200 credits come once per PC or phone, and once per Google account.\nQuantum-safe lock: the connection between two PCs also uses ML-KEM-768.\nSafer for hosts: mini-PCs now run with low rights on the host\'s PC.' };
  const BEFORE_NEXT = '0.0.1.9';
  let newer = null; // the version update.check finds (null = this is the newest)
  let updateWhen = 'now';
  let downloadStep = 20; // percent per second (0 = stays where it is, for screenshots)
  let ticketNo = 104729;
  const ticket = () => `FC-${String(++ticketNo).padStart(6, '0')}`;
  const FAQ = [
    { q: 'What is FastCompute?', a: 'People share the computer power they do not use. You can rent a whole PC, extra memory (RAM), a graphics card or storage, and pay with credits.' },
    { q: 'How do I get credits?', a: 'Share your PC on the Rent & Share page, or watch short ads in the phone app.\nNew accounts get 200 free credits.' },
    { q: 'Is it safe to share my PC?', a: 'Renters work inside a locked mini-PC. They can not see your files. Their internet goes through their own PC, never yours.' },
    { q: 'Why did my rented PC stop?', a: 'You may have run out of credits, or the host turned off their PC. If you picked a backup host, it takes over by itself.' },
    { q: 'How do I update FastCompute?', a: 'FastCompute checks for updates by itself. You can also open Settings, then About, then Check for updates.' },
  ];

  function baseState() {
    return {
      ready: false,
      app: { version: '0.0.2.1', hotfix: null },
      // V0.0.2.1 fees: gpuPro = the lower fee for graphics cards on Windows 11 Pro (this demo PC: "you keep 60%")
      hub: { mode: 'local', connected: true, status: 'ok', version: 15, fees: { platform: 0.5, gpuPro: 0.4 } },
      support: { state: 'ok', latest: '0.0.2.1', min: '0.0.1.7', message: null },
      update: noUpdate(),
      whatsNew: null,
      hotfixNotice: null,
      notices: [],
      user: null,
      privacy: { privateMode: false, tor: { state: 'off', progress: 0, message: '' } }, // V0.0.2.0: Private mode off at the start
      machine: { cpuModel: 'AMD Ryzen 7 7840HS', cores: 8, ramGb: 16, gpuName: 'NVIDIA GeForce RTX 4060 Laptop GPU', gpuSupported: true, accel: 'tcg', diskFreeGb: 412,
        windowsEdition: 'Professional', windowsBuild: '26100', win11Pro: true },
      sharing: {
        minipc: { enabled: false, cores: 3, ramGb: 6, diskGb: 40, slots: 1, acceptCashHours: false, prices: { cpuCoreHour: 1.2, ramGbHour: 0.3, diskGbDay: 0.05 }, used: { cores: 0, ramGb: 0, diskGb: 0 }, guests: 0, status: null,
          stoppingAt: null, desktop: { state: 'idle', progress: 0, text: '' },
          desktops: { ubuntu2604: { state: 'idle', progress: 0, text: '' }, ubuntu2610: { state: 'idle', progress: 0, text: '' },
            // V0.0.2.1: the Ubuntu Servers (no desktop), made after the desktops
            'ubuntu2604-server': { state: 'idle', progress: 0, text: '' }, 'ubuntu2610-server': { state: 'idle', progress: 0, text: '' },
            'ubuntu-server': { state: 'idle', progress: 0, text: '' } } },
        storage: { enabled: false, gb: 50, folder: `${HOME}\\FastCompute\\Shared`, prices: { storageGb: 2 }, usedGb: 0, status: null, stoppingAt: null },
        gpu: { enabled: false, prices: { gpuMinute: 0.5 }, acceptCashHours: false, busy: false, status: null, stoppingAt: null },
        earnedToday: 0,
        earnedTotal: 0,
      },
      rentals: [],
      hosting: [],
      storage: { files: [], usedGb: 0, quotaGb: 0 },
      settings: { startWithWindows: true, privateMode: false, publicName: null },
      legal: { termsVersion: '0.1.5', rulesVersion: '2', hostVersion: '1', termsNeeded: false, hostNeeded: false },
      blocked: null,
      rentShareBlocked: null, // hub v15 "view only": { message, latest } (scenario viewonly)
    };
  }
  let state = baseState();
  // Add-on modules (window.fcMockAddOns) can add their own top-level state fields.
  const stateExtras = [];
  // People using this PC right now (running main rentals): updating "now" stops their PCs.
  const busyHosting = () => state.hosting.filter((x) => x.role === 'main' && !['ended', 'requested', 'denied'].includes(x.state)).length;
  const updateView = () => Object.assign({}, state.update, { busyHosting: busyHosting() });
  const fullState = () => Object.assign({}, state, { sharing: sharingView(), accounts: accountsView(), update: state.update ? updateView() : state.update }, ...stateExtras.map((fn) => fn()));

  // ---------------------------------------------------------------- sharing amounts and prices
  // The most any price can be (credits), like the engine and the hub.
  const PRICE_MAX = 100;
  // Terms and Privacy, the rules and the host rules (like the engine: no sign-in without the Terms, no PC start
  // without the rules, no share turned on without the host rules).
  const LEGAL = { termsVersion: '0.1.5', rulesVersion: '2', hostVersion: '1' };
  const DEMO_LEGAL = {
    termsText: 'FastCompute - Terms and Privacy (demo copy)\nVersion 0.1.5\n\n1. What FastCompute is\nPeople share spare computer power and rent it with credits.\n  - Credits and Bonus hours have no money value.\n  - New storage is paid per copy now and every 30 days.\n  - Be kind and follow the rules.\n\n2. Privacy\nWe keep only what the app needs to work.',
    rulesTitle: 'Before you start: the FastCompute rules',
    rulesText: 'By clicking "Agree", I agree that I will not use FastCompute to run, store or share:\n  - anything illegal,\n  - harmful AI deepfakes (fake photos, videos or voices of real people), or\n  - crypto-mining apps or tools.',
    hostTitle: 'Before you share this PC',
    hostText: 'By clicking "Agree", I agree that:\n  - this is my own PC, or its owner said yes in writing. It is not a school, college or work PC.\n  - it has good cooling and power, and I keep an eye on it while it is shared.',
  };
  function checkTerms(t) {
    const ok = t && typeof t === 'object' && String(t.version) === LEGAL.termsVersion && ['adult', 'minor_with_parent'].includes(t.ageGroup);
    if (!ok) fail('Please read and agree to the Terms first.');
  }
  function checkRules(v) {
    if (String(v || '') !== LEGAL.rulesVersion) fail('Please agree to the FastCompute rules first.');
  }
  // Only when a share that is off is turned on ("Keep sharing", amounts and prices need nothing).
  function checkHost(s, p) {
    if (p.enabled === true && !s.enabled && String(p.agreeHost || '') !== LEGAL.hostVersion) fail('Please agree to the host rules first.');
  }
  // Open-source licenses (legal.licenses): a demo list like the engine's, with one long text for the scroll box.
  const MIT = (who) => `MIT License\n\nCopyright (c) ${who}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.\n`;
  const LONG_TEXT = Array.from({ length: 640 }, (_, i) => (i % 40 === 0 ? `\nSection ${i / 40 + 1}. (demo text: the real list has the full license)\n` : `  ${i}. This line stands in for a long license text, so the box can be checked with about 40 KB of text.`)).join('\n');
  const DEMO_LICENSES = [
    ['Electron', '33.2.1', 'MIT', 'https://github.com/electron/electron', MIT('Electron contributors')],
    ['Chromium', '130', 'BSD-3-Clause and others', 'https://www.chromium.org/', null, 'Part of Electron. The full list of its parts is in the Electron download.'],
    ['Node.js', '20.18', 'MIT', 'https://nodejs.org/', MIT('Node.js contributors')],
    ['@xterm/xterm', '5.5.0', 'MIT', 'https://github.com/xtermjs/xterm.js', MIT('2017-2019, The xterm.js authors')],
    ['@xterm/addon-fit', '0.10.0', 'MIT', 'https://github.com/xtermjs/xterm.js', MIT('2019, The xterm.js authors')],
    ['@novnc/novnc', '1.7.0', 'MPL-2.0', 'https://github.com/novnc/noVNC', LONG_TEXT],
    ['QEMU', '9.1', 'GPL-2.0', 'https://www.qemu.org/', LONG_TEXT, 'Runs the mini-PCs. Not changed by FastCompute.'],
    ['Tor', '0.4.8', 'BSD-3-Clause', 'https://www.torproject.org/', null, 'Used in private mode.'],
    ['Ubuntu', '24.04', 'Many (mostly GPL)', 'https://ubuntu.com/legal', null, 'The desktop for rented PCs. Made on the host from the official Ubuntu image.'],
    ['TigerVNC', '1.13', 'GPL-2.0', 'https://tigervnc.org/', null, null],
    ['Firefox', '133', 'MPL-2.0', 'https://www.mozilla.org/firefox/', null, null],
    ['Xfce', '4.18', 'GPL-2.0', 'https://www.xfce.org/', null, null],
    ['ws', '8.18.0', 'MIT', 'https://github.com/websockets/ws', MIT('2011 Einar Otto Stangvik')],
  ].map(([name, version, license, url, text, note]) => ({ name, version, license, url: url || null, text: text || null, note: note || null }));
  // Bans (state.blocked): the hub's message. The previews start "blocked" scenarios with these.
  const BAN_ACCOUNT = 'This Google account is banned from FastCompute for ad farming. If you think this is a mistake, write to Support.FastCompute@gmail.com.';
  const banned = new Set(); // account ids the hub refuses
  // Stop notices (sharing.stopWithNotice): who uses a share right now, and the Trust Score rule
  // (45+ minutes notice: no loss; 30: -2; 10: -4; switched off while people use it: -5).
  // Storage is milder: any notice costs nothing, switched off right away -1.
  const shareOf = (w) => state.sharing[w.kind];
  const shareRows = (w) => state.hosting.filter((x) => !['requested', 'denied'].includes(x.state) && x.kind === w.kind);
  function trustLoss(points, why) {
    const u = state.user;
    if (!u || !points) return;
    u.trust = Math.max(0, n(u.trust) - points);
    toast('warn', `Your Trust Score went down by ${points} because ${why}.`);
  }
  // The on/off switch was used: a running notice ends ("Keep sharing" or off right now).
  function switchedByHand(w, on) {
    const s = shareOf(w);
    if (!on && s.enabled && shareRows(w).some((x) => x.role === 'main')) trustLoss(w.kind === 'storage' ? 1 : 5, 'people were still using it');
    if (!s.stoppingAt) return;
    s.stoppingAt = null;
    for (const x of shareRows(w)) x.quitAt = null;
  }

  // What every share that is on takes from this PC.
  function takes(sh) {
    return {
      minipc: sh.minipc.enabled ? { cores: n(sh.minipc.cores), ramGb: n(sh.minipc.ramGb), diskGb: n(sh.minipc.diskGb) } : null,
      storage: sh.storage.enabled ? { diskGb: n(sh.storage.gb) } : null,
    };
  }
  // The most each amount can be set to right now: what this PC can spare (cores - 1, RAM - 4 GB, free disk - 5 GB)
  // minus what the OTHER shares that are on take.
  function shareMax() {
    const m = state.machine;
    const sh = state.sharing;
    if (!m || !sh || !sh.minipc || !sh.storage) return undefined;
    const all = takes(sh);
    const free = (skip, key, total) => Math.max(0, total - Object.keys(all).reduce((a, k) => a + (k !== skip && all[k] ? n(all[k][key]) : 0), 0));
    return {
      minipc: { cores: free('minipc', 'cores', m.cores - 1), ramGb: free('minipc', 'ramGb', m.ramGb - 4), diskGb: free('minipc', 'diskGb', m.diskFreeGb - 5) },
      storage: { gb: free('storage', 'diskGb', m.diskFreeGb - 5) },
    };
  }
  function sharingView() {
    return pausedView(sharingNow());
  }
  // Like the engine: in view only (state.rentShareBlocked) a share that is on is paused (it takes no new renters).
  const PAUSED = { kind: 'warn', text: "Paused. This version can't share any more. Update to share again." };
  function pausedView(sh) {
    if (!state.rentShareBlocked || !sh) return sh;
    const out = Object.assign({}, sh);
    for (const k of ['minipc', 'storage', 'gpu']) if (sh[k] && sh[k].enabled) out[k] = Object.assign({}, sh[k], { status: Object.assign({}, PAUSED) });
    return out;
  }
  // View only: no new rentals and no share turned on (the hub's words), like the engine.
  function needRentShare() {
    if (state.rentShareBlocked) fail(state.rentShareBlocked.message);
  }
  function sharingNow() {
    const max = shareMax();
    const sh = max ? Object.assign({}, state.sharing, { max }) : state.sharing;
    // desktops: all three Ubuntus for renters (desktops.ubuntu is desktop, 24.04), like the V0.0.1.9 engine.
    const mp = sh && sh.minipc;
    if (!mp || !mp.desktops || typeof mp.desktops !== 'object') return sh;
    return Object.assign({}, sh, { minipc: Object.assign({}, mp, { desktops: Object.assign({ ubuntu: mp.desktop }, mp.desktops) }) });
  }
  // Same rule and words as the engine (fitShare): the mini-PC disk and the storage folder share the free disk space.
  // An amount just picked must fit; an amount saved earlier is lowered to fit. Returns the lowered amounts.
  function checkFits(which, cfg, picked = {}) {
    const max = shareMax();
    if (!max) return {};
    const cores = (v) => `${v} ${v === 1 ? 'core' : 'cores'}`;
    const gbOf = (what) => (v) => `${v} GB of ${what}`;
    const fixed = {};
    const check = (field, limit, what, amount) => {
      if (n(cfg[field]) <= limit) return;
      if (limit < 1) fail(`Nothing is left to share here: your ${what} ${what === 'cores' ? 'are' : 'is'} already shared.`);
      if (picked[field] !== undefined) fail(`You can share up to ${amount(limit)} here. The rest is already shared.`);
      fixed[field] = limit;
    };
    if (which === 'minipc') {
      check('cores', max.minipc.cores, 'cores', cores);
      check('ramGb', max.minipc.ramGb, 'RAM', gbOf('RAM'));
      check('diskGb', max.minipc.diskGb, 'disk space', gbOf('disk space'));
    } else if (which === 'storage') check('gb', max.storage.gb, 'disk space', gbOf('disk space'));
    return fixed;
  }
  // Prices and "Let people pay with Bonus hours": the same for every share (storage is credits only).
  // Prices above PRICE_MAX are refused, like the engine.
  function checkPrices(prices) {
    if (prices && typeof prices === 'object' && Object.values(prices).some((v) => n(v) > PRICE_MAX)) fail(`That price is too high. The most is ${PRICE_MAX} credits.`);
  }
  function setPrices(s, p, isStorage) {
    if (p.prices && typeof p.prices === 'object') {
      checkPrices(p.prices);
      for (const k of Object.keys(p.prices)) if (k in s.prices) s.prices[k] = Math.max(0.01, r2(n(p.prices[k])));
    }
    if (p.acceptCashHours !== undefined) {
      if (isStorage && p.acceptCashHours) fail('Storage is paid with credits only.');
      if (!isStorage) s.acceptCashHours = !!p.acceptCashHours;
    }
  }

  const HOSTS = [
    { alias: 'A7F3', cores: 8, ramGb: 32, diskGb: 500, cpu: 1.2, ram: 0.3, disk: 0.05, fast: true, online: true, rel: 0.99, gpu: 'RTX 4090', gpuMinute: 0.8, sGb: 2000, sDay: 0.02 },
    { alias: '7A6C', cores: 4, ramGb: 8, diskGb: 120, cpu: 0.7, ram: 0.2, disk: 0.03, fast: false, online: true, rel: 0.9, gpu: null, sGb: 150, sDay: 0.012 },
    { alias: 'C4B8', cores: 6, ramGb: 12, diskGb: 200, cpu: 1.35, ram: 0.28, disk: 0.05, fast: true, online: true, rel: 0.95, gpu: 'RX 7800 XT', gpuMinute: 0.55, sGb: 500, sDay: 0.022 },
    { alias: 'B2C9', cores: 16, ramGb: 64, diskGb: 1000, cpu: 1.45, ram: 0.32, disk: 0.06, fast: true, online: true, rel: 0.97, gpu: 'RTX 3080', gpuMinute: 0.6, sGb: 800, sDay: 0.018 },
    { alias: '9F0A', cores: 12, ramGb: 24, diskGb: 400, cpu: 1.1, ram: 0.27, disk: 0.05, fast: true, online: false, rel: 0.9, gpu: null, sGb: 0, sDay: 0.02 },
    { alias: 'E5D2', cores: 24, ramGb: 128, diskGb: 2000, cpu: 1.9, ram: 0.4, disk: 0.07, fast: true, online: true, rel: 0.995, gpu: 'RTX 4080', gpuMinute: 0.7, sGb: 4000, sDay: 0.025 },
  ];
  const hourly = (h, need, backup) => (h.cpu * n(need.cores, 1) + h.ram * n(need.ramGb, 1) + (h.disk * n(need.diskGb, 10)) / 24) * (backup ? 1.25 : 1);

  const CPU_MODEL = { A7F3: 'AMD Ryzen 9 7950X', '7A6C': 'Intel Core i5-8250U', C4B8: 'AMD Ryzen 5 5600X', B2C9: 'Intel Core i9-12900K', '9F0A': 'Intel Xeon E5-2680 v4', E5D2: 'AMD EPYC 7443P' };
  // Each demo host's Trust Score for this kind of sharing, and the hosts that take Bonus hours (not for storage).
  const TRUST = { A7F3: 14, '7A6C': 2, C4B8: 6, B2C9: 9, '9F0A': 0, E5D2: 21 };
  const CASH_HOURS = { A7F3: true, C4B8: true, E5D2: true };
  // Hosts whose Ubuntu desktop is ready to rent, and hosts getting it ready right now (hub v12: those can be picked too;
  // the renter watches it get ready). The others can't run Ubuntu.
  const DESKTOP_READY = { A7F3: true, C4B8: true, E5D2: true };
  const DESKTOP_BUILDING = { B2C9: 45 };
  // V0.0.1.9 hosts also make Ubuntu 26.04 and 26.10 for renters, one at a time ({ state, pct }); hosts missing here have
  // an older app (no desktops: they can't run them).
  const DESKTOPS_NEW = {
    A7F3: { ubuntu2604: { state: 'ready', pct: 100 }, ubuntu2610: { state: 'ready', pct: 100 } },
    C4B8: { ubuntu2604: { state: 'ready', pct: 100 }, ubuntu2610: { state: 'building', pct: 42 } },
    E5D2: { ubuntu2604: { state: 'ready', pct: 100 }, ubuntu2610: { state: 'ready', pct: 100 } },
    B2C9: { ubuntu2604: { state: 'idle', pct: 0 }, ubuntu2610: { state: 'ready', pct: 100 } },
  };
  const isDesk = (os) => typeof os === 'string' && os.startsWith('ubuntu');
  const OS_IDS = ['terminal', 'alpine', 'ubuntu', 'ubuntu2604', 'ubuntu2610'];
  const UBUNTU_NAME = { ubuntu: 'Ubuntu 24.04', ubuntu2604: 'Ubuntu 26.04', ubuntu2610: 'Ubuntu 26.10' };
  // V0.0.2.1 hosts also make each Ubuntu as a Server (no desktop, just the terminal; { state, pct }). Hosts missing here
  // have an older app: no Servers there ("Desktop or Server?" is not asked).
  const SERVERS = {
    E5D2: { ubuntu: { state: 'ready', pct: 100 }, ubuntu2604: { state: 'ready', pct: 100 }, ubuntu2610: { state: 'building', pct: 35 } },
    A7F3: { ubuntu: { state: 'ready', pct: 100 }, ubuntu2604: { state: 'idle', pct: 0 }, ubuntu2610: { state: 'idle', pct: 0 } },
  };
  const serverCanStart = (o, os) => {
    const d = o.servers && o.servers[os];
    return !!d && (d.state === 'ready' || d.state === 'building');
  };
  const SERVER_NOT_READY = "This PC can't get Ubuntu Server ready right now. Pick Desktop, or another PC.";
  const USE_REASONS = ['ai', 'gaming', 'render', 'general'];
  // "Desktop or Server?" and "Why are you renting this?" like the engine: { edition, useReason }.
  function pickedEdition(os, p) {
    if (!isDesk(os)) return null;
    if (p.edition !== undefined && p.edition !== null && p.edition !== '' && !['desktop', 'server'].includes(p.edition)) fail('Pick Desktop or Server.');
    return p.edition === 'server' ? 'server' : 'desktop';
  }
  function pickedReason(p) {
    if (p.useReason === undefined || p.useReason === null || p.useReason === '') return null;
    if (!USE_REASONS.includes(p.useReason)) fail('Pick a reason, or Skip.');
    return p.useReason;
  }
  // Is this Ubuntu ready on that demo host (no "Getting Ubuntu ready" step when it starts)?
  const deskReadyOn = (alias, os) => (os === 'ubuntu' ? !!DESKTOP_READY[alias] : !!(DESKTOPS_NEW[alias] && DESKTOPS_NEW[alias][os] && DESKTOPS_NEW[alias][os].state === 'ready'));
  // Demo PCs split into places (hub v11 slots): how many people at once, and how many places are taken.
  const PLACES = { B2C9: { slots: 3, taken: 1 }, E5D2: { slots: 2, taken: 0 } };
  const UBUNTU_NOT_READY = 'This PC can not get Ubuntu ready right now. Pick Alpine or Terminal, or another PC.';
  const ubuntuCanStart = (o, os) => {
    if (!os || os === 'ubuntu') return !!o.desktopReady || o.desktopState === 'building';
    const d = o.desktops && o.desktops[os];
    return !!d && (d.state === 'ready' || d.state === 'building');
  };
  // What one person may rent from a demo PC: an equal part of a PC split into places (whole cores and GB, at least 1).
  function slotCapOf(h) {
    const p = PLACES[h.alias];
    if (!p) return null;
    const part = (v) => Math.max(1, Math.floor(v / p.slots));
    return { cores: part(h.cores), ramGb: part(h.ramGb), diskGb: part(h.diskGb) };
  }
  function capFor(h) {
    const s = slotCapOf(h);
    return s ? { cores: Math.min(h.cores, s.cores), ramGb: Math.min(h.ramGb, s.ramGb), diskGb: Math.min(h.diskGb, s.diskGb) }
      : { cores: h.cores, ramGb: h.ramGb, diskGb: h.diskGb };
  }
  // A Bonus-hours request in the demo: the host says yes after a few seconds (debug.denyNext() makes it say no).
  let denyNext = false;

  function offerFor(kind, h) {
    // internet: true for every host on this version (a rented mini-PC uses the renter's own internet).
    const base = { offerId: `${kind}-${h.alias}`, kind, host: `Host #${h.alias}`, online: h.online, fast: h.fast, reliability: h.rel, internet: true, gpuName: h.gpu ? `NVIDIA GeForce ${h.gpu}`.replace('NVIDIA GeForce RX', 'AMD Radeon RX') : null, cpuModel: CPU_MODEL[h.alias] || null, trust: TRUST[h.alias] || 0, trustAll: (TRUST[h.alias] || 0) + 3, acceptCashHours: kind !== 'storage' && !!CASH_HOURS[h.alias], viaTor: h.alias === 'C4B8' }; // (C4B8: Private mode on)
    if (kind === 'minipc') {
      const places = PLACES[h.alias];
      const building = DESKTOP_BUILDING[h.alias];
      return Object.assign(base, { desktopReady: !!DESKTOP_READY[h.alias], desktopState: DESKTOP_READY[h.alias] ? 'ready' : building !== undefined ? 'building' : 'error',
        desktopPct: DESKTOP_READY[h.alias] ? 100 : building !== undefined ? building : 0,
        ...(DESKTOPS_NEW[h.alias] ? { desktops: clone(DESKTOPS_NEW[h.alias]) } : {}),
        servers: SERVERS[h.alias] ? clone(SERVERS[h.alias]) : {},
        // the real Ubuntu Desktop (26.04, 26.10; V0.0.2.1 hosts): until it is ready, Desktop is the light one
        realDesktops: h.alias === 'E5D2' ? { ubuntu2604: { state: 'building', pct: 40 }, ubuntu2610: { state: 'ready', pct: 100 } } : {},
        cap: capFor(h), prices: { cpuCoreHour: h.cpu, ramGbHour: h.ram, diskGbDay: h.disk }, estPerHour: r2(hourly(h, { cores: 2, ramGb: 4, diskGb: 20 }, false)),
        slots: places ? places.slots : null, slotsFree: places ? places.slots - places.taken : null, slotCap: slotCapOf(h) });
    }
    if (kind === 'storage') return Object.assign(base, { cap: { gb: h.sGb }, prices: { storageGb: r2(h.sDay * 100) }, estPerHour: r2((h.sDay * 10 * 2) / 24) });
    return Object.assign(base, { cap: { slots: 1 }, prices: { gpuMinute: h.gpuMinute }, estPerHour: r2(h.gpuMinute * 60) });
  }

  function offers(kind, need, limit) {
    const q = need || {};
    const kinds = kind === 'all' ? ['minipc', 'storage', 'gpu'] : [kind];
    if (!kinds.every((k) => ['minipc', 'storage', 'gpu'].includes(k))) fail('Unknown kind');
    const out = [];
    for (const k of kinds) {
      let list = HOSTS.slice();
      if (k === 'minipc') {
        list = list.filter((h) => {
          const c = capFor(h);
          const p = PLACES[h.alias];
          return (!p || p.taken < p.slots) && c.cores >= n(q.cores, 1) && c.ramGb >= n(q.ramGb, 1) && c.diskGb >= n(q.diskGb, 1);
        });
      } else if (k === 'storage') list = list.filter((h) => h.sGb > 0 && h.sGb >= n(q.gb, 1));
      else list = list.filter((h) => h.gpu);
      for (const h of list) out.push(offerFor(k, h));
    }
    out.sort((a, b) => (b.online - a.online) || b.trust - a.trust || a.estPerHour - b.estPerHour);
    return out.slice(0, Math.max(1, n(limit, 50)));
  }
  const hostOf = (offerId) => HOSTS.find((h) => offerId && offerId.endsWith(h.alias));

  function needUser() {
    if (!state.user) fail('Please sign in first (it is free and gives you 200 credits).');
  }
  function spend(amount) {
    state.user.credits = Math.max(0, state.user.credits - amount);
  }
  function makeAvatar(name) {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d');
    const hue = [...name].reduce((a, ch) => a + ch.charCodeAt(0), 0) % 360;
    const grad = g.createLinearGradient(0, 0, 128, 128);
    grad.addColorStop(0, `hsl(${hue},85%,62%)`);
    grad.addColorStop(1, `hsl(${(hue + 80) % 360},80%,55%)`);
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
    g.fillStyle = '#ffd36b';
    g.beginPath();
    g.arc(64, 68, 38, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#2b2033';
    g.beginPath();
    g.arc(50, 60, 5, 0, Math.PI * 2);
    g.arc(78, 60, 5, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = '#2b2033';
    g.lineWidth = 5;
    g.lineCap = 'round';
    g.beginPath();
    g.arc(64, 72, 18, 0.15 * Math.PI, 0.85 * Math.PI);
    g.stroke();
    return c.toDataURL('image/png');
  }
  // ---------------------------------------------------------------- accounts saved on this PC
  // Most recently used first. Each account keeps its own user, rentals and safe files (they live in state while
  // it is the current one). Sharing belongs to this PC: it stops whenever the account changes, like the engine.
  let saved = []; // [{ id, name, email, avatar, data: { user, rentals, storage } }]
  let switchingId = null;
  let failSwitch = null; // debug.failSwitch(): the next switch fails and goes back, like the engine does
  const SWITCH_MS = 1200;
  // Pretend Trust Scores for the demo people.
  const DEMO_PEOPLE = {
    'Sam Rivera': { trust: 7, trustByKind: { renter: 3, minipc: 4 }, cashHours: 1.5, cashProgress: 120, backupMinutes: 35 },
    'Priya Shah': { trust: 12, trustByKind: { renter: 5, minipc: 4, storage: 3 }, cashHours: 0, cashProgress: 340 },
  };
  // Google accounts the demo "signs in" with (the first one not on this PC yet).
  const GOOGLE_PEOPLE = [['Sam Rivera', 'sam.rivera@gmail.com'], ['Jordan Lee', 'jordan.lee@gmail.com'], ['Mia Chen', 'mia.chen@outlook.com']];
  let googlePending = null;
  const emptyStorage = () => ({ files: [], usedGb: 0, quotaGb: 0 });
  const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'user';
  const aliasOf = (name) => ([...name].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7) % 0xffff).toString(16).toUpperCase().padStart(4, '0');

  const LIVE_HERE = (r) => r.kind !== 'storage' && !['ended', 'out_of_credit', 'denied'].includes(r.state);
  function accountsView() {
    const me = state.user ? state.user.id : null;
    return saved.map((a) => ({
      id: a.id, name: a.name, email: a.email, avatar: a.avatar, current: a.id === me, switching: a.id === switchingId,
      stopsRentals: a.id === me ? state.rentals.filter(LIVE_HERE).length : 0,
    }));
  }
  // Like the engine: an account that leaves this PC stops its rentals from here; stored files stay.
  function stopRentalsHere() {
    const u = state.user;
    if (!u) return;
    const n = state.rentals.filter(LIVE_HERE).length;
    state.rentals = state.rentals.filter((r) => !LIVE_HERE(r));
    if (n) toast('info', `Stopped ${n} rental${n === 1 ? '' : 's'} of ${u.name} on this PC.`);
  }
  // The current account's rentals and files are in state: keep them with the account before it changes.
  function stash() {
    const a = state.user && saved.find((x) => x.id === state.user.id);
    if (a) Object.assign(a.data, { user: state.user, rentals: state.rentals, storage: state.storage });
  }
  function use(a) {
    stash();
    saved = [a, ...saved.filter((x) => x !== a)];
    state.user = a.data.user;
    state.rentals = a.data.rentals;
    state.storage = a.data.storage;
    // Like the engine: a sign-in the hub takes clears the ban notice; a banned account gets it again.
    state.blocked = banned.has(a.id) ? { kind: 'account', message: BAN_ACCOUNT } : null;
  }
  function signedOutNow() {
    stash();
    state.user = null;
    state.rentals = [];
    state.storage = emptyStorage();
    state.blocked = null;
  }
  function newAccount(name, email, opts) {
    const o = Object.assign({}, DEMO_PEOPLE[name], opts);
    let uid = `u_${slug(name)}`;
    while (saved.some((x) => x.id === uid)) uid += 'x';
    const avatar = o.avatar === undefined ? makeAvatar(name) : o.avatar;
    const user = {
      id: uid, name, email, avatar, alias: aliasOf(name), credits: o.credits === undefined ? 200 : o.credits,
      cashHours: n(o.cashHours), cashProgress: n(o.cashProgress), cashHourCredits: 500, backupMinutes: n(o.backupMinutes),
      trust: o.trust || 0, trustByKind: Object.assign({ renter: 0, minipc: 0, gpu: 0, storage: 0 }, o.trustByKind), fee: 0.5, nextAdAt: null,
    };
    return { id: uid, name, email, avatar, data: { user, rentals: [], storage: emptyStorage() } };
  }
  // Sharing on this PC stops when the account changes or signs out (the settings flip to off), and so do the
  // account's rentals from this PC.
  function stopSharing() {
    stopRentalsHere();
    const sh = state.sharing;
    for (const k of ['minipc', 'storage', 'gpu']) Object.assign(sh[k], { enabled: false, status: null, stoppingAt: null });
    sh.gpu.busy = false;
    state.hosting = [];
  }
  // Signs in (or, while signed in, adds the account and switches to it). The same name + email is the same account.
  function signIn(name, email, opts) {
    const key = `${name}|${email || ''}`.toLowerCase();
    const a = saved.find((x) => `${x.name}|${x.email || ''}`.toLowerCase() === key) || newAccount(name, email, opts);
    if (state.user && state.user.id !== a.id) stopSharing();
    use(a);
    push();
    return a;
  }
  // A saved account that is not the current one (for the scenarios).
  function keepAccount(name, email, opts) {
    const a = newAccount(name, email, opts);
    saved.push(a);
    return a;
  }
  const torReady = () => {
    state.privacy.tor = { state: 'ready', progress: 100, message: 'Your IP is hidden' };
  };

  function drawFractal() {
    const w = 560;
    const hgt = 315;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = hgt;
    const g = c.getContext('2d');
    const img = g.createImageData(w, hgt);
    const max = 200;
    const cx = -0.745;
    const cy = 0.12;
    const scale = 0.5 / w;
    for (let py = 0; py < hgt; py++) {
      for (let px = 0; px < w; px++) {
        const x0 = cx + (px - w / 2) * scale;
        const y0 = cy + (py - hgt / 2) * scale;
        let x = 0;
        let y = 0;
        let i = 0;
        while (x * x + y * y <= 16 && i < max) {
          const xt = x * x - y * y + x0;
          y = 2 * x * y + y0;
          x = xt;
          i++;
        }
        const o = (py * w + px) * 4;
        if (i === max) {
          img.data[o] = 10;
          img.data[o + 1] = 8;
          img.data[o + 2] = 24;
        } else {
          const t = (i + 1 - Math.log2(Math.log(Math.sqrt(x * x + y * y)))) / 40;
          img.data[o] = 255 * (0.5 + 0.5 * Math.cos(6.283 * t));
          img.data[o + 1] = 255 * (0.5 + 0.5 * Math.cos(6.283 * (t + 0.33)));
          img.data[o + 2] = 255 * (0.5 + 0.5 * Math.cos(6.283 * (t + 0.67)));
        }
        img.data[o + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    return c.toDataURL('image/png');
  }

  // ---------------------------------------------------------------- fake terminal
  const terms = new Map();
  const termOut = (termId, data) => setTimeout(() => emit('terminal.data', { termId, data }), 15);
  const prompt = (t) => `\x1b[1;32mguest@minipc-${t.alias.toLowerCase()}\x1b[0m:\x1b[1;34m~\x1b[0m$ `;
  function run(t, line) {
    const [cmd, ...args] = line.trim().split(/\s+/);
    switch (cmd) {
      case '': return '';
      case 'help': return 'You can try: ls, uname -a, whoami, nproc, free -h, df -h, date, echo, clear, exit\r\n';
      case 'ls': return '\x1b[1;34mprojects\x1b[0m  \x1b[1;34mdatasets\x1b[0m  train.py  notes.txt  \x1b[1;32mrun.sh\x1b[0m\r\n';
      case 'uname': return args.includes('-a') ? `Linux minipc-${t.alias.toLowerCase()} 6.8.0-45-generic #45-Ubuntu SMP PREEMPT_DYNAMIC x86_64 GNU/Linux\r\n` : 'Linux\r\n';
      case 'whoami': return 'guest\r\n';
      case 'nproc': return `${t.spec.cores}\r\n`;
      case 'free': return `               total        used        free\r\nMem:           ${t.spec.ramGb}Gi       0.6Gi       ${t.spec.ramGb - 0.6}Gi\r\n`;
      case 'df': return `Filesystem      Size  Used Avail Use% Mounted on\r\n/dev/vda1        ${t.spec.diskGb}G  2.1G  ${t.spec.diskGb - 2.1}G  11% /\r\n`;
      case 'date': return `${new Date().toString()}\r\n`;
      case 'echo': return `${args.join(' ')}\r\n`;
      case 'clear': return '\x1b[2J\x1b[3J\x1b[H';
      case 'exit': return null;
      default: return `${cmd}: command not found\r\n`;
    }
  }
  function termInput(termId, data) {
    const t = terms.get(termId);
    if (!t) fail('This terminal is closed');
    let out = '';
    const s = String(data);
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\x1b') {
        const m = /^\x1b(\[[0-9;?]*[A-Za-z~]|O[A-Za-z])/.exec(s.slice(i));
        i += m ? m[0].length - 1 : 0;
      } else if (ch === '\r' || ch === '\n') {
        const res = run(t, t.line);
        t.line = '';
        if (res === null) {
          termOut(termId, `${out}\r\nlogout\r\n`);
          terms.delete(termId);
          setTimeout(() => emit('terminal.exit', { termId, code: 0 }), 40);
          return;
        }
        out += `\r\n${res}${prompt(t)}`;
      } else if (ch === '\x7f' || ch === '\b') {
        if (t.line) {
          t.line = t.line.slice(0, -1);
          out += '\b \b';
        }
      } else if (ch === '\x03') {
        t.line = '';
        out += `^C\r\n${prompt(t)}`;
      } else if (ch >= ' ') {
        t.line += ch;
        out += ch;
      }
    }
    if (out) termOut(termId, out);
  }

  // ---------------------------------------------------------------- scenarios
  function addRental(r) {
    const full = Object.assign({ id: id('r'), os: r.kind === 'minipc' ? 'terminal' : null, edition: r.kind === 'minipc' && isDesk(r.os) ? 'desktop' : null, computerId: null, hostName: null, start: null, backup: false, usage: {}, spentCredits: 0, ratePerHour: 1, payWith: 'platform', hoursUsed: 0, requestExpiresAt: null, startedAt: ago(20), message: '' }, r);
    state.rentals.push(full);
    return full;
  }
  // starting -> booting -> active, like a real mini-PC.
  function bootRental(rental) {
    const list = state.rentals;
    setTimeout(() => {
      if (rental.state !== 'starting') return;
      rental.state = 'booting';
      rental.message = isDesk(rental.os) ? 'Starting Ubuntu… The first start can take a few minutes.' : 'Turning the computer on…';
      push();
    }, 1500);
    setTimeout(() => {
      if (rental.state !== 'booting') return;
      rental.state = 'active';
      rental.message = '';
      rental.usage = rental.kind === 'gpu' ? { gpuSeconds: 0 } : { cpuPct: 5, ramGb: 0.8, diskGb: 2.1 };
      push();
      if (state.rentals === list) toast('success', rental.kind === 'gpu' ? 'Your GPU is ready!' : 'Your mini-PC is ready!');
    }, 3500);
  }
  // Pay with Bonus hours: the host has 10 minutes to say yes. In the demo it says yes after 4 seconds.
  function askWithHours(offer, what) {
    if (!offer.acceptCashHours) fail(`${offer.host} does not take Bonus hours. Pay with credits instead.`);
    if (n(state.user.cashHours) < 0.25) fail('You need at least 0.25 Bonus hours (15 minutes) to pay with them.');
    const r = addRental(Object.assign({
      state: 'requested', host: offer.host, usage: {}, ratePerHour: 0, payWith: 'cash_hours', startedAt: null,
      requestExpiresAt: new Date(Date.now() + 10 * 60000).toISOString(), message: '',
    }, what));
    push();
    toast('info', 'Asked the host. They have 10 minutes to say yes.');
    const no = denyNext;
    denyNext = false;
    setTimeout(() => {
      if (r.state !== 'requested') return;
      r.requestExpiresAt = null;
      if (no) {
        r.state = 'denied';
        r.message = `${offer.host} said no. Nothing was used. Try another host.`;
        push();
        return;
      }
      r.state = 'starting';
      r.startedAt = new Date().toISOString();
      r.message = `${offer.host} said yes. Starting…`;
      push();
      bootRental(r);
    }, 4000);
    return { rentalId: r.id, state: 'requested' };
  }
  const SCENARIOS = {
    default() {},
    loading() {
      neverReady = true;
      state.machine = null;
    },
    fresh() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      torReady();
    },
    busy() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      torReady();
      state.user.credits = 183.42;
      // Two more accounts saved on this PC: one with its own mini-PC running, one with a very long name and no picture.
      const priya = keepAccount('Priya Shah', 'priya.shah@outlook.com', { credits: 64.1 });
      priya.data.rentals.push({ id: id('r'), kind: 'minipc', state: 'active', host: 'Host #E5D2', spec: { cores: 2, ramGb: 4, diskGb: 20 }, backup: false, usage: { cpuPct: 21, ramGb: 1.4, diskGb: 3.3 }, spentCredits: 1.12, ratePerHour: 4.92, startedAt: ago(15), message: '' });
      keepAccount('Alexandria Montgomery-Fitzgerald', 'alexandria.montgomery-fitzgerald@design-studio.example.com', { avatar: null, credits: 12.5 });
      Object.assign(state.sharing.minipc, { enabled: true, acceptCashHours: true, desktop: { state: 'ready', progress: 100, text: '' },
        desktops: {
          ubuntu2604: { state: 'ready', progress: 100, text: '' },
          ubuntu2610: { state: 'building', progress: 42, text: 'Getting Ubuntu 26.10 ready…', step: 'download', label: 'Downloading Ubuntu 26.10', detail: 'Downloaded 251 of 598 MB' },
          'ubuntu2604-server': { state: 'ready', progress: 100, text: '' },
          'ubuntu2610-server': { state: 'building', progress: 0, text: 'Getting Ubuntu 26.10 Server ready…', step: 'download', label: 'Downloading Ubuntu 26.10 Server', detail: 'Waiting for its turn' },
          'ubuntu-server': { state: 'building', progress: 0, text: 'Getting Ubuntu 24.04 Server ready…', step: 'download', label: 'Downloading Ubuntu 24.04 Server', detail: 'Waiting for its turn' },
        } });
      // The storage share stops later today (a stop notice): its renter sees it in My stuff.
      const leaveAt = new Date(Date.now() + 40 * 60000).toISOString();
      Object.assign(state.sharing.storage, { enabled: true, stoppingAt: leaveAt });
      Object.assign(state.sharing.gpu, { enabled: true, busy: true });
      prepared.minipc = true;
      prepared.gpu = true;
      state.sharing.earnedToday = 4.37;
      state.sharing.earnedTotal = 52.8;
      state.hosting.push(
        { id: id('h'), kind: 'minipc', shareAs: 'pc', state: 'active', role: 'main', renter: 'Renter #9C2B', spec: { cores: 2, ramGb: 4, diskGb: 10 }, usage: { cpuPct: 40 }, earnedCredits: 3.1 },
        { id: id('h'), kind: 'minipc', shareAs: 'pc', state: 'active', role: 'standby', renter: 'Renter #41E7', spec: { cores: 1, ramGb: 2, diskGb: 10 }, usage: {}, earnedCredits: 0.29 },
        { id: id('h'), kind: 'storage', shareAs: 'pc', state: 'active', role: 'standby', renter: 'Renter #D3A1', spec: { gb: 12 }, usage: { storedGb: 3.2 }, earnedCredits: 0.98, quitAt: leaveAt },
        // Someone wants to pay with Bonus hours: it waits for my yes or no (Home > Requests for you).
        { id: id('h'), kind: 'minipc', shareAs: 'pc', state: 'requested', role: 'main', renter: 'Renter #6B10', spec: { cores: 2, ramGb: 8, diskGb: 20 }, usage: {}, earnedCredits: 0, payWith: 'cash_hours', renterTrust: 5, requestExpiresAt: new Date(Date.now() + 8 * 60000).toISOString() },
        { id: id('h'), kind: 'gpu', shareAs: 'pc', state: 'active', role: 'main', renter: 'Renter #3B9F', spec: {}, usage: {}, earnedCredits: 0.6 },
      );
      // This host gave notice: the mini-PC moves to another host by itself at quitAt (the engine writes the sentence).
      const quitAt = new Date(Date.now() + 25 * 60000);
      addRental({ kind: 'minipc', state: 'active', host: 'Host #A7F3', spec: { cores: 4, ramGb: 8, diskGb: 40 }, backup: true, usage: { cpuPct: 37, ramGb: 3.1, diskGb: 6.4 }, spentCredits: 2.15, ratePerHour: 7.55, startedAt: ago(42),
        quitAt: quitAt.toISOString(), moving: true, login: { username: 'fc', status: 'unavailable' },
        notice: `The host is leaving at ${quitAt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}. Your mini-PC will move to another PC by itself. Save your work before then.` });
      addRental({ kind: 'minipc', state: 'booting', host: 'Host #B2C9', spec: { cores: 2, ramGb: 4, diskGb: 20 }, usage: {}, spentCredits: 0, ratePerHour: 4.31, startedAt: ago(1), message: 'Turning the computer on… almost there!' });
      addRental({ kind: 'storage', state: 'active', host: 'Host #A7F3', spec: { gb: 10 }, usage: { storedGb: 2.4 }, spentCredits: 0.31, ratePerHour: 0.01, startedAt: ago(3000) });
      addRental({ kind: 'storage', state: 'active', host: 'Host #E5D2', spec: { gb: 10 }, usage: { storedGb: 2.4 }, spentCredits: 0.34, ratePerHour: 0.01, startedAt: ago(3000) });
      // Paid with Bonus hours: one running, one still waiting for the host to say yes.
      addRental({ kind: 'gpu', state: 'active', host: 'Host #E5D2', spec: {}, usage: { gpuSeconds: 900 }, ratePerHour: 0, payWith: 'cash_hours', hoursUsed: 0.25, startedAt: ago(15) });
      addRental({ kind: 'minipc', state: 'requested', host: 'Host #C4B8', spec: { cores: 2, ramGb: 4, diskGb: 20 }, usage: {}, ratePerHour: 0, payWith: 'cash_hours', startedAt: null, requestExpiresAt: new Date(Date.now() + 7 * 60000).toISOString() });
      // An Ubuntu 26.04 desktop PC (Open desktop), with its login ready.
      addRental({ kind: 'minipc', os: 'ubuntu2604', state: 'active', host: 'Host #E5D2', spec: { cores: 2, ramGb: 4, diskGb: 40 }, usage: { cpuPct: 18, ramGb: 1.6, diskGb: 9.1 }, spentCredits: 0.84, ratePerHour: 4.62, startedAt: ago(12) });
      state.storage.quotaGb = 10;
      state.storage.files = [
        { id: id('f'), name: 'holiday-photos.zip', size: 1.24 * GB, uploadedAt: ago(30), copies: 2 },
        { id: id('f'), name: 'science-project.pptx', size: 18.2 * MB, uploadedAt: ago(60 * 26), copies: 2 },
        { id: id('f'), name: 'minecraft-world-with-a-really-long-name-final-final-v2.zip', size: 412 * MB, uploadedAt: ago(60 * 24 * 9), copies: 2 },
        { id: id('f'), name: 'homework.docx', size: 86 * 1024, uploadedAt: ago(60 * 24 * 40), copies: 2 },
      ];
      state.storage.usedGb = r2(state.storage.files.reduce((a, f) => a + f.size, 0) / GB);
    },
    errors() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      state.hub.status = 'down';
      state.user.credits = 0.42;
      state.privacy.tor = { state: 'error', progress: 35, message: 'Tor could not connect. Check your internet.' };
      state.hub.connected = false;
      const noSpace = 'Not enough free disk space for the Ubuntu desktop (it needs 6 GB).';
      Object.assign(state.sharing.minipc, { enabled: true, status: { kind: 'error', text: "Couldn't prepare the mini-PC: not enough free disk space." },
        desktop: { state: 'error', progress: 0, text: noSpace },
        desktops: { ubuntu2604: { state: 'error', progress: 0, text: noSpace }, ubuntu2610: { state: 'error', progress: 0, text: noSpace } } });
      Object.assign(state.sharing.storage, { enabled: true, usedGb: 48, status: { kind: 'warn', text: 'Your shared folder is almost full.' } });
      Object.assign(state.sharing.gpu, { enabled: true, status: { kind: 'busy', text: 'Checking your graphics card…', progress: 70 } });
      addRental({ kind: 'minipc', state: 'error', host: 'Host #7A6C', spec: { cores: 2, ramGb: 4, diskGb: 20 }, spentCredits: 1.02, ratePerHour: 2.4, message: 'Host #7A6C stopped answering and there was no backup.' });
      addRental({ kind: 'minipc', state: 'out_of_credit', host: 'Host #C4B8', spec: { cores: 4, ramGb: 8, diskGb: 40 }, spentCredits: 12.3, ratePerHour: 8.1 });
      addRental({ kind: 'minipc', state: 'failover', host: 'Host #A7F3', backup: true, spec: { cores: 2, ramGb: 4, diskGb: 20 }, usage: { cpuPct: 12, ramGb: 1.1, diskGb: 3 }, spentCredits: 3.4, ratePerHour: 4.9, message: 'Host #A7F3 went away. Your backup is taking over…' });
      addRental({ kind: 'gpu', state: 'starting', host: 'Host #E5D2', spec: {}, usage: {}, ratePerHour: 42 });
      addRental({ kind: 'minipc', state: 'denied', host: 'Host #9D04', spec: { cores: 2, ramGb: 4, diskGb: 20 }, usage: {}, ratePerHour: 0, payWith: 'cash_hours', startedAt: null, message: 'Host #9D04 said no. Nothing was used. Try another host.' });
      frozen = true;
    },
    cloud() {
      state.hub.mode = 'supabase';
    },
    // Signed in, but this account has not agreed to this version of the Terms: a dialog that can't be closed.
    terms() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      torReady();
      state.legal.termsNeeded = true;
    },
    // The hub refused the signed-in Google account (state.blocked): a notice above everything with Sign out and
    // the other accounts on this PC. The Terms dialog under it must stay hidden.
    blocked() {
      torReady();
      keepAccount('Priya Shah', 'priya.shah@outlook.com', { credits: 64.1 });
      keepAccount('Alexandria Montgomery-Fitzgerald', 'alexandria.montgomery-fitzgerald@design-studio.example.com', { avatar: null, credits: 12.5 });
      const a = signIn('Sam Rivera', 'sam.rivera@gmail.com');
      banned.add(a.id);
      state.blocked = { kind: 'account', message: BAN_ACCOUNT };
      state.legal.termsNeeded = true;
    },
    // Signed out after the hub refused a Google account: Close hides the notice; "Continue as" another account.
    blockedout() {
      torReady();
      keepAccount('Priya Shah', 'priya.shah@outlook.com', { credits: 64.1 });
      state.blocked = { kind: 'account', message: BAN_ACCOUNT };
    },
    // A newer FastCompute is ready: the popup (Install now / Later), then the download, then "What's new".
    update() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      torReady();
      newer = NEXT;
      state.app.version = BEFORE_NEXT;
      state.support = { state: 'ok', latest: NEXT.version, min: '0.0.1.9', message: null };
      state.update = Object.assign(noUpdate(), NEXT, { state: 'available' });
    },
    // The same, while 2 people use this PC: updating now stops their PCs.
    updatebusy() {
      SCENARIOS.update();
      prepared.minipc = true;
      Object.assign(state.sharing.minipc, { enabled: true, status: null });
      state.hosting.push(
        { id: id('h'), kind: 'minipc', shareAs: 'pc', state: 'active', role: 'main', renter: 'Renter #9C2B', spec: { cores: 1, ramGb: 2, diskGb: 10 }, usage: {}, earnedCredits: 1.2 },
        { id: id('h'), kind: 'minipc', shareAs: 'pc', state: 'active', role: 'main', renter: 'Renter #41E7', spec: { cores: 1, ramGb: 2, diskGb: 10 }, usage: {}, earnedCredits: 0.4 },
      );
    },
    // The update is downloading (stays at 40%).
    downloading() {
      SCENARIOS.update();
      downloadStep = 0;
      Object.assign(state.update, { state: 'downloading', progress: 40 });
    },
    // This version is too old: only the "Please update FastCompute" popup works.
    oldversion() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      torReady();
      newer = NEXT;
      state.app.version = '0.0.1.8';
      state.support = { state: 'out_of_support', latest: NEXT.version, min: '0.0.2.0',
        message: `This version of FastCompute (V0.0.1.8) is out of support and can't be used any more. Please update to V${NEXT.version}.` };
      state.update = Object.assign(noUpdate(), NEXT, { state: 'available' });
    },
    // Hub v15 "view only": this version can't rent or share any more, but everything else works. A calm banner with
    // Update (no update found yet: it looks for it first); renting, Add to cart, Assemble, Yes to a request and turning
    // a share on are off; the share that is on is paused, the person using it goes on.
    viewonly() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      torReady();
      methods['cart.add']({ kind: 'pc', offerId: 'minipc-E5D2', cores: 4, ramGb: 8, diskGb: 40 }); // (from before)
      newer = NEXT;
      state.app.version = BEFORE_NEXT;
      state.support = { state: 'ok', latest: NEXT.version, min: BEFORE_NEXT, message: null };
      state.rentShareBlocked = { latest: NEXT.version,
        message: `This version of FastCompute (V${BEFORE_NEXT}) can't rent or share any more. Please update to V${NEXT.version} to rent and share again.` };
      prepared.minipc = true;
      Object.assign(state.sharing.minipc, { enabled: true, status: null });
      state.hosting.push(
        { id: id('h'), kind: 'minipc', shareAs: 'pc', state: 'active', role: 'main', renter: 'Renter #9C2B', spec: { cores: 2, ramGb: 4, diskGb: 10 }, usage: { cpuPct: 40 }, earnedCredits: 1.2 },
        { id: id('h'), kind: 'minipc', shareAs: 'pc', state: 'requested', role: 'main', renter: 'Renter #6B10', spec: { cores: 1, ramGb: 2, diskGb: 10 }, usage: {}, earnedCredits: 0, payWith: 'cash_hours', renterTrust: 5, requestExpiresAt: new Date(Date.now() + 8 * 60000).toISOString() },
      );
      addRental({ kind: 'minipc', state: 'active', host: 'Host #E5D2', spec: { cores: 2, ramGb: 4, diskGb: 20 }, usage: { cpuPct: 21, ramGb: 1.4, diskGb: 3.3 }, spentCredits: 1.12, ratePerHour: 4.92, startedAt: ago(15) });
    },
    // Known problems from GitHub: one banner each.
    notices() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      torReady();
      state.notices = [
        { id: 'gpu-slow', level: 'warn', text: 'Some graphics card rentals are slow right now. We are fixing it.' },
        { id: 'ubuntu-fast', level: 'info', text: 'New: Ubuntu desktops start in about a minute on most hosts.' },
      ];
    },
    // Just updated: "What's new" once.
    whatsnew() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      torReady();
      state.whatsNew = { version: NEXT.version, notes: NEXT.notes };
    },
    // An important fix (hotfix 1) went in by itself: the "Important notice" once, and Settings shows the hotfix.
    hotfix() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      torReady();
      state.app.hotfix = 1;
      state.hotfixNotice = { kind: 'applied', number: 1, notes: 'Fixed: getting Ubuntu 26.04 or 26.10 ready could stop with "provisioning failed (exit 100)".\nNow it tries another Ubuntu download server and goes on by itself.' };
    },
    // A hotfix did not work well on this PC and was taken back out by itself.
    hotfixback() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      torReady();
      state.hotfixNotice = { kind: 'rolled-back', number: 2, notes: 'Fixed: the Share page could show the wrong number of cores.' };
    },
    // Signed out on a PC that kept three accounts: the sign-in dialog and Home show "Continue as" rows.
    returning() {
      torReady();
      keepAccount('Sam Rivera', 'sam.rivera@gmail.com', { credits: 183.42 });
      keepAccount('Priya Shah', 'priya.shah@outlook.com', { credits: 64.1 });
      keepAccount('Alexandria Montgomery-Fitzgerald', 'alexandria.montgomery-fitzgerald@design-studio.example.com', { avatar: null, credits: 12.5 });
    },
    nogpu() {
      signIn('Sam Rivera', 'sam.rivera@gmail.com');
      torReady();
      Object.assign(state.machine, { cpuModel: 'Intel Core i3-6100U', cores: 2, ramGb: 4, gpuName: 'Intel(R) HD Graphics 520', gpuSupported: false, accel: 'whpx', diskFreeGb: 38 });
      state.sharing.minipc.cores = 1;
      state.sharing.minipc.ramGb = 1;
    },
    sparse() {
      // Like a real engine with many optional fields still missing.
      state = {
        ready: true,
        hub: null,
        user: { id: 'u_sparse', name: 'Sam', email: null, avatar: null },
        privacy: null,
        machine: null,
        sharing: { minipc: { enabled: true, status: { kind: 'busy', text: 'Preparing your mini-PC (one time)…', progress: 40 } } },
        rentals: [{ id: 'r1', kind: 'minipc', state: 'booting', host: 'Host #A7F3' }, { kind: 'storage', state: 'starting', usage: null }],
        hosting: [{ kind: 'gpu', role: 'main' }],
        storage: null,
      };
      frozen = true;
    },
  };

  // ---------------------------------------------------------------- methods
  const methods = {
    'app.getState': () => fullState(),
    'app.openExternal': ({ url }) => {
      if (!/^https:\/\//i.test(String(url))) fail('Only https links can be opened');
      return {};
    },
    // Google: the demo signs in with the first demo person not on this PC yet. While signed in this adds the
    // account and switches to it. A second call while one runs waits for the same sign-in (like the engine).
    'auth.signInGoogle': ({ acceptTerms } = {}) => {
      checkTerms(acceptTerms);
      if (googlePending) return googlePending;
      googlePending = (async () => {
        await sleep(1400);
        const person = GOOGLE_PEOPLE.find(([nm]) => !saved.some((a) => a.name === nm))
          || GOOGLE_PEOPLE.find(([nm]) => !state.user || state.user.name !== nm) || GOOGLE_PEOPLE[0];
        const isNew = !saved.some((a) => a.name === person[0]);
        signIn(person[0], person[1]);
        if (isNew) toast('success', 'Welcome! You got 200 free credits.');
        return { ok: true };
      })().finally(() => {
        googlePending = null;
      });
      return googlePending;
    },
    'auth.signInDev': ({ name, acceptTerms }) => {
      if (state.hub.mode !== 'local') fail('Test login only works with the local test hub');
      const nm = String(name || '').trim().slice(0, 40);
      if (!nm) fail('Please type a name');
      checkTerms(acceptTerms);
      signIn(nm, null);
      return { ok: true };
    },
    // Terms and Privacy, the rules and the host rules. The previews put the real texts in window.fcMockLegal.
    'legal.get': () => {
      const real = window.fcMockLegal && typeof window.fcMockLegal === 'object' ? window.fcMockLegal : null;
      return Object.assign({}, DEMO_LEGAL, real || {}, { termsVersion: LEGAL.termsVersion, rulesVersion: LEGAL.rulesVersion, hostVersion: LEGAL.hostVersion });
    },
    'legal.licenses': async () => {
      await sleep(250);
      return DEMO_LICENSES.map((x) => Object.assign({}, x));
    },
    // Updates: check, install (now / when nobody uses this PC), later; "What's new" after it.
    'update.check': async () => {
      if (['downloading', 'waiting', 'installing'].includes(state.update.state)) return updateView();
      state.update = Object.assign(noUpdate(), { state: 'checking' });
      push();
      await sleep(700);
      state.update = newer ? Object.assign(noUpdate(), newer, { state: 'available' }) : noUpdate();
      push();
      return updateView();
    },
    'update.install': ({ when } = {}) => {
      if (!['now', 'when_free'].includes(when)) fail('Pick when to update.');
      if (!newer) fail('You already have the newest version.');
      updateWhen = when;
      if (state.update.state === 'waiting' && when === 'now') state.update.state = 'installing';
      else if (!['downloading', 'installing'].includes(state.update.state)) Object.assign(state.update, newer, { state: 'downloading', progress: 0, message: null });
      push();
      return updateView();
    },
    'update.later': () => {
      state.update.later = true;
      push();
      return {};
    },
    'whatsNew.seen': () => {
      state.whatsNew = null;
      push();
      return {};
    },
    'hotfix.noticeSeen': () => {
      state.hotfixNotice = null;
      push();
      return {};
    },
    'notices.dismiss': ({ id: nid }) => {
      state.notices = state.notices.filter((x) => x.id !== nid);
      push();
      return {};
    },
    // Help and reports. The demo makes ticket numbers like the hub: FC-123456.
    'support.help': async () => {
      await sleep(200);
      return { faq: clone(FAQ), email: 'Support.FastCompute@gmail.com' };
    },
    'support.reportProblem': async ({ text } = {}) => {
      if (!String(text || '').trim()) fail('Please write what went wrong.');
      await sleep(500);
      return { ticket: ticket() };
    },
    'support.reportUser': async ({ rentalId, reason } = {}) => {
      needUser();
      if (!['illegal', 'deepfake', 'mining', 'rude', 'other'].includes(reason)) fail('Please pick what happened.');
      if (!String(rentalId || '').trim()) fail('That rental is not on this PC any more.');
      await sleep(400);
      return { ticket: ticket() };
    },
    'support.emailUs': () => ({}),
    'legal.acceptTerms': ({ version, ageGroup }) => {
      needUser();
      checkTerms({ version, ageGroup });
      state.legal.termsNeeded = false;
      push();
      return { ok: true };
    },
    'legal.acceptHost': ({ version } = {}) => {
      needUser();
      if (String(version || '') !== LEGAL.hostVersion) fail('Please agree to the host rules first.');
      state.legal.hostNeeded = false;
      push();
      return { ok: true };
    },
    // Like the engine: the user is null for a moment and the account's row says switching. On a failure the
    // previous account comes back.
    'auth.switchAccount': async ({ id: target }) => {
      const a = saved.find((x) => x.id === target);
      if (!a) fail('That account is not on this PC any more.');
      if (state.user && state.user.id === a.id) return { ok: true };
      if (switchingId) fail('Already switching accounts. Please wait a moment.');
      const from = state.user ? saved.find((x) => x.id === state.user.id) : null;
      if (from) stopSharing();
      switchingId = a.id;
      signedOutNow();
      push();
      await sleep(SWITCH_MS);
      switchingId = null;
      const failure = failSwitch;
      failSwitch = null;
      if (failure) {
        if (failure.forget) saved = saved.filter((x) => x !== a);
        if (from) use(from);
        push();
        fail(failure.message.replace('<Name>', a.name));
      }
      use(a);
      push();
      return { ok: true };
    },
    'auth.forgetAccount': ({ id: target }) => {
      if (state.user && state.user.id === target) fail('This is the account you are using now. Sign out to remove it.');
      saved = saved.filter((x) => x.id !== target);
      push();
      return {};
    },
    // Signs out on this PC only: the current account is removed from the list, the others stay.
    'auth.signOut': () => {
      if (state.user) {
        stopSharing();
        const me = state.user.id;
        signedOutNow();
        saved = saved.filter((x) => x.id !== me);
      }
      push();
      return {};
    },
    'sharing.update': (p) => {
      needUser();
      if (!['minipc', 'storage', 'gpu'].includes(p.kind)) fail('Unknown sharing kind');
      const s = state.sharing[p.kind];
      if (p.enabled === true && !s.enabled) needRentShare();
      const m = state.machine;
      if (p.kind === 'gpu' && p.enabled && !m.gpuSupported) fail("This graphics card can't be shared yet");
      checkHost(s, p);
      checkPrices(p.prices);
      // New amounts stay within this PC; while the share is (or turns) on they must also fit next to the other share.
      const next = {};
      if (p.kind === 'minipc') {
        if (p.cores !== undefined) next.cores = clampInt(p.cores, 1, Math.max(1, m.cores - 1));
        if (p.ramGb !== undefined) next.ramGb = clampInt(p.ramGb, 1, Math.max(1, m.ramGb - 4));
        if (p.diskGb !== undefined) next.diskGb = clampInt(p.diskGb, 1, Math.max(1, m.diskFreeGb - 10));
      }
      if (p.kind === 'storage' && p.gb !== undefined) next.gb = clampInt(p.gb, 1, Math.max(1, m.diskFreeGb - 10));
      if (p.enabled !== undefined ? p.enabled : s.enabled) Object.assign(next, checkFits(p.kind, Object.assign({}, s, next), p));
      if (p.kind === 'minipc') {
        // "People at the same time" (1 to 4): each person needs at least 1 core and 1 GB, like the engine.
        const c = Object.assign({}, s, next);
        const most = Math.max(1, Math.min(4, Math.floor(n(c.cores, 1)), Math.floor(n(c.ramGb, 1)), Math.floor(n(c.diskGb, 1))));
        if (p.slots !== undefined && clampInt(p.slots, 1, 4) > most) fail(`Each person needs at least 1 core and 1 GB of memory. Pick up to ${most} ${most === 1 ? 'person' : 'people'}.`);
        next.slots = Math.min(most, p.slots !== undefined ? clampInt(p.slots, 1, 4) : clampInt(c.slots, 1, 4));
      }
      Object.assign(s, next);
      if (p.enabled !== undefined) switchedByHand({ kind: p.kind }, !!p.enabled);
      if (p.enabled !== undefined && !!p.enabled !== s.enabled) {
        s.enabled = !!p.enabled;
        enabledAt[p.kind] = Date.now();
        if (!s.enabled) {
          state.hosting = state.hosting.filter((x) => x.kind !== p.kind);
          s.status = null;
        } else if (p.kind === 'minipc' && !prepared.minipc) {
          s.status = { kind: 'busy', text: 'Preparing your mini-PC (one time)…', progress: 0 };
        } else if (p.kind === 'gpu' && !prepared.gpu) {
          s.status = { kind: 'busy', text: 'Testing your graphics card…', progress: 0 };
        } else if (p.kind === 'storage') {
          s.status = { kind: 'info', text: 'Checking your folder…' };
          setTimeout(() => {
            if (s.status && s.status.kind === 'info') s.status = null;
            push();
          }, 2000);
        }
      }
      setPrices(s, p, p.kind === 'storage');
      push();
      return sharingView();
    },
    'sharing.chooseFolder': async () => {
      await sleep(300);
      state.sharing.storage.folder = 'D:\\FastCompute Share';
      push();
      return { folder: state.sharing.storage.folder };
    },
    // No new renters from now; at stoppingAt the people using it move to another host and the share turns off.
    'sharing.stopWithNotice': ({ kind, minutes }) => {
      needUser();
      const w = { kind };
      if (!['minipc', 'storage', 'gpu'].includes(w.kind)) fail('Unknown sharing kind');
      const mins = Number(minutes);
      if (![10, 30, 60].includes(mins)) fail('Pick 10, 30 or 60 minutes.');
      const s = shareOf(w);
      if (!s.enabled) fail('This is not shared right now.');
      const rows = shareRows(w).filter((x) => x.role === 'main');
      // Nobody uses it: it turns off at once.
      if (!rows.length) {
        Object.assign(s, { enabled: false, stoppingAt: null, status: null });
        state.hosting = state.hosting.filter((x) => !shareRows(w).includes(x));
        push();
        return { stoppingAt: null, rentals: 0, trustChange: 0 };
      }
      const stoppingAt = new Date(Date.now() + mins * 60000).toISOString();
      s.stoppingAt = stoppingAt;
      for (const x of shareRows(w)) x.quitAt = stoppingAt;
      const trustChange = w.kind === 'storage' || mins >= 45 ? 0 : mins >= 30 ? -2 : -4;
      if (state.user) state.user.trust = Math.max(0, n(state.user.trust) + trustChange);
      push();
      return { stoppingAt, rentals: rows.length, trustChange };
    },
    'market.list': ({ kind, need, limit }) => offers(kind || 'all', need, limit),
    'rent.minipc': (p) => {
      needUser();
      needRentShare();
      checkRules(p.agreeRules);
      const need = { cores: clampInt(p.cores, 1, 64), ramGb: clampInt(p.ramGb, 1, 256), diskGb: clampInt(p.diskGb, 1, 4000) };
      const list = offers('minipc', need).filter((o) => o.online);
      const offer = (p.offerId && list.find((o) => o.offerId === p.offerId)) || list[0];
      if (!offer) fail('No computer this big is free right now');
      const os = OS_IDS.includes(p.os) ? p.os : 'terminal';
      const edition = pickedEdition(os, p);
      pickedReason(p);
      if (isDesk(os) && edition === 'desktop' && need.ramGb < 2) fail('The Ubuntu desktop needs at least 2 GB of RAM. Pick 2 GB or more.');
      if (edition === 'desktop' && !ubuntuCanStart(offer, os)) fail(UBUNTU_NOT_READY);
      if (edition === 'server' && !serverCanStart(offer, os)) fail(SERVER_NOT_READY);
      if (p.payWith === 'cash_hours') return askWithHours(offer, { kind: 'minipc', spec: need, os, edition, purpose: p.purpose || 'minipc' });
      const rate = r2(hourly(hostOf(offer.offerId), need, !!p.backup));
      if (state.user.credits < rate * 0.1) fail('Not enough credits. Share your PC to earn more.');
      const rental = addRental({ kind: 'minipc', os, edition, state: 'starting', host: offer.host, spec: need, backup: !!p.backup, usage: {}, ratePerHour: rate, payWith: 'platform', purpose: p.purpose || 'minipc', startedAt: new Date().toISOString(), message: 'Finding a host…' });
      push();
      bootRental(rental);
      if (rental.purpose === 'minipc') toast('success', 'Your mini-PC is starting. It will be ready in a minute or two.');
      return { rentalId: rental.id, state: 'starting' };
    },
    'rent.quoteStorage': storageQuote,
    'rent.storage': ({ copies, agreeRules, waitingId }) => {
      needUser();
      needRentShare();
      checkRules(agreeRules);
      if (!copies?.length) fail('Review the storage copies and their prices before renting.');
      const quote = storageQuote({ gb: copies[0].gb, offerId: copies[0].offerId, copies });
      const waiting = state.rentals.find((r) => r.id === waitingId && r.state === 'waiting');
      if (waitingId && waiting?.spec.gb !== quote.gb) fail('Review the waiting storage again.');
      const rentals = buyStorage(quote, waiting?.computerId);
      if (waiting) {
        state.rentals.splice(state.rentals.indexOf(waiting), 1);
        const pc = state.rentals.find((r) => r.kind === 'minipc' && r.computerId && r.computerId === waiting.computerId);
        if (pc) pc.storageOnStop = 'keep';
      }
      push();
      toast('success', 'Storage rented. Each copy renews every 30 days.');
      return { rentalIds: rentals.map((r) => r.id) };
    },
    'rent.gpu': ({ offerId, payWith }) => {
      needUser();
      needRentShare();
      const list = offers('gpu').filter((o) => o.online);
      const o = list.find((x) => x.offerId === offerId) || list[0];
      if (payWith === 'cash_hours') return askWithHours(o, { kind: 'gpu', spec: {}, purpose: 'gpu' });
      const r = addRental({ kind: 'gpu', state: 'active', host: o.host, spec: {}, usage: { gpuSeconds: 0 }, ratePerHour: r2(o.prices.gpuMinute * 60), payWith: 'platform', startedAt: new Date().toISOString() });
      push();
      return { rentalId: r.id, state: 'active' };
    },
    // Ubuntu desktop PCs: the address of the desktop's screen (the demo shows a picture instead).
    'desktop.open': ({ rentalId, width, height }) => {
      needUser();
      const r = state.rentals.find((x) => x.id === rentalId);
      if (!r) fail('That rental is already gone');
      if (!isDesk(r.os) || r.edition === 'server') fail('This PC has no desktop. Use its terminal instead.');
      if (r.state !== 'active') fail('The PC is not ready yet. Try again in a moment.');
      return { url: `ws://127.0.0.1:5901/${id('demo')}`, width: clampInt(width || 1280, 800, 3840), height: clampInt(height || 800, 600, 2160), fastInput: false };
    },
    'desktop.close': () => ({}),
    // As the host: say yes or no to someone who wants to pay with Bonus hours.
    'rental.answer': ({ rentalId, accept }) => {
      needUser();
      if (accept) needRentShare();
      const x = state.hosting.find((hh) => hh.id === rentalId);
      if (!x || x.state !== 'requested') fail('That request was already answered.');
      x.state = accept ? 'active' : 'denied';
      x.requestExpiresAt = null;
      push();
      if (accept) toast('success', 'You said yes. It is starting now. You earn Trust Score when it ends well.');
      else {
        setTimeout(() => {
          state.hosting = state.hosting.filter((hh) => hh !== x);
          push();
        }, 4000);
      }
      return { state: accept ? 'starting' : 'denied' };
    },
    'wallet.history': () => {
      needUser();
      const u = state.user;
      const ledger = [{ amount: 200, unit: 'credits', reason: 'signup_bonus', at: ago(4000) }];
      if (u.name === 'Sam Rivera') {
        ledger.push({ amount: 50, unit: 'credits', reason: 'ad_reward', at: ago(300) }, { amount: -2.15, unit: 'credits', reason: 'rent', at: ago(40) },
          { amount: 3.1, unit: 'credits', reason: 'earn', at: ago(30) }, { amount: 0.29, unit: 'credits', reason: 'earn_backup', at: ago(22) },
          { amount: 0.25, unit: 'cash_hours', reason: 'backup_bonus', at: ago(21) },
          { amount: -0.5, unit: 'cash_hours', reason: 'rent', at: ago(18) });
      }
      return {
        ledger,
        trust: n(u.trust) ? [
          { kind: 'minipc', delta: 1, reason: 'stayed_online', at: ago(25) },
          { kind: 'renter', delta: 1, reason: 'finished_job', at: ago(35) },
          { kind: 'minipc', delta: 2, reason: 'served_cash_hours', at: ago(15) },
        ] : [],
      };
    },
    'rental.end': ({ rentalId }) => {
      const r = state.rentals.find((x) => x.id === rentalId);
      if (!r) fail('That rental is already gone');
      const list = state.rentals;
      const stop = [r];
      if (r.kind === 'minipc' && r.computerId) {
        for (const part of list.filter((x) => x !== r && x.computerId === r.computerId && x.state !== 'ended')) {
          if (part.kind === 'storage' && (r.storageOnStop === 'keep' || part.state === 'waiting')) part.computerId = null;
          else stop.push(part);
        }
      }
      for (const part of stop) {
        part.message = part.state === 'requested' ? 'You cancelled the request.' : 'Stopped';
        if (part.kind === 'storage' && part.state !== 'waiting') {
          state.storage.quotaGb = Math.max(0, state.storage.quotaGb - part.spec.gb / (part.copyCount || 2));
        }
        part.state = 'ended';
        part.start = null;
        part.storageRenewsAt = null;
      }
      if (r.kind === 'storage' && r.computerId && !list.some((x) => x.kind === 'storage' && x.computerId === r.computerId && x.state === 'active')) {
        const pc = list.find((x) => x.computerId === r.computerId && x.kind === 'minipc');
        if (pc) pc.storageOnStop = null;
      }
      push();
      // The list belongs to this account even if another one is current by then.
      setTimeout(() => {
        for (const part of stop) {
          const i = list.indexOf(part);
          if (i >= 0) list.splice(i, 1);
        }
        push();
      }, 4000);
      return {};
    },
    'terminal.open': ({ rentalId }) => {
      const r = state.rentals.find((x) => x.id === rentalId && x.kind === 'minipc');
      if (!r || r.state !== 'active') fail('This mini-PC is not running');
      const termId = id('t');
      const t = { alias: r.host.replace(/^.*#/, ''), spec: r.spec, line: '' };
      terms.set(termId, t);
      termOut(termId, `\x1b[1;36mWelcome to your FastCompute mini-PC!\x1b[0m\r\nUbuntu 24.04 · ${r.spec.cores} cores · ${r.spec.ramGb} GB RAM · ${r.spec.diskGb} GB disk\r\nType \x1b[1mhelp\x1b[0m to see what you can do.\r\n\r\n${prompt(t)}`);
      return { termId };
    },
    'terminal.write': ({ termId, data }) => {
      termInput(termId, data);
      return {};
    },
    'terminal.resize': ({ termId }) => {
      if (!terms.has(termId)) fail('This terminal is closed');
      return {};
    },
    'terminal.close': ({ termId }) => {
      terms.delete(termId);
      return {};
    },
    'files.upload': async () => {
      needUser();
      if (state.storage.quotaGb <= 0) fail("You don't have safe space yet. Rent some storage first.");
      await sleep(300);
      const pool = [['holiday-photos.zip', 1.24 * GB], ['science-project.pptx', 18.2 * MB], ['minecraft-world.zip', 412 * MB], ['family-video.mp4', 2.1 * GB], ['homework.docx', 86 * 1024], ['music-mix.mp3', 7.4 * MB]];
      const next = pool.find(([name]) => !state.storage.files.some((f) => f.name === name)) || pool[0];
      setTimeout(() => {
        if ((state.storage.usedGb * GB + next[1]) / GB > state.storage.quotaGb) {
          toast('warn', 'Not enough safe space for that file');
          return;
        }
        state.storage.files.unshift({ id: id('f'), name: next[0], size: next[1], uploadedAt: new Date().toISOString(), copies: 2 });
        state.storage.usedGb = r2(state.storage.files.reduce((a, f) => a + f.size, 0) / GB);
        push();
        toast('success', `Uploaded ${next[0]}.`);
      }, 700);
      return { started: 1 };
    },
    'files.download': ({ fileId }) => {
      const f = state.storage.files.find((x) => x.id === fileId);
      if (!f) fail('That file is gone');
      return { savedTo: `${HOME}\\Downloads\\${f.name}` };
    },
    'files.delete': ({ fileId }) => {
      state.storage.files = state.storage.files.filter((x) => x.id !== fileId);
      state.storage.usedGb = r2(state.storage.files.reduce((a, f) => a + f.size, 0) / GB);
      push();
      return {};
    },
    'gpu.runDemo': async ({ demo }) => {
      needUser();
      await sleep(900);
      if (demo === 'fractal') {
        spend(0.03);
        push();
        return { image: drawFractal(), text: 'Drawn on Host #A7F3 (RTX 4090)', gpuSeconds: 0.21, credits: 0.03 };
      }
      if (demo !== 'speedtest') fail('Unknown demo');
      spend(0.05);
      push();
      return { text: '18.6 TFLOPS About 25× faster than this PC!', gpuSeconds: 3.0, credits: 0.05 };
    },
    'connect.bridge': ({ rentalId }) => {
      const r = state.rentals.find((x) => x.id === rentalId && x.kind === 'minipc');
      if (!r || r.state !== 'active') fail('This mini-PC is not running');
      const port = 52200 + (seq % 50);
      const keyPath = `${HOME}\\.fastcompute\\keys\\${r.id}`;
      return { host: '127.0.0.1', port, user: 'guest', sshCommand: `ssh -i "${keyPath}" -p ${port} guest@127.0.0.1`, keyPath };
    },
    'connect.openVSCode': () => {
      toast('info', '(Demo) VS Code would open now');
      return {};
    },
    // publicName: a username others see instead of "Host #A7F3" ('' or null = off). The demo says "taken" for 'taken'.
    'settings.update': async (p) => {
      if (p.publicName !== undefined) {
        needUser();
        const name = String(p.publicName || '').trim();
        if (name && !/^[A-Za-z0-9_]{3,20}$/.test(name)) fail('Use 3 to 20 letters, numbers or _ (no spaces).');
        if (name.toLowerCase() === 'taken') {
          await sleep(300);
          fail('That username is taken. Try another one.');
        }
        state.settings.publicName = name || null;
      }
      for (const k of ['startWithWindows', 'privateMode']) if (p[k] !== undefined) state.settings[k] = !!p[k];
      if (p.privateMode !== undefined) {
        state.privacy.privateMode = !!p.privateMode;
        state.privacy.tor = p.privateMode ? { state: 'starting', progress: 0, message: 'Connecting to Tor…' } : { state: 'off', progress: 0, message: '' };
      }
      push();
      return state.settings;
    },
    'settings.enableSpeedBoost': async () => {
      await sleep(1200);
      return { ok: true, rebootNeeded: true };
    },
  };

  // ---------------------------------------------------------------- live ticking
  // The demo update: downloads, then waits for nobody to use this PC (when_free) or installs. After installing,
  // FastCompute "opens again" as the new version and shows What's new.
  let installAt = 0;
  function tickUpdate() {
    const u = state.update;
    if (!u || !newer) return;
    if (u.state === 'downloading' && downloadStep > 0) {
      u.progress = Math.min(100, n(u.progress) + downloadStep);
      if (u.progress >= 100) {
        u.state = updateWhen === 'when_free' && busyHosting() > 0 ? 'waiting' : 'installing';
        installAt = Date.now() + 2500;
      }
      push();
    } else if (u.state === 'waiting' && busyHosting() === 0) {
      u.state = 'installing';
      installAt = Date.now() + 2500;
      push();
    } else if (u.state === 'installing' && installAt && Date.now() >= installAt) {
      installAt = 0;
      // Updating now stops the PCs people use here (the engine also takes 5 Trust Score for each).
      state.hosting = state.hosting.filter((x) => !(x.role === 'main' && !['ended', 'requested', 'denied'].includes(x.state)));
      state.app.version = newer.version;
      state.support = { state: 'ok', latest: newer.version, min: state.support.min, message: null };
      state.rentShareBlocked = null; // (the new version can rent and share again)
      state.whatsNew = { version: newer.version, notes: newer.notes };
      state.update = noUpdate();
      newer = null;
      push();
    }
  }

  function tick() {
    tickUpdate();
    if (frozen) return;
    const tor = state.privacy.tor;
    if (state.privacy.privateMode && tor.state === 'starting') {
      tor.progress = Math.min(100, tor.progress + 9 + Math.round(Math.random() * 5));
      if (tor.progress >= 100) Object.assign(tor, { state: 'ready', message: 'Your IP is hidden' });
    }
    const sh = state.sharing;
    for (const [kind, step] of [['minipc', 20], ['gpu', 40]]) {
      const st = sh[kind].status;
      if (sh[kind].enabled && st && st.kind === 'busy') {
        st.progress = Math.min(100, n(st.progress) + step);
        if (st.progress >= 100) {
          prepared[kind] = true;
          sh[kind].status = null;
          enabledAt[kind] = Date.now();
        }
      }
    }
    const u = state.user;
    // Rentals keep running and using credits for every account on this PC, not only the signed-in one.
    stash();
    const books = saved.map((a) => a.data);
    if (u && !saved.some((a) => a.id === u.id)) books.push({ user: u, rentals: state.rentals, storage: state.storage });
    for (const b of books) {
      for (const r of b.rentals) {
        if (r.state === 'requested' && r.requestExpiresAt && Date.parse(r.requestExpiresAt) <= Date.now()) {
          r.state = 'denied';
          r.requestExpiresAt = null;
          r.message = `${r.host || 'The host'} did not answer in time. Nothing was used.`;
        }
        if (r.state !== 'active' && r.state !== 'failover') continue;
        if (r.payWith === 'cash_hours') {
          // Bonus hours tick in real time, so the demo does not run out of them.
          const used = 1 / 3600;
          r.hoursUsed = n(r.hoursUsed) + used;
          if (b.user) b.user.cashHours = Math.max(0, n(b.user.cashHours) - used);
          if (b.user && b.user.cashHours <= 0) {
            r.state = 'out_of_credit';
            r.message = 'Stopped: out of Bonus hours.';
          }
        } else {
          const cost = (r.ratePerHour * SPEED) / 3600;
          r.spentCredits += cost;
          if (b.user) b.user.credits = Math.max(0, b.user.credits - cost);
        }
        if (r.kind === 'minipc') {
          r.usage.cpuPct = Math.max(3, Math.min(97, n(r.usage.cpuPct, 20) + (Math.random() - 0.5) * 18));
          r.usage.ramGb = r2(r.spec.ramGb * (0.3 + Math.random() * 0.2));
        } else if (r.kind === 'storage') r.usage.storedGb = b.storage.usedGb;
        else if (r.kind === 'gpu') r.usage.gpuSeconds = n(r.usage.gpuSeconds) + SPEED / 10;
      }
    }
    const mp = sh.minipc;
    // The Ubuntu desktops for renters get ready once the mini-PC is prepared, one at a time (26.04, 26.10, then 24.04),
    // then (V0.0.2.1) the Ubuntu Servers: the download, then the setup, with the numbers (like the real engine, which
    // starts as soon as the app opens). The ones waiting for their turn say so.
    const desks = [['ubuntu2604', 'Ubuntu 26.04'], ['ubuntu2610', 'Ubuntu 26.10'], ['ubuntu', 'Ubuntu 24.04'],
      ['ubuntu2604-server', 'Ubuntu 26.04 Server'], ['ubuntu2610-server', 'Ubuntu 26.10 Server'], ['ubuntu-server', 'Ubuntu 24.04 Server']]
      .map(([os, name]) => ({ name, d: os === 'ubuntu' ? mp.desktop : mp.desktops && mp.desktops[os] })).filter((x) => x.d);
    if (u && mp.enabled && prepared.minipc) {
      for (const x of desks) {
        if (x.d.state === 'idle') Object.assign(x.d, { state: 'building', progress: 0, text: `Getting ${x.name} ready…`, step: 'download', label: `Downloading ${x.name}`, detail: 'Waiting for its turn' });
      }
    }
    const now = desks.find((x) => x.d.state === 'building');
    if (now) {
      const desk = now.d;
      desk.progress = Math.min(100, n(desk.progress) + 6);
      if (desk.progress >= 100) Object.assign(desk, { state: 'ready', progress: 100, text: '', step: '', label: '', detail: '' });
      else if (desk.progress < 30) Object.assign(desk, { step: 'download', label: `Downloading ${now.name}`, detail: `Downloaded ${Math.round((desk.progress / 30) * 598)} of 598 MB` });
      else Object.assign(desk, { step: 'setup', label: `Setting up ${now.name}`, detail: / Server$/.test(now.name)
        ? `Installing the base packages: installed ${Math.round(((desk.progress - 30) / 70) * 64)} of 64 parts`
        : `Installing the desktop: installed ${Math.round(((desk.progress - 30) / 70) * 153)} of 153 parts` });
    }
    // Stop notices that ran out: the people using it moved on, the share turns off.
    for (const w of [{ kind: 'minipc' }, { kind: 'storage' }, { kind: 'gpu' }]) {
      const s = shareOf(w);
      if (!s || !s.enabled || !s.stoppingAt || Date.parse(s.stoppingAt) > Date.now()) continue;
      const gone = shareRows(w);
      state.hosting = state.hosting.filter((x) => !gone.includes(x));
      Object.assign(s, { enabled: false, stoppingAt: null, status: null });
      toast('info', 'Sharing stopped, as you planned.');
    }
    if (u && mp.enabled && !mp.stoppingAt && !state.rentShareBlocked && prepared.minipc && Date.now() - (enabledAt.minipc || 0) > 2500 && !state.hosting.some((x) => x.kind === 'minipc')) {
      state.hosting.push({ id: id('h'), kind: 'minipc', state: 'active', role: 'main', renter: 'Renter #9C2B', spec: { cores: Math.min(2, mp.cores), ramGb: Math.min(4, mp.ramGb), diskGb: 10 }, usage: { cpuPct: 40 }, earnedCredits: 0, shareAs: 'pc' });
      toast('success', 'Someone is using your mini-PC. You are earning credits!');
    }
    const st = sh.storage;
    if (u && st.enabled && !st.stoppingAt && !state.rentShareBlocked && Date.now() - (enabledAt.storage || 0) > 3000 && !state.hosting.some((x) => x.kind === 'storage')) {
      // Show one day of the host's share of a prepaid period.
      const earned = r2(12 * n(st.prices.storageGb) * (1 - n(u.fee, 0.5)) / 30);
      state.hosting.push({ id: id('h'), kind: 'storage', state: 'active', role: 'standby', renter: 'Renter #D3A1', spec: { gb: 12 }, usage: { storedGb: 3.2 }, earnedCredits: earned, shareAs: 'pc' });
      u.credits += earned;
      sh.earnedToday += earned;
      sh.earnedTotal += earned;
    }
    const gp = sh.gpu;
    if (u && gp.enabled && prepared.gpu && Math.random() < 0.25) gp.busy = !gp.busy;
    if (!gp.enabled) gp.busy = false;
    mp.used = { cores: 0, ramGb: 0, diskGb: 0 };
    // A request I did not answer in time goes away by itself.
    state.hosting = state.hosting.filter((x) => x.state !== 'requested' || !x.requestExpiresAt || Date.parse(x.requestExpiresAt) > Date.now());
    const serving = state.hosting.filter((x) => x.state !== 'requested' && x.state !== 'denied');
    for (const x of serving) {
      let rate = 0;
      if (x.kind === 'minipc') {
        mp.used.cores += x.spec.cores;
        mp.used.ramGb += x.spec.ramGb;
        mp.used.diskGb += x.spec.diskGb;
        rate = x.spec.cores * mp.prices.cpuCoreHour + x.spec.ramGb * mp.prices.ramGbHour;
        if (x.role === 'standby') rate *= 0.15;
      }
      // People paying with Bonus hours give Trust Score, not credits.
      if (x.payWith === 'cash_hours' || !rate) continue;
      const earn = (rate * SPEED) / 3600;
      x.earnedCredits += earn;
      sh.earnedToday += earn;
      sh.earnedTotal += earn;
      if (u) {
        u.credits += earn;
        // Every 500 credits earned by sharing = 1 free Bonus hour.
        u.cashProgress = n(u.cashProgress) + earn;
        const per = n(u.cashHourCredits, 500);
        if (u.cashProgress >= per) {
          u.cashProgress -= per;
          u.cashHours = n(u.cashHours) + 1;
          toast('success', 'You got 1 free Bonus hour!');
        }
      }
    }
    mp.guests = serving.filter((x) => x.kind === 'minipc').length;
    st.usedGb = Math.max(st.usedGb, serving.filter((x) => x.kind === 'storage').reduce((a, x) => a + x.usage.storedGb, 0));
    push();
  }

  // ---------------------------------------------------------------- the cart and assembled computers
  // Like the engine: the cart holds ONE PC (the brain: cores + memory + disk from one host's "Share your PC" offer),
  // graphics cards and storage, kept per account. cart.assemble rents them together as ONE computer: its rentals
  // share a computerId, and the PC shows its start progress (rentals[].start) until it is ready (about 10 s here).
  const carts = new Map(); // account id -> [item]
  // Demo hosts that show a username instead of their ID.
  const HOST_NAMES = { E5D2: 'nova_rigs', C4B8: 'KaiBuilds' };
  const hostNameOf = (host) => HOST_NAMES[String(host || '').replace(/^Host #/, '')] || null;
  const CART_KIND = { pc: 'minipc', gpu: 'gpu', storage: 'storage' };
  const CART_ORDER = { pc: 0, gpu: 1, storage: 2 };
  const START_MS = 10000;
  let noStorageHosts = false;
  let cartRevision = 0;
  function cartItems() {
    const key = state.user ? state.user.id : '';
    if (!carts.has(key)) carts.set(key, []);
    return carts.get(key);
  }
  const offerById = (offerId) => (offerId ? offers('all').find((o) => o.offerId === offerId) || null : null);
  function storageQuote({ gb, offerId, copies }) {
    needUser();
    needRentShare();
    const available = noStorageHosts ? [] : offers('storage', { gb }).filter((o) => o.online);
    const first = offerId ? available.find((o) => o.offerId === offerId) : available[0];
    if (!first) fail('That storage is not available. Pick another host or fewer GB.');
    const hosts = [first, available.find((o) => o !== first)].filter(Boolean);
    const quoted = hosts.map((o) => ({
      offerId: o.offerId, host: hostNameOf(o.host) || o.host, gb, cost: r2(gb * o.prices.storageGb),
    }));
    if (copies && (copies.length !== quoted.length || quoted.some((c, i) =>
      c.offerId !== copies[i].offerId || c.gb !== copies[i].gb || c.cost !== copies[i].cost))) {
      fail('Storage changed. Review the hosts and prices again.');
    }
    return { gb, copies: quoted, total: r2(quoted.reduce((sum, c) => sum + c.cost, 0)) };
  }
  function buyStorage(quote, computerId = null) {
    if (state.user.credits < quote.total) fail('Not enough credits. Share your PC to earn more.');
    spend(quote.total);
    state.storage.quotaGb += quote.gb;
    return quote.copies.map((c) => addRental({
      kind: 'storage', computerId, state: 'active', host: c.host, spec: { gb: c.gb }, usage: { storedGb: 0 },
      ratePerHour: 0, spentCredits: c.cost, storageCost: c.cost, copyCount: quote.copies.length, purpose: 'storage',
      startedAt: new Date().toISOString(), storageRenewsAt: new Date(Date.now() + 30 * 86400000).toISOString(),
    }));
  }
  function priceItem(it, copies) {
    const o = offerById(it.offerId);
    const p = (o && o.prices) || {};
    if (it.kind === 'pc') Object.assign(it, { perHour: r2(n(p.cpuCoreHour) * it.cores + n(p.ramGbHour) * it.ramGb + (n(p.diskGbDay) * it.diskGb) / 24), oneTime: 0 });
    else if (it.kind === 'gpu') Object.assign(it, { perHour: r2(n(p.gpuMinute) * 60), oneTime: 0 });
    else {
      const quote = storageQuote({ gb: it.gb, offerId: it.offerId, copies });
      Object.assign(it, { perHour: 0, oneTime: quote.total, copies: quote.copies });
    }
    return it;
  }
  // Amounts must fit what the host has free (plain-English errors, nothing changes on an error).
  function withAmounts(it, p, o) {
    const next = Object.assign({}, it);
    const cap = (o && o.cap) || {};
    const who = o ? o.host : 'This host';
    const take = (key, most, few, many) => {
      if (p[key] === undefined || p[key] === null) return;
      const v = Math.round(n(p[key], NaN));
      if (!Number.isFinite(v) || v < 1) fail(`Pick at least 1 ${few}.`);
      if (v > most) fail(`${who} has only ${most} ${most === 1 ? few : many} free.`);
      next[key] = v;
    };
    if (it.kind === 'pc') {
      take('cores', n(cap.cores, 64), 'core', 'cores');
      take('ramGb', n(cap.ramGb, 256), 'GB of memory', 'GB of memory');
      take('diskGb', n(cap.diskGb, 4000), 'GB of disk', 'GB of disk');
    } else if (it.kind === 'storage') take('gb', o ? n(cap.gb, 1000) : 1000, 'GB', 'GB');
    return next;
  }
  function cartWarnings(items) {
    const pc = items.find((x) => x.kind === 'pc');
    const out = [];
    if (!pc) out.push({ part: 'pc', level: 'block', text: 'Add a PC first. It is the brain of your computer.' });
    else {
      if (pc.ramGb < 2) out.push({ part: 'ram', level: 'warn', text: 'The Ubuntu desktop needs at least 2 GB of memory.' });
      if (pc.cores < 2) out.push({ part: 'cpu', level: 'warn', text: 'With only 1 core, your computer can feel slow.' });
      if (pc.diskGb < 10) out.push({ part: 'disk', level: 'warn', text: 'Less than 10 GB of disk fills up fast.' });
    }
    if (!items.some((x) => x.kind === 'gpu')) out.push({ part: 'gpu', level: 'info', text: 'No graphics card. That is fine for most things.' });
    if (!items.some((x) => x.kind === 'storage')) out.push({ part: 'storage', level: 'info', text: 'No storage. Add some to keep your files when your computer is off.' });
    return out;
  }
  function cartView() {
    const items = state.user ? cartItems().slice().sort((a, b) => CART_ORDER[a.kind] - CART_ORDER[b.kind]) : [];
    const perHour = r2(items.reduce((a, x) => a + n(x.perHour), 0));
    return {
      items: clone(items), revision: cartRevision, perHour,
      withBackupPerHour: perHour + n(items.find((x) => x.kind === 'pc')?.perHour) / 4,
      oneTime: r2(items.reduce((a, x) => a + n(x.oneTime), 0)),
      warnings: state.user ? cartWarnings(items) : [],
    };
  }
  stateExtras.push(() => ({ cart: cartView() }));

  // The login inside a rented mini-PC (V0.0.1.9+): username fc and a new password for every rental (for sudo inside it).
  // The password is not in the state: rental.login. pending while it starts; a scenario's own r.login wins
  // ('unavailable' = the host's app is too old to set one).
  function loginOf(r) {
    if (!r || r.kind !== 'minipc') return null;
    if (r.login !== undefined) return r.login;
    if (['active', 'failover'].includes(r.state)) return { username: 'fc', status: 'ready' };
    if (['requested', 'starting', 'booting'].includes(r.state)) return { username: 'fc', status: 'pending' };
    return null;
  }
  // "Internet for this computer" (rental.internet): on unless turned off here; a scenario's own r.internet wins. The demo
  // shows a little use while the computer runs.
  const netOff = new Set();
  function internetOf(r) {
    if (r.internet !== undefined) return r.internet;
    if (['ended', 'denied'].includes(r.state)) return null;
    const on = !netOff.has(r.id);
    return { on, usedBytes: on && ['active', 'failover'].includes(r.state) ? 126 * 1024 * 1024 : 0, pausedUntil: null };
  }
  stateExtras.push(() => ({ rentals: (state.rentals || []).map((r) => (r && r.kind === 'minipc' ? Object.assign({}, r, { login: loginOf(r), internet: internetOf(r) }) : r)) }));
  methods['rental.internet'] = ({ rentalId, on } = {}) => {
    needUser();
    const r = (state.rentals || []).find((x) => x && x.id === rentalId && x.kind === 'minipc');
    if (!r) fail('That computer is not running here.');
    if (on === false) netOff.add(rentalId);
    else netOff.delete(rentalId);
    push();
    return { on: on !== false };
  };
  methods['rental.login'] = ({ rentalId } = {}) => {
    needUser();
    const r = (state.rentals || []).find((x) => x && x.id === rentalId && x.kind === 'minipc');
    if (!r) fail('That computer is not in your list any more.');
    const login = loginOf(r) || { username: 'fc', status: 'unavailable' };
    if (login.status === 'unavailable') return { username: 'fc', password: null, status: 'unavailable' };
    return { username: 'fc', password: 'k7pm-3xqd-9rtw', status: login.status };
  };

  // The PC of an assembled computer: Asking the host -> Making your disk -> (Getting Ubuntu ready) -> Starting ->
  // Connecting -> ready. The other parts are ready together with it.
  function startComputer(brain, parts) {
    const list = state.rentals;
    const alias = String(brain.host || '').replace(/^Host #/, '');
    const steps = [['asking', 'Asking the host'], ['disk', 'Making your disk']];
    const serverReady = brain.edition === 'server' && !!(SERVERS[alias] && SERVERS[alias][brain.os] && SERVERS[alias][brain.os].state === 'ready');
    if (isDesk(brain.os) && !(brain.edition === 'server' ? serverReady : deskReadyOn(alias, brain.os))) {
      steps.push(['image', `Getting ${UBUNTU_NAME[brain.os] || 'Ubuntu'}${brain.edition === 'server' ? ' Server' : ''} ready`]);
    }
    steps.push(['booting', 'Starting']);
    steps.push(['connecting', 'Connecting']);
    const began = Date.now();
    const timer = setInterval(() => {
      if (!brain.start || !['starting', 'booting'].includes(brain.state)) {
        clearInterval(timer);
        return;
      }
      const f = Math.min(1, (Date.now() - began) / START_MS);
      if (f >= 1) {
        clearInterval(timer);
        Object.assign(brain, { state: 'active', start: null, message: '', usage: { cpuPct: 5, ramGb: 0.8, diskGb: 2.1 } });
        for (const r of parts) {
          if (r === brain || r.state !== 'starting') continue;
          Object.assign(r, { state: 'active', message: '', usage: r.kind === 'gpu' ? { gpuSeconds: 0 } : { storedGb: 0 } });
        }
        push();
        if (state.rentals === list) toast('success', 'Your computer is ready!');
        return;
      }
      const [step, text] = steps[Math.min(steps.length - 1, Math.floor(f * steps.length))];
      brain.start = { pct: Math.round(f * 100), step, text };
      if (step === 'image') {
        // the host's own progress while it gets Ubuntu ready (live every second from hosts V0.0.1.9+)
        const i = steps.findIndex((s) => s[0] === 'image');
        const g = Math.max(0, Math.min(1, f * steps.length - i));
        const name = UBUNTU_NAME[brain.os] || 'Ubuntu';
        brain.start.prep = g < 0.5
          ? { what: 'ubuntu', name, pct: 1 + g * 58, label: `Downloading ${name}`, detail: `Downloaded ${Math.round(g * 2 * 598)} of 598 MB` }
          : { what: 'ubuntu', name, pct: 30 + (g - 0.5) * 138, label: `Setting up ${name}`, detail: `Installing the desktop: installed ${Math.round((g - 0.5) * 2 * 153)} of 153 parts` };
      }
      brain.state = ['asking', 'disk', 'image'].includes(step) ? 'starting' : 'booting';
      push();
    }, 250);
  }

  Object.assign(methods, {
    'cart.add': (p) => {
      needUser();
      needRentShare();
      const kind = p.kind;
      if (!CART_KIND[kind]) fail('You can add a PC, a graphics card or storage.');
      const o = offerById(p.offerId);
      if (p.offerId && !o) fail('That host is gone. Press Refresh on the Rent page.');
      if (!o && kind !== 'storage') fail('Pick a host on the Rent page first.');
      if (o && o.kind !== CART_KIND[kind]) fail('That offer is a different kind of part.');
      if (o && !o.online) fail(`${o.host} is offline right now. Pick another host.`);
      const items = cartItems();
      if (kind === 'gpu' && items.some((x) => x.kind === 'gpu' && x.offerId === o.offerId)) fail('That graphics card is already in your cart.');
      if (kind === 'storage' && items.some((x) => x.kind === 'storage')) fail('You already have storage in your cart. Change how much in My cart.');
      const cap = (o && o.cap) || {};
      let it = { id: id('c'), kind, offerId: o ? o.offerId : null, host: o ? o.host : null };
      if (kind === 'pc') Object.assign(it, { cores: Math.min(2, n(cap.cores, 1)), ramGb: Math.min(4, n(cap.ramGb, 1)), diskGb: Math.min(20, n(cap.diskGb, 10)) });
      if (kind === 'storage') it.gb = Math.min(10, o ? n(cap.gb, 10) : 10);
      it = priceItem(withAmounts(it, p, o), p.copies);
      // Only one PC: a new one replaces the old one.
      const old = kind === 'pc' ? items.findIndex((x) => x.kind === 'pc') : -1;
      if (old >= 0) items.splice(old, 1, it);
      else items.push(it);
      cartRevision++;
      push();
      return cartView();
    },
    'cart.update': (p) => {
      needUser();
      const items = cartItems();
      const i = items.findIndex((x) => x.id === p.id);
      if (i < 0) fail('That is not in your cart any more.');
      items[i] = priceItem(withAmounts(items[i], p, offerById(items[i].offerId)));
      cartRevision++;
      push();
      return cartView();
    },
    'cart.remove': ({ id: itemId }) => {
      needUser();
      const items = cartItems();
      const i = items.findIndex((x) => x.id === itemId);
      if (i >= 0) items.splice(i, 1);
      cartRevision++;
      push();
      return cartView();
    },
    'cart.clear': () => {
      needUser();
      cartItems().length = 0;
      cartRevision++;
      push();
      return cartView();
    },
    'cart.assemble': (p = {}) => {
      const { os, keepFiles = true, agreeRules } = p;
      const backup = keepFiles || !!p.backup;
      needUser();
      needRentShare();
      checkRules(agreeRules);
      if (!OS_IDS.includes(os)) fail('Pick a system first: Terminal, Alpine Linux or an Ubuntu.');
      const edition = pickedEdition(os, p);
      pickedReason(p);
      const items = cartItems();
      const pc = items.find((x) => x.kind === 'pc');
      if (!pc) fail('Add a PC first. It is the brain of your computer.');
      if (edition === 'desktop' && pc.ramGb < 2) fail('The Ubuntu desktop needs at least 2 GB of memory. Give your PC 2 GB or more.');
      if (edition === 'desktop' && !ubuntuCanStart(offerById(pc.offerId) || {}, os)) fail(`This PC can't run ${UBUNTU_NAME[os]} right now. Pick Alpine, or another PC.`);
      if (edition === 'server' && !serverCanStart(offerById(pc.offerId) || {}, os)) fail(SERVER_NOT_READY);
      for (const it of items) {
        const o = offerById(it.offerId);
        if (it.offerId && (!o || !o.online)) fail(`${it.host || 'A host'} is offline right now. Remove it from your cart or pick another host.`);
      }
      const total = cartView();
      if (p.revision !== total.revision) fail('Your cart changed. Review the prices and try again.');
      const store = items.find((x) => x.kind === 'storage');
      const quote = store && !(noStorageHosts && keepFiles) ? storageQuote(store) : null;
      if (state.user.credits < (quote?.total || 0) + total.perHour * 0.1) fail('Not enough credits. Share your PC to earn more.');
      const computerId = id('pc');
      const now = new Date().toISOString();
      const from = (host) => ({ host, hostName: hostNameOf(host) });
      const brain = addRental(Object.assign({
        kind: 'minipc', os, edition, computerId, state: 'starting', spec: { cores: pc.cores, ramGb: pc.ramGb, diskGb: pc.diskGb }, backup: !!backup,
        usage: {}, ratePerHour: r2(pc.perHour * (backup ? 1.25 : 1)), payWith: 'platform', purpose: 'minipc', startedAt: now, message: '',
        start: { pct: 0, step: 'asking', text: 'Asking the host' },
      }, from(pc.host)));
      const parts = [brain];
      for (const it of items.filter((x) => x.kind === 'gpu')) {
        parts.push(addRental(Object.assign({ kind: 'gpu', computerId, state: 'starting', spec: {}, usage: {}, ratePerHour: it.perHour, payWith: 'platform', purpose: 'gpu', startedAt: now, message: '' }, from(it.host))));
      }
      if (quote) {
        brain.storageOnStop = keepFiles ? 'keep' : 'end';
        parts.push(...buyStorage(quote, computerId));
      } else if (store) {
        parts.push(addRental({ kind: 'storage', computerId, state: 'waiting', host: null, spec: { gb: store.gb }, ratePerHour: 0, purpose: 'storage', startedAt: now,
          message: 'No storage rented or charged. Review storage to choose hosts and confirm the price.' }));
      }
      items.length = 0;
      cartRevision++;
      push();
      toast('success', 'Building your computer…');
      startComputer(brain, parts);
      return { computerId, rentalIds: parts.map((r) => r.id) };
    },
  });
  // Offers and rentals show the host's username when the host set one (else "Host #A7F3").
  {
    const list = methods['market.list'];
    methods['market.list'] = (p) => list(p).map((o) => Object.assign({}, o, { hostName: hostNameOf(o.host) }));
  }
  // A signed-in person with a full cart (PC + graphics card + storage): the My cart page.
  SCENARIOS.cart = () => {
    SCENARIOS.fresh();
    methods['cart.add']({ kind: 'pc', offerId: 'minipc-E5D2', cores: 4, ramGb: 8, diskGb: 40 });
    methods['cart.add']({ kind: 'gpu', offerId: 'gpu-A7F3' });
    methods['cart.add']({ kind: 'storage', offerId: 'storage-C4B8', gb: 20 });
  };
  // An assembled Ubuntu 26.04 computer that is running: PC + graphics card + storage (2 copies).
  SCENARIOS.computer = () => {
    SCENARIOS.fresh();
    state.user.credits = 171.35;
    const cid = id('pc');
    const since = ago(14);
    const from = (host) => ({ host, hostName: hostNameOf(host) });
    addRental(Object.assign({ kind: 'minipc', os: 'ubuntu2604', computerId: cid, state: 'active', spec: { cores: 4, ramGb: 8, diskGb: 40 }, usage: { cpuPct: 23, ramGb: 2.6, diskGb: 6.1 }, ratePerHour: 10.92, spentCredits: 2.55, startedAt: since, purpose: 'minipc' }, from('Host #E5D2')));
    addRental(Object.assign({ kind: 'gpu', os: null, computerId: cid, state: 'active', spec: {}, usage: { gpuSeconds: 42 }, ratePerHour: 48, spentCredits: 0.7, startedAt: since, purpose: 'gpu' }, from('Host #A7F3')));
    for (const host of ['Host #C4B8', 'Host #B2C9']) {
      addRental(Object.assign({ kind: 'storage', os: null, computerId: cid, state: 'active', spec: { gb: 20 }, usage: { storedGb: 1.2 }, ratePerHour: 0, startedAt: since, purpose: 'storage' }, from(host)));
    }
    state.storage.quotaGb = 20;
  };

  // ---------------------------------------------------------------- add-ons (window.fcMockAddOns, optional)
  for (const addOn of window.fcMockAddOns || []) {
    try {
      addOn({ methods, emit, push, toast, getState: () => state, addStateFields: (fn) => stateExtras.push(fn), scenario: SCENARIO });
    } catch (e) {
      console.error(e);
    }
  }

  // ---------------------------------------------------------------- public object
  window.fcMock = {
    call(method, params) {
      calls.push(method);
      const fn = methods[method];
      if (!fn) return Promise.reject(new Error(`Unknown method: ${method}`));
      const p = params && typeof params === 'object' ? clone(params) : {};
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          if (failNext.has(method)) {
            const msg = failNext.get(method);
            failNext.delete(method);
            reject(new Error(msg));
            return;
          }
          Promise.resolve().then(() => fn(p)).then((r) => resolve(clone(r === undefined ? {} : r)), reject);
        }, method === 'terminal.write' ? 0 : 60);
      });
    },
    on(event, cb) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(cb);
      return () => listeners.get(event).delete(cb);
    },
    debug: {
      scenario: SCENARIO,
      methods: Object.keys(methods),
      calls,
      state: () => clone(state),
      failNext(method, message) {
        failNext.set(method, message);
      },
      // The next auth.switchAccount fails after the "signed out" moment and goes back to the account from
      // before, like the engine. "<Name>" in the message becomes the account's name; forget removes it.
      failSwitch(message, opts) {
        failSwitch = { message: String(message || 'Could not switch accounts right now. Check your internet and try again.'), forget: !!(opts && opts.forget) };
      },
      // The next Bonus-hours request is answered with "no".
      denyNext() {
        denyNext = true;
      },
      // cart.assemble: no storage host online, so a new price needs review.
      noStorageHosts(on) {
        noStorageHosts = on !== false;
      },
      // The hub refuses (true) or takes again (false) the signed-in account: state.blocked like the engine.
      ban(on, message, kind) {
        const b = on ? { kind: kind === 'ip' ? 'ip' : 'account', message: String(message || BAN_ACCOUNT) } : null;
        if (state.user && on) banned.add(state.user.id);
        else if (state.user) banned.delete(state.user.id);
        state.blocked = b;
        push();
      },
      // The status light: 'ok' | 'connecting' | 'down' | 'old'.
      hub(status) {
        state.hub.status = status;
        state.hub.connected = status !== 'down';
        push();
      },
      toast,
    },
  };

  (SCENARIOS[SCENARIO] || SCENARIOS.default)();
  if (!neverReady) {
    setTimeout(() => {
      state.ready = true;
      push();
    }, SCENARIO === 'default' ? 1200 : 300);
  }
  setInterval(tick, 1000);
})();
