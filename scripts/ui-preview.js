'use strict';
// UI preview: opens the renderer (fc://app/index.html?mock=1) exactly like the app does (same protocol
// handler, sandboxed window), clicks through every screen with the demo API and saves PNG screenshots.
//
//   $env:NODE_PATH = "$env:LOCALAPPDATA\FastCompute\dev\node_modules"
//   Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
//   & "$env:LOCALAPPDATA\FastCompute\dev\node_modules\electron\dist\electron.exe" scripts\ui-preview.js [--out <folder>]
//
// Writes <out>\NN-name.png plus report.json (console messages, layout warnings, checks).
// Default out folder: %LOCALAPPDATA%\FastCompute\dev\ui-shots. Quits by itself; hard timeout 7 minutes (--timeout ms).
// --only step1,step2 runs some steps only. Steps that don't open their own page need signed-out and, for the
// signed-in steps, sign-in. --only backup-history --hidden checks both demo cards by itself, off screen.
// --only rented,rented-small,rented-live,rented-ask,rented-more --hidden shows the page "Rented" from every side.
// --only gpu-farm --hidden is a standalone, opt-in tour of two rented GPUs and Blender frames at 920x620.
// --only gpu-handoff --hidden checks the GPU picker when the selected rental ends during a demo.
// --only safe-files --hidden tidies up "My safe files": clear failed uploads, hold a file with a real mouse, clear all.
// --only extra-space --hidden shows "Give my rented PC more space" from the question to both ends, as if it is switched on.
// --only gpu-pv --hidden exercises the private Share -> Rent controls with mock replies, never a VM.
// --only gpu-setup --hidden shows the question "Set up GPU-PV for me" on Share your PC and in Settings (demo, Windows is never asked),
// then the "Graphics card" switch under CPU and RAM in every state, and "Join our Discord" on Home.
// --width/--height set the window size in CSS pixels (default 1100x760); --scale 2 saves sharper 2x screenshots;
// --boxes also writes <name>.json per screenshot (visible buttons, inputs, headings, cards, labels and their boxes).
const path = require('node:path');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');
const { app, BrowserWindow, protocol, net } = require('electron');

const DEV_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'FastCompute', 'dev');
// Electron's main process does not apply NODE_PATH at startup, so protocol.js could not find @xterm/*.
process.env.NODE_PATH = process.env.NODE_PATH || process.env.FASTCOMPUTE_DEPS || path.join(DEV_DIR, 'node_modules');
Module._initPaths();

const { registerSchemes, handleProtocol, setUiPermissions } = require('../app/main/protocol.js');
const { METHOD_NAMES } = require('../app/shared/contract.js');

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const OUT = path.resolve(opt('out', path.join(DEV_DIR, 'ui-shots')));
const WIDTH = Number(opt('width', 1100));
const HEIGHT = Number(opt('height', 760));
const HARD_TIMEOUT_MS = Number(opt('timeout', 420000));
const ONLY = opt('only', '') ? new Set(opt('only', '').split(',')) : null;
const HIDDEN = argv.includes('--hidden');
// --scale 2: sharper screenshots (WIDTH x HEIGHT CSS pixels at 2x, e.g. --width 1280 --height 800 gives 2560x1600)
const SCALE = Math.min(4, Math.max(1, Number(opt('scale', 1)) || 1));
// --boxes: also <name>.json per screenshot: the visible buttons, inputs, headings, cards and labels with their boxes.
const BOXES = argv.includes('--boxes');

// The real display is ~200%: force a fixed scale so screenshots are exactly WIDTH x HEIGHT CSS pixels (times SCALE).
app.commandLine.appendSwitch('force-device-scale-factor', String(SCALE));
// Keep painting even when other windows cover the preview window.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.setPath('userData', path.join(DEV_DIR, 'ui-preview-profile'));
registerSchemes(protocol);

const report = { started: new Date().toISOString(), out: OUT, size: `${WIDTH}x${HEIGHT}`, shots: [], problems: [], console: [], checks: {} };
let win = null;
let finished = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Makes the window's page area exactly w x h CSS pixels. Windows keeps a new window inside the screen's work area, and
// at --scale 2 rounding can leave it 1 pixel off: resize again, nudged by the difference, until it fits.
function fitContent(w, h) {
  let [tw, th] = [w, h];
  for (let i = 0; i < 4; i++) {
    win.setContentSize(tw, th);
    const [cw, ch] = win.getContentSize();
    if (cw === w && ch === h) return;
    tw += w - cw;
    th += h - ch;
  }
  log(`(the page area is ${win.getContentSize().join('x')}, not ${w}x${h})`);
}
// If the console that started the preview goes away, writing to it fails (EPIPE). Without these, Electron shows an
// error box that blocks everything, even the hard timeout.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});
const log = (...a) => console.log('[preview]', ...a);
function problem(msg) {
  report.problems.push(msg);
  log('PROBLEM:', msg);
}

function finish(code) {
  if (finished) return;
  finished = true;
  clearTimeout(hardTimer);
  report.finished = new Date().toISOString();
  report.result = code === 0 ? 'ok' : `exit ${code}`;
  try {
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  } catch (e) {
    console.error(e);
  }
  log(`done: ${report.shots.length} shots, ${report.problems.length} problems -> ${OUT}`);
  app.exit(code);
}
const hardTimer = setTimeout(() => {
  problem(`hard timeout after ${HARD_TIMEOUT_MS} ms`);
  finish(3);
}, HARD_TIMEOUT_MS);

// ---------------------------------------------------------------- page helpers
const q = (v) => JSON.stringify(v);
const js = (code) => win.webContents.executeJavaScript(code, true);

async function waitFor(expr, what, timeout = 10000) {
  const end = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < end) {
    try {
      if (await js(`!!(${expr})`)) return;
    } catch (e) {
      lastErr = e;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what || expr}${lastErr ? ` (${lastErr.message})` : ''}`);
}
const isShown = (sel) => `(() => { const el = document.querySelector(${q(sel)}); return !!el && el.getClientRects().length > 0; })()`;
const waitShown = (sel, timeout) => waitFor(isShown(sel), `${sel} visible`, timeout);
const waitGone = (sel, timeout) => waitFor(`!${isShown(sel)}`, `${sel} hidden`, timeout);

async function click(sel) {
  await waitFor(`(() => { const el = document.querySelector(${q(sel)}); return !!el && !el.disabled && el.getClientRects().length > 0; })()`, `clickable ${sel}`);
  await js(`document.querySelector(${q(sel)}).click()`);
  await sleep(250);
}
async function setValue(sel, value) {
  await js(`(() => { const el = document.querySelector(${q(sel)}); el.value = ${q(String(value))};
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(200);
}
async function tab(id) {
  if (id === 'share') return rentView('share-pc'); // Share moved into Rent & Share
  await click(`#tab-${id}`);
  await waitFor(`document.body.dataset.tab === ${q(id)}`, `tab ${id}`);
  if (id === 'rent') return rentView('market');
  await sleep(300);
}
// Rent & Share has two views: market (Rent) and share-pc (Share your PC).
async function rentView(v) {
  if (await js(`document.body.dataset.tab !== 'rent'`)) {
    await click('#tab-rent');
    await waitFor(`document.body.dataset.tab === 'rent'`, 'tab rent');
  }
  await click(`#rent-view-${v}`);
  await waitFor(`document.getElementById('rent-pane-${v}').getClientRects().length > 0`, `view ${v}`);
  await sleep(300);
}
const clearToasts = () => js(`document.querySelectorAll('.toast').forEach((t) => t.remove())`);
// Messages over an open window must cover none of its buttons and fields: one, several, and a long one.
async function checkMessages(where) {
  for (const text of ['Saved.', 'Copied. You can paste it now.', 'Your host went offline. Moving your mini-PC to its backup host… It costs 1.2 credits per hour there instead of 1.']) {
    await js(`FC.toast('info', ${q(text)})`);
    await sleep(250);
    const covered = await js(`(() => {
      const found = new Set();
      for (const message of document.querySelectorAll('.toast')) {
        const r = message.getBoundingClientRect();
        for (let x = r.left + 1; x < r.right; x += 5) for (let y = r.top + 1; y < r.bottom; y += 5) {
          const below = document.elementsFromPoint(x, y).find((el) => !el.closest('.toasts'));
          const control = below?.closest('button, a, input, select, textarea, label');
          if (control) found.add(control.id || control.textContent.trim());
        }
      }
      return [...found].join(', ');
    })()`);
    if (covered) problem(`${where}: a message covers ${covered}`);
  }
}
async function closeOverlays() {
  for (let i = 0; i < 4; i++) {
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(60);
  }
  await sleep(250);
}
const scrollTo = (sel) => js(`(() => { const el = document.querySelector(${q(sel)}); if (el) el.scrollIntoView({ block: 'start' }); })()`);
const scrollTop = () => js(`document.getElementById('panels').scrollTop = 0`);

// Runs inside the page (sent as source text). Reports what a person would see: visible text with position
// and size, low-contrast text, text under 15px, main buttons below the fold, overlapping controls, cut text.
function pageAudit() {
  const vw = innerWidth;
  const vh = innerHeight;
  const res = { layer: '', texts: [], primary: [], lowContrast: [], small: [], overlaps: [], cut: [], belowFoldPx: 0 };
  // Only the top layer is what the person sees (a dialog covers the page, the terminal covers everything).
  const visibleNow = (sel) => Array.from(document.querySelectorAll(sel)).filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
  let roots;
  if (document.body.classList.contains('is-loading')) roots = visibleNow('#loading');
  else if (visibleNow('#block-layer').length && !document.body.classList.contains('block-raised')) roots = visibleNow('#block-layer .block-card');
  else if (visibleNow('#terminal-layer').length) roots = visibleNow('#terminal-layer');
  else if (visibleNow('.dialog-backdrop:not(.leaving) .dialog').length) roots = visibleNow('.dialog-backdrop:not(.leaving) .dialog').slice(-1);
  else if (visibleNow('#desktop-layer').length) roots = visibleNow('#desktop-layer');
  else roots = visibleNow('#app, #boot').concat(visibleNow('.popover:not(.leaving)')); // #boot: the "Starting your computer" window
  roots = roots.concat(visibleNow('#toasts'));
  res.layer = roots.map((r) => r.id || r.className.split(' ')[0]).join('+');
  const inRoots = (el) => roots.some((r) => r.contains(el));
  const panelsEl = document.getElementById('panels');
  const pr = panelsEl ? panelsEl.getBoundingClientRect() : null;
  const clippedAway = (el, r) => !!pr && panelsEl.contains(el) && (r.bottom <= pr.top + 1 || r.top >= pr.bottom - 1);
  const shown = (el) => {
    if (!inRoots(el) || !el.getClientRects().length || el.closest('.sr-only, option, .xterm-helpers, .xterm-accessibility, [class*="measure"]')) return false;
    if (clippedAway(el, el.getBoundingClientRect())) return false;
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) return false;
    }
    return true;
  };
  const parse = (c) => {
    let m = /^rgba?\(([^)]+)\)$/.exec(c || '');
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
      return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
    }
    m = /^color\(srgb ([^)]+)\)$/.exec(c || '');
    if (m) {
      const p = m[1].split(/[\s/]+/).filter(Boolean).map(parseFloat);
      return [p[0] * 255, p[1] * 255, p[2] * 255, p.length > 3 ? p[3] : 1];
    }
    return null;
  };
  const blend = (top, bot) => [0, 1, 2].map((i) => top[i] * top[3] + bot[i] * (1 - top[3])).concat(1);
  const bgOf = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      let c = parse(cs.backgroundColor);
      if ((!c || c[3] === 0) && /gradient/.test(cs.backgroundImage)) {
        const g = /(rgba?\([^)]*\)|color\(srgb[^)]*\))/.exec(cs.backgroundImage);
        c = g ? parse(g[1]) : null;
      }
      if (c && c[3] > 0) {
        layers.push(c);
        if (c[3] >= 0.99) break;
      }
    }
    let base = [13, 17, 23, 1];
    for (let i = layers.length - 1; i >= 0; i--) base = blend(layers[i], base);
    return base;
  };
  const lum = (c) => {
    const f = (v) => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a, b) => {
    const x = lum(a);
    const y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  const label = (el) => (el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]}`);

  for (const el of document.querySelectorAll('body *')) {
    const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').replace(/\s+/g, ' ').trim();
    if (!own || !shown(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw || r.width < 1) continue;
    const cs = getComputedStyle(el);
    const size = parseFloat(cs.fontSize);
    const weight = Number(cs.fontWeight) || 400;
    const fg = parse(cs.color) || [255, 255, 255, 1];
    const bg = bgOf(el);
    const cr = ratio(blend(fg, bg), bg);
    const disabled = !!el.closest(':disabled, .is-disabled, .is-offline, [aria-disabled="true"]');
    res.texts.push({ y: Math.round(r.top), x: Math.round(r.left), w: Math.round(r.width), size, weight, text: own.slice(0, 70), cr: Math.round(cr * 10) / 10 });
    const large = size >= 24 || (size >= 18.6 && weight >= 700);
    if (!disabled && cr < (large ? 3 : 4.5) && !/^[\p{Extended_Pictographic}\uFE0F\u200D\s●]+$/u.test(own)) res.lowContrast.push(`${cr.toFixed(1)} ${size}px "${own.slice(0, 40)}"`);
    if (size < 12) res.small.push(`${size}px "${own.slice(0, 40)}"`);
    const ellipsis = cs.textOverflow === 'ellipsis';
    if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && cs.overflowX !== 'auto' && cs.overflowX !== 'scroll') {
      res.cut.push(`${ellipsis ? '(…) ' : ''}${label(el)} "${own.slice(0, 50)}"`);
    }
    if (r.right > vw + 1 || r.left < -1) res.cut.push(`outside window: "${own.slice(0, 40)}"`);
  }
  res.texts.sort((a, b) => a.y - b.y || a.x - b.x);
  res.emoji = res.texts.filter((t) => /\p{Extended_Pictographic}/u.test(t.text)).map((t) => t.text).slice(0, 10);

  const layerOf = (el) => el.closest('.block-card, .dialog, .popover, .toasts, .terminal-layer, .loading, #app, #boot');
  for (const b of document.querySelectorAll('.btn-primary, .btn-register')) {
    if (!shown(b)) continue;
    const r = b.getBoundingClientRect();
    const fold = pr && panelsEl.contains(b) ? pr.bottom : vh;
    res.primary.push(`${(b.textContent || '').trim().slice(0, 40)} @y${Math.round(r.top)}-${Math.round(r.bottom)}${r.bottom > fold + 1 ? ' BELOW-FOLD' : ''}${b.disabled ? ' disabled' : ''}`);
  }
  const ctrls = Array.from(document.querySelectorAll('button, input, select, .pill, .badge, .chip')).filter(shown);
  // Controls scrolled behind a fixed dialog footer or outside the panel only count where they are visible.
  const seenRect = (el) => {
    const r = el.getBoundingClientRect();
    const clip = el.closest('.dialog-body')?.getBoundingClientRect() || (panelsEl?.contains(el) ? pr : null);
    if (!clip) return r;
    return { left: r.left, right: r.right, top: Math.max(r.top, clip.top), bottom: Math.min(r.bottom, clip.bottom) };
  };
  for (let i = 0; i < ctrls.length; i++) {
    for (let j = i + 1; j < ctrls.length; j++) {
      const a = ctrls[i];
      const b = ctrls[j];
      if (a.contains(b) || b.contains(a) || layerOf(a) !== layerOf(b)) continue;
      const p = seenRect(a);
      const q = seenRect(b);
      const w = Math.min(p.right, q.right) - Math.max(p.left, q.left);
      const hgt = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top);
      if (w > 2 && hgt > 2) res.overlaps.push(`${label(a)} x ${label(b)}`);
    }
  }
  const panels = document.getElementById('panels');
  if (panels) res.belowFoldPx = Math.max(0, panels.scrollHeight - panels.clientHeight - panels.scrollTop);
  res.texts = res.texts.slice(0, 140);
  return res;
}

// --boxes (runs in the page): the visible buttons, inputs, headings, cards and labels, each with its text and its box
// in screenshot pixels (CSS pixels x devicePixelRatio), clipped to what can be seen (scrolling areas, the window).
// Things behind a dialog or scrolled away are left out. For aiming zoom-ins in a video at the right button.
function pageBoxes() {
  const dpr = window.devicePixelRatio || 1;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const KINDS = [
    ['button', 'button, a[href], [role="button"], [role="tab"], [data-act], .nav-item, .segmented-item'],
    ['input', 'input, select, textarea, [role="switch"], [role="checkbox"]'],
    ['heading', 'h1, h2, h3, h4'],
    ['card', '.offer, .rental, .share-card, .rec-card, .sys-card, .stat-tile, .cart-item, .wallet-hero, .wallet-earn-item, .faq-item, .account-switch-item, .block-card, .login-item, .dialog, .toast'],
    ['label', 'label, .badge, .pill, .chip'],
  ];
  const kindOf = (el) => (KINDS.find(([, sel]) => el.matches(sel)) || [])[0];
  const visible = (el) => {
    if (!el.getClientRects().length || el.closest('.sr-only, .xterm-helpers, .xterm-accessibility, [hidden]')) return false;
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) < 0.05) return false;
    }
    return true;
  };
  const clipped = (el) => {
    const b = el.getBoundingClientRect();
    let [l, t, r, btm] = [b.left, b.top, b.right, b.bottom];
    for (let e = el.parentElement; e && e !== document.documentElement; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (/(auto|scroll|hidden|clip)/.test(`${cs.overflowX} ${cs.overflowY}`)) {
        const p = e.getBoundingClientRect();
        [l, t, r, btm] = [Math.max(l, p.left), Math.max(t, p.top), Math.min(r, p.right), Math.min(btm, p.bottom)];
      }
    }
    [l, t, r, btm] = [Math.max(l, 0), Math.max(t, 0), Math.min(r, vw), Math.min(btm, vh)];
    return r - l >= 2 && btm - t >= 2 ? { l, t, r, b: btm } : null;
  };
  const onTop = (el, c) => [[0.5, 0.5], [0.2, 0.5], [0.8, 0.5], [0.5, 0.25], [0.5, 0.75]].some(([fx, fy]) => {
    const hit = document.elementFromPoint(Math.min(vw - 1, c.l + (c.r - c.l) * fx), Math.min(vh - 1, c.t + (c.b - c.t) * fy));
    return !!hit && (hit === el || el.contains(hit) || hit.contains(el) || (hit.tagName === 'LABEL' && hit.htmlFor === el.id));
  });
  const textOf = (el) => {
    if (el.matches('input[type="checkbox"], input[type="radio"]')) {
      const l = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
      return `${(l && l.innerText) || el.getAttribute('aria-label') || ''} (${el.checked ? 'on' : 'off'})`;
    }
    if (el.matches('input, textarea')) return el.value || el.placeholder || el.getAttribute('aria-label') || '';
    if (el.matches('select')) return (el.selectedOptions[0] && el.selectedOptions[0].textContent) || el.getAttribute('aria-label') || '';
    return el.innerText || el.getAttribute('aria-label') || el.title || '';
  };
  const out = [];
  for (const el of document.querySelectorAll(KINDS.map(([, sel]) => sel).join(', '))) {
    if (!visible(el)) continue;
    const c = clipped(el);
    if (!c || !onTop(el, c)) continue;
    const text = textOf(el).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const item = { text: text.length > 160 ? `${text.slice(0, 157)}...` : text, kind: kindOf(el) };
    if (el.id) item.id = el.id;
    if (el.disabled) item.disabled = true;
    Object.assign(item, { x: Math.round(c.l * dpr), y: Math.round(c.t * dpr), w: Math.round((c.r - c.l) * dpr), h: Math.round((c.b - c.t) * dpr) });
    out.push(item);
  }
  return out;
}

function pixelStats(img) {
  const { width, height } = img.getSize();
  const buf = img.toBitmap();
  let content = 0;
  let samples = 0;
  for (let y = 0; y < height; y += 4) {
    for (let x = 0; x < width; x += 4) {
      const o = (y * width + x) * 4;
      samples++;
      if (Math.abs(buf[o + 2] - 13) + Math.abs(buf[o + 1] - 17) + Math.abs(buf[o] - 23) > 24) content++;
    }
  }
  return Math.round((content / samples) * 1000) / 10;
}

async function shot(name, note) {
  // Entry animations (a panel sliding in, the logo coming together) are shown finished, so every picture is the same;
  // endless ones (spinners, the loading glow) stay as they are.
  await js(`document.getAnimations().forEach((a) => { try { if (a.effect && a.effect.getComputedTiming().iterations !== Infinity) a.finish(); } catch (e) { /* ignore */ } }); true`);
  // Two frames, so the picture is painted. A hidden window sometimes stops making frames (after many steps): then ask
  // for a repaint instead of waiting forever.
  const frames = () => js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
  const late = (ms) => new Promise((r) => setTimeout(() => r(false), ms));
  if (!(await Promise.race([frames(), late(2000)]))) {
    log(`(${name}: no frames for 2 s, asking for a repaint)`);
    win.webContents.invalidate();
    await Promise.race([frames(), late(2000)]);
  }
  // A hidden window can still have the loading screen in its compositor after requestAnimationFrame.
  if (HIDDEN) {
    for (let i = 0; i < 3; i++) {
      await win.webContents.capturePage();
      await sleep(45);
    }
  }
  await sleep(450);
  const img = await win.webContents.capturePage();
  const file = path.join(OUT, `${name}.png`);
  fs.writeFileSync(file, img.toPNG());
  const { width, height } = img.getSize();
  let audit = null;
  try {
    audit = await js(`(${pageAudit.toString()})()`);
  } catch (e) {
    audit = { error: e.message };
  }
  const contentPct = pixelStats(img);
  report.shots.push({ name, file, width, height, note: note || '', contentPct, audit });
  if (BOXES) {
    try {
      const items = await js(`(${pageBoxes.toString()})()`);
      fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify({ image: `${name}.png`, width, height, scale: SCALE, items }, null, 1));
    } catch (e) {
      problem(`${name}: boxes failed: ${e.message}`);
    }
  }
  const flags = [];
  if (audit && !audit.error) {
    if (audit.cut.length) flags.push(`cut: ${audit.cut.join(' | ')}`);
    if (audit.lowContrast.length) flags.push(`low contrast: ${audit.lowContrast.join(' | ')}`);
    if (audit.small.length) flags.push(`small: ${audit.small.join(' | ')}`);
    if (audit.overlaps.length) flags.push(`overlap: ${audit.overlaps.join(' | ')}`);
    const below = audit.primary.filter((p) => p.includes('BELOW-FOLD'));
    if (below.length) flags.push(`below fold: ${below.join(' | ')}`);
  } else if (audit) flags.push(`audit failed: ${audit.error}`);
  if (contentPct < 3) flags.push(`looks blank (${contentPct}% content)`);
  if (audit && audit.emoji && audit.emoji.length) flags.push(`EMOJI: ${audit.emoji.join(' | ')}`);
  // Program words that leaked onto the screen ("null", "undefined", "NaN", "[object Object]").
  const leaked = audit && audit.texts ? audit.texts.filter((t) => /(^|[^\w-])(null|undefined|NaN)([^\w-]|$)|\[object /.test(t.text)).map((t) => t.text) : [];
  if (leaked.length) problem(`${name}: program words on screen: ${leaked.slice(0, 5).join(' | ')}`);
  log(`shot ${name} (${width}x${height}, ${contentPct}% content)${flags.length ? `\n      ${flags.join('\n      ')}` : ''}`);
  if (audit && audit.texts) {
    const rows = [];
    for (const t of audit.texts) {
      const r = rows.find((x) => Math.abs(x.y - t.y) <= 6);
      if (r) r.items.push(t);
      else rows.push({ y: t.y, items: [t] });
    }
    for (const r of rows.slice(0, 28)) console.log(`        y${String(r.y).padStart(3)} | ${r.items.sort((a, b) => a.x - b.x).map((t) => t.text).join('  ·  ').slice(0, 150)}`);
  }
}

// Highest colour saturation inside an element: emoji drawn by Segoe UI Emoji are colourful (>0.5),
// a monochrome fallback font would be grey (~0).
async function emojiColor(sel) {
  const r = await js(`(() => { const b = document.querySelector(${q(sel)}).getBoundingClientRect(); return { x: Math.round(b.left), y: Math.round(b.top), width: Math.round(b.width), height: Math.round(b.height) }; })()`);
  const img = await win.webContents.capturePage(r);
  const { width, height } = img.getSize();
  const buf = img.toBitmap();
  let best = 0;
  for (let i = 0; i < width * height * 4; i += 4) {
    const mx = Math.max(buf[i], buf[i + 1], buf[i + 2]);
    const mn = Math.min(buf[i], buf[i + 1], buf[i + 2]);
    if (mx > 60) best = Math.max(best, (mx - mn) / mx);
  }
  return Math.round(best * 100) / 100;
}

const LEGAL = require('../engine/legal').load();
const { loadHelp, SUPPORT_EMAIL } = require('../engine/support');
const HELP = { faq: loadHelp().faq, email: SUPPORT_EMAIL };

async function open(scenario) {
  await win.loadURL(`fc://app/index.html?mock=1${scenario ? `&scenario=${scenario}` : ''}`);
  await js(`window.fcMockLegal = ${q(LEGAL)}; window.fcMockHelp = ${q(HELP)}; void 0`);
  if (scenario !== 'loading') await waitFor(`document.body.dataset.ready === '1'`, 'app ready', 15000);
  await sleep(400);
}

