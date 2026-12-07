'use strict';
// Screenshots of the "Add to My Computer" page with the demo API (index.html?mock=1), plus a DOM audit of what a
// person would see (visible text, small text, cut-off text, overlaps, contrast). Separate from scripts/ui-preview.js
// so the two can change independently.
//
//   node scripts/dev.mjs node scripts/ui-computer-preview.js [--out <folder>]   (runs Electron itself)
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const DEV_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'FastCompute', 'dev');

if (!process.versions.electron) {
  // started with plain Node: relaunch under Electron
  const { spawn } = require('node:child_process');
  const exe = path.join(process.env.FASTCOMPUTE_DEPS || path.join(DEV_DIR, 'node_modules'), 'electron', 'dist', 'electron.exe');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, [__filename, ...process.argv.slice(2)], { stdio: 'inherit', env });
  child.on('exit', (code) => process.exit(code ?? 1));
  return;
}

const Module = require('node:module');
const { app, BrowserWindow, protocol, net } = require('electron');

process.env.NODE_PATH = process.env.NODE_PATH || process.env.FASTCOMPUTE_DEPS || path.join(DEV_DIR, 'node_modules');
Module._initPaths(); // Electron's main process ignores NODE_PATH at startup

const { registerSchemes, handleProtocol } = require('../app/main/protocol.js');
const { METHOD_NAMES } = require('../app/shared/contract.js');

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const OUT = path.resolve(opt('out', path.join(DEV_DIR, 'ui-computer-shots')));
const WIDTH = Number(opt('width', 1100));
const HEIGHT = Number(opt('height', 760));

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.setPath('userData', path.join(DEV_DIR, 'ui-computer-preview-profile'));
registerSchemes(protocol);

