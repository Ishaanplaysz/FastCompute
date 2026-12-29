'use strict';
// Small helpers shared by every screen.
// Text from the engine (names, file names, host aliases) can come from strangers, so the DOM is always
// built with createElement/textContent. Nothing here ever uses innerHTML.
(function () {
  const FC = (window.FC = window.FC || {});

  function append(parent, child) {
    if (child === null || child === undefined || child === false || child === true) return;
    if (Array.isArray(child)) {
      for (const c of child) append(parent, c);
      return;
    }
    parent.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }

  // h('button', { class: 'btn', text: 'Go', on: { click } }, ...children)
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const key of Object.keys(props)) {
        const value = props[key];
        if (value === null || value === undefined || value === false) continue;
        if (key === 'class') el.className = value;
        else if (key === 'text') el.textContent = String(value);
        else if (key === 'on') for (const ev of Object.keys(value)) el.addEventListener(ev, value[ev]);
        else if (key === 'data') for (const k of Object.keys(value)) el.dataset[k] = String(value[k]);
        else if (key === 'aria') for (const k of Object.keys(value)) el.setAttribute('aria-' + k, String(value[k]));
        else if (key === 'style' || /^on/i.test(key)) throw new Error(`h(): "${key}" is not allowed (CSP)`);
        else if (key in el) el[key] = value;
        else el.setAttribute(key, value === true ? '' : String(value));
      }
    }
    append(el, children);
    return el;
  }

  function setText(el, text) {
    const t = text === null || text === undefined ? '' : String(text);
    if (el.textContent !== t) el.textContent = t;
  }

  function show(el, visible) {
    if (el.hidden === !!visible) el.hidden = !visible;
  }

  function num(v, fallback = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function debounce(fn, ms) {
    let timer = 0;
    const d = (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
    d.cancel = () => clearTimeout(timer);
    return d;
  }

  const GB = 1024 * 1024 * 1024;

  const fmt = {
    // Balances are short. Quotes, receipts and allowances keep all six credit decimals when needed.
    credits(v) {
      let r = Math.round(num(v) * 100) / 100;
      if (Object.is(r, -0)) r = 0;
      return r.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    },
    price(v) {
      return num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
    },
    gpuRate(r) {
      if (r.ratePerHour == null || r.payWith === 'cash_hours') return '';
      return r.ratePerHour === 0 ? 'Free' : `${fmt.price(r.ratePerHour / 60)} credits per GPU-minute`;
    },
    copies(copies) {
      return copies.map((c) => `${c.host}: ${fmt.price(c.cost)} credits`).join(' + ');
    },
    storagePrice(total) {
      return `${fmt.price(total)} credits now and every 30 days`;
    },
    computePrice(rate, withBackup) {
      const about = (v) => (v >= 1 ? fmt.credits(v) : fmt.price(v));
      const base = `About ${about(rate)} credits per hour at full use`;
      return withBackup == null ? base : `${base}, ${about(withBackup)} with ${FC.keepSafe}`;
    },
    renewal(r) {
      return r.storageRenewsAt ? `Renews ${fmt.dateInText(r.storageRenewsAt)} at ${fmt.time(r.storageRenewsAt)} for ${fmt.price(r.storageCost)} credits` : '';
    },
    computerLimit(r) {
      return r?.computerLimit == null ? '' : `Computer limit: ${fmt.price(r.computerLeft)} of ${fmt.credits(r.computerLimit)} credits left`;
    },
    walletLeft(u) {
      return u.walletLimit == null ? '' : ` Wallet limit: ${fmt.price(u.walletLeft)} of ${fmt.credits(u.walletLimit)} credits left.`;
    },
    bytes(b) {
      const n = Math.max(0, num(b));
      if (n < 1024) return `${Math.round(n)} B`;
      const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
      let v = n / 1024;
      let i = 0;
      while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
      }
      const shown = v >= 100 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, '');
      return `${shown} ${units[i]}`;
    },
    gb(g) {
      return fmt.bytes(num(g) * GB);
    },
    plural(n, one, many) {
      return `${n} ${n === 1 ? one : many}`;
    },
    // Bonus hours: "1 hour", "1.5 hours", "0.25 hours" (at most 2 decimals).
    hours(v) {
      let r = Math.round(num(v) * 100) / 100;
      if (Object.is(r, -0)) r = 0;
      return `${r} ${r === 1 ? 'hour' : 'hours'}`;
    },
    // "1 Bonus hour", "1.5 Bonus hours".
    cashHours(v) {
      return fmt.hours(v).replace(/ (hours?)$/, ' Bonus $1');
    },
    // "4 minutes left" until iso ('' when unknown).
    timeLeft(iso) {
      const ms = Date.parse(iso) - Date.now();
      if (!iso || !Number.isFinite(ms)) return '';
      const min = Math.max(0, Math.ceil(ms / 60000));
      return min ? `${fmt.plural(min, 'minute', 'minutes')} left` : 'Less than a minute left';
    },
    date(iso) {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      const now = new Date();
      if (d.toDateString() === now.toDateString()) return 'Today';
      const yesterday = new Date(now);
      yesterday.setDate(now.getDate() - 1);
      if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
      const opts = { month: 'short', day: 'numeric' };
      if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
      return d.toLocaleDateString('en-US', opts);
    },
    // The same inside a sentence: "Stops today at 5:00 PM".
    dateInText(iso) {
      return fmt.date(iso).replace(/^(Today|Yesterday)$/, (day) => day.toLowerCase());
    },
    time(iso) {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    },
  };

  // Keyed list update: reuses existing elements (so animations and focus survive state pushes),
  // creates new ones, removes stale ones and keeps the order of `items`.
  function syncList(container, items, keyOf, create, update) {
    const old = new Map();
    for (const el of Array.from(container.children)) {
      if (el.dataset && el.dataset.key !== undefined) old.set(el.dataset.key, el);
    }
    let previous = null;
    for (const item of items) {
      const key = String(keyOf(item));
      let el = old.get(key);
      if (el) old.delete(key);
      else {
        el = create(item);
        el.dataset.key = key;
      }
      update(el, item);
      const wanted = previous ? previous.nextSibling : container.firstChild;
      if (wanted !== el) container.insertBefore(el, wanted);
      previous = el;
    }
    for (const el of old.values()) el.remove();
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = false;
      s.addEventListener('load', () => resolve());
      s.addEventListener('error', () => reject(new Error(`Could not load ${src}`)));
      document.head.appendChild(s);
    });
  }

  // Ubuntu version IDs are shared by Desktop and Server. Only Desktop needs 2 GB of RAM. A PC that an older app started
  // with 24.04 (os 'ubuntu') is just called Ubuntu.
  const UBUNTUS = [
    { os: 'ubuntu2604', name: 'Ubuntu 26.04' },
    { os: 'ubuntu2610', name: 'Ubuntu 26.10' },
  ];
  const OS_NAMES = { terminal: 'Terminal', alpine: 'Alpine Linux' };
  for (const u of UBUNTUS) OS_NAMES[u.os] = u.name;
  const isDesktopOs = (os) => typeof os === 'string' && os.startsWith('ubuntu');
  // Leave the edition off until the renter has picked one.
  const osName = (os, edition) => {
    const name = OS_NAMES[os] || (isDesktopOs(os) ? 'Ubuntu' : '');
    if (!isDesktopOs(os)) return name;
    return edition === 'server' ? `${name} Server` : edition === 'desktop' ? `${name} Desktop` : name;
  };
  // Does this rented PC have a desktop (Open desktop)? Every Ubuntu does, except a Server (rentals[].edition).
  const hasDesktop = (r) => !!r && isDesktopOs(r.os) && r.edition !== 'server';

  // Can a market offer start this Ubuntu? { ready, soon, pct, state }. ready: it is ready there. soon: that PC is
  // getting it ready right now (the renter watches it get ready, free until it starts). It comes from desktops[os]
  // ({ state, pct }). A missing one: that host can't run it (older app or hub).
  function deskOf(o, os, ramGb = o?.cap?.ramGb) {
    const none = { ready: false, soon: false, pct: null, state: '' };
    if (!o || typeof o !== 'object' || (o.kind && o.kind !== 'minipc') || !isDesktopOs(os)) return none;
    const d = o.desktops && typeof o.desktops === 'object' ? o.desktops[os] : null;
    if (FC.realDeskReady(o, os)) {
      const fullOnly = d?.state !== 'ready' && d?.state !== 'building';
      if (num(ramGb) >= 4) return { ready: true, soon: false, pct: 100, state: 'ready', fullOnly };
      if (fullOnly) return { ...none, fullOnly };
    }
    if (!d || typeof d !== 'object') return none;
    const state = String(d.state || '');
    const ready = state === 'ready';
    const known = d.pct !== null && d.pct !== undefined && d.pct !== '' && Number.isFinite(Number(d.pct));
    return { ready, soon: !ready && state === 'building', pct: known ? clamp(Number(d.pct), 0, 100) : null, state };
  }

  // An older host or hub may not advertise a Server image for this version.
  function serverOf(o, os) {
    const none = { ready: false, soon: false, pct: null, state: '', offered: false };
    if (!o || typeof o !== 'object' || (o.kind && o.kind !== 'minipc') || !isDesktopOs(os)) return none;
    const d = o.servers?.[os];
    if (!d || typeof d !== 'object') return none;
    const state = String(d.state || '');
    const ready = state === 'ready';
    const known = d.pct !== null && d.pct !== undefined && d.pct !== '' && Number.isFinite(Number(d.pct));
    return { ready, soon: !ready && state === 'building', pct: known ? clamp(Number(d.pct), 0, 100) : null, state, offered: true };
  }

  Object.assign(FC, { h, setText, show, num, clamp, debounce, fmt, syncList, loadScript, GB, UBUNTUS, isDesktopOs, osName, hasDesktop, deskOf, serverOf });

  // Tor may be running as a backup. Only the saved preference turns on Private mode.
  FC.privateModeOn = (s = FC.state) => !!(s?.settings?.privateMode ?? s?.privacy?.privateMode);
  FC.privacyStatus = (s) => {
    if (!FC.privateModeOn(s)) {
      return { mode: 'off', label: 'Off', text: 'Private mode is off. Direct connections show your IP to the other PC. Tor can still run as a backup.' };
    }
    const tor = s.privacy?.tor;
    if (tor?.state === 'error') {
      return { mode: 'error', label: 'Problem', text: `Private mode could not connect. ${tor.message || 'Check your internet.'}` };
    }
    if (tor?.state === 'starting') {
      const progress = Math.round(clamp(num(tor.progress), 0, 100));
      return { mode: 'starting', label: `${progress}%`, text: `Turning on Private mode… ${progress}%`, progress };
    }
    return { mode: tor?.state === 'ready' ? 'ready' : 'idle', label: 'On', text: 'Private mode is on. Direct connections are off.' };
  };

  FC.welcomeGift = 'Eligible new accounts get 200 free credits.';
  FC.pcBilling = 'You start to pay when your PC is ready. If it is still not ready 15 minutes after the host started it, you start to pay then.';
  // Backup PCs: every number our texts name, in one place. They must match the hub (supabase/setup.sql).
  // maxExtra: how much dearer (%) a backup PC may be without a question. copyExtra: what a kept copy costs on top (%).
  FC.BACKUP = { maxExtra: 25, copyExtra: 15, turnMinutes: 30, leave: 3, leaveAgain: 10, againFrom: 3, answerMinutes: 45, graceMinutes: 5 };
  FC.keepSafe = `Keep my data safe (+${FC.BACKUP.copyExtra}%)`;
  FC.keepSafeText = 'A second PC keeps a locked copy. If your host leaves, your PC goes on there.';
  FC.backupBilling = `Keep my data safe costs ${FC.BACKUP.copyExtra}% more. You pay it only after the backup PC has its first copy. `
    + `If your host leaves, your PC moves to the backup PC and that PC's own price counts. We look for one that costs at most ${FC.BACKUP.maxExtra}% more. `
    + 'If there is none, we ask you before you pay more. After a move, open your programs again.';
  // What it costs right now to stop sharing while this PC is the backup for somebody ('' = nothing).
  // kind ('minipc', 'gpu', 'storage'): only the jobs of that switch.
  FC.backupLeaveWarning = (s = FC.state, kind) => {
    const until = (r) => Date.parse((r.backup && r.backup.until) || '');
    const jobs = (s && Array.isArray(s.rented) ? s.rented : [])
      .filter((r) => r && r.role === 'backup' && (!kind || !r.kind || r.kind === kind) && !(until(r) <= Date.now()));
    if (!jobs.length) return '';
    const last = Math.max(...jobs.map((r) => until(r) || 0));
    return `You are the backup for ${fmt.plural(jobs.length, 'PC', 'PCs')}${last ? ` until ${fmt.time(last)}` : ''}. If you leave now, you lose ${FC.BACKUP.leave} Trust Score points. `
      + `From the ${FC.BACKUP.againFrom}rd time in a row, you lose ${FC.BACKUP.leaveAgain}.`;
  };
  FC.storageBilling = 'Each copy renews automatically. To stop paying, download your files and stop each copy in My stuff.';
  FC.storageRefund = 'If the host is online when a copy stops, they get their full 30-day share. You get no refund for unused days.';
  // Extra space: storage that gives a rented PC more room (use 'os').
  FC.spaceNote = 'Everything in the extra space is gone when your PC or this storage ends. "Keep my data safe" does not copy it.';
  FC.spaceStopText = 'Everything in its extra space will be gone too. You get no credits back for the extra space.';
  FC.storageStopText = (action) => {
    if (action === 'keep') return 'Your stored files stay. Paid storage can renew every 30 days. Stop each copy in My stuff.';
    if (action === 'end') return `Storage stops too. Download your files first. ${FC.storageRefund}`;
    return '';
  };

  // V0.0.2.1: the REAL Ubuntu Desktop (from Ubuntu's own ISO; 26.04 and 26.10 only, at least 4 GB of memory). Is it
  // ready on that PC (offer.realDesktops)? Until it is, Desktop there is the light desktop ("Light desktop for now").
  FC.REAL_DESKTOP_OSES = ['ubuntu2604', 'ubuntu2610'];
  FC.realDeskReady = (o, os) => !!(o && o.realDesktops && o.realDesktops[os] && o.realDesktops[os].state === 'ready');
})();