// Terms and Privacy (before a sign-in) and the FastCompute rules (before a PC starts).
async function agreeTerms(age, shotName, note) {
  await waitShown('.dialog-terms #btn-terms-agree');
  if (shotName) {
    report.checks.termsAgreeDisabledFirst = await js(`document.querySelector('.dialog-terms #btn-terms-agree').disabled`);
    await shot(shotName, note);
  }
  await click(`label[for="terms-age-${age === 'minor' ? 'minor' : 'adult'}"]`);
  await click('.dialog-terms #btn-terms-agree');
}
async function agreeRules(shotName, note) {
  await waitShown('#btn-rules-agree');
  if (shotName) await shot(shotName, note);
  await click('#btn-rules-agree');
}
// Before a PC starts, "Desktop or Server?" (any Ubuntu) and "Why are you
// renting this?" come before the rules. Answers them (when they come); then the rules are next.
async function answerAsks({ edition = 'desktop', reason = 'skip' } = {}) {
  const shown = (sel) => `(() => { const el = document.querySelector(${q(sel)}); return !!el && el.getClientRects().length > 0; })()`;
  await waitFor(`${shown('#edition-back')} || ${shown('#reason-skip')} || ${shown('#btn-rules-agree')}`, 'the questions before the rules');
  if (await js(shown('#edition-back'))) {
    await sleep(200);
    await click(`#edition-${edition}`);
    await waitFor(`${shown('#reason-skip')} || ${shown('#btn-rules-agree')}`, 'why are you renting this');
  }
  if (await js(shown('#reason-skip'))) {
    await sleep(200);
    await click(`#reason-${reason}`);
  }
}
// Before a share is turned on: the host rules (Agree / Cancel).
async function agreeHost(shotName, note) {
  await waitShown('.dialog-host #btn-host-agree');
  if (shotName) await shot(shotName, note);
  await click('.dialog-host #btn-host-agree');
  await waitGone('.dialog-host');
}

// Types into xterm's own input element (no OS keyboard focus needed) and waits for the echo.
async function termType(line, expect) {
  await js(`(() => { const ta = document.querySelector('#term-host .xterm-helper-textarea'); ta.focus();
    ta.dispatchEvent(new InputEvent('input', { data: ${q(`${line}\r`)}, inputType: 'insertText', bubbles: true })); })()`);
  await waitFor(`FC.terminalText().includes(${q(expect)})`, `terminal output "${expect}"`, 5000);
}

// Hold only the mock reply, not the renderer.
async function holdGpuSpeed() {
  await js(`(() => {
    const call = fcMock.call;
    fcMock.call = function (method, params) {
      const reply = call.call(this, method, params);
      if (method !== 'gpu.runDemo') return reply;
      fcMock.call = call;
      return reply.then(result => new Promise(resolve => {
        window.releaseSpeed = () => { resolve(result); return { ...params, text: result.text, credits: result.credits }; };
      }));
    };
  })()`);
  await click('#gpu-demo-speed');
  await waitFor(`window.releaseSpeed && ${isShown('#gpu-result[data-mode="working"] .spinner')}
    && document.querySelector('#gpu-demo-speed:disabled') && document.querySelector('#gpu-demo-device:disabled')`, 'speed test in progress');
}

async function previewGpuHandoff() {
  await open('gpu-farm');
  await tab('mystuff');
  await waitShown('#gpu-demo-device');
  const [a, b] = await js(`FC.state.rentals.filter(r => r.gpuDemo)`);
  const stop = (r) => js(`fcMock.call('rental.end', { rentalId: ${q(r.id)} })`);
  await setValue('#gpu-demo-device', a.gpuDemo.device);
  await holdGpuSpeed();
  await stop(a);
  await waitFor(`document.querySelector('#gpu-demo-device:enabled')?.value === '' && document.querySelector('#gpu-demo-speed:disabled')`,
    'explicit choice of the remaining GPU while the old reply is pending');
  await setValue('#gpu-demo-device', b.gpuDemo.device);
  await click('#gpu-demo-speed');
  await waitShown('#gpu-result[data-mode="text"]');
  const late = await js('window.releaseSpeed()');
  const current = report.checks.gpuHandoff = await js(`({
    device: document.getElementById('gpu-demo-device').value, text: document.getElementById('gpu-result').innerText,
    spent: FC.state.rentals.find(r => r.id === ${q(b.id)}).spentCredits,
    cost: document.getElementById('gpu-cost').innerText, jobs: fcMock.debug.calls.filter(m => m === 'gpu.runDemo').length,
  })`);
  if (late.device !== a.gpuDemo.device || current.device !== b.gpuDemo.device || !current.text.includes(b.host)
    || !current.spent || Number(current.cost.match(/estimated ([\d.]+) credits/i)?.[1]) !== current.spent || current.jobs !== 2)
    problem('A late GPU reply replaced the new result or its price, or a job was replayed');
  await stop(b);
  await waitShown('#gpu-demo-rent');
  if (!await js(`/no rented GPU is ready/i.test(document.getElementById('gpu-demo-note').innerText)
    && !${isShown('#gpu-result')} && !${isShown('#gpu-cost')} && !${isShown('#gpu-demo-speed')}`))
    problem('A stale GPU result, charge or action remained without a rented GPU');
}

async function previewGpuPv() {
  await open('fresh');
  // Drive the same controls as a release build. Deliver RPC replies separately
  // from engine events so both orders, including a withdrawn offer, are tested.
  const userId = await js(`(() => {
    if (!window.fcMock || FC.api !== fcMock || FC.state.gpuPvDesktop || document.getElementById('share-pv')) throw new Error('Expected the ordinary demo');
    const { user, sharing, machine } = FC.state;
    const patch = { machine: { ...machine, gpuName: 'Intel Arc', accel: 'whpx' } };
    const pv = window.pvTest = {
      send(pc, max = sharing.max.minipc, owner = user.id) {
        patch.user = { ...user, id: owner };
        patch.sharing = { ...sharing, max: { ...sharing.max, minipc: max } };
        patch.gpuPvDesktop = { configurable: true, release: true, ...pc };
        FC.patchState(patch);
      },
    };
    fcMock.on('state', () => FC.patchState(patch));
    const call = fcMock.call;
    fcMock.call = (method, params) => {
      if (method === 'settings.checkGpuPv') {
        const query = pv.needsPermission ? 'denied' : 'checked';
        return { setup: 'installed', partitionQuery: query, hcsRunning: true, hcsQuery: query,
          cards: [{ name: 'Intel Arc', listed: pv.needsPermission ? null : true, privateArc: true }] };
      }
      if (!method.startsWith('gpuPv.')) return call(method, params);
      if (pv.pending) throw new Error('Unexpected second private request: ' + method);
      return new Promise(resolve => {
        pv.pending = { method, params };
        pv.reply = result => { pv.pending = null; resolve(result); };
      });
    };
    return user.id;
  })()`);
  const idle = { state: 'idle' };
  const send = (pc, max, owner) => js(`pvTest.send(${q(pc)}, ${q(max)}, ${q(owner)})`);
  const reply = async (method, params, result = {}) => {
    await waitFor('pvTest.pending', method);
    assert.deepEqual(await js('pvTest.pending'), { method, params });
    await js(`pvTest.reply(${q(result)})`);
  };
  const regular = () => js(`['cores', 'ram', 'disk'].map(k => document.getElementById('share-' + k).value)`);
  const original = await regular();
  const amounts = () => js(`['cpu', 'ram', 'storage'].map(k => +document.getElementById('share-pv-' + k).value)`);
  const controls = async (arc) => {
    const fields = await js(`(() => {
      const card = document.getElementById('share-minipc-card');
      const visible = ['pv', 'pv-edition', 'pv-cpu', 'pv-ram', 'pv-storage', 'cores', 'ram', 'disk']
        .filter(k => card.querySelector('#share-' + k)?.getClientRects().length);
      return { title: card.querySelector('.card-title').innerText, gpu: card.querySelector('#share-pv').value, visible };
    })()`);
    assert.deepEqual(fields, { title: 'CPU and RAM', gpu: arc ? 'arc' : 'none',
      visible: arc ? ['pv', 'pv-edition', 'pv-cpu', 'pv-ram', 'pv-storage'] : ['pv', 'cores', 'ram', 'disk'] });
    assert.deepEqual(await regular(), original);
  };
  await click('#btn-settings');
  await waitShown('#gpu-pv-note');
  const note = () => js(`document.getElementById('gpu-pv-note').textContent`);
  assert.match(await note(), /Short jobs.*friend.*share this PC and its graphics card/);
  const unavailable = { state: 'unavailable', message: 'GPU-PV is unavailable on this PC. The required Ubuntu disks are missing.' };
  await send(unavailable);
  await waitFor(`document.getElementById('gpu-pv-note').textContent === ${q(unavailable.message)}`, 'missing disks in Settings');
  await send({ state: 'blocked' });
  await waitFor(`document.getElementById('gpu-pv-note').textContent.includes('paused')`, 'paused test in Settings');
  assert.doesNotMatch(await note(), /Turn it on/);
  await send(idle);
  await waitFor(`document.getElementById('gpu-pv-note').textContent.includes('Desktop or Server')`, 'Ubuntu choices in Settings');
  assert.match(await note(), /Share your PC.*CPU and RAM.*Desktop or Server.*Confirm in Rent/);
  await click('#btn-settings-done');
  await waitGone('.dialog-settings');
  await send(unavailable);
  await tab('share');
  await waitShown('#share-pv:disabled');
  await controls(false);
  assert.equal(await js(`document.getElementById('share-pv-note').textContent`), unavailable.message);
  await tab('rent');
  await send(idle, { cores: 2, ramGb: 4, diskGb: 3 });
  await click('#pv-go-share');
  await waitShown('#share-pv-toggle:disabled');
  assert.equal(await js('document.activeElement.id'), 'share-pv');
  assert.equal(await js(`document.getElementById('share-pv-storage').options.length`), 0);
  await send(idle, { cores: 2, ramGb: 4, diskGb: 7 });
  await waitShown('#share-pv-toggle:enabled');
  assert.deepEqual(await amounts(), [2, 4, 7]);
  await send(idle);
  await waitFor(`document.querySelector('#share-pv-storage option:last-child').value === '64'`, 'private disk limit');
  const size = { cores: 3, ramGb: 9, diskGb: 48 };
  await setValue('#share-pv-cpu', size.cores);
  await setValue('#share-pv-ram', size.ramGb);
  await setValue('#share-pv-storage', size.diskGb);
  await controls(true);
  await setValue('#share-pv', 'none');
  await controls(false);
  await setValue('#share-pv', 'arc');
  await controls(true);
  assert.deepEqual(await amounts(), [3, 9, 48]);
  assert.deepEqual(await js(`[...document.querySelectorAll('#share-pv-edition option')].map(o => o.text)`), ['Desktop', 'Server']);
  const choice = await js(`document.getElementById('share-minipc-card').innerText`);
  assert.match(choice, /Desktop.*apps and windows/);
  assert.match(choice, /Server.*terminal/);
  assert.doesNotMatch(choice, /\b(?:GNOME|XFCE)\b/i);
  await shot('pv-share', 'Desktop or Server and the private budget under CPU and RAM');
  const checks = report.checks.gpuPv = [];
  for (const desktop of ['gnome', 'server']) {
    const server = desktop === 'server';
    const edition = server ? 'Server' : 'Desktop';
    const shareId = `offer-${desktop}`, rentalId = `pc-${desktop}`;
    const offer = { state: 'shared', share: { id: shareId, desktop, ...size } };
    await setValue('#share-pv-edition', desktop);
    await js(`pvTest.needsPermission = ${desktop === 'gnome'}`);
    await click('#share-pv-toggle');
    await waitShown('#host-intro');
    const intro = await js(`document.getElementById('host-intro').innerText`);
    assert.match(intro, desktop === 'gnome' ? /permission to check.*Intel Arc/ : /Windows lists Intel Arc/);
    assert.ok(intro.includes(`Ubuntu ${edition}`));
    assert.doesNotMatch(intro, /\b(?:GNOME|XFCE)\b/i);
    await agreeHost();
    if (desktop === 'gnome') await send(offer);
    await reply('gpuPv.share', { userId, agreeHost: LEGAL.hostVersion, desktop, ...size }, { shareId });
    if (server) await send(offer);
    await waitShown('#pv-rent');
    assert.ok(await js(`['minipc', 'gpu'].every(k => document.getElementById('share-' + k + '-toggle').disabled)`));
    await click('#pv-rent');
    await waitShown('#checkout-summary');
    if (desktop === 'gnome') {
      await send({ ...offer, share: { ...offer.share, desktop: 'server' } });
      await agreeRules();
      await waitGone('#btn-rules-agree');
      assert.ok(!await js('pvTest.pending'), 'changed edition was accepted');
      await send(offer);
      await click('#pv-rent');
      await waitShown('#checkout-summary');
    }
    const review = await js(`document.getElementById('checkout-summary').innerText`);
    assert.ok(review.includes(`Ubuntu ${edition}`) && review.includes('3 CPU cores, 9 GB RAM and 48 GB storage'));
    assert.doesNotMatch(review, /\b(?:GNOME|XFCE)\b/i);
    await agreeRules();
    const ready = { state: 'ready', rentalId, choice: { desktop, ...size } };
    if (server) await send(ready);
    await reply('gpuPv.rent', { userId, shareId, desktop, agreeRules: LEGAL.rulesVersion }, { rentalId });
    if (!server) await send(ready);
    await click('#pv-start-open');
    if (server) {
      await waitFor(`pvTest.pending?.method === 'gpuPv.open'`, 'private terminal request');
      // Substitute the frame's transport before releasing a dummy token. No server, VM or network.
      await js(`(() => {
        const frame = document.querySelector('#terminal-layer iframe').contentWindow;
        if (frame.fcDesktop || !frame.fcServerSocket) throw new Error('Expected the terminal frame, not noVNC');
        pvTest.connections = 0;
        frame.WebSocket = class {
          constructor() {
            pvTest.connections++;
            this.readyState = 1;
            queueMicrotask(() => {
              this.onopen();
              this.onmessage({ data: new frame.TextEncoder().encode('Ubuntu Server (demo)\\r\\n$ ').buffer });
            });
          }
          send(bytes) {
            const data = new Uint8Array(bytes);
            const view = new DataView(data.buffer);
            const size = view.getUint32(0, true);
            if (!size) pvTest.resized = data.length === 8 && !!view.getUint16(4, true) && !!view.getUint16(6, true);
            else if (size === data.length - 4) pvTest.input = new TextDecoder().decode(data.subarray(4));
          }
          close() { pvTest.closed = true; }
        };
      })()`);
      await reply('gpuPv.open', { rentalId }, { graphics: 'hyperv-gpu-pv', terminal: true, url: `ws://127.0.0.1:1/${'x'.repeat(32)}` });
    } else {
      await reply('gpuPv.open', { rentalId }, { graphics: 'hyperv-gpu-pv', fixedPixels: true });
    }
    await send({ ...ready, state: 'open' });
    if (server) {
      await waitFor(`pvTest.resized && document.querySelector('#term-host .xterm-rows')?.textContent.includes('Ubuntu Server')`, 'terminal output');
      await js(`FC.patchState({ hub: { ...FC.state.hub, connected: false } })`);
      assert.ok(!await js(`${isShown('#desktop-layer')} || ${isShown('#term-cmd-bar')} || ${isShown('#term-ping')}`));
      await js(`document.querySelector('#term-host .xterm-helper-textarea').dispatchEvent(
        new InputEvent('input', { data: 'echo mock', inputType: 'insertText', bubbles: true }))`);
      await waitFor(`pvTest.input === 'echo mock'`, 'framed terminal input');
      await shot('pv-server', 'Ubuntu Server on the private terminal connection');
      await click('#term-hide');
      await waitGone('#terminal-layer');
      await click('#pv-open');
      await waitShown('#term-host .xterm-rows');
      assert.equal(await js('pvTest.connections'), 1);
    } else {
      await waitShown('#desktop-demo');
    }
    const title = await js(`document.getElementById('${server ? 'term' : 'desktop'}-title').textContent`);
    assert.equal(title, `Ubuntu ${edition} on Intel Arc`);
    await click(server ? '#term-close' : '#desktop-close');
    await reply('gpuPv.stop', { rentalId });
    if (server) {
      assert.ok(await js('pvTest.closed'));
      await js(`FC.patchState({ hub: { ...FC.state.hub, connected: true } })`);
    }
    await send(idle);
    await tab('share');
    await controls(true);
    checks.push({ title, intro, review });
  }
  await click('#share-pv-toggle');
  await waitShown('#btn-host-agree');
  await send(idle, undefined, 'other');
  await agreeHost();
  await controls(false);
  await setValue('#share-pv', 'arc');
  assert.deepEqual(await amounts(), [4, 8, 20]);
  assert.ok(!await js(`pvTest.pending || fcMock.debug.calls.some(m => /^(sharing\\.update|terminal\\.|desktop\\.|rental\\.ping)/.test(m))`),
    'stale or regular sharing, desktop or terminal request');
}

async function previewGpuSetup() {
  const buttons = () => js(`Array.from([...document.querySelectorAll('.dialog-actions')].at(-1).querySelectorAll('button'), (b) => b.textContent.trim())`);
  const question = ['Cancel', 'Set up GPU-PV for me'];
  await open('gpu-pc-setup');
  await tab('share');
  await js(`FC.patchState({})`);
  await waitShown('#gpu-pv-setup-go');
  assert.deepEqual(await buttons(), question);
  await shot('26-gpu-setup-share', 'Share your PC: the question opens by itself, once');
  await click('#gpu-pv-setup-cancel');
  await waitGone('#gpu-pv-setup-go');
  await js(`FC.patchState({})`);
  assert.equal(await js('FC.dialogCount()'), 0);
  await js(`document.getElementById('panels').scrollTop += document.getElementById('share-gpu-pc').getBoundingClientRect().top - 300`);
  await shot('26a-gpu-setup-later', 'after Cancel: the card keeps its button');

  await open('gpu-pc-off');
  const windows = (state) => js(`(() => {
    const send = window.sendWindows = () => FC.patchState({ gpuPc: { ...FC.state.gpuPc, windows: { state: ${q(state)}, reason: null } } });
    if (!window.windowsHook) window.windowsHook = fcMock.on('state', () => window.sendWindows()) || true;
    send();
  })()`);
  await windows('setup');
  await click('#btn-settings');
  await waitShown('#btn-gpu-pv-go');
  assert.equal(await js(`document.getElementById('gpu-pv-on').textContent`), "GPU-PV isn't set up yet.");
  await js(`document.getElementById('gpu-pv-on').scrollIntoView({ block: 'center' })`);
  await shot('26b-gpu-setup-settings', 'Settings: GPU-PV is not set up yet, nothing is shared');
  await click('#btn-gpu-pv-go');
  await waitShown('#gpu-pv-setup-go');
  assert.deepEqual(await buttons(), question);
  await shot('26c-gpu-setup-settings-question', 'Settings: the same question');
  await click('#gpu-pv-setup-cancel');
  for (const [state, line] of [['on', 'GPU-PV is on.'], ['restart', 'Restart Windows once.']]) {
    await windows(state);
    await waitFor(`document.getElementById('gpu-pv-on').textContent === ${q(line)}`, line);
    await waitGone('#btn-gpu-pv-go');
  }
  await shot('26d-gpu-setup-settings-restart', 'Settings: restart Windows once');
  await closeOverlays();
  await previewGpuCard();
  await previewDiscord();
}

// The "Graphics card" switch under CPU and RAM: a friend can use this PC's card in the PC they rent.
async function previewGpuCard() {
  const says = (text) => waitFor(`document.getElementById('share-gpu-pc').innerText.includes(${q(text)})`, `the graphics card row says "${text}"`);
  const show = async (scenario) => {
    await open(scenario);
    await tab('share');
    await js(`document.getElementById('panels').scrollTop += document.getElementById('share-gpu-pc').getBoundingClientRect().top - 260`);
  };
  await open('gpu-pc-none');
  await tab('share');
  assert.ok(await js(`document.getElementById('share-gpu-pc').hidden`), 'a PC without a graphics card has no such row');
  await shot('26e-gpu-card-none', 'Share your PC: no graphics card, no "Graphics card" row');
  for (const [state, text, note] of [
    ['no', 'too old', 'this PC cannot do it: the switch is locked and says why'],
    ['building', 'Getting ready', 'getting ready, with a bar'],
    ['ready', 'Ready!', 'ready for the friend'],
  ]) {
    await show(`gpu-pc-${state}`);
    await says(text);
    await shot(`26f-gpu-card-${state}`, `Graphics card: ${note}`);
  }
  await show('gpu-pc-off');
  await shot('26g-gpu-card-off', 'Graphics card: off');
  await click('#share-gpu-pc-toggle');
  await waitShown('#share-gpu-pc-on');
  await shot('26h-gpu-card-friend', 'Graphics card: which friend, and what that means');
  await click('#share-gpu-pc-on');
  await agreeHost();
  await waitGone('#share-gpu-pc-on');
  await says('Only @KaiBuilds can use it.');
  await says('Ready!');
  await shot('26i-gpu-card-on', 'Graphics card: on, and ready for that friend');

  // Everyone instead of one friend (state.gpuPc.canAll).
  await show('gpu-pc-all');
  await says('For everyone who rents this PC.');
  await says('Ready!');
  await shot('26k-gpu-card-all', 'Graphics card: ready for everyone');
  await click('#share-gpu-pc-toggle');
  await says('Turn this on to let people use it');
  await click('#share-gpu-pc-toggle');
  await waitShown('#share-gpu-pc-who-all');
  await shot('26l-gpu-card-who', 'Graphics card: Everyone or Only a friend');
  await click('#share-gpu-pc-who-all');
  await waitShown('#share-gpu-pc-on');
  await shot('26m-gpu-card-everyone', 'Graphics card: what "Everyone" means, with the honest warning');
  await click('#share-gpu-pc-on');
  await waitGone('#share-gpu-pc-on');
  await says('For everyone who rents this PC.');
  await js(`FC.sharingUpdate('gpu', { enabled: false })`);
  await says('Turn on "Graphics card" below too.');
  await shot('26n-gpu-card-missing', 'Graphics card: for everyone, but the card itself is not shared');
}