const report = { started: new Date().toISOString(), out: OUT, shots: [], problems: [], console: [], checks: {} };
let win = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (v) => JSON.stringify(v);
const js = (code) => win.webContents.executeJavaScript(code, true);
const log = (...a) => console.log('[computer-preview]', ...a);
function problem(msg) {
  report.problems.push(msg);
  log('PROBLEM:', msg);
}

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
const shown = (sel) => `(() => { const el = document.querySelector(${q(sel)}); return !!el && el.getClientRects().length > 0; })()`;
async function click(sel) {
  await waitFor(`(() => { const el = document.querySelector(${q(sel)}); return !!el && !el.disabled && el.getClientRects().length > 0; })()`, `clickable ${sel}`);
  await js(`document.querySelector(${q(sel)}).click()`);
  await sleep(250);
}
async function setValue(sel, value) {
  await js(`(() => { const el = document.querySelector(${q(sel)}); el.value = ${q(String(value))};
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await sleep(250);
}
async function open(scenario) {
  await win.loadURL(`fc://app/index.html?mock=1${scenario ? `&scenario=${scenario}` : ''}`);
  await waitFor(`document.body.dataset.ready === '1'`, 'app ready', 15000);
  await sleep(300);
}
async function goComputer() {
  await click('#tab-computer');
  await waitFor(`document.body.dataset.tab === 'computer'`, 'computer tab');
  await sleep(400);
}
const clearToasts = () => js(`document.querySelectorAll('.toast').forEach((t) => t.remove())`);
async function closeDialogs() {
  for (let i = 0; i < 3; i++) {
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(80);
  }
  await sleep(250);
}

// What a person sees: top layer only (dialog or page), text under 12px, low contrast, cut-off or overlapping text.
function pageAudit() {
  const res = { layer: '', texts: [], small: [], lowContrast: [], cut: [], overlaps: [], emoji: [] };
  const visible = (sel) => Array.from(document.querySelectorAll(sel)).filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
  let roots = visible('.dialog-backdrop:not(.leaving) .dialog').slice(-1);
  if (!roots.length) roots = visible('#app');
  res.layer = roots.map((r) => r.id || r.className.split(' ')[0]).join('+');
  const panels = document.getElementById('panels');
  const pr = panels.getBoundingClientRect();
  const rgb = (c) => (c.match(/[\d.]+/g) || []).map(Number);
  const lum = ([r, g, b]) => {
    const f = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const bgOf = (el) => {
    for (let e = el; e; e = e.parentElement) {
      const c = rgb(getComputedStyle(e).backgroundColor);
      if (c.length >= 3 && (c[3] === undefined || c[3] > 0.5)) return c;
    }
    return [13, 17, 23];
  };
  const seen = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n.textContent.replace(/\s+/g, ' ').trim();
    const el = n.parentElement;
    if (!text || !el || !roots.some((r) => r.contains(el))) continue;
    // Words only for screen readers (clipped to 1px) are not on the screen.
    if (el.closest('.sr-only')) continue;
    const range = document.createRange();
    range.selectNodeContents(n);
    const r = range.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if (panels.contains(el) && (r.bottom <= pr.top + 1 || r.top >= pr.bottom - 1)) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
    if (/\p{Extended_Pictographic}/u.test(text)) res.emoji.push(text.slice(0, 40));
    res.texts.push({ text: text.slice(0, 90), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width) });
    const size = parseFloat(cs.fontSize);
    if (size < 12) res.small.push(`${size}px "${text.slice(0, 30)}"`);
    const fg = rgb(cs.color);
    const L1 = lum(fg);
    const L2 = lum(bgOf(el));
    const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
    if (ratio < 4.5 && !el.closest('button:disabled')) res.lowContrast.push(`${ratio.toFixed(1)}:1 "${text.slice(0, 30)}"`);
    const block = el.closest('.pc-item-texts, .pc-step, .pc-choice-texts, .pc-pkg-titles, .pc-stat, .pc-d-titles, .market-cell') || el;
    if (block.scrollWidth > block.clientWidth + 1 && getComputedStyle(block).textOverflow !== 'ellipsis' && getComputedStyle(el).textOverflow !== 'ellipsis') {
      res.cut.push(`"${text.slice(0, 40)}"`);
    }
    for (const o of seen) {
      if (o.el.contains(el) || el.contains(o.el)) continue;
      const ix = Math.min(r.right, o.r.right) - Math.max(r.left, o.r.left);
      const iy = Math.min(r.bottom, o.r.bottom) - Math.max(r.top, o.r.top);
      if (ix > 4 && iy > 4) res.overlaps.push(`"${text.slice(0, 25)}" x "${o.text.slice(0, 25)}"`);
    }
    seen.push({ el, r, text });
  }
  res.small = [...new Set(res.small)].slice(0, 10);
  res.lowContrast = [...new Set(res.lowContrast)].slice(0, 10);
  res.cut = [...new Set(res.cut)].slice(0, 10);
  res.overlaps = [...new Set(res.overlaps)].slice(0, 10);
  return res;
}

async function shot(name, note) {
  await js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
  await sleep(350);
  const img = await win.webContents.capturePage();
  const file = path.join(OUT, `${name}.png`);
  fs.writeFileSync(file, img.toPNG());
  const audit = await js(`(${pageAudit.toString()})()`).catch((e) => ({ error: e.message }));
  report.shots.push({ name, file, note: note || '', audit });
  const flags = [];
  for (const k of ['small', 'lowContrast', 'cut', 'overlaps', 'emoji']) if (audit[k] && audit[k].length) flags.push(`${k}: ${audit[k].join(' | ')}`);
  if (audit.error) flags.push(`audit failed: ${audit.error}`);
  log(`shot ${name}${flags.length ? `\n      ${flags.join('\n      ')}` : ''}`);
  const rows = [];
  for (const t of audit.texts || []) {
    const row = rows.find((x) => Math.abs(x.y - t.y) <= 6);
    if (row) row.items.push(t);
    else rows.push({ y: t.y, items: [t] });
  }
  for (const r of rows.slice(0, 40)) console.log(`        y${String(r.y).padStart(3)} | ${r.items.sort((a, b) => a.x - b.x).map((t) => t.text).join('  ·  ').slice(0, 170)}`);
}

async function step(name, fn) {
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
  }
}

