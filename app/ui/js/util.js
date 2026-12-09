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
    // Credits always show 2 decimals.
    credits(v) {
      let r = Math.round(num(v) * 100) / 100;
      if (Object.is(r, -0)) r = 0;
      return r.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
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

  // The Ubuntu desktops a rented mini-PC can run (os ids from the engine). Every os starting with "ubuntu" is a
  // desktop (Open desktop); 'ubuntu' is 24.04. All of them need 2 GB of RAM or more.
  const UBUNTUS = [
    { os: 'ubuntu', name: 'Ubuntu 24.04' },
    { os: 'ubuntu2604', name: 'Ubuntu 26.04' },
    { os: 'ubuntu2610', name: 'Ubuntu 26.10' },
  ];
  const OS_NAMES = { terminal: 'Terminal', alpine: 'Alpine Linux' };
  for (const u of UBUNTUS) OS_NAMES[u.os] = u.name;
  const isDesktopOs = (os) => typeof os === 'string' && os.startsWith('ubuntu');
  // 'ubuntu2604' -> 'Ubuntu 26.04'; another (newer) Ubuntu id is still "Ubuntu".
  const osName = (os) => OS_NAMES[os] || (isDesktopOs(os) ? 'Ubuntu' : '');

  // Can a market offer start this Ubuntu? { ready, soon, pct, state }. ready: it is ready there. soon: that PC is
  // getting it ready right now (the renter watches it get ready, free until it starts). 'ubuntu' (24.04) comes from
  // desktopReady/desktopState/desktopPct; the newer ones from desktops[os] ({ state, pct }). A missing one: that host
  // can't run it (older app or hub).
  function deskOf(o, os) {
    const none = { ready: false, soon: false, pct: null, state: '' };
    if (!o || typeof o !== 'object' || (o.kind && o.kind !== 'minipc') || !isDesktopOs(os)) return none;
    let state = '';
    let pct = null;
    let ready = false;
    if (os === 'ubuntu') {
      ready = o.desktopReady === true;
      state = ready ? 'ready' : String(o.desktopState || '');
      pct = o.desktopPct;
    } else {
      const d = o.desktops && typeof o.desktops === 'object' ? o.desktops[os] : null;
      if (!d || typeof d !== 'object') return none;
      state = String(d.state || '');
      ready = state === 'ready';
      pct = d.pct;
    }
    const known = pct !== null && pct !== undefined && pct !== '' && Number.isFinite(Number(pct));
    return { ready, soon: !ready && state === 'building', pct: known ? clamp(Number(pct), 0, 100) : null, state };
  }

  Object.assign(FC, { h, setText, show, num, clamp, debounce, fmt, syncList, loadScript, GB, UBUNTUS, isDesktopOs, osName, deskOf });
})();