async function previewDiscord() {
  for (const [scenario, name, note] of [['', 'signed-out', 'before the sign-in'], ['fresh', 'signed-in', 'after the sign-in']]) {
    await open(scenario);
    await tab('home');
    await waitShown('#home-discord');
    await js(`document.getElementById('home-discord').scrollIntoView({ block: 'end' })`);
    await shot(`26j-discord-${name}`, `Home: Join our Discord, ${note}`);
  }
}

async function previewSafeFiles() {
  const rows = () => js(`document.querySelectorAll('#files-list .file').length`);
  const buttons = async (when, ...wanted) => {
    const got = await js(`[...document.querySelectorAll('.file-tools .btn')].filter((el) => el.getClientRects().length).map((el) => el.innerText.trim())`);
    if (got.join() !== wanted.join()) problem(`My safe files, ${when}: the buttons are "${got.join(', ')}", not "${wanted.join(', ')}"`);
  };
  const answerYes = async (name, left) => {
    await waitShown('#btn-confirm-yes');
    await shot(name);
    await click('#btn-confirm-yes');
    await waitFor(`document.querySelectorAll('#files-list .file').length === ${left}`, `${left} files left`);
  };
  const openFiles = async (scenario) => {
    await open(scenario);
    await tab('mystuff');
    await waitShown('#files-list .file');
    await clearToasts();
    await scrollTo('.card:has(#files-list)');
  };

  await openFiles('files-failed');
  await buttons('only failed uploads', 'Select', 'Clear failed uploads', 'Clear all');
  await shot('files-1-failed', 'eight failed uploads, no rented storage');
  await click('#files-clear-failed');
  await waitGone('#files-list .file');
  await buttons('nothing left');
  await shot('files-2-cleared');

  await openFiles('files-mixed');
  await buttons('all kinds of files', 'Select', 'Clear failed uploads', 'Clear all');
  await shot('files-3-mixed', 'uploading, waiting, failed, ended and stored files');
  const total = await rows();
  const at = await js(`(() => { const el = document.querySelector('#files-list .file:last-child'); el.scrollIntoView({ block: 'end' });
    const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  const mouse = (type) => win.webContents.sendInputEvent({ type, ...at, button: 'left', clickCount: 1 });
  mouse('mouseDown');
  await sleep(800);
  mouse('mouseUp');
  await sleep(200);
  await buttons('after holding a file', 'Cancel', 'Delete (1)');
  await click('#files-list .file:nth-last-child(3)');
  await buttons('after one more tap', 'Cancel', 'Delete (2)');
  await shot('files-4-picking', 'two files picked at the end of a long list');
  await click('#files-delete-picked');
  await answerYes('files-5-delete-picked', total - 2);
  await click('#files-select');
  await buttons('after Select', 'Cancel', 'Delete (0)');
  await scrollTo('.card:has(#files-list)');
  await shot('files-6-select', 'nothing picked yet');
  await closeOverlays();
  await buttons('after Escape', 'Select', 'Clear failed uploads', 'Clear all');
  await click('#files-clear-failed');
  await waitFor(`document.querySelectorAll('#files-list .file').length === ${total - 5}`, 'only failed and ended files cleared');
  await buttons('no failed uploads left', 'Select', 'Clear all');
  await click('#files-clear-all');
  await answerYes('files-7-clear-all', 0);
  await buttons('empty');
}

// More space for the rented PC (engine/extra-space.js) as if it is switched on.
async function previewExtraSpace() {
  await open('fresh');
  await js('fcMock.debug.extraSpace()');
  await tab('rent');
  await waitFor(`document.querySelectorAll('#rent-results .offer').length > 5`, 'offers');
  const text = (sel) => js(`document.querySelector(${q(sel)}).innerText.replace(/\\s+/g, ' ')`);
  const askAgain = () => click('#rent-results .offer[data-kind="storage"]:not(.is-offline) [data-act="add"]');
  const both = `Promise.all(['minipc', 'storage'].map((kind) => fcMock.call('market.list', { kind }))).then(([pcs, st]) =>
    pcs.filter((p) => p.online && !p.friendOnly).map((p) => ({ id: p.offerId, storage: st.some((s) => s.online && s.host === p.host) })))`;
  const pcs = await js(both);
  const addPc = async (storage) => {
    await click(`#rent-results .offer[data-offer="${pcs.find((p) => p.storage === storage).id}"] [data-act="add"]`);
    if (await js(isShown('#btn-confirm-yes'))) await click('#btn-confirm-yes');
    await click('#cart-add-confirm');
    await waitGone('.dialog-backdrop');
  };
  await askAgain();
  await waitFor(`/Put a PC in your cart first/.test(document.getElementById('use-os').innerText)`, 'the reason without a PC');
  await shot('space-1-no-pc', 'no PC in the cart: grey, and why');
  await click('#use-back');
  if (pcs.some((p) => !p.storage)) {
    await addPc(false);
    await askAgain();
    await waitFor(`/does not share storage/.test(document.getElementById('use-os').innerText)`, 'the reason on another PC');
    await shot('space-2-other-pc', 'the PC in the cart shares no storage: grey, and why');
    await click('#use-back');
  }
  await addPc(true);
  await askAgain();
  await waitFor(`document.getElementById('use-os').getAttribute('aria-disabled') === 'false'`, 'the choice');
  await sleep(200);
  await shot('space-3-question', 'both choices');
  await click('#use-os');
  await waitShown('#cart-add-space-note');
  await waitFor(`!document.getElementById('cart-add-confirm').disabled`, 'the price');
  await shot('space-4-amount', 'how much, one copy, and what happens to it');
  await click('#cart-add-confirm');
  await waitGone('.dialog-backdrop');
  await clearToasts();
  await tab('cart');
  await shot('space-5-cart', 'the cart: the PC and its extra space');
  await click('#cart-assemble');
  await waitFor(`${isShown('#sys-terminal')} || ${isShown('#assemble-anyway')}`, 'Assemble');
  if (await js(isShown('#assemble-anyway'))) await click('#assemble-anyway');
  await click('#sys-ubuntu2604');
  await click('#assemble-build');
  await answerAsks();
  await waitShown('#checkout-summary');
  report.checks.extraSpaceCharges = await js(`document.getElementById('checkout-summary').innerText`);
  await agreeRules('space-6-charges', 'the last look: price and what happens to the extra space');
  await waitFor(`document.body.dataset.tab === 'mystuff'`, 'My stuff');
  await waitFor(`FC.state.rentals.some((r) => r.space && r.space.state === 'waiting')`, 'the extra space waiting');
  await clearToasts();
  await shot('space-7-starting', 'the PC starts');
  await waitFor(`FC.state.rentals.some((r) => r.space && r.space.state === 'ready')`, 'the extra space ready', 20000);
  await clearToasts();
  await sleep(1200);
  await shot('space-8-ready', 'the PC with its extra space');
  await click('.computer [data-act="stop"]');
  await waitShown('#btn-confirm-yes');
  report.checks.extraSpaceStopPc = await text('#dialog-layer .dialog');
  await shot('space-9-stop-pc', 'stopping the PC says that the extra space goes too');
  await click('#btn-confirm-no');
  await waitGone('.dialog-backdrop');
  await click('.computer [data-act="stop-copy"]');
  await waitShown('#btn-confirm-yes');
  report.checks.extraSpaceStop = await text('#dialog-layer .dialog');
  await shot('space-10-stop', 'stopping only the extra space');
  await click('#btn-confirm-yes');
  await waitFor(`FC.state.rentals.some((r) => r.kind === 'minipc' && r.state === 'active' && !r.space)`, 'the PC without extra space');
  await clearToasts();
  await shot('space-11-gone', 'the PC goes on without it');
  await tab('home');
  await shot('space-12-home');
}

async function previewGpuFarm() {
  const compactShot = async (name, note) => {
    await shot(name, note);
    const overflow = await js(`[...document.querySelectorAll('#panels, .card:has(#gpu-demo-device), #gpu-result, .dialog-farm, .dialog-farm .dialog-body, .farm-grid, .farm-frame')]
      .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className)`);
    if (overflow.length) problem(`${name}: horizontal overflow in ${overflow.join(', ')}`);
  };
  fitContent(920, 620);
  try {
    await open('gpu-farm');
    await tab('mystuff');
    await waitShown('#gpu-demo-device');
    await clearToasts();
    const checks = report.checks.gpuFarm = await js(`(() => {
      const s = FC.state, gpu = s.sharing.gpu, picker = document.getElementById('gpu-demo-device');
      const cards = s.rentals.filter(r => r.kind === 'gpu' && r.state === 'active' && r.gpuDemo?.payWith === 'platform' && r.blender);
      const devices = [...picker.options].filter(o => !o.disabled).map(o => o.value);
      if (FC.api !== window.fcMock || !s.user || !s.multiGpu || !s.gpuFarm || !gpu.enabled || gpu.extraAdapters?.length !== 0
        || cards.length !== 2 || cards[0].host === cards[1].host || cards[0].gpuDemo.device === cards[1].gpuDemo.device
        || devices.length !== 2 || !devices.includes(picker.value)
        || cards.some(r => r.gpuDemo.device !== r.blender.device || !devices.includes(r.gpuDemo.device)))
        throw new Error('Expected two ready credit GPUs on distinct hosts in the farm demo');
      return { size: [innerWidth, innerHeight], hosts: cards.map(r => r.host), initial: picker.value,
        other: cards.find(r => r.gpuDemo.device !== picker.value).gpuDemo };
    })()`);
    if (checks.size[0] > 921 || checks.size[1] > 621) problem(`Not a compact GPU preview: ${checks.size.join('x')}`);
    await setValue('#gpu-demo-device', checks.other.device);
    await scrollTo('#gpu-demo-device');
    await holdGpuSpeed();
    await compactShot('25a-gpu-working', 'Speed test on the other rented GPU, controls locked');
    const run = checks.speed = await js('window.releaseSpeed()');
    if (run.demo !== 'speedtest' || run.device !== checks.other.device || run.price !== checks.other.price || run.payWith !== 'platform')
      problem('Speed test did not use the selected GPU and quote');
    await waitShown('#gpu-result[data-mode="text"]');
    await waitShown('#gpu-cost');
    checks.cost = await js(`document.getElementById('gpu-cost').innerText`);
    if (!run.text || !await js(`document.getElementById('gpu-result').innerText.includes(${q(run.text)})
      && document.querySelector('#gpu-demo-device:enabled')?.value === ${q(run.device)}`)
      || Number(checks.cost.match(/estimated ([\d.]+) credits/i)?.[1]) !== run.credits) problem('Wrong speed test result or credit estimate');
    await compactShot('25b-gpu-speed', 'Speed result and estimated cost on the selected GPU');

    await scrollTop();
    const closeResults = async () => {
      await click('.dialog-farm:has(#farm-results) .dialog-actions .btn-primary');
      await waitGone('.dialog-farm');
    };
    const chooseFrames = async () => {
      // Focus the second field in the opening tick, before the dialog's delayed initial focus.
      await js(`document.getElementById('farm-open').click(); document.getElementById('farm-last').focus()`);
      await setValue('#farm-last', 9);
      if (!await js(`document.activeElement?.id === 'farm-last' && document.querySelector('#farm-start:disabled') !== null`))
        problem('The dialog moved focus while editing the last frame or accepted nine frames');
      await setValue('#farm-last', 2);
      checks.quote = await js(`(() => {
        const hosts = [...document.querySelectorAll('#farm-cards input[type="checkbox"]')];
        const start = document.getElementById('farm-start');
        if (hosts.length !== 2 || !${q(checks.hosts)}.every(host => hosts.some(h => h.labels[0].innerText.includes(host))))
          throw new Error('Expected one checkbox for each farm host');
        for (const h of hosts) if (h.checked) h.click();
        if (!start.disabled) throw new Error('Farm can start without a host');
        for (const h of hosts) h.click();
        if (start.disabled || hosts.some(h => !h.checked)) throw new Error('Cannot select both farm hosts');
        return start.closest('.dialog').querySelector('.estimate').innerText;
      })()`);
    };
    await chooseFrames();
    if (!checks.quote.includes('2 frames on 2 cards')) problem(`Wrong farm quote: ${checks.quote}`);
    await compactShot('25c-farm-hosts', 'Frames 1 and 2, both hosts selected and maximum cost');
    // Cancel as soon as the progress dialog appears, before the mock can finish the batch.
    await js(`(() => {
      const observer = new MutationObserver(() => {
        const cancel = document.querySelector('#farm-cancel:enabled');
        if (!cancel?.getClientRects().length) return;
        observer.disconnect();
        window.farmProgress = cancel.closest('.dialog').querySelector('[role="status"]').innerText;
        cancel.click();
      });
      observer.observe(document.getElementById('dialog-layer'), { childList: true, subtree: true });
      document.getElementById('farm-start').click();
    })()`);
    await waitShown('#farm-results');
    checks.progress = await js('window.farmProgress');
    if (!checks.progress?.includes('1 to 2') || !await js(`fcMock.debug.calls.includes('gpu.cancelBlender')
      && document.getElementById('farm-results').closest('.dialog').querySelector('.dialog-title').innerText.includes('stopped')
      && ${q([checks.initial, checks.other.device])}.every(id => FC.state.rentals.some(r => r.gpuDemo?.device === id && r.blender))`))
      problem('Farm cancellation did not stop just the batch');
    await closeResults();

    await chooseFrames();
    await click('#farm-start');
    await waitShown('#farm-results');
    checks.summary = await js(`document.querySelector('#farm-results .dialog-text').innerText`);
    if (!/2 of 2 frames ready.*estimated [\d.]+ credits/i.test(checks.summary)) problem(`Wrong farm result: ${checks.summary}`);
    await waitFor(`[...document.querySelectorAll('#farm-results img')].every(img => img.complete)`, 'farm previews loaded');
    checks.frames = await js(`[...document.querySelectorAll('#farm-results a[data-frame]')].map(a => {
      const img = a.closest('.farm-frame').querySelector('img');
      return { frame: Number(a.dataset.frame), file: a.download, png: !!a.getClientRects().length &&
        a.href.startsWith('data:image/png;base64,') && a.href === img.src && img.naturalWidth > 0 };
    })`);
    if (checks.frames.length !== 2 || checks.frames.some((f, i) => f.frame !== i + 1 || !f.png || !f.file.endsWith(`-${f.frame}.png`)))
      problem(`Expected ordered, downloadable frame PNGs: ${JSON.stringify(checks.frames)}`);
    await js(`document.querySelector('#farm-results a[data-frame]')?.scrollIntoView({ block: 'nearest' })`);
    await compactShot('25d-farm-results', 'Individual PNG previews and downloads in frame order');
    await closeResults();

    await tab('share');
    await click('#share-gpu-find');
    const extra = '#share-gpu-adapters button';
    await click(extra);
    await click('#share-gpu-cancel');
    if (await js(`FC.state.sharing.gpu.extraAdapters.length || fcMock.debug.calls.includes('gpu.shareAdapter')`))
      problem('Scanning or cancelling shared an extra GPU');
    await click(extra);
    await click('#share-gpu-confirm');
    await waitFor(`FC.state.sharing.gpu.extraAdapters.length === 1 && document.querySelector(${q(extra)}).innerText.includes('Stop sharing')`,
      'confirmed extra GPU');
    await click(extra);
    await waitFor(`FC.state.sharing.gpu.enabled && !FC.state.sharing.gpu.extraAdapters.length`, 'only the extra GPU stopped');
  } finally {
    fitContent(WIDTH, HEIGHT);
  }
}

// ---------------------------------------------------------------- the tour
async function step(name, fn) {
  if (ONLY && !ONLY.has(name)) return;
  log(`== ${name}`);
  try {
    await fn();
  } catch (e) {
    problem(`${name}: ${e.message}`);
    try {
      await shot(`99-failed-${name}`);
    } catch (_) {
      // ignore
    }
    // A dialog left open by the failed step would block the next steps.
    await closeOverlays().catch(() => {});
  }
}