async function tour() {
  await step('signed-out', async () => {
    await open('');
    const methods = await js('window.fcMock.debug.methods');
    report.checks.missingComputerMethods = METHOD_NAMES.filter((m) => m.startsWith('computer.') && !methods.includes(m));
    await goComputer();
    await clearToasts();
    await shot('c01-signed-out', 'signed out: note + sign in');
  });

  await step('empty', async () => {
    await open('fresh');
    await goComputer();
    await clearToasts();
    await shot('c02-no-parts', 'signed in, no parts yet');
    await click('#computer-add');
    await waitFor(`document.querySelectorAll('#part-choices .pc-choice').length > 0`, 'host choices');
    await shot('c03-add-ram', 'Add a part: RAM, recommended + cheapest');
    await click('#part-kind-cpu');
    await waitFor(`document.querySelectorAll('#part-choices .pc-choice').length > 0`, 'cpu choices');
    await click('#part-choices .pc-choice:nth-child(2)');
    report.checks.partPay = await js(`(() => { const s = document.getElementById('part-pay'); return s && s.getClientRects().length ? [...s.options].map((o) => o.value + (o.disabled ? ' (disabled)' : '')) : 'hidden'; })()`);
    await shot('c04-add-cpu-credits', 'Add a part: CPU, second host, Pay with: Credits');
    await setValue('#part-pay', 'cash_hours');
    report.checks.partPayHours = await js(`[document.getElementById('part-estimate').textContent, document.getElementById('part-balance').textContent]`);
    await shot('c05-add-cpu-cash-hours', 'Bonus hours: the host says yes first (10 minutes)');
    await click('#part-kind-storage');
    await waitFor(`document.querySelectorAll('#part-choices .pc-choice').length > 0`, 'storage choices');
    await shot('c06-add-storage', 'storage: 2 copies on 2 hosts');
    await click('#part-kind-ram');
    await waitFor(`document.querySelectorAll('#part-choices .pc-choice').length > 0`, 'ram choices');
    await setValue('#part-amount', '16');
    await waitFor(`document.querySelectorAll('#part-choices .pc-choice').length > 0`, 'ram 16 choices');
    await click('#part-add-confirm');
    // RAM, CPU and storage parts start a mini-PC: the FastCompute rules come first.
    await waitFor(shown('#btn-rules-agree'), 'the rules dialog');
    await shot('c06a-rules', 'the FastCompute rules before the part starts');
    await click('#btn-rules-agree');
    await waitFor(`!document.querySelector('.dialog-backdrop:not(.leaving)')`, 'dialog closed');
    await waitFor(`document.querySelector('#computer-detail')?.dataset.state === 'ready'`, 'part ready', 10000);
    await sleep(3500);
    await clearToasts();
    await shot('c07-ram-part-live', 'new 16 GB RAM part with live graph');
    report.checks.ramDetail = await js(`document.querySelector('#computer-detail').innerText`);
    await click('#computer-detail-send');
    await waitFor(shown('#pkg-tool'), 'send dialog');
    await click('#pkg-pick-folder');
    await waitFor(`/Folder website/.test(document.querySelector('#pkg-picked').textContent)`, 'folder picked');
    await shot('c08-send-folder', 'Send a package: run a program on a folder');
    await click('#pkg-send-confirm');
    await waitFor(`!document.querySelector('.dialog-backdrop:not(.leaving)')`, 'send dialog closed');
    await waitFor(`document.querySelector('#computer-packages .pc-step[data-step="sending"][data-state="active"]')`, 'sending step', 10000);
    await js(`document.getElementById('computer-packages').scrollIntoView({ block: 'start' })`);
    await clearToasts();
    await shot('c09-package-sending', 'package: Packing done (37 files -> 1 package), Sending with progress');
    await waitFor(`document.querySelector('#computer-packages .pc-step[data-step="computing"][data-state="active"]')`, 'computing step', 10000);
    await shot('c10-package-computing', 'package: Opening done, Computing with live output');
    await waitFor(`document.querySelector('#computer-packages .pc-pkg[data-state="done"]')`, 'package done', 20000);
    await clearToasts();
    await click('#computer-packages .pc-pkg [data-act="output"]:not([hidden])');
    await shot('c11-package-done', 'all 8 steps done, sizes each way, output shown');
    report.checks.doneSteps = await js(`Array.from(document.querySelectorAll('#computer-packages .pc-pkg[data-state="done"] .pc-step')).map((s) => s.dataset.step + ':' + s.dataset.state + ':' + s.innerText.replace(/\\s+/g, ' ').trim())`);
  });

  await step('busy', async () => {
    await open('busy');
    await goComputer();
    await clearToasts();
    await shot('c20-busy-cpu', 'four parts; CPU selected');
    await click('#computer-parts .pc-item[data-kind="ram"]');
    await shot('c21-busy-ram', 'Memory part like Task Manager');
    await click('#computer-parts .pc-item[data-kind="gpu"]');
    await shot('c22-busy-gpu', 'GPU part paid with Bonus hours');
    await click('#computer-parts .pc-item[data-kind="storage"]');
    await shot('c23-busy-storage', 'Storage part');
    await js(`document.getElementById('computer-packages').scrollIntoView({ block: 'start' })`);
    await shot('c24-busy-packages', 'running / done / stored / failed packages');
    await click('#computer-packages .pc-pkg [data-act="fetch"]:not([hidden])');
    await waitFor(`document.querySelector('#computer-packages .pc-step[data-step="unpacking"][data-state="done"]')`, 'fetched', 10000);
    await clearToasts();
    await js(`document.querySelector('#computer-packages [data-act="fetch"]:not([hidden])')?.closest('.pc-pkg')?.scrollIntoView({ block: 'center' })`);
    await shot('c25-busy-fetched', 'Get files back: package back, unpacked');
    await js(`document.querySelector('.pc-pkg[data-state="failed"]').scrollIntoView({ block: 'center' })`);
    await click('.pc-pkg[data-state="failed"] [data-act="output"]');
    await shot('c26-busy-failed-output', 'failed program with its output');
  });

  await step('errors', async () => {
    await open('errors');
    await goComputer();
    await clearToasts();
    await shot('c30-offline-part', 'host offline: part greyed, package offline with Retry');
    await click('#computer-parts .pc-item[data-state="requested"]');
    report.checks.requestedPart = await js(`document.querySelector('#computer-detail').innerText.replace(/\\s+/g, ' ').slice(0, 400)`);
    await shot('c31-requested', 'Bonus hours request waiting for the host');
    await click('#computer-parts .pc-item[data-state="declined"]');
    report.checks.declinedPart = await js(`document.querySelector('#computer-detail').innerText.replace(/\\s+/g, ' ').slice(0, 400)`);
    await shot('c32-declined', 'the host said no');
    await click('#computer-parts .pc-item[data-state="starting"]');
    await shot('c33-starting', 'part starting');
    await js(`document.getElementById('computer-packages').scrollIntoView({ block: 'start' })`);
    await shot('c34-error-packages', 'offline package + cannot do video');
    await click('#computer-send');
    await waitFor(shown('#pkg-tool'), 'send dialog');
    await setValue('#pkg-tool', 'video');
    await shot('c35-send-no-part', 'Send a package without a ready part for the tool');
    await closeDialogs();
  });
}

app.whenReady().then(async () => {
  handleProtocol(protocol, net);
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of fs.readdirSync(OUT)) if (/^c\d\d-.*\.png$|^99-failed/.test(f)) fs.unlinkSync(path.join(OUT, f));
  win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    resizable: false,
    show: false,
    skipTaskbar: true,
    backgroundColor: '#0d1117',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.webContents.on('console-message', (...args) => {
    const e = args[0];
    const d = e && typeof e.message === 'string' ? e : { level: args[1], message: args[2] };
    report.console.push({ level: d.level, message: d.message });
  });
  const timer = setTimeout(() => {
    problem('hard timeout');
    app.exit(3);
  }, 240000);
  try {
    await tour();
  } catch (e) {
    problem(e.stack || e.message);
  }
  clearTimeout(timer);
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  log(`done: ${report.shots.length} shots, ${report.problems.length} problems, ${report.console.length} console messages -> ${OUT}`);
  if (report.console.length) log(JSON.stringify(report.console.slice(0, 10)));
  log(`checks: ${JSON.stringify(report.checks, null, 1)}`);
  app.exit(report.problems.length ? 1 : 0);
});