async function tour() {
  await step('loading', async () => {
    await open('loading');
    await sleep(700);
    await shot('00-loading', 'engine not ready yet');
    // "Reduce motion" (Windows: Settings > Accessibility > Visual effects > Animation effects off): the logo just shows.
    const dbg = win.webContents.debugger;
    dbg.attach('1.3');
    try {
      await dbg.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await open('loading');
      report.checks.logoReducedMotion = await js(`(() => { const p = document.querySelector('.loading .logo-pieces');
        return { animations: p.getAnimations({ subtree: true }).length, whole: getComputedStyle(p.querySelector('.logo-whole')).opacity }; })()`);
      await dbg.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    } finally {
      dbg.detach();
    }
  });

  await step('signed-out', async () => {
    await open('');
    report.checks.windowSize = await js('[innerWidth, innerHeight, devicePixelRatio]');
    const methods = await js('window.fcMock.debug.methods');
    report.checks.mockMissingMethods = METHOD_NAMES.filter((m) => !methods.includes(m));
    report.checks.mockExtraMethods = methods.filter((m) => !METHOD_NAMES.includes(m));
    report.checks.imagesSignedOut = await js(`['.brand-logo', '#avatar-btn img', '.welcome-logo .logo-whole', '.welcome-logo .logo-piece.p4'].map((s) => { const i = document.querySelector(s); return s + ':' + (i && i.complete ? i.naturalWidth : 0); })`);
    // The Home logo comes together by itself (no help): after 2.5 s its pieces are back in place and the whole logo shows.
    await sleep(2500);
    report.checks.welcomeLogoDone = await js(`(() => { const w = document.querySelector('.welcome-logo .logo-whole'); const p = document.querySelector('.welcome-logo .logo-piece.p1');
      return { whole: getComputedStyle(w).opacity, piece: getComputedStyle(p).transform, label: document.querySelector('.welcome-logo').getAttribute('aria-label') }; })()`);
    report.checks.noRangeInputs = await js(`document.querySelectorAll('input[type=range]').length === 0`);
    await clearToasts();
    await shot('01-home-signed-out', 'first screen: welcome + Continue with Google');
    await click('#avatar-btn');
    await waitShown('.dialog-register');
    await shot('02-sign-in-dialog', 'sign in dialog (local hub shows test login link)');
    await click('#btn-prompt-later');
    await waitGone('.dialog-backdrop');
    await tab('rent');
    await waitFor(`document.querySelectorAll('#rent-results .offer').length > 0`, 'offers');
    await shot('03-rent-signed-out', 'marketplace while signed out');
    await click('#rent-results .offer:not(.is-offline) [data-act="rent"]');
    await waitShown('.dialog-register');
    await shot('04-sign-in-needed', 'signed-out user pressed Rent');
    await closeOverlays();
  });

  await step('sign-in', async () => {
    // Google first: the Terms come before it. Cancel leaves you signed out.
    await tab('home');
    await click('#home-google');
    await waitShown('.dialog-terms #btn-terms-cancel');
    report.checks.termsFromGoogle = await js(`({ version: document.getElementById('terms-version').textContent,
      bullets: document.querySelectorAll('#terms-text li').length, scrolls: (() => { const t = document.getElementById('terms-text'); return t.scrollHeight > t.clientHeight; })() })`);
    await click('.dialog-terms #btn-terms-cancel');
    await waitGone('.dialog-backdrop');
    report.checks.termsCancelStaysOut = await js(`!FC.state.user`);
    await click('#btn-test-login');
    await waitShown('#test-login-name');
    await setValue('#test-login-name', 'Sam Rivera');
    await shot('05-test-login', 'local hub test login dialog');
    await click('#btn-test-login-go');
    await agreeTerms('adult', '05a-terms', 'Terms and Privacy before signing in: Agree requires an eligible age choice');
    await waitShown('#credits-pill');
    if (!await js(`FC.state.user.gift?.given && FC.state.user.credits === 200`)) problem('No first-account welcome gift');
    await tab('home');
    report.checks.avatarSignedIn = await js(`(() => { const i = document.querySelector('#avatar-btn img'); return { dataUrl: i.src.startsWith('data:image/png'), width: i.naturalWidth }; })()`);
    await shot('06-home-signed-in', 'Home after sign in + welcome toast');
    await clearToasts();
    await click('#avatar-btn');
    await waitShown('#account-menu');
    report.checks.menuHours = await js(`(document.getElementById('account-menu-hours') || {}).textContent || ''`);
    await shot('07-account-menu', 'account menu (opens above the account row)');
    // Add another account with the test login, then switch back to the first one.
    await click('#btn-add-account');
    await waitShown('.dialog-add-account');
    await shot('07a-add-account', 'Add another account: Google, or a test login on the local hub');
    await click('#btn-add-account-test');
    await waitShown('#test-login-name');
    await setValue('#test-login-name', 'Jordan Lee');
    await click('#btn-test-login-go');
    await agreeTerms('minor');
    // State arrives before the account-change render, which closes any open menu.
    await waitFor(`FC.state.user?.name === 'Jordan Lee' && document.querySelector('#avatar-btn .account-row-name').textContent === 'Jordan Lee'`, 'added account is current');
    if (!await js(`FC.state.user.gift?.note === 'pc_used' && FC.state.user.credits === 0`)) problem('Second account got a duplicate device gift');
    await waitGone('#test-login-name');
    await waitGone('#switch-cover', 8000);
    await clearToasts();
    await click('#avatar-btn');
    await waitShown('#account-switch-list');
    report.checks.switchRows = await js(`[...document.querySelectorAll('#account-switch-list .account-switch-row')].map((r) => r.textContent.trim())`);
    await shot('07b-account-switch', 'two accounts on this PC: switch back to Sam');
    await click('#account-switch-list .account-switch-row');
    await waitFor(`FC.state.user?.name === 'Sam Rivera' && document.querySelector('#avatar-btn .account-row-name').textContent === 'Sam Rivera'`, 'switched back to Sam');
    await waitGone('#switch-cover', 8000);
    report.checks.accountsAfterSwitch = await js(`FC.state.accounts.map((a) => a.name + (a.current ? ' (current)' : ''))`);
    await clearToasts();
    await closeOverlays();
  });

  await step('share', async () => {
    await tab('share');
    report.checks.shareNoInternetBox = await js(`!document.getElementById('share-internet')`);
    await shot('08-share-off', 'Share page, everything off');
    // Turning a share on asks for the host rules every time: Cancel leaves it off.
    await click('#share-minipc-toggle');
    await waitShown('.dialog-host #btn-host-cancel');
    report.checks.hostDialog = await js(`({ title: document.querySelector('.dialog-host .dialog-title').textContent,
      bullets: document.querySelectorAll('.dialog-host #host-text li').length, buttons: [...document.querySelectorAll('.dialog-host .dialog-actions button')].map((b) => b.textContent.trim()) })`);
    await click('.dialog-host #btn-host-cancel');
    await waitGone('.dialog-host');
    await sleep(200);
    report.checks.hostCancelLeavesOff = await js(`document.getElementById('share-minipc-toggle').getAttribute('aria-checked') === 'false' && !FC.state.sharing.minipc.enabled`);
    await click('#share-minipc-toggle');
    await agreeHost('08a-host-rules', 'turning sharing on: the host rules first (Agree / Cancel)');
    // The demo engine refuses to turn a share on without agreeHost (like the real one).
    await waitFor(`FC.state.sharing.minipc.enabled === true`, 'mini-PC sharing on after Agree', 5000);
    await waitShown('#share-minipc-status');
    await sleep(900);
    await clearToasts();
    await shot('09-share-preparing', 'mini-PC switch on: one-time preparation status');
    await waitFor(`/Others are using|Waiting for someone/.test(document.querySelector('#share-minipc-using').textContent)`, 'ready to share', 15000);
    await clearToasts();
    await shot('10-share-on', 'mini-PC shared and ready');
    // Turning it off while someone uses it asks when it should stop (a notice keeps the Trust Score).
    await waitFor(`FC.state.hosting.some((x) => x.kind === 'minipc' && (!x.shareAs || x.shareAs === 'pc'))`, 'someone using the mini-PC', 10000);
    report.checks.desktopLine = await js(`document.getElementById('share-minipc-desktop').textContent`);
    // The three Ubuntus renters can pick: made one at a time, a live bar under the one getting ready.
    await waitFor(`!!document.querySelector('#share-minipc-desktop .share-desk-row[data-state="building"] .share-desk-bar:not([hidden])')`, 'an Ubuntu getting ready', 10000);
    report.checks.shareUbuntus = await js(`[...document.querySelectorAll('#share-minipc-desktop .share-desk-row')].map((r) => r.innerText.replace(/\\s+/g, ' '))`);
    await scrollTo('#share-minipc-desktop-box');
    await clearToasts();
    await shot('10c-share-ubuntus', 'Share: the 3 Ubuntus renters can pick, one getting ready (live bar), the others waiting for their turn');
    await scrollTop();
    await click('#share-minipc-toggle');
    await waitShown('#stop-notice-60');
    report.checks.stopChoices = await js(`[...document.querySelectorAll('.dialog-stop-notice button')].map((b) => b.textContent.trim())`);
    await shot('10a-stop-notice', 'turning sharing off while someone uses it: when should it stop?');
    await click('#stop-notice-60');
    await waitShown('#share-minipc-notice');
    report.checks.stoppingNotice = await js(`({ text: document.getElementById('share-minipc-stopping').textContent,
      switchOn: document.getElementById('share-minipc-toggle').getAttribute('aria-checked'), quitAt: FC.state.hosting.filter((x) => x.quitAt).length })`);
    await clearToasts();
    await shot('10b-stopping-at', 'stopping in 60 minutes: Stopping at ... + Keep sharing');
    await click('#share-minipc-keep');
    await waitGone('#share-minipc-notice');
    await clearToasts();
    await scrollTo('#share-gpu-toggle');
    // V0.0.2.1: this demo PC is Windows 11 Pro and the demo hub has a gpu_pro fee: "Windows 11 Pro bonus: you keep 60% ..."
    report.checks.shareGpuPro = await js(`(() => { const p = document.getElementById('share-gpu-pro'); return p && !p.hidden ? p.textContent : null; })()`);
    await shot('11-share-storage-gpu', 'storage and GPU sections');
    await scrollTop();
  });

  await step('favorites', async () => {
    await tab('rent');
    const favorite = '#rent-results [data-offer="minipc-A7F3"] [data-act="favorite"]';
    await waitShown(favorite);
    if (await js(`document.querySelector(${q(favorite)}).getAttribute('aria-pressed') === 'true'`)) await click(favorite);
    await click(favorite);
    await click('label[for="rent-f-favorites"]');
    const savedRows = `[...document.querySelectorAll('#rent-results .offer')]`;
    if (!await js(`${savedRows}.length === 3 && ${savedRows}.every(r => r.dataset.offer.endsWith('-A7F3')
      && r.querySelector('[data-act="favorite"]').getAttribute('aria-pressed') === 'true')`)) problem('Favorites should collect the same PC, GPU and storage host');
    await click('#rent-refresh');
    await waitFor(`!document.querySelector('#rent-refresh').disabled`, 'favorites refreshed');
    await shot('11a-favorites', 'One saved host, filtered across PC, storage and GPU');
    for (const name of ['Jordan Lee', 'Sam Rivera']) {
      await click('#avatar-btn');
      await click('#account-switch-list .account-switch-row');
      await waitFor(`FC.state.user?.name === ${q(name)}`, `switched to ${name}`);
      await waitGone('#switch-cover', 8000);
      await tab('rent');
      await waitShown(favorite);
      if (!await js(`!document.getElementById('rent-f-favorites').checked &&
        document.querySelector(${q(favorite)}).getAttribute('aria-pressed') === '${name === 'Sam Rivera'}'`)) problem(`Wrong saved hosts for ${name}`);
    }
    await click('label[for="rent-f-favorites"]');
    await click('#rent-recommended-list [data-act="favorite"]');
    await waitFor(`${savedRows}.length === 0 && /Press the heart/.test(document.querySelector('#rent-pane-market .empty').innerText)`, 'last favorite removed');
    await click('#rent-f-clear');
    await waitFor(`${savedRows}.length > 5`, 'full market restored');
    await clearToasts();
    await scrollTop();
  });

  await step('rent', async () => {
    await tab('rent');
    await waitFor(`document.querySelectorAll('#rent-results .offer').length > 5`, 'offers');
    await shot('12-rent-all', 'marketplace: all categories');
    await setValue('#rent-search', 'rtx');
    await sleep(400);
    await shot('13-rent-search', 'search "rtx"');
    await setValue('#rent-search', '');
    await click('#rent-cat-cpu');
    // The number boxes are behind the Filters button (closed at first).
    report.checks.rentFiltersClosed = await js(`document.getElementById('rent-f-nums').hidden && document.getElementById('rent-f-more').getAttribute('aria-expanded') === 'false'`);
    await click('#rent-f-more');
    await waitShown('#rent-f-cores');
    await setValue('#rent-f-cores', 8);
    await click('#rent-f-fast');
    await sleep(400);
    report.checks.rentNoInternet = await js(`!document.getElementById('rent-f-internet') && ![...document.querySelectorAll('#rent-results .badge')].some((b) => b.textContent.trim() === 'Internet')`);
    report.checks.rentFiltersLabel = await js(`document.querySelector('#rent-f-more .btn-label').textContent`);
    await shot('14-rent-filtered', 'CPU category, min 8 cores, fast only');
    await setValue('#rent-f-cores', 99);
    await sleep(400);
    await shot('15-rent-empty', 'no host matches');
    await click('#rent-f-clear');
    await click('#rent-cat-all');
    await sleep(300);
    // "Ubuntu" badges, and a host that has not made its Ubuntu 26.04 yet (still allowed, it just takes longer).
    report.checks.desktopBadges = await js(`[...document.querySelectorAll('#rent-results .offer')].filter((r) => [...r.querySelectorAll('.badge')].some((b) => /^Ubuntu/.test(b.textContent.trim()))).map((r) => r.dataset.offer)`);
    await click('#rent-results .offer[data-offer="minipc-B2C9"] [data-act="rent"]');
    await waitShown('#rent-os');
    report.checks.ubuntuSlowHost = await js(`({ disabled: document.getElementById('rent-os-ubuntu2604').disabled, sub: document.querySelector('label[for="rent-os-ubuntu2604"] .os-sub').textContent })`);
    await shot('15a-rent-desktop-not-ready', 'host still making Ubuntu 26.04: it can be picked (getting ready), 26.10 is ready');
    await click('#rent-cancel');
    await waitGone('.dialog-backdrop');
    // What kind of PC? Terminal and the 2 Ubuntus (26.04 picked; 26.10 is getting ready there).
    await click('#rent-results .offer[data-offer="minipc-C4B8"] [data-act="rent"]');
    await waitShown('#rent-os');
    await click('label[for="rent-os-ubuntu2604"]');
    report.checks.rentChoices = await js(`[...document.querySelectorAll('#rent-os .os-choice')].map((c) => c.querySelector('.os-title').textContent
      + (c.querySelector('input').disabled ? ' (off)' : '') + (c.querySelector('input').checked ? ' (picked)' : '') + ': ' + c.querySelector('.os-sub').textContent)`);
    await setValue('#rent-ram', '1');
    if (!await js(`document.getElementById('rent-ram').value === '2' && document.querySelector('#rent-ram option[value="1"]').disabled`)) {
      problem('Rent allowed a desktop-only host to start with 1 GB');
    }
    await shot('15b-rent-choices', 'What kind of PC? Terminal, Ubuntu 26.04 (picked) and 26.10 (getting ready)');
    await click('#rent-cancel');
    await waitGone('.dialog-backdrop');
    await click('#rent-results .offer[data-offer="minipc-E5D2"] [data-act="rent"]');
    await waitShown('#rent-confirm');
    await js(`(() => { for (const [id, v] of [['rent-cores', '4'], ['rent-ram', '8']]) { const s = document.getElementById(id); s.value = v; s.dispatchEvent(new Event('change', { bubbles: true })); } })()`);
    await sleep(200);
    await shot('16-rent-dialog', 'rent a mini-PC: cores/RAM/disk dropdowns, backup, estimate');
    // This host has a Server image too, so keep the renter's 1 GB selection.
    await setValue('#rent-ram', '1');
    await click('label[for="rent-os-ubuntu2604"]');
    report.checks.ubuntuChoice = await js(`({ os: document.getElementById('rent-os-ubuntu2604').checked, ram: document.getElementById('rent-ram').value,
      note: document.getElementById('rent-ram-note').textContent, oneGbOff: document.querySelector('#rent-ram option[value="1"]').disabled })`);
    if (report.checks.ubuntuChoice.ram !== '1' || report.checks.ubuntuChoice.oneGbOff) problem('Rent raised memory when Server fits');
    await click('#rent-confirm');
    await waitShown('#edition-server');
    if (!await js(`document.getElementById('edition-desktop').getAttribute('aria-disabled') === 'true'
      && document.getElementById('edition-server').getAttribute('aria-disabled') !== 'true'`)) problem('Rent should offer only Server at 1 GB');
    await shot('16a-rent-ubuntu', 'Ubuntu Server available with 1 GB, Desktop needs 2 GB');
    await click('#edition-back');
    await waitGone('#edition-back');
    await setValue('#rent-ram', '2');
    // The FastCompute rules come before every PC start (after "Desktop or Server?" and "Why are you renting this?").
    // Cancel keeps the rent dialog open.
    await click('#rent-confirm');
    await answerAsks();
    await waitShown('#btn-rules-cancel');
    await click('#btn-rules-cancel');
    await waitGone('#btn-rules-cancel');
    report.checks.rulesCancelKeepsDialog = await js(`!!document.querySelector('#rent-confirm') && document.querySelector('#rent-confirm').getClientRects().length > 0`);
    await click('#rent-confirm');
    await answerAsks();
    report.checks.rulesText = await js(`new Promise((r) => setTimeout(() => r({ title: (document.querySelector('.dialog-rules .dialog-title') || {}).textContent,
      bullets: [...document.querySelectorAll('#rules-text li')].map((li) => li.textContent) }), 300))`);
    await agreeRules('16b-rules', 'the FastCompute rules before the PC starts (Agree / Cancel)');
    await waitFor(`document.body.dataset.tab === 'mystuff'`, 'switch to My stuff');
    await sleep(300);
    await shot('17-mystuff-starting', 'right after renting');
    await waitFor(`document.querySelector('#mystuff-rentals [data-state="active"]')`, 'rental active', 10000);
    await clearToasts();
    await shot('18-mystuff-active', 'rented Ubuntu PC running: Open desktop + Open terminal');
    // Its login: Show asks the engine for the password (rental.login).
    await click('#mystuff-rentals [data-state="active"] [data-act="show-pass"]');
    await waitFor(`/k7pm/.test(document.querySelector('#mystuff-rentals [data-state="active"] .login-pass').textContent)`, 'password shown', 5000);
    report.checks.mystuffLogin = await js(`document.querySelector('#mystuff-rentals [data-state="active"] .login-row').innerText.replace(/\\s+/g, ' ')`);
    await clearToasts();
    await shot('18p-mystuff-password', 'the rented PC login: Username fc, Password shown (Hide), Copy, sudo tip');
    // The desktop window (the demo engine shows a picture instead of the real screen).
    await click('#mystuff-rentals [data-state="active"] [data-act="desktop"]');
    await waitShown('#desktop-demo');
    report.checks.desktopBar = await js(`document.querySelector('#desktop-layer .term-bar').innerText.replace(/\\s+/g, ' ')`);
    await shot('18x-desktop', 'Ubuntu desktop window (demo picture), Full screen, Close');
    await click('#desktop-close');
    await waitGone('#desktop-layer');
    // The real viewer page (noVNC) loads with its own CSP.
    report.checks.desktopViewer = await js(`new Promise((resolve) => {
      const f = document.createElement('iframe');
      f.src = 'desktop.html';
      f.style.cssText = 'position:fixed;left:-9999px;top:0;width:800px;height:600px';
      const t = setTimeout(() => { f.remove(); resolve({ ok: false, why: 'timeout' }); }, 8000);
      f.onload = () => {
        clearTimeout(t);
        // The viewer's modules can finish a little after the frame's load event.
        const until = Date.now() + 8000;
        const look = () => {
          const api = f.contentWindow && f.contentWindow.fcDesktop;
          if (!api && Date.now() < until) {
            setTimeout(look, 100);
            return;
          }
          const ok = !!api && typeof api.connect === 'function';
          const csp = f.contentDocument.querySelector('meta[http-equiv]').content;
          f.remove();
          resolve({ ok, csp });
        };
        look();
      };
      document.body.appendChild(f);
    })`);
    if (!report.checks.desktopViewer || report.checks.desktopViewer.ok !== true) problem(`desktop viewer did not load: ${JSON.stringify(report.checks.desktopViewer)}`);
  });

  await step('rent-again', async () => {
    await open('fresh');
    // No Server metadata, as on an older host or hub. Neither route may infer an edition or preselect Terminal.
    const offer = '#rent-results .offer[data-offer="minipc-C4B8"]';
    for (const route of ['rent', 'add']) {
      await tab('rent');
      await click(`${offer} [data-act="${route}"]`);
      if (route === 'rent') {
        if (await js(`!!document.querySelector('#rent-os :checked') || !document.getElementById('rent-confirm').disabled`)) {
          problem('Rent now can start without picking a system');
        }
        await click('label[for="rent-os-ubuntu2604"]');
        await click('#rent-confirm');
      } else {
        await click('#cart-add-confirm');
        await waitGone('.dialog-backdrop');
        await tab('cart');
        await click('#cart-assemble');
        await waitShown('#sys-ubuntu2604');
        if (await js(`!!document.querySelector('.sys-card[aria-checked="true"]') || !document.getElementById('assemble-build').disabled`)) {
          problem('Assemble can start without picking a system');
        }
        await click('#sys-ubuntu2604');
        await click('#assemble-build');
      }
      await waitFor(`${isShown('#edition-pick')} || ${isShown('#reason-skip')}`, 'edition before rental reason');
      if (!await js(isShown('#edition-pick'))) {
        problem(`${route}: skipped Desktop or Server on a desktop-only host`);
      } else {
        if (!await js(`document.getElementById('edition-server').getAttribute('aria-disabled') === 'true'
          && document.getElementById('edition-desktop').getAttribute('aria-disabled') === 'false'`)) problem(`${route}: wrong available editions`);
        if (route === 'rent') await shot('18y-desktop-only', 'Ubuntu Desktop available, Server not offered');
        await js(`document.getElementById('edition-server').click()`);
        if (!await js(isShown('#edition-pick'))) throw new Error('Unavailable Server accepted');
        await click('#edition-back');
        await waitGone('#edition-pick');
        const next = route === 'rent' ? '#rent-confirm' : '#assemble-build';
        const selected = route === 'rent' ? '#rent-os-ubuntu2604:checked' : '#sys-ubuntu2604[aria-checked="true"]';
        await waitShown(next);
        if (!await js(`!!document.querySelector(${q(selected)}) && !document.querySelector(${q(next)}).disabled`)) {
          throw new Error(`${route}: Back lost the chosen Ubuntu version`);
        }
        await click(next);
        await waitShown('#edition-pick');
        await click('#edition-desktop');
      }
      await click('#reason-skip');
      await waitShown('#checkout-summary');
      if (!await js(`document.getElementById('checkout-summary').innerText.includes('Ubuntu 26.04 Desktop')`)) problem(`${route}: no edition on confirmation`);
      await agreeRules();
      await waitFor(`document.body.dataset.tab === 'mystuff'`, 'My stuff');
      await waitShown('#mystuff-rentals [data-state="active"] [data-act="desktop"]', 15000);
      if (!await js(`FC.state.rentals.some(r => r.state === 'active' && r.os === 'ubuntu2604' && r.edition === 'desktop')`)) problem(`${route}: wrong system started`);
      await click('#mystuff-rentals [data-state="active"] [data-act="stop"]');
      await click('#btn-confirm-yes');
      await waitFor(`!FC.state.rentals.some(r => r.state === 'active')`, 'PC stopped');
    }
  });

  await step('full-desktop', async () => {
    // E5D2 has the full 26.10 image but not the light one. Server remains an explicit choice.
    for (const route of ['rent', 'add']) {
      await open('fresh');
      await tab('rent');
      await click(`#rent-results .offer[data-offer="minipc-E5D2"] [data-act="${route}"]`);
      if (route === 'rent') {
        await click('label[for="rent-os-ubuntu2610"]');
        await setValue('#rent-ram', '2');
        await click('#rent-confirm');
        await waitShown('#edition-pick');
        if (!await js(`document.getElementById('edition-desktop').getAttribute('aria-disabled') === 'true'
          && document.getElementById('edition-desktop').textContent.includes('4 GB')
          && document.getElementById('edition-server').getAttribute('aria-disabled') === 'false'`)) {
          problem('With 2 GB only Server should fit when the light desktop is missing');
        }
        await click('#edition-back');
        await waitGone('#edition-pick');
        await setValue('#rent-ram', '4');
        await click('#rent-confirm');
      } else {
        await setValue('#cart-add-ram', '4');
        await click('#cart-add-confirm');
        await waitGone('.dialog-backdrop');
        await tab('cart');
        await click('#cart-assemble');
        await click('#sys-ubuntu2610');
        await click('#assemble-build');
      }
      await waitShown('#edition-pick');
      if (!await js(`document.getElementById('edition-desktop').getAttribute('aria-disabled') === 'false'
        && document.getElementById('edition-desktop').textContent.includes('full Ubuntu Desktop')
        && document.getElementById('edition-server').getAttribute('aria-disabled') === 'false'`)) {
        throw new Error(`${route}: missing full Desktop or Server with 4 GB`);
      }
      await click('#edition-desktop');
      await click('#reason-skip');
      await waitShown('#checkout-summary');
      if (!await js(`document.getElementById('checkout-summary').innerText.includes('Ubuntu 26.10 Desktop')`)) {
        problem(`${route}: full Desktop missing from confirmation`);
      }
      await agreeRules();
      await waitFor(`FC.state.rentals.some(r => r.state === 'active' && r.os === 'ubuntu2610'
        && r.edition === 'desktop' && r.spec.ramGb === 4)`, `${route}: full Desktop with 4 GB`, 15000);
    }
    report.checks.fullDesktop = true;
  });

  await step('wallet', async () => {
    await tab('rent');
    await waitFor(`document.querySelectorAll('#rent-recommended-list .rec-card').length > 0`, 'recommended hosts');
    report.checks.recommendedByTrust = await js(`[...document.querySelectorAll('#rent-recommended-list .rec-card .trust-badge')].map((b) => Number(b.textContent))`);
    report.checks.hoursBadges = await js(`[...document.querySelectorAll('#rent-results .badge, #rent-recommended-list .badge')].filter((b) => b.textContent.trim() === 'Takes Bonus hours').length`);
    await shot('18a-rent-recommended', 'Recommended (most trusted) + "Takes Bonus hours" badges');
    // Rent a mini-PC with Bonus hours ("Rent now"): it waits for the host to say yes.
    await click('#rent-results .offer[data-offer="minipc-A7F3"] [data-act="rent"]');
    await waitShown('#rent-pay');
    await click('label[for="rent-os-terminal"]');
    report.checks.payChoices = await js(`[...document.querySelectorAll('#rent-pay option')].map((o) => o.value + (o.disabled ? ' (disabled)' : ''))`);
    await setValue('#rent-pay', 'cash_hours');
    report.checks.cashHoursDialog = await js(`({ estimate: document.getElementById('rent-estimate').textContent,
      note: document.getElementById('rent-hours-note').textContent,
      backupHidden: !document.getElementById('rent-backup').closest('.check-row').getClientRects().length,
      balance: document.getElementById('rent-balance').textContent })`);
    await shot('18b-rent-pay-with-hours', 'rent dialog: Pay with Bonus hours (no backup, host has 10 minutes)');
    await click('#rent-confirm');
    await answerAsks();
    await agreeRules();
    await waitFor(`document.body.dataset.tab === 'mystuff'`, 'switch to My stuff');
    await waitFor(`document.querySelector('#mystuff-rentals [data-state="requested"]')`, 'request waiting', 5000);
    await js(`document.querySelector('#mystuff-rentals [data-state="requested"]').scrollIntoView({ block: 'center' })`);
    report.checks.requestedCard = await js(`document.querySelector('#mystuff-rentals [data-state="requested"]').innerText.replace(/\\s+/g, ' ')`);
    await clearToasts();
    await shot('18c-mystuff-requested', 'Bonus-hours request waiting for the host, with Cancel');
    await waitFor(`!document.querySelector('#mystuff-rentals [data-state="requested"]')`, 'host said yes', 10000);
    await scrollTop();
    // Wallet: credits, Bonus hours with the meter, how to get more, Trust Score, history.
    await click('#btn-wallet');
    await waitShown('#wallet-credits');
    await waitShown('#wallet-history .wallet-row');
    report.checks.walletText = await js(`['wallet-credits', 'wallet-earned', 'wallet-hours', 'wallet-hours-progress', 'wallet-backup-minutes', 'wallet-trust'].map((id) => (document.getElementById(id) || {}).textContent)`);
    report.checks.walletPhoneNote = await js(`/phone app/.test(document.getElementById('wallet-phone-note').textContent)`);
    report.checks.walletNoCashCredits = await js(`!/Cash credits|Platform credits|Get paid in/i.test(document.querySelector('.dialog-wallet').textContent)`);
    await clearToasts();
    await shot('18d-wallet', 'wallet: credits, Bonus hours + meter, how to get more, Trust Score');
    await scrollTo('#wallet-history-block');
    report.checks.walletHistory = await js(`[...document.querySelectorAll('#wallet-history .wallet-row')].map((r) => r.innerText.replace(/\\s+/g, ' ')).slice(0, 8)`);
    for (const amount of ['-0.0058 credits', '+0.0035 credits', '-0.5 Bonus hours']) {
      if (!report.checks.walletHistory.some((row) => row.endsWith(amount))) problem(`Wallet history missing ${amount}`);
    }
    await shot('18e-wallet-history', 'wallet history (credits and Bonus hours rows)');
    await click('#wallet-close');
    await waitGone('.dialog-backdrop');
    // Share your PC: "Let people pay with Bonus hours" (off by default).
    await tab('share');
    report.checks.shareHoursDefault = await js(`document.getElementById('share-minipc-cash-hours').checked`);
    await js(`document.getElementById('share-minipc-cash-hours').click()`);
    await waitFor(`FC.state.sharing.minipc.acceptCashHours === true`, 'Bonus hours accepted');
    await scrollTo('#share-minipc-prices');
    await clearToasts();
    await shot('18f-share-cash-hours', 'Share: prices, "Let people pay with Bonus hours", renters use their own internet');
    await scrollTop();
    await tab('mystuff');
  });

  await step('earnings', async () => {
    await open('busy');
    await click('#btn-wallet');
    await waitFor(`document.querySelectorAll('#wallet-week .wallet-day').length === 7`, 'seven days of earnings');
    await scrollTo('#wallet-week-block');
    await clearToasts();
    await shot('18g-sharing-week', 'Seven days of sharing credits, with a zero day and a small GPU payment');
    if (!await js(`document.querySelectorAll('#wallet-week .wallet-day .num')[5].textContent === '0.0035'
      && document.querySelectorAll('#wallet-week .progress-fill')[1].style.width === '0%'`)) problem('Missing daily earnings precision or zero');
    await click('#wallet-close');
    await waitGone('.dialog-backdrop');
    await open('fresh');
    await click('#btn-wallet');
    await waitFor(`/No credits earned/.test(document.getElementById('wallet-week')?.textContent)`, 'empty sharing earnings');
    await click('#wallet-close');
    await waitGone('.dialog-backdrop');
    await js(`fcMock.debug.failNext('wallet.earnings', 'Offline')`);
    await click('#btn-wallet');
    await waitShown('#wallet-history .wallet-row');
    await waitFor(`/Offline/.test(document.getElementById('wallet-week')?.textContent)`, 'independent earnings error');
    await click('#wallet-close');
    await waitGone('.dialog-backdrop');
  });

  // The cart: Add to cart on the Rent page, My cart, Assemble (a bit small, Pick a system, rules) and the new
  // computer starting in My stuff.
  await step('cart', async () => {
    await open('fresh');
    await tab('rent');
    await waitFor(`document.querySelectorAll('#rent-results .offer').length > 5`, 'offers');
    await clearToasts();
    report.checks.addToCartButtons = await js(`document.querySelectorAll('#rent-results .offer [data-act="add"]').length`);
    await shot('32a-rent-add-to-cart', 'Rent: every offer has a big Add to cart button');
    await click('#rent-results .offer[data-offer="minipc-E5D2"] [data-act="add"]');
    await waitShown('#cart-add-confirm');
    await setValue('#cart-add-cores', '4');
    await setValue('#cart-add-ram', '8');
    await setValue('#cart-add-disk', '40');
    await shot('32b-cart-add-pc', 'Add a PC: cores, memory and disk from one host');
    await click('#cart-add-confirm');
    await waitGone('.dialog-backdrop');
    await click('#rent-results .offer[data-offer="gpu-A7F3"] [data-act="add"]');
    await waitFor(`FC.state.cart && FC.state.cart.items.length === 2`, 'graphics card in the cart');
    await click('#rent-results .offer[data-offer="storage-C4B8"] [data-act="add"]');
    await waitShown('#use-files');
    await sleep(250);
    report.checks.storageUse = await js(`[...document.querySelectorAll('#use-pick .sys-card')].map((c) => c.innerText.replace(/\\s+/g, ' '))`);
    await shot('32b2-storage-use', 'What is this storage for? Keep my own files here, or more space for the rented PC');
    await click('#use-files');
    await waitShown('#cart-add-confirm');
    await setValue('#cart-add-gb', '20');
    await click('#cart-add-confirm');
    await waitFor(`FC.state.cart.items.length === 3`, 'storage in the cart');
    await waitGone('.dialog-backdrop');
    // A second PC: asked first, because the brain and the memory have to be in the same PC.
    await click('#rent-results .offer[data-offer="minipc-A7F3"] [data-act="add"]');
    await waitShown('#btn-confirm-yes');
    report.checks.replacePc = await js(`document.querySelector('#dialog-layer .dialog-text').textContent`);
    await shot('32c-cart-replace-pc', 'a second PC: Replace the PC in your cart?');
    await click('#btn-confirm-no');
    await waitGone('.dialog-backdrop');
    await clearToasts();
    await click('#tab-cart');
    await waitFor(`document.body.dataset.tab === 'cart'`, 'My cart');
    await sleep(500);
    report.checks.cartBadge = await js(`document.getElementById('cart-count').textContent`);
    report.checks.cartItems = await js(`[...document.querySelectorAll('#cart-items .cart-item')].map((c) => c.innerText.replace(/\\s+/g, ' '))`);
    await shot('33-cart', 'My cart: PC + graphics card + storage, totals, Assemble');
    // 1 GB of memory: the warning is about the desktop, not the server.
    const ram = await js(`document.querySelector('.cart-item[data-kind="pc"] select[id$="-ram"]').id`);
    await setValue(`#${ram}`, '1');
    await waitFor(`FC.state.cart.warnings.some((w) => w.level === 'warn')`, 'a warning');
    await click('#cart-assemble');
    await waitShown('#assemble-gpu-back');
    const gpuChoice = await js(`document.getElementById('assemble-gpu-back').closest('.dialog').innerText`);
    if (!gpuChoice.includes('graphics card inside your computer') || !gpuChoice.includes('short remote jobs only')) problem(`Missing GPU choices: ${gpuChoice}`);
    await click('#assemble-gpu-back');
    await waitGone('.dialog-backdrop');
    if (await js(`fcMock.debug.calls.includes('cart.assemble') || FC.state.cart.items.length !== 3`)) problem('Cancelling the GPU choice changed the cart');
    await click('#cart-assemble');
    await click('#assemble-gpu-jobs');
    await waitShown('#assemble-anyway');
    report.checks.smallWarnings = await js(`[...document.querySelectorAll('#assemble-warnings li')].map((li) => li.textContent)`);
    await shot('34-cart-a-bit-small', 'Your computer is a bit small: Add more / Build it anyway');
    await click('#assemble-anyway');
    await waitShown('#sys-terminal');
    report.checks.ubuntuOffWith1Gb = await js(`document.getElementById('sys-ubuntu2604').getAttribute('aria-disabled')`);
    await click('#assemble-back');
    await waitGone('.dialog-backdrop');
    await setValue(`#${ram}`, '8');
    await waitFor(`!FC.state.cart.warnings.some((w) => w.level === 'warn')`, 'no warning');
    await click('#cart-assemble');
    await click('#assemble-gpu-jobs');
    await waitShown('#sys-terminal');
    // Keyboard focus shows the info box; so does the mouse (wait for the dialog's own first focus).
    await sleep(250);
    await js(`document.getElementById('sys-alpine').focus()`);
    await sleep(150);
    report.checks.sysInfoOnFocus = await js(`document.getElementById('sys-info').innerText.replace(/\\s+/g, ' ')`);
    await click('#sys-ubuntu2604');
    await js(`document.getElementById('sys-ubuntu2604').dispatchEvent(new MouseEvent('mouseenter'))`);
    await sleep(150);
    report.checks.sysInfoOnHover = await js(`document.getElementById('sys-info').innerText.replace(/\\s+/g, ' ')`);
    await shot('35-cart-pick-system', 'Pick a system: 4 cards (Terminal, Alpine, Ubuntu 26.04, 26.10), the info box, Keep my files');
    await click('#assemble-build');
    // V0.0.2.1: this PC can make Ubuntu Server, so "Desktop or Server?" comes next (two big choices, Back).
    await waitShown('#edition-server');
    await sleep(250);
    report.checks.editionChoices = await js(`[...document.querySelectorAll('#edition-pick .sys-card')].map((c) => c.innerText.replace(/\\s+/g, ' ')
      + (c.getAttribute('aria-disabled') === 'true' ? ' (off)' : ''))`);
    await shot('35b-cart-desktop-or-server', 'Desktop or Server? Desktop (windows, mouse and apps) or Server (just the terminal), Back');
    // Back goes to Pick a system again, with Ubuntu 26.04 still picked.
    await click('#edition-back');
    await waitShown('#sys-terminal');
    await sleep(250);
    report.checks.backKeepsPick = await js(`document.getElementById('sys-ubuntu2604').getAttribute('aria-checked')`);
    if (report.checks.backKeepsPick !== 'true') problem('Assemble: Back lost Ubuntu 26.04');
    // This PC is still making the full Ubuntu Desktop: "Light desktop for now".
    await click('#assemble-build');
    await waitShown('#edition-desktop');
    await sleep(250);
    report.checks.lightDesktopForNow = await js(`document.getElementById('edition-pick').innerText.replace(/\\s+/g, ' ')`);
    await shot('35b2-cart-light-desktop-for-now', 'Desktop or Server? for Ubuntu 26.04: Light desktop for now (the full Ubuntu Desktop is still getting ready)');
    await click('#edition-desktop');
    // "Why are you renting this?": 4 big buttons and Skip; Gaming shows one short, honest tip.
    await waitShown('#reason-gaming');
    await sleep(250);
    report.checks.reasonChoices = await js(`[...document.querySelectorAll('#reason-pick .sys-card')].map((c) => c.innerText.replace(/\\s+/g, ' '))`);
    await shot('35c-cart-why-renting', 'Why are you renting this? AI training / AI use, Gaming, Video / 3D render, General, Skip');
    await click('#reason-gaming');
    report.checks.reasonTip = await js(`new Promise((r) => setTimeout(() => r([...document.querySelectorAll('#toasts .toast-text')].map((t) => t.textContent)), 300))`);
    await waitShown('#checkout-summary');
    const charges = report.checks.cartCharges = await js(`document.getElementById('checkout-summary').innerText`);
    if (!['short remote jobs only', 'KaiBuilds: 44.00', 'nova_rigs: 50.00', '94.00 credits now and every 30 days', '15 minutes', '15% more', 'Stop each copy'].every((s) => charges.includes(s))) {
      problem(`Cart: missing costs or renewal terms: ${charges}`);
    }
    await agreeRules('35e-cart-charges', 'Check the charges for both storage copies, PC and backup before agreeing');
    await waitFor(`document.body.dataset.tab === 'mystuff'`, 'My stuff');
    report.checks.cartEmptyAfter = await js(`FC.state.cart.items.length === 0`);
    report.checks.assembledEdition = await js(`(FC.state.rentals.find((r) => r.kind === 'minipc' && r.computerId) || {}).edition || null`);
    if (report.checks.assembledEdition !== 'desktop') problem('Assemble: did not start the chosen Desktop');
    await waitFor(`FC.state.rentals.some((r) => r.start && r.start.pct >= 35)`, 'start progress', 8000);
    await clearToasts();
    await shot('36-computer-starting', 'the new computer starting: one card, progress bar with the step');
    await waitFor(`(() => { const b = document.querySelector('#mystuff-rentals .computer [data-act="desktop"]'); return !!b && !b.disabled && b.getClientRects().length > 0; })()`, 'computer ready', 15000);
    await clearToasts();
    await shot('37-computer-ready', 'ready: one computer card listing its parts, Open desktop');
    if (!await js(`document.querySelectorAll('.computer [data-act="stop-copy"]').length === 2
      && FC.state.rentals.filter(r => r.kind === 'storage' && r.storageRenewsAt).reduce((s,r) => s + r.spentCredits, 0) === 94`)) {
      problem('Cart: the two paid copies do not match the confirmed quote');
    }
    const timer = '.computer [data-act="timer"]';
    await click(timer);
    await waitShown('#stop-timer-at');
    if (!await js(`document.querySelector('#dialog-layer .dialog').innerText.includes('renew every 30 days')`)) {
      problem('Timer: missing reminder for storage that stays on');
    }
    await shot('37c-stop-timer', 'Stop timer: choose a local time and see which files stay');
    const time = await js(`new Date(document.querySelector('#stop-timer-at').value).toISOString()`);
    await click('#stop-timer-save');
    await waitGone('#stop-timer-at');
    await waitFor(`FC.state.rentals.some(r => r.kind === 'minipc' && r.stopAt === ${q(time)})
      && document.querySelector(${q(timer)}).innerText.includes('Stops')`, 'local time saved and shown');
    await click(timer);
    await waitShown('#stop-timer-at');
    const changed = await js(`(() => { const input = document.querySelector('#stop-timer-at'); input.stepUp(15);
      return new Date(input.value).toISOString(); })()`);
    if (Date.parse(changed) - Date.parse(time) !== 900000) problem('Timer: saved time did not reopen in local time');
    await js(`fcMock.debug.failNext('rental.setTimer', 'Could not save this timer')`);
    await click('#stop-timer-save');
    await waitFor(`document.querySelector('#toasts').innerText.includes('Could not save this timer')
      && FC.state.rentals.some(r => r.stopAt === ${q(time)})`, 'failed change leaves the original timer in place');
    await click('#stop-timer-save');
    await waitGone('#stop-timer-at');
    await waitFor(`FC.state.rentals.some(r => r.stopAt === ${q(changed)})`, 'changed stop time');
    await click(timer);
    await click('#stop-timer-remove');
    await waitGone('#stop-timer-at');
    await waitFor(`!FC.state.rentals.some(r => r.stopAt) && document.querySelector(${q(timer)}).innerText.includes('Stop timer')`,
      'timer removed without stopping the PC');
    report.checks.cartTimer = true;
    await clearToasts();
    await click('.computer [data-act="stop"]');
    await waitShown('#btn-confirm-yes');
    report.checks.stopWithStorage = await js(`document.querySelector('#dialog-layer .dialog-text').innerText`);
    if (!report.checks.stopWithStorage.includes('renew every 30 days')) problem('Missing storage reminder when stopping the PC');
    await click('#btn-confirm-yes');
    await waitFor(`document.querySelectorAll('#mystuff-rentals .rental:not(.computer)[data-state="active"] [data-act="stop"]').length === 2`, 'both retained copies have stop buttons');
    await shot('37a-storage-retained', 'Stopping the PC leaves two paid copies with independent controls');
  });

  await step('storage-review', async () => {
    await open('cart');
    await tab('cart');
    await js('fcMock.debug.noStorageHosts(true)');
    const before = await js('FC.state.user.credits');
    await click('#cart-assemble');
    await click('#assemble-gpu-jobs');
    await click('#sys-terminal');
    await click('#assemble-build');
    await answerAsks();
    await agreeRules();
    await waitShown('#mystuff-rentals [data-state="waiting"] [data-act="again"]');
    await js('fcMock.debug.noStorageHosts(false)');
    await click('#mystuff-rentals [data-state="waiting"] [data-act="again"]');
    await click('#rent-confirm');
    await waitShown('#checkout-summary');
    if (await js('FC.state.user.credits') !== before) problem('Charged for waiting storage before approval');
    report.checks.waitingQuote = await js(`document.getElementById('checkout-summary').innerText`);
    if (!report.checks.waitingQuote.includes('90.00 credits now and every 30 days')) problem('Waiting storage did not show its new total');
    await agreeRules();
    await waitFor(`FC.state.rentals.filter(r => r.kind === 'storage' && r.storageRenewsAt).length === 2`, 'waiting storage replaced with two paid copies');
    if (await js('FC.state.user.credits') !== before - 90) problem('Waiting storage charged a different total');
  });

  // V0.0.2.1: an Ubuntu Server (no desktop) in 1 GB of memory: Pick a system says only the Server fits, Desktop is off
  // in "Desktop or Server?", Skip the reason, and My stuff shows "Ubuntu 26.04 Server" with Open terminal only.
  await step('cart-server', async () => {
    await open('fresh');
    await tab('rent');
    await waitFor(`document.querySelectorAll('#rent-results .offer').length > 5`, 'offers');
    await click('#rent-results .offer[data-offer="minipc-E5D2"] [data-act="add"]');
    await waitShown('#cart-add-confirm');
    await setValue('#cart-add-cores', '2');
    await setValue('#cart-add-ram', '1');
    await setValue('#cart-add-disk', '20');
    await click('#cart-add-confirm');
    await waitGone('.dialog-backdrop');
    await clearToasts();
    await click('#tab-cart');
    await waitFor(`document.body.dataset.tab === 'cart'`, 'My cart');
    await click('#cart-assemble');
    await waitShown('#assemble-anyway');
    await click('#assemble-anyway');
    await waitShown('#sys-terminal');
    await sleep(250);
    report.checks.serverOnlyCard = await js(`document.getElementById('sys-ubuntu2604').getAttribute('aria-disabled')`);
    await click('#sys-ubuntu2604');
    await sleep(150);
    report.checks.serverOnlyInfo = await js(`document.getElementById('sys-info').innerText.replace(/\\s+/g, ' ')`);
    await click('#assemble-build');
    await waitShown('#edition-server');
    await sleep(250);
    report.checks.serverOnlyEdition = await js(`[...document.querySelectorAll('#edition-pick .sys-card')].map((c) => c.innerText.replace(/\\s+/g, ' ')
      + (c.getAttribute('aria-disabled') === 'true' ? ' (off)' : '')).concat([...document.querySelectorAll('#edition-pick .dialog-note')].map((n) => n.textContent))`);
    await shot('35d-cart-server-only', 'Desktop or Server? with 1 GB of memory: Desktop is off (needs 2 GB), Server fits');
    await click('#edition-server');
    await waitShown('#reason-skip');
    await click('#reason-skip');
    await waitShown('#checkout-summary');
    if (!await js(`document.getElementById('checkout-summary').innerText.includes('Ubuntu 26.04 Server')`)) problem('Server missing from confirmation');
    await agreeRules();
    await waitFor(`document.body.dataset.tab === 'mystuff'`, 'My stuff');
    await waitFor(`(() => { const c = document.querySelector('#mystuff-rentals .computer'); const b = c && c.querySelector('[data-act="terminal"]'); return !!b && !b.disabled && b.getClientRects().length > 0; })()`, 'server ready', 15000);
    await clearToasts();
    report.checks.serverCard = await js(`(() => { const c = document.querySelector('#mystuff-rentals .computer'); const d = c.querySelector('[data-act="desktop"]');
      return { text: c.innerText.split('\\n')[0], desktopButton: !!d && d.getClientRects().length > 0 }; })()`);
    if (report.checks.serverCard.desktopButton || !report.checks.serverCard.text.includes('Server')) problem('Server should have a terminal only');
    await shot('37b-computer-server-ready', 'an Ubuntu 26.04 Server computer ready: Open terminal, no Open desktop');
  });

  await step('cart-nopc', async () => {
    await open('fresh');
    await tab('rent');
    await waitFor(`document.querySelectorAll('#rent-results .offer').length > 5`, 'offers');
    await click('#rent-results .offer[data-offer="gpu-A7F3"] [data-act="add"]');
    await waitFor(`FC.state.cart && FC.state.cart.items.length === 1`, 'graphics card in the cart');
    await click('#tab-cart');
    await click('#cart-assemble');
    await waitShown('#assemble-go-rent');
    await clearToasts();
    await shot('38-cart-no-pc', 'Assemble without a PC: Add a PC first + Go to Rent');
    await click('#assemble-go-rent');
    await waitFor(`document.body.dataset.tab === 'rent'`, 'back on Rent');
  });

  await step('computer', async () => {
    await open('computer');
    await tab('mystuff');
    await clearToasts();
    await shot('39-computer-running', 'an assembled Ubuntu computer running: its parts, meters, Open desktop');
  });

  await step('terminal', async () => {
    await click('#mystuff-rentals [data-state="active"] [data-act="terminal"]');
    await waitShown('#term-host .xterm-helper-textarea');
    await waitFor(`FC.terminalText().includes('Welcome')`, 'terminal welcome', 5000);
    // instant typing box: the whole line is sent when Enter is pressed
    await setValue('#term-cmd', 'echo instant-typing-works');
    await js(`document.getElementById('term-cmd').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await waitFor(`FC.terminalText().includes('instant-typing-works')`, 'instant typing echo', 5000);
    report.checks.instantTyping = await js(`document.getElementById('term-cmd').value === ''`);
    await termType('help', 'You can try');
    await termType('ls', 'train.py');
    await termType('uname -a', 'GNU/Linux');
    await sleep(300);
    const rendered = await js(`(document.querySelector('#term-host .xterm-rows') || {}).textContent || ''`);
    report.checks.terminalWorks = rendered.includes('train.py') && rendered.includes('GNU/Linux');
    if (!report.checks.terminalWorks) problem('terminal buffer has the output but the screen does not show it');
    await shot('19-terminal', 'terminal with help, ls, uname -a');
    await click('#term-close');
    await waitGone('#terminal-layer');
  });

  await step('storage', async () => {
    await open('fresh');
    await tab('rent');
    await click('#rent-cat-storage');
    await sleep(300);
    await click('#rent-results .offer[data-offer="storage-C4B8"] [data-act="rent"]');
    await click('#use-files');
    await waitShown('#rent-confirm');
    const before = await js('FC.state.user.credits');
    await shot('20-rent-storage-dialog', 'rent storage dialog');
    await click('#rent-confirm');
    await waitShown('#checkout-summary');
    const quote = report.checks.directStorage = await js(`document.getElementById('checkout-summary').innerText`);
    if (!['KaiBuilds: 22.00', 'nova_rigs: 25.00', '47.00 credits now and every 30 days'].every((s) => quote.includes(s))) {
      problem(`Direct storage: wrong hosts or total: ${quote}`);
    }
    await agreeRules();
    await waitFor(`document.body.dataset.tab === 'mystuff'`, 'My stuff');
    if (await js('FC.state.user.credits') !== before - 47) problem('Direct storage charged a different total');
    await waitShown('#files-upload', 6000);
    for (let i = 1; i <= 3; i++) {
      await click('#files-upload');
      await waitFor(`document.querySelectorAll('#files-list .file').length >= ${i}`, `file ${i} uploaded`, 6000);
    }
    await clearToasts();
    await scrollTo('#files-list');
    await shot('21-mystuff-files', 'safe files after upload');
    await click('#files-list .file [data-act="delete"]');
    await waitShown('#btn-confirm-yes');
    await shot('22-delete-confirm');
    await click('#btn-confirm-no');
    await scrollTop();
  });

  await step('gpu', async () => {
    await tab('rent');
    await click('#rent-cat-gpu');
    await sleep(300);
    await shot('23-rent-gpu', 'GPU category');
    await click('#rent-results .offer[data-kind="gpu"]:not(.is-offline) [data-act="rent"]');
    await waitShown('#rent-confirm');
    await shot('24-rent-gpu-dialog');
    await click('#rent-confirm');
    await waitFor(`document.body.dataset.tab === 'mystuff'`, 'My stuff');
    await click('#gpu-demo-fractal');
    await waitFor(`document.querySelector('#gpu-result').dataset.mode === 'image'`, 'fractal image', 10000);
    report.checks.fractalImage = await js(`(document.querySelector('.gpu-image') || {}).naturalWidth || 0`);
    report.checks.fractalCost = await js(`document.getElementById('gpu-cost').innerText`);
    if (!report.checks.fractalCost.includes('estimated 0.0028 credits')) problem(`Wrong GPU estimate: ${report.checks.fractalCost}`);
    await clearToasts();
    await scrollTo('#gpu-result');
    await shot('25-gpu-demo', 'GPU demo result in My stuff');
    await scrollTop();
  });

  if (ONLY) await step('gpu-handoff', previewGpuHandoff);
  if (ONLY) await step('gpu-pv', previewGpuPv);
  if (ONLY) await step('gpu-setup', previewGpuSetup);
  if (ONLY) await step('gpu-farm', previewGpuFarm);
  if (ONLY) await step('safe-files', previewSafeFiles);
  if (ONLY) await step('extra-space', previewExtraSpace);

  await step('privacy', async () => {
    await open('fresh');
    await click('#privacy-pill');
    await waitShown('.dialog-settings');
    const checkOff = async () => {
      await waitFor(`document.querySelector('#set-private').getAttribute('aria-checked') === 'false'
        && document.querySelector('#set-private-status').dataset.mode === 'off'
        && document.querySelector('#privacy-pill .privacy-state').textContent === 'Off'`, 'Private mode off');
      const title = await js(`document.querySelector('#privacy-pill').title`);
      if (!/private mode is off/i.test(title) || /hidden|private mode is on|starting|could not/i.test(title)) {
        problem(`Conflicting Private mode status: ${title}`);
      }
    };
    await checkOff();
    await click('#set-private');
    await waitFor(`document.querySelector('#privacy-pill').dataset.mode === 'ready'
      && document.querySelector('#set-private-status').dataset.mode === 'ready'`, 'Private mode on', 15000);
    await click('#set-private');
    await checkOff();
    await closeOverlays();
  });

  await step('settings', async () => {
    await click('#btn-settings');
    await waitShown('.dialog-settings');
    report.checks.settingsNoInternet = await js(`!document.getElementById('set-internet')`);
    await shot('29-settings', 'slow PC: speed boost offer');
    await click('#btn-speed-boost');
    await waitFor(`!document.querySelector('#btn-speed-boost') || document.querySelector('#btn-speed-boost').getClientRects().length === 0`, 'speed boost done', 6000);
    await sleep(300);
    await shot('30-settings-restart', 'after turning on speed boost + toast');
    // Terms and the rules, read-only.
    await click('#btn-settings-terms');
    await waitShown('.dialog-terms-read');
    await shot('30a-settings-terms', 'Settings > Terms and Privacy (read-only)');
    await click('#btn-terms-close');
    await waitGone('.dialog-terms-read');
    await click('#btn-settings-rules');
    await waitShown('.dialog-rules-read');
    await shot('30b-settings-rules', 'Settings > The rules (read-only)');
    await click('#btn-rules-close');
    await waitGone('.dialog-rules-read');
    await click('#btn-settings-host');
    await waitShown('.dialog-host-read');
    await click('#btn-host-close');
    await waitGone('.dialog-host-read');
    // Open-source licenses: a list with search, the picked license on the right.
    await click('#btn-settings-licenses');
    await waitShown('.dialog-licenses .license-row');
    report.checks.licenses = await js(`({ intro: document.querySelector('.dialog-licenses .dialog-text').textContent, rows: document.querySelectorAll('.dialog-licenses .license-row').length,
      count: document.getElementById('licenses-count').textContent, first: document.getElementById('license-title').textContent })`);
    await shot('30c-settings-licenses', 'Settings > Open-source licenses: list + the first license');
    await setValue('#licenses-search', 'novnc');
    await waitFor(`document.querySelectorAll('.dialog-licenses .license-row').length === 1`, 'search finds noVNC');
    await click('.dialog-licenses .license-row');
    await waitFor(`/novnc/i.test(document.getElementById('license-title').textContent)`, 'noVNC license shown');
    report.checks.licenseLongText = await js(`(() => { const t = document.getElementById('license-text'); return { chars: t.textContent.length, scrolls: t.scrollHeight > t.clientHeight + 10 }; })()`);
    await shot('30d-settings-license-text', 'search "novnc": its long license text in a scroll box');
    await click('#btn-licenses-close');
    await waitGone('.dialog-licenses');
    // About: the version and Check for updates ("You have the newest version" in the demo).
    report.checks.aboutVersion = await js(`document.getElementById('about-version').textContent`);
    await click('#btn-check-updates');
    await waitFor(`/newest version/.test(document.getElementById('about-update-text').textContent)`, 'check for updates result', 6000);
    await js(`document.getElementById('about-version').scrollIntoView({ block: 'center' })`);
    await sleep(200);
    await shot('30e-settings-about', 'Settings > About: version, Check for updates, rules, licenses, email, Help');
    await js(`document.getElementById('btn-settings-email').scrollIntoView({ block: 'nearest' })`);
    await waitFor(`['btn-settings-email', 'btn-settings-done'].every(id => {
      const el = document.getElementById(id);
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    })`, 'support email and Done to be independently clickable');
    await click('#btn-settings-done');
    await waitGone('.dialog-settings');
    await closeOverlays();
    await clearToasts();
  });

  await step('errors-in-flow', async () => {
    await tab('rent');
    await click('#rent-cat-all');
    await js(`window.fcMock.debug.failNext('rent.minipc', 'Not enough credits. Share your PC to earn more.')`);
    await click('#rent-results .offer[data-kind="minipc"]:not(.is-offline) [data-act="rent"]');
    await click('label[for="rent-os-terminal"]');
    await click('#rent-confirm');
    await answerAsks();
    await agreeRules();
    await waitShown('.toast-error');
    await shot('31-error-toast', 'a failed call shows its error message');
    await open('busy'); // (here something is rented)
    await tab('mystuff');
    await click('#mystuff-rentals [data-state="active"] [data-act="stop"]');
    await waitShown('#btn-confirm-yes');
    await shot('32-stop-confirm');
    await click('#btn-confirm-yes');
  });

  // The very bottom of Settings: Delete my account. "Keep my account" and a failure change nothing.
  await step('delete-account', async () => {
    await open('fresh');
    const hosts = await js(`(() => { const key = 'fc.favoriteHosts.' + FC.state.hub.mode + '.' + FC.state.user.id; localStorage.setItem(key, '["A7F3"]'); return key; })()`);
    const hostsKept = () => js(`localStorage.getItem(${q(hosts)}) !== null`);
    await click('#btn-settings');
    await waitShown('.dialog-settings');
    await js(`document.getElementById('btn-delete-account').scrollIntoView({ block: 'end' })`);
    await sleep(200);
    if (!await js(`(() => { const rows = [...document.querySelectorAll('.dialog-settings button')].filter((b) => b.closest('.dialog-body') && b.getClientRects().length);
      return rows[rows.length - 1].id === 'btn-delete-account'; })()`)) problem('Delete my account is not the last button in Settings');
    await shot('30f-settings-delete', 'Settings, the very bottom: Delete my account (red)');
    await checkMessages('Settings');
    await shot('30j-settings-message', 'a message over Settings: beside the X, no button covered');
    await clearToasts();
    await click('#btn-delete-account');
    await waitShown('#btn-confirm-yes');
    await sleep(200);
    report.checks.deleteQuestion = await js(`document.getElementById('btn-confirm-yes').closest('.dialog').innerText.replace(/\\s+/g, ' ')`);
    if (!await js(`document.activeElement.id === 'btn-confirm-no'`)) problem('Delete my account: the safe answer should be picked first');
    await shot('30g-settings-delete-question', 'one clear question: Keep my account / Delete everything');
    await checkMessages('The delete question');
    await shot('30k-settings-question-message', 'a message over the question: no button covered');
    await clearToasts();
    await click('#btn-confirm-no');
    await waitGone('#btn-confirm-yes');
    if (await js(`fcMock.debug.calls.includes('account.delete')`)) problem('Keep my account still asked to delete it');
    const before = await js(`JSON.stringify([FC.state.user.id, FC.state.user.credits])`);
    await js(`fcMock.debug.failNext('account.delete', 'This works after the next online update.')`);
    await click('#btn-delete-account');
    await click('#btn-confirm-yes');
    await waitFor(`document.getElementById('set-delete-error').textContent === 'This works after the next online update.'`, 'the reason it failed');
    if (await js(`JSON.stringify([FC.state.user.id, FC.state.user.credits])`) !== before) problem('A failed delete changed the account');
    if (!await hostsKept()) problem('A failed delete lost the favorite hosts');
    await js(`document.getElementById('btn-delete-account').scrollIntoView({ block: 'end' })`);
    await shot('30h-settings-delete-failed', 'it did not work: the reason, everything stays as it was');
    await click('#btn-delete-account');
    await click('#btn-confirm-yes');
    await waitGone('.dialog-settings');
    await waitFor(`!FC.state.user && !FC.state.accounts.length`, 'signed out and gone from this PC');
    if (await hostsKept()) problem('The favorite hosts of a deleted account stay on this PC');
    await shot('30i-account-deleted', 'the account is gone: signed out');
    await clearToasts();
  });

  await step('fresh', async () => {
    await open('fresh');
    await tab('mystuff');
    await shot('40-mystuff-empty', 'signed in, nothing rented or shared');
    await scrollTop();
  });

  await step('home-actions', async () => {
    // A standalone run needs a live renderer before the first emulation command.
    if (!win.webContents.getURL()) await open('loading');
    const dbg = win.webContents.debugger;
    dbg.attach('1.3');
    try {
      await dbg.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await open('cloud');
      await waitShown('#home-google');
      await waitFor(`matchMedia('(prefers-reduced-motion: reduce)').matches`, 'reduced motion');
      if (await js(`document.querySelector('#home-welcome').getAnimations({ subtree: true }).length`))
        problem('Welcome still animates with reduced motion');
      await open('fresh');
      await waitShown('#home-signed-in');
      await shot('40a-dashboard', 'Home with no rentals or sharing');
      await click('#home-share');
      await waitShown('#rent-pane-share-pc');
      await tab('home');
      await click('#home-rent');
      await waitShown('#rent-pane-market');
      for (const kind of ['storage', 'gpu', 'minipc']) {
        await tab('home');
        await click(`#home-share-${kind}`);
        await waitFor(`document.activeElement.id === 'share-${kind}-card'`, `Home opens ${kind} settings`);
        if (!await js(`(() => {
          const r = document.getElementById('share-${kind}-toggle').getBoundingClientRect();
          return r.top >= document.getElementById('panels').getBoundingClientRect().top && r.bottom <= innerHeight;
        })()`)) problem(`Home: ${kind} switch out of view`);
      }
      if (!await js(`!FC.state.rentals.length && ['minipc', 'storage', 'gpu'].every(k => !FC.state.sharing[k].enabled)`))
        problem('Home navigation started a rental or enabled sharing');
      await tab('home');
      await click('#home-wallet');
      await waitShown('#wallet-credits');
      await click('#wallet-close');
      report.checks.homeNotices = await js(`(() => {
        const note = document.querySelector('.home-wallet-note');
        const render = user => {
          FC.tabs.home.update({ ...FC.state, user: { ...FC.state.user, ...user } });
          return note.hidden ? null : note.innerText;
        };
        return [render({ lowCredits: true }), render({ walletLimit: 70, walletLeft: 0.000001 }),
          render({ walletLimit: 70, walletLeft: 0 }), render({})];
      })()`);
      const [low, left, stopped, reset] = report.checks.homeNotices;
      if (!low?.includes('Low balance') || !left?.includes('0.000001') || !stopped?.includes('limit reached') || reset !== null)
        problem('Home lost a warning, rounded away the last credit fraction or kept an old limit');
      await click('#home-view-mystuff');
      await waitShown('#panel-mystuff');
    } finally {
      await dbg.sendCommand('Emulation.setEmulatedMedia', { features: [] });
      dbg.detach();
    }
  });

  await step('stop-timer', async () => {
    await open('busy');
    await tab('mystuff');
    const button = '#mystuff-rentals .rental[data-state="active"] [data-act="timer"]:not([hidden])';
    const pc = await js(`document.querySelector(${q(button)}).closest('.rental').fcRental.id`);
    if (await js(`!!document.querySelector('.rental[data-state="requested"] [data-act="timer"]:not([hidden])')`)) {
      problem('Timer: an unanswered request showed a stop timer');
    }
    await click(button);
    await waitShown('#stop-timer-at');
    await click('#stop-timer-save');
    await waitGone('#stop-timer-at');
    await waitFor(`FC.state.rentals.some(r => r.id === ${q(pc)} && !!r.stopAt)`, 'single PC timer set');
    await js(`fcMock.call('rental.setTimer', { rentalId: ${q(pc)}, stopAt: new Date(Date.now() + 1000).toISOString() })`);
    await waitFor(`FC.state.rentals.some(r => r.id === ${q(pc)} && r.state === 'ended')
      && document.querySelector('#mystuff-rentals').innerText.includes('Stopped by your timer.')`, 'timer stop reason');
    report.checks.singlePcTimer = true;
  });

  await step('storage-timer', async () => {
    await open('cart');
    await tab('cart');
    await click('#cart-assemble');
    await click('#assemble-gpu-jobs');
    await click('#sys-terminal');
    await click('label[for="assemble-keep-files"]');
    await click('#assemble-build');
    await answerAsks();
    await waitShown('#checkout-summary');
    const disclosure = (text) => ['online', 'full 30-day share', 'no refund'].every((s) => text.includes(s));
    if (!disclosure(await js(`document.getElementById('checkout-summary').innerText`))) problem('Checkout: missing early storage stop cost');
    await agreeRules();
    const timer = '.computer [data-act="timer"]';
    await waitShown(timer);
    await click(timer);
    await waitShown('#stop-timer-at');
    const note = report.checks.storageTimer = await js(`document.querySelector('#dialog-layer .dialog').innerText`);
    if (!disclosure(note) || !note.includes('renew before')) problem('Timer: missing prepaid storage terms');
    await shot('37d-storage-timer', 'Stop timer: storage ends with the PC, including the online host payment');
    await click('#stop-timer-save');
    await waitGone('#stop-timer-at');
    const copies = `[...document.querySelectorAll('.computer-part[data-kind="storage"]')]`;
    await waitFor(`${copies}.length === 2 && ${copies}.every(el => el.innerText.includes('Stops with PC') && !el.innerText.includes('Renews'))`,
      'no renewal shown for copies stopping before renewal');
    await click(timer);
    await click('#stop-timer-remove');
    await waitGone('#stop-timer-at');
    await waitFor(`${copies}.every(el => el.innerText.includes('Renews') && !el.innerText.includes('Stops with PC'))`, 'renewals restored');
    await click('.computer [data-act="stop-copy"]');
    await waitShown('#btn-confirm-no');
    if (!disclosure(await js(`document.querySelector('#dialog-layer .dialog-text').innerText`))) problem('Stop copy: missing refund terms');
    await click('#btn-confirm-no');
  });

  await step('fullscreen', async () => {
    await open('busy');
    await tab('mystuff');
    await click('#mystuff-rentals [data-state="active"] [data-act="desktop"]:not([hidden])');
    await waitShown('#desktop-demo');
    const full = `document.fullscreenElement === document.getElementById('desktop-layer')`;
    const label = `document.getElementById('desktop-fullscreen').textContent.trim()`;
    const enter = async () => {
      await click('#desktop-fullscreen');
      await waitFor(`${full} && ${label} === 'Exit full screen'`, 'desktop to enter full screen', 4000);
      await waitFor(`document.getElementById('desktop-stage').offsetWidth === innerWidth && document.getElementById('desktop-stage').offsetHeight === innerHeight`,
        'Ubuntu stage to fill the window');
    };
    await enter();
    await click('#desktop-fullscreen');
    await waitFor(`!document.fullscreenElement && ${label} === 'Full screen'`, 'desktop to exit full screen');
    await enter();
    await click('#desktop-close');
    await waitGone('#desktop-layer');
    await waitFor(`!document.fullscreenElement && ${label} === 'Full screen'`, 'Close to restore the window');
    report.checks.desktopFullscreen = true;
  });

  await step('clipboard', async () => {
    await open('busy');
    await tab('mystuff');
    const desktop = '#mystuff-rentals [data-state="active"] [data-act="desktop"]:not([hidden])';
    await click(desktop);
    await waitShown('#desktop-demo');
    await shot('37e-desktop', 'Ubuntu viewer controls');
    // Keep preview tests away from the tester's real clipboard.
    await js(`window.copies = []; FC.copyText = async text => { copies.push(text); return true; }; void 0`);
    await click('#desktop-fullscreen');
    await click('#desktop-clipboard');
    await waitFor(`document.fullscreenElement?.contains(document.querySelector('#clipboard-out')) &&
      document.activeElement.id === 'clipboard-out' && document.getElementById('clipboard-copy').disabled`, 'empty clipboard in full screen');
    const sample = 'Hello from FastCompute!\nLine two';
    await setValue('#clipboard-out', sample);
    await click('#clipboard-send');
    await waitGone('#clipboard-out');
    await click('#desktop-clipboard');
    await waitFor(`document.getElementById('clipboard-in').value === ${q(sample)} && !copies.length`, 'review text before copying');
    await shot('37f-clipboard', 'Only send or copy the text you choose');
    await click('#clipboard-copy');
    await waitFor(`copies.length === 1 && copies[0] === ${q(sample)}`, 'one explicit copy');
    await click('#desktop-layer .dialog-x');
    await click('#desktop-close');
    await waitGone('#desktop-layer');
    await click(desktop);
    await waitShown('#desktop-demo');
    await click('#desktop-clipboard');
    await waitFor(`!document.getElementById('clipboard-in').value && !document.getElementById('clipboard-out').value &&
      document.getElementById('clipboard-copy').disabled`, 'no clipboard history after closing');
    await click('#desktop-layer .dialog-x');
    await click('#desktop-close');
    report.checks.desktopClipboard = true;
  });

  await step('desktop-files', async () => {
    await open('busy');
    await tab('mystuff');
    await click('#mystuff-rentals [data-state="active"] [data-act="desktop"]:not([hidden])');
    await waitShown('#desktop-demo');
    await click('#desktop-fullscreen');
    await click('#desktop-files');
    const rows = `document.querySelectorAll('#desktop-file-list .file').length`;
    const message = `document.getElementById('desktop-file-status').textContent`;
    await waitFor(`document.fullscreenElement?.contains(document.querySelector('#desktop-file-list')) &&
      document.activeElement.id === 'desktop-file-choose' && ${rows} === 1`, 'file controls in full screen');
    const drop = (names) => js(`(() => {
      const dataTransfer = new DataTransfer();
      for (const name of ${q(names)}) dataTransfer.items.add(new File(['Example data'], name));
      document.getElementById('desktop-file-drop').dispatchEvent(new DragEvent('drop', { dataTransfer, cancelable: true }));
    })()`);
    await drop(['one.txt', 'two.txt']);
    await waitFor(`${message}.includes('one file') && ${rows} === 1`, 'one file only');
    await drop(['School project.blend']);
    await waitFor(`document.getElementById('desktop-file-name').textContent.includes('School project.blend') &&
      ${rows} === 1 && !document.getElementById('desktop-file-send').disabled`, 'review a file before sending');
    await shot('37g-files', 'Choose or drop a file, then confirm before sending it');
    await click('#desktop-file-send');
    await waitFor(`${rows} === 2 && ${message}.includes('Sent')`, 'file added to the Ubuntu list');
    await drop(['School project.blend']);
    await click('#desktop-file-send');
    await waitFor(`${rows} === 2 && ${message}.includes('already')`, 'no overwrite');
    await click('#desktop-file-refresh');
    await waitFor(`${rows} === 2 && !${message} && !document.getElementById('desktop-file-refresh').disabled`, 'refresh after a duplicate');
    await click('#desktop-file-list button');
    await waitFor(`${message}.includes('cancelled')`, 'cancel Save as');
    await click('#desktop-layer .dialog-x');
    await click('#desktop-close');
    await waitGone('#desktop-layer');
    report.checks.desktopFiles = true;
  });

  await step('backup-history', async () => {
    await open('fresh');
    await tab('mystuff');
    report.checks.backupHistory = await js(`(() => {
      const pc = { kind: 'minipc', state: 'active', host: 'Test host', spec: { cores: 2, ramGb: 4, diskGb: 10 }, usage: {} };
      const old = { at: '2026-12-15T10:00:00Z', diskReset: false };
      const recent = { at: '2026-12-17T10:00:00Z', diskReset: true };
      const render = (moved) => FC.tabs.mystuff.update({ ...FC.state, rentals: [
        { ...pc, id: 'solo', backupHistory: moved ? [recent, old] : [] },
        { ...pc, id: 'card', kind: 'gpu', computerId: 'group' },
        { ...pc, id: 'brain', computerId: 'group', backupHistory: moved ? [old] : undefined },
      ] });
      const visible = () => [...document.querySelectorAll('#mystuff-rentals details')].filter(d =>
        d.querySelector('summary').textContent.trim() === 'Backup history' && d.getClientRects().length);
      render(false);
      if (visible().length) throw new Error('Empty history is visible');
      render(true);
      const details = visible();
      if (details.length !== 2 || details.filter(d => d.closest('.computer')).length !== 1)
        throw new Error('Expected history on both rental cards');
      const shown = details.map(d => {
        const assembled = !!d.closest('.computer');
        if (d.open) throw new Error('History must start collapsed');
        d.querySelector('summary').click();
        const rows = [...d.querySelectorAll('li')];
        const expected = assembled ? [old] : [recent, old];
        if (rows.length !== expected.length || rows.some((r, i) => !r.getClientRects().length ||
          r.querySelector('time')?.dateTime !== expected[i].at || !r.querySelector('time').innerText || r.innerText.includes(pc.host) ||
          !r.innerText.includes(expected[i].diskReset ? 'new disk' : 'original disk'))) throw new Error('Wrong history rows');
        return { card: assembled ? 'assembled' : 'standalone', rows: rows.map(r => r.innerText) };
      });
      render(false);
      if (visible().length || details.some(d => d.open)) throw new Error('Removed history is still visible or open');
      // The fresh demo pushes an empty rental list while the screenshot is being painted.
      const preview = () => {
        render(true);
        for (const d of visible()) d.open = true;
      };
      preview();
      FC.live.add(preview);
      return shown;
    })()`);
    await shot('41-mystuff-backup-history', 'Backup history on a standalone mini-PC and an assembled computer');
    if (!report.shots.at(-1).audit?.texts?.some(t => t.text === 'Backup history')) problem('Backup history missing from preview');
  });

  // The page "Rented" from every side (each step opens its own demo, so --only rented works alone).
  const rentedCard = async (i) => {
    await js(`document.querySelectorAll('.rented-card')[${i}].scrollIntoView({ block: 'start' })`);
    await sleep(300);
  };
  // Nothing may stick out of its box or lie on top of something else.
  const rentedLayout = (size) => js(`(() => {
    const bad = [];
    for (const card of document.querySelectorAll('.rented-card')) {
      const role = card.dataset.role;
      const box = (el) => el.getBoundingClientRect();
      const frame = box(card);
      const nodes = ['.rented-stats', '.rented-renter', '.rented-host', '.rented-backup', '.rented-moves'].map((s) => [s, card.querySelector(s)]);
      for (const [s, el] of nodes) {
        const a = box(el);
        if (a.left < frame.left - 1 || a.right > frame.right + 1 || a.bottom > frame.bottom + 1) bad.push(role + ' ' + s + ' sticks out');
        if (el.scrollWidth > el.clientWidth + 1) bad.push(role + ' ' + s + ' is too wide inside');
        for (const [s2, el2] of nodes) {
          const b = box(el2);
          if (s < s2 && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) bad.push(role + ' ' + s + ' overlaps ' + s2);
        }
      }
      if (box(card.querySelector('.rented-wire')).width < 60) bad.push(role + ' has too little room for the line');
      // The line starts at the renter and ends where the rented parts are collected.
      const mid = (r) => r.top + r.height / 2;
      const beam = box(card.querySelector('.rented-beam'));
      const rail = box(card.querySelector('.rented-rail'));
      const ends = [...card.querySelectorAll('.rented-part[data-on="1"] .rented-branch')].map(box);
      const near = (what, a, b) => { if (Math.abs(a - b) > 0.6) bad.push(role + ': ' + what + ' ' + a.toFixed(1) + ' / ' + b.toFixed(1)); };
      near('line and renter', beam.left, box(card.querySelector('.rented-renter')).right);
      near('line and picture height', mid(beam), mid(box(card.querySelector('.rented-renter .avatar-img'))));
      if (ends.length) {
        near('line and upright line', beam.right, rail.left);
        near('upright line and parts', rail.right, ends[0].left);
        near('parts and host', ends[0].right, box(card.querySelector('.rented-host')).left);
        for (const y of [beam, ...ends]) if (y.top < rail.top - 0.6 || y.bottom > rail.bottom + 0.6) bad.push(role + ': the upright line misses ' + mid(y).toFixed(1));
      }
    }
    return bad;
  })()`).then((bad) => bad.forEach((b) => problem(`Rented at ${size}: ${b}`)));

  await step('rented', async () => {
    await open('rented');
    await tab('rented');
    await sleep(500);
    await shot('42-rented-1-renter', 'I rent it: one switch, a backup, a graphics card');
    report.checks.rented = await js(`[...document.querySelectorAll('.rented-card')].map((c) => [c.dataset.role, c.dataset.backup,
      ...['.rented-title', '.rented-text', '.rented-clock', '.rented-price', '.rented-steps'].map((s) => c.querySelector(s).innerText.replace(/\\s+/g, ' '))].join(' | '))`);
    if (report.checks.rented.length !== 4) problem('Rented: expected four cards');
    if (await js("document.getElementById('tab-rented-count').textContent") !== '4') problem('Rented: wrong number in the sidebar');
    await rentedLayout('the normal size');
    // What the moving lines cost, in percent of the whole processor. A hidden window draws nothing by itself, so every
    // frame is asked for; with --disable-gpu this is the worst case.
    let frames = 0;
    win.webContents.beginFrameSubscription(() => { frames += 1; });
    app.getAppMetrics();
    await sleep(3000);
    report.checks.rentedCpu = `${app.getAppMetrics().map((p) => `${p.type} ${p.cpu.percentCPUUsage.toFixed(1)}`).join(', ')} (${Math.round(frames / 3)} frames a second)`;
    win.webContents.endFrameSubscription();
    for (const [i, name] of [[1, '2-free'], [2, '3-host'], [3, '4-backup']]) {
      await rentedCard(i);
      await shot(`42-rented-${name}`, `Rented: ${name.slice(2)}`);
    }
  });

  await step('rented-small', async () => {
    try {
      await fitContent(920, 620);
      await open('rented');
      await tab('rented');
      await sleep(500);
      await rentedLayout('920x620');
      for (const [i, name] of [[0, '1-renter'], [1, '2-free'], [2, '3-host'], [3, '4-backup']]) {
        if (i) await rentedCard(i);
        await shot(`43-rented-small-${name}`, `Rented in the smallest window: ${name.slice(2)}`);
      }
    } finally {
      await fitContent(WIDTH, HEIGHT);
    }
  });

  // The host leaves while the page is open: the pictures show the line letting go and the backup moving up.
  await step('rented-live', async () => {
    await open('rented-live');
    await tab('rented');
    await sleep(500);
    await shot('44-rented-live-0-before', 'Before the switch');
    await js('fcMock.debug.switchHost()');
    await waitFor("document.querySelector('.rented-card').dataset.flow === 'moving'", 'the move');
    await shot('44-rented-live-1-leaving', 'The host left');
    await waitFor("document.querySelector('.rented-ghost')", 'the switch animation');
    report.checks.rentedSwitch = [];
    for (const [i, at] of [150, 550, 1000, 1500, 2100].entries()) {
      // A picture of the middle of the animation (shot() would finish it first).
      await js(`document.getAnimations().filter((a) => !a.animationName).forEach((a) => { a.pause(); a.currentTime = ${at}; })`);
      await sleep(80);
      fs.writeFileSync(path.join(OUT, `44-rented-live-2-${i + 1}.png`), (await win.webContents.capturePage()).toPNG());
      report.checks.rentedSwitch.push(await js(`(() => {
        const [now, old] = ['.rented-host:not(.rented-ghost)', '.rented-ghost'].map((s) => document.querySelector(s));
        const seen = (el) => Number(getComputedStyle(el).opacity).toFixed(2);
        const wide = (s) => Math.round(document.querySelector(s).getBoundingClientRect().width);
        return '${at} ms: old host ' + seen(old) + ', new host ' + seen(now) + ' and ' + Math.round(now.getBoundingClientRect().top - now.parentNode.getBoundingClientRect().top)
          + ' px down, line ' + wide('.rented-beam') + ' of ' + wide('.rented-wire') + ' px, next backup ' + seen(document.querySelector('.rented-backup'));
      })()`));
    }
    await js("document.getAnimations().filter((a) => !a.animationName).forEach((a) => a.finish())");
    await waitGone('.rented-ghost');
    await shot('44-rented-live-3-after', 'After the switch, looking for the next backup PC');
    report.checks.rentedMoves = await js("document.querySelector('.rented-steps').innerText.replace(/\\s+/g, ' ')");
    if (!/Moved to KaiBuilds because nova_rigs went offline/.test(report.checks.rentedMoves)) problem('Rented: the switch is missing in the list');
  });

  await step('rented-ask', async () => {
    await open('rented-ask');
    await waitShown('.rented-ask-dialog');
    await shot('45-rented-ask-dialog', 'The backup PC costs more: the question on another page');
    await closeOverlays();
    await sleep(1500);
    if (await js("!!document.querySelector('.rented-ask-dialog')")) problem('Rented: the question came twice');
    await clearToasts();
    await tab('rented');
    await sleep(400);
    await shot('45-rented-ask-card', 'The same question on the page');
    await rentedLayout('the question');
    await click('.rented-ask .btn-primary');
    await waitFor("document.querySelector('.rented-ask').hidden", 'the answer');
    report.checks.rentedAnswer = await js("document.querySelector('.rented-price').textContent");
    await shot('45-rented-ask-yes', 'After "Go on"');
  });

  await step('rented-more', async () => {
    for (const [scenario, name] of [['rented-over', 'over'], ['rented-starting', 'starting'], ['computer', 'old-hub'], ['fresh', 'empty']]) {
      await open(scenario);
      await tab('rented');
      await sleep(500);
      await shot(`46-rented-${name}`, `Rented: ${name}`);
      await rentedLayout(name);
    }
    // What leaving a backup job costs, at the end of the wallet's history.
    await click('#btn-wallet');
    await waitShown('#wallet-history .wallet-row');
    report.checks.rentedTrust = await js("[...document.querySelectorAll('#wallet-history .wallet-row')].map((r) => r.innerText.replace(/\\s+/g, ' ')).filter((x) => /backup job/.test(x))");
    if (report.checks.rentedTrust.length !== 2) problem('Wallet: the reasons for leaving a backup job are missing');
    await js("document.getElementById('wallet-history').lastElementChild.scrollIntoView({ block: 'end' })");
    await shot('46-rented-trust', 'Wallet history: "Left a backup job" and "Left backup jobs again and again"');
    await closeOverlays();
    const dbg = win.webContents.debugger;
    dbg.attach('1.3');
    try {
      await dbg.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await open('rented-live');
      await tab('rented');
      await sleep(500);
      report.checks.rentedStill = await js("document.querySelector('.rented-list').getAnimations({ subtree: true }).length");
      if (report.checks.rentedStill) problem('Rented: something moves with "reduce motion"');
      await shot('46-rented-still', 'Reduce motion: everything stands still');
      await dbg.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    } finally {
      dbg.detach();
    }
  });

  // Only the owner and mods have this page, and a mod gets only the buttons for their own rights.
  await step('mods', async () => {
    const allowed = async (who, want) => {
      const got = await js("[...new Set([...document.querySelectorAll('#mods-person [data-action]')].map((b) => b.dataset.action))].join(' ')");
      if (got !== want) problem(`Mod: ${who} sees the buttons "${got}", expected "${want}"`);
    };
    const find = async (who, sel) => {
      await setValue('#mods-who', who);
      await click('#mods-find');
      await waitShown(sel);
      await sleep(200);
    };
    const answer = async (action, sel) => {
      await click(`#mods-person [data-action="${action}"]`);
      await waitShown('#mods-ask-yes');
      if (sel) await sel();
    };
    const badges = () => js("[...document.querySelectorAll('.mod-badge')].filter((b) => b.getClientRects().length).map((b) => b.dataset.role + ' ' + getComputedStyle(b).color).join(' | ')");

    await open('mod-owner');
    report.checks.modBadgeOwner = await badges();
    await shot('47-mod-1-badge', 'The owner: a gold MOD badge next to the name, and the page Mod');
    for (const [sel, box, name] of [['#avatar-btn', '#account-menu', 'menu'], ['#btn-settings', '.settings-account-main', 'settings']]) {
      await click(sel);
      await waitShown(`${box} .mod-badge`);
      await sleep(200);
      await shot(`47-mod-1-${name}`, `The badge in the ${name}`);
      await closeOverlays();
    }
    await tab('mods');
    await waitShown('#mods-log .list-row');
    await shot('47-mod-2-owner', 'The owner: search, the mods, what happened');
    await click('#mods-more');
    if (await js("document.querySelectorAll('#mods-log .list-row').length") !== 11) problem('Mod: "Show more" does not show everything');
    await find('zzz', '#mods-result .empty');
    await shot('47-mod-3-nobody', 'Nobody found');
    await find('jordan', '#mods-people');
    await shot('47-mod-4-two', 'Two people with the same name');
    await click('.mods-pick');
    await waitShown('#mods-person');
    await allowed('the owner', 'ban add_credits remove_credits set_rights stop_rental stop_share');
    await shot('47-mod-5-person', 'One person: every button');
    await answer('ban', async () => {
      await click('#mods-ask-yes');
      if (!(await js("!!document.getElementById('mods-ask-yes')"))) problem('Mod: a ban without a reason went through');
      await shot('47-mod-6-ban', 'Ban: one question, with a reason');
      await click('#mods-ask-no');
    });
    await answer('remove_credits', async () => {
      await setValue('#mods-credits', 5000);
      await click('#mods-ask-yes');
      await waitShown('#mods-ask-error');
      await shot('47-mod-7-credits', 'Take credits: the hub says no in the same window');
      await setValue('#mods-credits', 12);
      await click('#mods-ask-yes');
      await waitGone('#mods-ask-yes');
      await waitFor("document.querySelector('.mods-credits').textContent === '400.50 credits'", 'the new credits');
    });
    await answer('stop_share', async () => {
      await shot('47-mod-8-stop', 'Stop a share');
      await click('#mods-ask-yes');
      await waitGone('#mods-ask-yes');
      await waitFor("document.querySelectorAll('#mods-person [data-action=stop_share]').length === 1", 'the stopped share');
    });
    await answer('set_rights', async () => {
      await click('#mods-ask-yes');
      await waitShown('#mods-ask-error');
      await click('#mods-right-stop_share');
      await clearToasts();
      await shot('47-mod-9-make', 'Make mod: one switch for each right');
      await click('#mods-ask-yes');
      await waitGone('#mods-ask-yes');
      await waitFor("document.querySelectorAll('#mods-team .list-row').length === 2", 'the new mod in the list');
    });
    await clearToasts();
    await shot('47-mod-10-after', 'After it: a mod now, one share stopped');
    await find('alex', '#mods-people');
    await click('.mods-pick:last-of-type');
    await waitShown('#mods-person');
    await shot('47-mod-11-long', 'A very long name');

    await open('mod-few');
    report.checks.modBadgeMod = await badges();
    await tab('mods');
    await find('jordan', '#mods-people');
    await click('.mods-pick');
    await waitShown('#mods-person');
    await allowed('a mod with few rights', 'ban stop_rental');
    if (await js("!!document.querySelector('.mods-credits')")) problem('Mod: a mod without the right sees the credits');
    await shot('48-mod-few-1', 'A mod who may only ban and stop rents');
    await answer('stop_rental', async () => {
      await click('#mods-ask-yes');
      await waitGone('#mods-ask-yes');
      await waitShown('#mods-log .list-row');
    });
    for (const [who, name] of [['alex kim', 'the owner'], ['mia', 'another mod'], ['sam', 'themselves']]) {
      await find(who, '#mods-hands-off');
      await allowed(`a mod, for ${name},`, '');
    }
    await clearToasts();
    await shot('48-mod-few-2', 'Nobody can change their own account');
    // The hub takes the rights away while the page is open.
    await js("fcMock.debug.setRole(null, [])");
    await waitFor("document.body.dataset.tab === 'home'", 'back to Home');
    if (await js("document.getElementById('mods-person')")) problem('Mod: the person stays on a page nobody may see');

    await open('fresh');
    await js("FC.goTab('mods')");
    report.checks.modNormal = await js("[document.getElementById('tab-mods').getClientRects().length, document.body.dataset.tab]");
    if (report.checks.modNormal.join() !== '0,home' || await badges()) problem('Mod: a normal person sees the page or the badge');
    await shot('49-mod-normal', 'A normal person: no badge, no page Mod');
    try {
      await fitContent(920, 620);
      await open('mod-owner');
      await tab('mods');
      await find('jordan', '#mods-people');
      await click('.mods-pick');
      await waitShown('#mods-person');
      await shot('49-mod-small', 'The smallest window');
    } finally {
      await fitContent(WIDTH, HEIGHT);
    }
  });

  await step('busy', async () => {
    await open('busy');
    report.checks.homeRequests = await js(`[...document.querySelectorAll('#home-requests .request-row')].map((r) => r.innerText.replace(/\\s+/g, ' '))`);
    report.checks.homeHours = await js(`(document.getElementById('home-hours') || {}).textContent || ''`);
    await shot('50-home-busy', 'Home with a Bonus-hours request (Yes / No), rentals and sharing');
    await click('#home-requests .request-row [data-act="accept"]');
    await waitGone('#home-requests-card', 5000);
    report.checks.requestAnswered = await js(`FC.state.hosting.filter((x) => x.payWith === 'cash_hours').map((x) => x.state)`);
    await clearToasts();
    await tab('mystuff');
    report.checks.mystuffHours = await js(`[...document.querySelectorAll('#mystuff-rentals .rental')].filter((r) => /Bonus hours/.test(r.innerText)).map((r) => r.dataset.state + ': ' + r.querySelector('.rental-money').textContent)`);
    report.checks.busyUbuntu = await js(`[...document.querySelectorAll('#mystuff-rentals .rental')].filter((r) => /Ubuntu [\\d.]+ @/.test(r.innerText)).map((r) => [...r.querySelectorAll('.rental-actions button')].filter((b) => b.getClientRects().length).map((b) => b.textContent.trim()).join(', '))`);
    report.checks.busyLogins = await js(`[...document.querySelectorAll('#mystuff-rentals .login-row')].filter((r) => r.getClientRects().length).map((r) => r.dataset.status + ': ' + r.innerText.replace(/\\s+/g, ' '))`);
    await shot('51-mystuff-busy', 'several rentals: one paid with Bonus hours, one waiting for the host');
    await click('#mystuff-rentals [data-state="requested"] [data-act="stop"]');
    await waitShown('#btn-confirm-no');
    await shot('51a-cancel-request', 'Cancel this request?');
    await click('#btn-confirm-no');
    await waitGone('.dialog-backdrop');
    // A host gave notice: the renter sees when it leaves and that the PC moves by itself.
    report.checks.quitBanner = await js(`[...document.querySelectorAll('#mystuff-rentals .rental-quit')].filter((q) => q.getClientRects().length).map((q) => q.innerText.replace(/\\s+/g, ' '))`);
    await js(`document.querySelector('#mystuff-rentals .rental-quit:not([hidden])').scrollIntoView({ block: 'center' })`);
    await shot('51b-host-leaving', 'the host is leaving at ...: the PC moves to another host by itself');
    report.checks.hostingStopping = await js(`[...document.querySelectorAll('#mystuff-hosting .host-row')].map((r) => r.innerText.replace(/\\s+/g, ' ')).filter((t) => /Stopping at/.test(t))`);
    await scrollTo('#mystuff-hosting');
    await shot('52-mystuff-busy-sharing', 'things I share (one pays with Bonus hours, one stopping later)');
    await scrollTop();
    await tab('share');
    report.checks.shareStopping = await js(`(document.getElementById('share-storage-stopping') || {}).textContent || ''`);
    report.checks.busyDesktopLine = await js(`document.getElementById('share-minipc-desktop').textContent`);
    await shot('53-share-busy', 'Share page with everything on (storage stopping later)');
    await scrollTo('#share-minipc-desktop-box');
    report.checks.busyUbuntus = await js(`[...document.querySelectorAll('#share-minipc-desktop .share-desk-row')].map((r) => r.innerText.replace(/\\s+/g, ' '))`);
    await clearToasts();
    await shot('53a-share-ubuntus', 'Share: Ubuntu 26.04 ready, 26.10 getting ready (live bar)');
    await scrollTop();
    // Three accounts on this PC. Switching stops this account's rentals here, so it asks first.
    await tab('home');
    await click('#avatar-btn');
    await waitShown('#account-switch-list');
    report.checks.busySwitchRows = await js(`[...document.querySelectorAll('#account-switch-list .account-switch-row')].map((r) => r.innerText.replace(/\\s+/g, ' '))`);
    await shot('55-account-menu-3', 'account menu: Priya, Alexandria (long name), remove buttons');
    await click('#account-switch-list .account-switch-row');
    await waitShown('#btn-switch-confirm');
    report.checks.switchConfirmText = await js(`document.getElementById('stop-confirm-text').textContent`);
    await shot('56-switch-confirm', 'switching stops the rentals started on this PC');
    await click('#btn-switch-confirm');
    await waitFor(`FC.state && FC.state.user && FC.state.user.name === 'Priya Shah'`, 'switched to Priya', 10000);
    await waitGone('#switch-cover', 8000);
    report.checks.afterSwitch = await js(`({ name: FC.state.user.name, credits: FC.state.user.credits, rentals: FC.state.rentals.map((r) => r.host + ' ' + r.state), sharing: FC.state.sharing.minipc.enabled })`);
    await shot('57-home-after-switch', 'Priya: her own rentals; sharing on this PC stopped');
    await clearToasts();
    // Remove an account from this PC.
    await click('#avatar-btn');
    await waitShown('#account-switch-list');
    await click('#account-switch-list .account-remove');
    await waitShown('#btn-confirm-yes');
    report.checks.removeText = await js(`document.querySelector('.dialog-backdrop:not(.leaving) .dialog').innerText.replace(/\\s+/g, ' ')`);
    await shot('58-remove-account', 'Remove an account from this PC?');
    await click('#btn-confirm-yes');
    await waitFor(`FC.state.accounts.length === 2`, 'account removed', 5000);
    report.checks.accountsAfterRemove = await js(`FC.state.accounts.map((a) => a.name)`);
    await clearToasts();
  });

  await step('errors', async () => {
    await open('errors');
    await shot('60-home-errors', 'Home with offline banner and sharing problems');
    await tab('share');
    report.checks.errorsDesktopLine = await js(`document.getElementById('share-minipc-desktop').textContent`);
    await shot('61-share-errors', 'Share page with error / warning / busy statuses');
    await tab('mystuff');
    report.checks.deniedCard = await js(`(document.querySelector('#mystuff-rentals [data-state="denied"]') || {}).innerText || ''`);
    await shot('62-mystuff-errors', 'error / out of credit / failover / starting rentals');
    await js(`document.querySelector('#mystuff-rentals [data-state="denied"]').scrollIntoView({ block: 'center' })`);
    await shot('62a-mystuff-denied', 'the host said no to Bonus hours: Find another host');
    await scrollTop();
    await click('#btn-settings');
    await waitShown('.dialog-settings');
    await shot('63-settings-tor-error');
    await closeOverlays();
  });

  // Signed out on a PC that kept three accounts: "Continue as" rows on Home and in the sign-in dialog.
  await step('returning', async () => {
    await open('returning');
    report.checks.homeSavedRows = await js(`[...document.querySelectorAll('#home-saved-accounts .saved-account-row')].map((r) => r.dataset.id)`);
    await shot('65-home-returning', 'signed out: Continue as one of the saved accounts');
    await click('#avatar-btn');
    await waitShown('.dialog-register .saved-account-row');
    report.checks.dialogSavedRows = await js(`[...document.querySelectorAll('.dialog-register .saved-account-row')].map((r) => r.innerText.replace(/\\s+/g, ' '))`);
    await shot('66-sign-in-continue-as', 'sign-in dialog: Continue as rows above Continue with Google');
    await click('.dialog-register .saved-account-row');
    await waitFor(`FC.state && FC.state.user && FC.state.user.name === 'Sam Rivera'`, 'continued as Sam', 10000);
    await waitGone('#switch-cover', 8000);
    await sleep(300);
    await shot('67-continued-as', 'signed in again as Sam');
    await clearToasts();
  });

  await step('gift-limit', async () => {
    await open('giftlimit');
    await click('#home-google');
    await agreeTerms('adult');
    await waitFor(`FC.state.user?.gift?.note === 'ip_used'`, 'shared internet gift limit');
    const ledger = await js(`window.fcMock.call('wallet.history').then(w => w.ledger)`);
    if (ledger.some((l) => l.reason === 'signup_bonus') || await js('FC.state.user.credits') !== 0) problem('Gift shown for a limited account');
    const messages = await js(`[...document.querySelectorAll('.toast-text')].map(t => t.textContent).join(' ')`);
    if (!messages.includes('internet connection') || messages.includes('You got 200')) problem(`Wrong gift notice: ${messages}`);
  });

  // Signed in, but the account has not agreed to this version of the Terms: a dialog that can't be closed.
  await step('terms', async () => {
    await open('terms');
    await waitShown('.dialog-terms-blocking #btn-terms-agree');
    await closeOverlays();
    report.checks.blockingTerms = await js(`({ stillOpen: !!document.querySelector('.dialog-terms-blocking'), closeX: !!document.querySelector('.dialog-terms-blocking .dialog-x'),
      agreeOff: document.querySelector('.dialog-terms-blocking #btn-terms-agree').disabled, signOut: !!document.querySelector('.dialog-terms-blocking #btn-terms-signout') })`);
    report.checks.termsLayout = await js(`(() => { const t = document.querySelector('.dialog-terms-blocking #terms-text'); return { version: document.querySelector('.dialog-terms-blocking #terms-version').textContent,
      headings: t.querySelectorAll('.legal-heading').length, subheadings: [...t.querySelectorAll('.legal-subheading')].map((p) => p.textContent),
      bullets: t.querySelectorAll('.legal-list > li').length, nested: t.querySelectorAll('.legal-sublist > li').length }; })()`);
    if (report.checks.termsLayout.version !== `Version ${LEGAL.termsVersion}` || await js('FC.state.legal.termsVersion') !== LEGAL.termsVersion) {
      problem('The Terms dialog and demo consent version must match the bundled Terms');
    }
    await shot('68-terms-blocking', 'signed in without agreeing to this version: Agree or Sign out, no way around it');
    await click('label[for="terms-age-adult"]');
    await click('.dialog-terms-blocking #btn-terms-agree');
    await waitGone('.dialog-terms-blocking', 5000);
    report.checks.termsAgreed = await js(`FC.state.legal.termsNeeded === false`);
    await clearToasts();
  });

  // The hub refused the signed-in account (state.blocked): a notice above everything, even the Terms dialog that
  // can't be closed. Escape does nothing. Email us, Sign out, or use another saved account from the notice.
  await step('blocked', async () => {
    await open('blocked');
    await waitShown('#block-layer #btn-blocked-signout');
    await closeOverlays();
    report.checks.blocked = await js(`({ title: document.getElementById('block-title').textContent, text: document.getElementById('blocked-text').textContent,
      stillShown: !document.getElementById('block-layer').hidden,
      aboveDialogs: Number(getComputedStyle(document.getElementById('block-layer')).zIndex) > Number(getComputedStyle(document.getElementById('dialog-layer')).zIndex),
      termsUnder: !!document.querySelector('.dialog-terms-blocking'), appInert: document.getElementById('app').inert && document.getElementById('dialog-layer').inert,
      emailUs: !!document.getElementById('btn-blocked-email'),
      rows: [...document.querySelectorAll('#block-layer .blocked-account-row')].map((r) => r.innerText.replace(/\\s+/g, ' ')),
      focus: document.activeElement && document.activeElement.id })`);
    await shot('69-blocked-signed-in', 'the hub refused this account: a notice above everything, Email us, Sign out or use another account');
    await click('#btn-blocked-email');
    report.checks.blockedEmailCalled = await js(`window.fcMock.debug.calls.includes('support.emailUs')`);
    await clearToasts();
    await click('#block-layer .blocked-account-row');
    await waitFor(`FC.state && FC.state.user && FC.state.user.name === 'Priya Shah' && !FC.state.blocked`, 'switched to Priya', 10000);
    await waitGone('#block-layer', 5000);
    await waitGone('#switch-cover', 8000);
    report.checks.blockedGoneAfterSwitch = await js(`document.getElementById('block-layer').hidden && !document.getElementById('app').inert && !document.getElementById('dialog-layer').inert`);
    // The demo keeps "Terms needed" for every account: agree so the next steps start clean.
    if (await js(`!!document.querySelector('.dialog-terms-blocking')`)) {
      await click('label[for="terms-age-adult"]');
      await click('.dialog-terms-blocking #btn-terms-agree');
      await waitGone('.dialog-terms-blocking', 5000);
    }
    await clearToasts();
  });

  // Signed out and refused: Close hides the notice until the message changes. Another saved account can go on.
  await step('blocked-out', async () => {
    await open('blockedout');
    await waitShown('#block-layer #btn-blocked-close');
    report.checks.blockedOut = await js(`({ rows: [...document.querySelectorAll('#block-layer .blocked-account-row')].map((r) => r.innerText.replace(/\\s+/g, ' ')),
      signOut: !!document.getElementById('btn-blocked-signout') })`);
    await shot('69a-blocked-signed-out', 'signed out and refused: Close, or continue as another account on this PC');
    await click('#btn-blocked-close');
    await waitGone('#block-layer');
    await sleep(1500);
    report.checks.blockedClosedStaysHidden = await js(`document.getElementById('block-layer').hidden && !document.getElementById('app').inert`);
    // A new message shows it again (an internet connection this time).
    await js(`window.fcMock.debug.ban(true, 'This internet connection is banned from FastCompute. If you think this is a mistake, write to Support.FastCompute@gmail.com.', 'ip')`);
    await waitShown('#block-layer #btn-blocked-close');
    report.checks.blockedNewMessage = await js(`document.getElementById('block-title').textContent + ' | ' + document.getElementById('blocked-text').textContent`);
    await click('#btn-blocked-close');
    await waitGone('#block-layer');
    await clearToasts();
  });

  // This version is out of support: one popup over everything (Update now, Help). Help opens above it.
  await step('out-of-support', async () => {
    await open('oldversion');
    await waitShown('#support-card #btn-support-update');
    await closeOverlays();
    report.checks.outOfSupport = await js(`(() => { const r = document.getElementById('tab-rent').getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { title: document.getElementById('block-title').textContent, text: document.getElementById('block-text').textContent, still: !document.getElementById('block-layer').hidden,
        clickBlocked: !!hit && !!hit.closest('#block-layer'), appInert: document.getElementById('app').inert, noClose: !document.querySelector('#block-layer .dialog-x'),
        noUpdatePopup: !document.querySelector('.dialog-update'), focus: document.activeElement && document.activeElement.id }; })()`);
    await shot('84-out-of-support', 'version too old: only this popup works (Update now, Help)');
    await click('#btn-support-help');
    await waitShown('.dialog-help .faq-q');
    report.checks.helpOverSupport = await js(`(() => { const d = document.querySelector('.dialog-help'); const r = d.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + 24); return !!hit && !!hit.closest('.dialog-help'); })()`);
    await shot('85-help-over-support', 'Help opens above the popup');
    await click('#btn-help-close');
    await waitGone('.dialog-help');
    report.checks.supportBackAfterHelp = await js(`!document.getElementById('block-layer').hidden && document.getElementById('app').inert && document.getElementById('dialog-layer').inert`);
    await click('#btn-support-update');
    await waitShown('#support-progress-text');
    await shot('86-out-of-support-updating', 'Update now: the download shows in the popup');
    await waitGone('#block-layer', 20000);
    await waitShown('.dialog-whats-new #btn-whats-new-ok', 10000);
    report.checks.supportAfterUpdate = await js(`({ version: FC.state.app.version, support: FC.state.support.state, appInert: document.getElementById('app').inert })`);
    await click('#btn-whats-new-ok');
    await waitGone('.dialog-whats-new');
  });

  // Hub v15 "view only": this version can't rent or share any more, but the rest works. A calm banner with Update;
  // renting, Add to cart, Assemble, Yes to a request and turning a share on are off (still shown); the share that is on
  // is paused. Update looks for the new version first, then the usual update popup.
  await step('view-only', async () => {
    await open('viewonly');
    await waitShown('#view-only #btn-view-only-update');
    await clearToasts();
    const home = report.checks.viewOnly = await js(`(() => { const yes = document.querySelector('#home-requests [data-act="accept"]');
      const no = document.querySelector('#home-requests [data-act="deny"]');
      return { text: document.getElementById('view-only-text').textContent, popup: !!document.querySelector('#block-layer:not([hidden])'),
        appInert: !!document.getElementById('app').inert, yesOff: !!yes && yes.disabled, yesTitle: yes ? yes.title : null, noOn: !!no && !no.disabled }; })()`);
    if (home.popup || home.appInert || !home.yesOff || !home.noOn) problem(`view only: Home is wrong: ${JSON.stringify(home)}`);
    await shot('86a-view-only-home', "this version can't rent or share any more: a calm banner with Update; Yes to a request is off");
    await tab('rent');
    await waitFor(`document.querySelectorAll('#rent-results .offer').length > 0`, 'offers');
    const rent = report.checks.viewOnlyRent = await js(`(() => { const all = (sel) => [...document.querySelectorAll(sel)].filter((b) => b.getClientRects().length);
      const add = all('#rent-results [data-act="add"], #rent-recommended-list [data-act="add"]').filter((b) => !b.classList.contains('is-added'));
      const now = all('#rent-results [data-act="rent"]');
      return { add: add.length, addOff: add.every((b) => b.disabled), rentNow: now.length, rentNowOff: now.every((b) => b.disabled), title: add.length ? add[0].title : null }; })()`);
    if (!rent.add || !rent.addOff || !rent.rentNow || !rent.rentNowOff) problem(`view only: Rent buttons are not all off: ${JSON.stringify(rent)}`);
    await shot('86b-view-only-rent', 'Rent: the hosts still show; Add to cart and Rent now are off');
    await rentView('share-pc');
    const share = report.checks.viewOnlyShare = await js(`({ switches: [...document.querySelectorAll('#rent-pane-share-pc .switch')].map((b) => ({ id: b.id, on: b.getAttribute('aria-checked') === 'true', off: b.disabled, title: b.title })),
      status: (document.getElementById('share-minipc-status') || {}).innerText || '', using: (document.getElementById('share-minipc-using') || {}).innerText || '' })`);
    if (!share.switches.length || share.switches.some((x) => x.on === x.off) || !/Paused/.test(share.status)) problem(`view only: Share is wrong: ${JSON.stringify(share)}`);
    await shot('86c-view-only-share', 'Share: the share that is on is paused (the person using it goes on); the others can not be turned on');
    await tab('cart');
    await waitShown('#cart-assemble');
    const cart = report.checks.viewOnlyCart = await js(`({ off: document.getElementById('cart-assemble').disabled, title: document.getElementById('cart-assemble').title })`);
    if (!cart.off) problem('view only: Assemble is not off');
    await shot('86d-view-only-cart', 'My cart: the cart still works, Assemble is off');
    await click('#btn-wallet');
    await waitShown('#wallet-credits');
    await waitFor(`!/Loading/.test(document.getElementById('wallet-history').textContent)`, 'wallet history');
    await clearToasts();
    await shot('86e-view-only-wallet', 'the wallet works as usual');
    await click('#wallet-close');
    await waitGone('.dialog-backdrop');
    // No update was found yet: Update looks for it, then shows the usual popup (someone uses this PC: "Update now" stops
    // their PC). Installing it ends view only.
    await click('#btn-view-only-update');
    await waitShown('.dialog-update #btn-update-now', 10000);
    report.checks.viewOnlyUpdate = await js(`document.querySelector('.dialog-update .dialog-title').textContent`);
    await shot('86f-view-only-update', 'Update finds the new version: the usual update popup');
    await click('#btn-update-now');
    await waitShown('.dialog-whats-new #btn-whats-new-ok', 20000);
    const after = report.checks.viewOnlyAfterUpdate = await js(`({ version: FC.state.app.version, blocked: FC.state.rentShareBlocked, banner: !document.getElementById('view-only').hidden,
      assembleOff: document.getElementById('cart-assemble').disabled })`);
    if (after.blocked || after.banner || after.assembleOff) problem(`view only: still on after the update: ${JSON.stringify(after)}`);
    await click('#btn-whats-new-ok');
    await waitGone('.dialog-whats-new');
  });

  // A newer version: the popup, Later -> the Update button, Install now -> download -> What's new.
  await step('update', async () => {
    await open('update');
    await waitShown('.dialog-update #btn-update-install');
    report.checks.updateDialog = await js(`({ title: document.querySelector('.dialog-update .dialog-title').textContent, notes: (document.getElementById('update-notes') || {}).textContent || '',
      size: (document.getElementById('update-size') || {}).textContent || '', buttons: [...document.querySelectorAll('.dialog-update .dialog-actions button')].map((b) => b.textContent.trim()) })`);
    await shot('91-update-ready', 'a newer FastCompute: what is new, size, Install now / Later');
    await click('#btn-update-later');
    await waitGone('.dialog-update');
    await waitShown('#btn-update');
    report.checks.updateLaterPill = await js(`({ text: document.getElementById('btn-update').textContent.trim(), later: FC.state.update.later })`);
    await clearToasts();
    await shot('92-update-pill', 'after Later: a small Update button in the top bar');
    await click('#btn-update');
    await waitShown('.dialog-update #btn-update-install');
    await click('#btn-update-install');
    await waitFor(`/Downloading the update… \\d+%/.test((document.getElementById('update-progress-text') || {}).textContent || '')`, 'downloading');
    await shot('93-update-downloading', 'Downloading the update… with a progress bar');
    await waitShown('#update-installing', 15000);
    report.checks.updateInstalling = await js(`document.getElementById('update-installing').textContent`);
    await waitShown('.dialog-whats-new #btn-whats-new-ok', 15000);
    report.checks.whatsNew = await js(`({ title: document.querySelector('.dialog-whats-new .dialog-title').textContent, notes: document.getElementById('whats-new-notes').textContent, version: FC.state.app.version })`);
    await shot('94-whats-new', "after the update: What's new in V0.0.2.0");
    await click('#btn-whats-new-ok');
    await waitGone('.dialog-whats-new');
    await waitFor(`FC.state.whatsNew === null`, 'whatsNew.seen');
  });

  // 2 people use this PC: update when they're done, now (-5 each) or later.
  await step('update-busy', async () => {
    await open('updatebusy');
    await waitShown('.dialog-update #btn-update-when-free');
    report.checks.updateBusy = await js(`({ text: document.getElementById('update-busy').textContent, buttons: [...document.querySelectorAll('.dialog-update .dialog-actions button')].map((b) => b.textContent.trim()) })`);
    await shot('95-update-busy', "2 people use this PC: Update when they're done / Update now / Later");
    await click('#btn-update-when-free');
    await waitShown('#update-waiting', 15000);
    await shot('96-update-waiting', 'FastCompute will update when nobody is using your PC');
    await closeOverlays();
    await waitShown('#btn-update');
    report.checks.updateWaitingPill = await js(`document.getElementById('btn-update').title`);
  });

  // An important fix (hotfix) went in by itself: "Important notice" once with what was fixed; Settings shows it.
  await step('hotfix-notice', async () => {
    await open('hotfix');
    await waitShown('.dialog-hotfix-notice #btn-hotfix-notice-ok');
    report.checks.hotfixNotice = await js(`({ title: document.querySelector('.dialog-hotfix-notice .dialog-title').textContent,
      text: document.getElementById('hotfix-notice-text').textContent, notes: document.getElementById('hotfix-notice-notes').textContent })`);
    await shot('98-hotfix-notice', 'Important notice: an important fix went in by itself, and what was fixed');
    await click('#btn-hotfix-notice-ok');
    await waitGone('.dialog-hotfix-notice');
    await waitFor(`FC.state.hotfixNotice === null && window.fcMock.debug.calls.includes('hotfix.noticeSeen')`, 'hotfix.noticeSeen');
    await click('#btn-settings');
    await waitShown('#about-version-text');
    report.checks.hotfixVersion = await js(`document.getElementById('about-version-text').textContent`);
    await closeOverlays();
  });

  await step('hotfix-rolled-back', async () => {
    await open('hotfixback');
    await waitShown('.dialog-hotfix-notice #btn-hotfix-notice-ok');
    report.checks.hotfixBack = await js(`document.getElementById('hotfix-notice-text').textContent`);
    await shot('99-hotfix-rolled-back', 'Important notice: a fix that did not work well here was taken back out');
    await click('#btn-hotfix-notice-ok');
    await waitGone('.dialog-hotfix-notice');
  });

  await step('downloading', async () => {
    await open('downloading');
    await waitShown('#btn-update');
    report.checks.downloadPill = await js(`document.getElementById('btn-update').textContent.trim()`);
    await click('#btn-update');
    await waitShown('#update-progress-text');
    report.checks.downloadText = await js(`document.getElementById('update-progress-text').textContent`);
    await shot('97-update-downloading-40', 'downloading 40% (opened from the Update button)');
    await closeOverlays();
  });

  // Known problems: a thin banner each under the top bar; X hides one.
  await step('notices', async () => {
    await open('notices');
    await waitShown('#notices .notice-bar');
    report.checks.notices = await js(`[...document.querySelectorAll('#notices .notice-bar')].map((x) => x.dataset.level + ': ' + x.textContent.trim())`);
    await shot('87-notices', 'known problems: amber = warning, blue = news; X hides it');
    await click('#notices .notice-bar .notice-x');
    await waitFor(`document.querySelectorAll('#notices .notice-bar').length === 1`, 'one banner left');
    report.checks.noticeDismissed = await js(`window.fcMock.debug.calls.includes('notices.dismiss') && FC.state.notices.length === 1`);
  });

  // The status light in the top bar: a dot and a word (never colour only).
  await step('status', async () => {
    await open('fresh');
    const light = () => js(`({ word: document.getElementById('status-word').textContent, status: document.getElementById('status-light').dataset.status, title: document.getElementById('status-light').title })`);
    report.checks.statusLight = { ok: await light() };
    for (const st of ['connecting', 'down', 'old']) {
      await js(`window.fcMock.debug.hub(${q(st)})`);
      await waitFor(`document.getElementById('status-light').dataset.status === ${q(st)}`, `status ${st}`);
      report.checks.statusLight[st] = await light();
    }
    await shot('83-status-updating', 'top bar: status light "Updating" (amber), Help');
    await js(`window.fcMock.debug.hub('ok')`);
  });

  // Help: questions and answers, then Report a problem -> ticket number -> Email us about it.
  await step('help', async () => {
    await open('fresh');
    await click('#btn-help');
    await waitShown('.dialog-help .faq-q');
    await click('.dialog-help .faq-q');
    report.checks.helpFaq = await js(`({ questions: document.querySelectorAll('.dialog-help .faq-q').length, open: document.querySelector('.dialog-help .faq-q').getAttribute('aria-expanded'),
      answer: !document.querySelector('.dialog-help .faq-a').hidden, email: document.getElementById('help-email').textContent })`);
    if (report.checks.helpFaq.questions !== HELP.faq.length || !report.checks.helpFaq.answer) problem('The bundled Help questions did not open');
    await shot('88-help', 'Help: questions and answers, Report a problem, Email us');
    await click('#btn-help-report');
    await waitShown('#help-problem-text');
    report.checks.helpLogsTicked = await js(`document.getElementById('help-include-logs').checked`);
    await click('#btn-help-send');
    await waitShown('#help-problem-error');
    await setValue('#help-problem-text', 'The Rent page stays empty after I sign in.');
    await shot('89-help-report', "Report a problem: what went wrong + the app's notes (ticked)");
    await click('#btn-help-send');
    await waitFor(`/FC-\\d{6}/.test((document.getElementById('help-ticket-text') || {}).textContent || '')`, 'ticket number');
    report.checks.helpTicket = await js(`document.getElementById('help-ticket-text').textContent`);
    await shot('89a-help-ticket', 'Thanks! Your ticket number is FC-######');
    await click('#btn-help-email-ticket');
    report.checks.helpEmailCalled = await js(`window.fcMock.debug.calls.includes('support.emailUs')`);
    await click('#btn-help-done');
    await waitGone('.dialog-help');
    await clearToasts();
  });

  // Report a host (things I rent) and a renter (people using my PC).
  await step('report-user', async () => {
    await open('busy');
    await tab('mystuff');
    await click('#mystuff-rentals .rental [data-act="report"]');
    await waitShown('.dialog-report #btn-report-send');
    report.checks.reportDialog = await js(`({ title: document.querySelector('.dialog-report .dialog-title').textContent, sendOff: document.getElementById('btn-report-send').disabled,
      reasons: [...document.querySelectorAll('.dialog-report .report-choice')].map((l) => l.textContent.trim()) })`);
    await click('label[for="report-reason-mining"]');
    await setValue('#report-text', 'The PC was running a crypto miner the whole time.');
    await shot('90-report-host', 'Report this host: 5 reasons, optional text, Send report');
    await click('#btn-report-send');
    await waitFor(`/FC-\\d{6}/.test((document.getElementById('report-ticket-text') || {}).textContent || '')`, 'report ticket');
    report.checks.reportSent = await js(`document.querySelector('.dialog-report .dialog-body').innerText.replace(/\\s+/g, ' ')`);
    await shot('90a-report-sent', 'report sent: ticket number, and we never tell them');
    await click('#btn-report-done');
    await waitGone('.dialog-report');
    await scrollTo('#mystuff-hosting');
    await click('#mystuff-hosting .host-row [data-act="report"]');
    await waitShown('.dialog-report');
    report.checks.reportRenterTitle = await js(`document.querySelector('.dialog-report .dialog-title').textContent`);
    await closeOverlays();
    await scrollTop();
  });
  await step('cloud', async () => {
    await open('cloud');
    report.checks.cloudTestLoginHidden = await js(`!document.querySelector('#btn-test-login').getClientRects().length && !document.querySelector('#home-test-login').getClientRects().length`);
    await shot('70-home-signed-out-cloud', 'real app (Supabase hub): no test login');
    await click('#btn-register');
    await waitShown('.dialog-register');
    report.checks.cloudDialogNoTestLogin = await js(`!document.querySelector('#btn-prompt-test-login')`);
    await shot('71-sign-in-dialog-cloud', 'Sign in dialog with Continue with Google only');
    await closeOverlays();
  });

  await step('nogpu', async () => {
    await open('nogpu');
    await tab('share');
    await shot('75-share-small-pc', 'PC too small to share + GPU not supported');
    await click('#btn-settings');
    await waitShown('.dialog-settings');
    await shot('76-settings-fast', 'speed boost already on');
    await closeOverlays();
  });

  await step('sparse', async () => {
    await open('sparse');
    for (const id of ['home', 'rent', 'share', 'mystuff']) await tab(id);
    await tab('mystuff');
    await shot('80-sparse-mystuff', 'engine state with missing/null fields');
    await tab('share');
    await shot('81-sparse-share');
    await tab('home');
    await shot('82-sparse-home');
  });

  // The "Starting your computer" window (boot.html, demo add-on js/boot-mock.js) at its own size: before the screen
  // shows anything, Alpine starting, Ubuntu's one-time setup, a host too old to show its screen, a failed start, ready.
  await step('boot', async () => {
    fitContent(900, 640);
    const bootPage = async (id, at) => {
      await win.loadURL(`fc://app/boot.html?mock=1&id=${id}&at=${at}`);
      await waitFor(`(document.getElementById('boot-pct') && document.getElementById('boot-pct').textContent !== '0%')
        || (document.getElementById('boot-problem') && !document.getElementById('boot-problem').hidden)`, `boot window ${id}`, 8000);
      await sleep(1300);
    };
    try {
      await bootPage('demo-alpine', 0);
      report.checks.bootWaiting = await js(`document.getElementById('boot-screen-wait').textContent`);
      await shot('90-boot-waiting', 'Starting your computer: before the screen shows anything');
      await bootPage('demo-alpine', 7);
      report.checks.bootLines = await js(`document.getElementById('boot-screen-text').textContent.split('\\n').length`);
      report.checks.bootEta = await js(`document.getElementById('boot-eta').textContent`);
      report.checks.bootFree = await js(`document.getElementById('boot-free').textContent`);
      if (!report.checks.bootFree.includes('15 minutes')) problem('Boot screen omitted the billing cutoff');
      await shot('91-boot-screen', 'Alpine starting: progress, time left, billing cutoff, its screen');
      await bootPage('demo-ubuntu2604', 4);
      report.checks.bootUbuntuEta = await js(`document.getElementById('boot-eta').textContent`);
      report.checks.bootUbuntuDetail = await js(`document.getElementById('boot-detail').textContent`);
      report.checks.bootUbuntuChoices = await js(`[document.getElementById('boot-alpine'), document.getElementById('boot-cancel')].map((b) => !b.hidden)`);
      await shot('92-boot-ubuntu-setup', 'Ubuntu: the host downloads Ubuntu (one time): real MB, Use Alpine instead, Cancel computer');
      await bootPage('demo-ubuntu2604', 8);
      report.checks.bootUbuntuInstalling = await js(`document.getElementById('boot-detail').textContent`);
      await shot('92a-boot-ubuntu-installing', 'Ubuntu: the host sets Ubuntu up: parts installed, its setup screen');
      await bootPage('demo-old', 7);
      report.checks.bootOldHost = await js(`document.getElementById('boot-screen-wait').textContent`);
      await shot('93-boot-old-host', 'a host too old to show its screen: progress only');
      await bootPage('demo-fail', 8);
      report.checks.bootFail = await js(`document.getElementById('boot-problem').textContent`);
      await shot('94-boot-failed', 'it could not start: simple message + Close');
      await bootPage('demo-alpine', 20);
      await waitShown('#boot-open');
      report.checks.bootReady = await js(`document.getElementById('boot-title').textContent`);
      await shot('95-boot-ready', 'ready: Your computer is ready! + Open my computer');
      // Ubuntu 26.04: its own name while the host gets it ready, then the login in the ready view.
      await bootPage('demo-ubuntu2604', 4);
      report.checks.bootUbuntu2604 = await js(`[document.getElementById('boot-title').textContent, document.getElementById('boot-step').textContent]`);
      await shot('92b-boot-ubuntu-2604-setup', 'Ubuntu 26.04: Getting Ubuntu 26.04 ready (the host downloads it, one time)');
      await bootPage('demo-ubuntu2604', 17.7);
      report.checks.bootUbuntu2604Screen = await js(`[document.getElementById('boot-step').textContent, document.getElementById('boot-free').textContent,
        document.getElementById('boot-screen-text').textContent.split('\\n').filter((l) => /Linux version|Ubuntu 26/.test(l))]`);
      await shot('92c-boot-ubuntu-2604-starting', 'Ubuntu 26.04 starting: progress, free note, its own screen (kernel 7.0, "Ubuntu 26.04.1 LTS")');
      await bootPage('demo-ubuntu2604', 30);
      await waitShown('#boot-login-show');
      await click('#boot-login-show');
      await waitFor(`/k7pm/.test(document.getElementById('boot-login-pass').textContent)`, 'boot password shown', 5000);
      report.checks.bootLogin = await js(`document.getElementById('boot-login').innerText.replace(/\\s+/g, ' ')`);
      await shot('97-boot-ready-login', 'ready: the login (Username fc, Password shown, Copy) + Open my computer');
    } finally {
      fitContent(WIDTH, HEIGHT);
    }
  });
}

app.whenReady().then(async () => {
  handleProtocol(protocol, net);
  fs.mkdirSync(OUT, { recursive: true });
  if (!ONLY) for (const f of fs.readdirSync(OUT)) if (/^\d\d-[a-z0-9-]+\.png$/.test(f)) fs.unlinkSync(path.join(OUT, f));

  win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    resizable: false,
    // At --scale 2 a 1280x800 window is as big as this PC's screen: Windows shrinks a window with a title bar to fit.
    frame: SCALE <= 1,
    show: false,
    skipTaskbar: true,
    autoHideMenuBar: true,
    backgroundColor: '#0d1117',
    title: 'FastCompute UI preview',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.setMenu(null);
  fitContent(WIDTH, HEIGHT);
  const wc = win.webContents;
  setUiPermissions(wc.session, () => wc);
  wc.on('console-message', (...args) => {
    const e = args[0];
    const d = e && typeof e.message === 'string' ? e : { level: args[1], message: args[2], lineNumber: args[3], sourceId: args[4] };
    const level = typeof d.level === 'number' ? ['verbose', 'info', 'warning', 'error'][d.level] : d.level;
    report.console.push({ level, message: d.message, at: `${d.sourceId}:${d.lineNumber}` });
    if (level === 'error' || level === 'warning') log(`console ${level}: ${d.message} (${d.sourceId}:${d.lineNumber})`);
    if (level === 'error') problem(`console error: ${d.message}`);
  });
  wc.on('render-process-gone', (_e, d) => problem(`renderer gone: ${d.reason}`));
  wc.on('did-fail-load', (_e, code, desc, url) => problem(`load failed ${code} ${desc} ${url}`));
  wc.on('will-navigate', (e, url) => {
    e.preventDefault();
    problem(`page tried to navigate to ${url}`);
  });
  wc.setWindowOpenHandler(({ url }) => {
    problem(`page tried to open ${url}`);
    return { action: 'deny' };
  });
  if (!HIDDEN) win.showInactive();

  await tour();
  report.checks.emojiOnScreen = report.shots.filter((s) => s.audit && s.audit.emoji && s.audit.emoji.length).map((s) => s.name);
  report.checks.cspViolations = report.console.filter((c) => /Content Security Policy/i.test(c.message || '')).length;
  finish(report.problems.length ? 2 : 0);
}).catch((e) => {
  problem(`fatal: ${(e && e.stack) || e}`);
  finish(1);
});
