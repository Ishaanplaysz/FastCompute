'use strict';
// The whole app the way people use it: real app windows (kept off the screen, they never take the focus), real clicks,
// several "PCs" with their own fresh data folder, and a private test hub. Nothing outside this PC is contacted and the
// installed FastCompute is not touched. It writes pictures in both window sizes, every text a person met, and a list of
// what looked odd (user-view.log). A failing part never stops the others.
//   node scripts/dev.mjs node scripts/user-view-e2e.js [--only first,share,...] [--case <words>] [--out <folder>] [--real-vm [--images <folder>]] [--keep]
// Parts: first press share rent again rented move dear backup stop trouble rest cart gpu files people update (all of them: about an hour),
// and with real PCs (--real-vm): realmove, realdesk (needs the Ubuntu 26.04 images in --images).
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { _electron: electron } = require('playwright');
const { startHub } = require('../hub-local/server');

const ROOT = path.join(__dirname, '..');
const REAL = path.join(process.env.LOCALAPPDATA, 'FastCompute');
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
};
const REAL_VM = process.argv.includes('--real-vm');
const IMAGES = arg('--images'); // a folder with ready system images (only read)
const KEEP = process.argv.includes('--keep');
const ONLY = (arg('--only') || '').split(',').filter(Boolean);
const CASE = arg('--case') ? new RegExp(arg('--case'), 'i') : null; // only the cases whose name has these words
const RUN = path.join(process.env.LOCALAPPDATA, 'FcUserView', crypto.randomBytes(3).toString('hex'));
const OUT = arg('--out') || path.join(RUN, 'out');
const BIG = [1100, 760];
const SMALL = [920, 620];
// Buttons that change or ask Windows, start Tor, or install something. Never pressed by the "press everything" walk.
const NEVER = /speed|boost|whpx|gpu-pv|gpu-pc|setup|signout|install|btn-update$|btn-update-now|set-private|google|prompt-register|home-google|btn-ask-stop/i;

const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`.padStart(8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const oneLine = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
let part = 'start';
let shotNo = 0;
const notes = [];       // everything written to user-view.log
const sentences = new Map(); // text line -> where it was seen first
const oddSeen = new Set();

function note(kind, text) {
  const line = `${stamp()} [${part}] ${kind.padEnd(4)} ${text}`;
  notes.push({ kind, part, text });
  fs.appendFileSync(path.join(OUT, 'user-view.log'), `${line}\n`);
  if (kind !== 'text') console.log(line.length > 400 ? `${line.slice(0, 400)}…` : line);
}
const ok = (text) => note('ok', text);
const odd = (text) => { // the same odd thing is reported once (whatever picture it is on)
  const key = text.replace(/ \([\w.-]+\.png\)$/, '').replace(/^\S+ at \d+x\d+: /, '');
  if (oddSeen.has(key)) return;
  oddSeen.add(key);
  note('ODD', text);
};
const info = (text) => note('info', text);
const check = (good, text, details = '') => (good ? ok(text) : odd(`${text}${details ? `: ${details}` : ''}`));

// ---------------------------------------------------------------- the test hub and the cables
let hub = null;
const q = async (sql, params = []) => (await hub.db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];

// One PC's internet: its line to the hub and the way other PCs reach it. cut() is "the internet is gone", cutHub() is
// "only the FastCompute server can't be reached" (the PCs still reach each other).
class Cable {
  constructor() {
    this.on = true;
    this.hubOn = true;
    this.socks = new Set();
    this.hubSocks = new Set();
    this.hubLine = net.createServer((s) => {
      if (!this.hubOn) return s.destroy();
      this.hubSocks.add(s);
      s.on('close', () => this.hubSocks.delete(s));
      return this.join(s, async () => hub.port);
    });
    this.tunnels = net.createServer((s) => this.join(s, async () => {
      const row = await one('select real from uv_cable where port = $1', [this.port]);
      return row && row.real ? Number(row.real.split(':').pop()) : 0;
    }));
  }
  async start() {
    const listen = (srv) => new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
    });
    this.hubPort = await listen(this.hubLine);
    this.port = await listen(this.tunnels);
  }
  async join(a, where) {
    this.socks.add(a);
    a.on('error', () => {});
    a.on('close', () => this.socks.delete(a));
    a.pause();
    const port = this.on ? await where().catch(() => 0) : 0;
    if (!this.on || !port || a.destroyed) return a.destroy();
    const b = net.connect(port, '127.0.0.1');
    this.socks.add(b);
    b.on('error', () => {});
    b.on('close', () => { this.socks.delete(b); a.destroy(); });
    a.on('close', () => b.destroy());
    a.pipe(b);
    b.pipe(a);
    a.resume();
    return undefined;
  }
  cut() {
    this.on = false;
    for (const s of this.socks) s.destroy();
  }
  cutHub() {
    this.hubOn = false;
    for (const s of this.hubSocks) s.destroy();
  }
  plug() {
    this.on = true;
    this.hubOn = true;
  }
  stop() {
    this.cut();
    this.hubLine.close();
    this.tunnels.close();
  }
}

async function startWorld() {
  hub = await startHub({ host: '127.0.0.1', port: 0, dataDir: null });
  // Other PCs reach a test PC through its cable: the hub hands out the cable's port instead of the PC's own.
  await q('create table uv_cable (device uuid primary key, port int not null, real text)');
  await q(`create or replace function uv_cable_fn() returns trigger language plpgsql security definer set search_path = public as $$
    declare p int;
    begin
      if new.address ? 'tcp' then
        select port into p from uv_cable where device = new.id;
        if p is not null and new.address ->> 'tcp' <> '127.0.0.1:' || p then
          update uv_cable set real = new.address ->> 'tcp' where device = new.id;
          new.address := jsonb_set(new.address, '{tcp}', to_jsonb('127.0.0.1:' || p));
        end if;
      end if;
      return new;
    end $$`);
  await q('create trigger uv_cable before insert or update on devices for each row execute function uv_cable_fn()');
  await hubUpLong();
}
// The hub gives no moves and no penalties in its first 3 minutes: say it has been up for a day.
const hubUpLong = () => q("update hub_beat set up_since = now() - interval '1 day'");
const uid = async (name) => (await one('select id from profiles where lower(email) = $1', [`${name.toLowerCase()}@local.test`]))?.id;
const creditsOf = async (name) => {
  const r = await one('select credits_micro::text as c from profiles where id = $1', [await uid(name)]);
  return Number(r.c) / 1e6;
};

// ---------------------------------------------------------------- one person at one PC
// Runs in the app's main process: windows stay off the screen without the focus, and nothing outside the app opens.
function patchMain({ app, BrowserWindow, shell, dialog, Tray }) {
  if (global.uv) return;
  const uv = { opened: [], boxes: [], balloons: [], login: [], pick: null, save: null, asked: [] };
  global.uv = uv;
  const quiet = BrowserWindow.prototype.showInactive;
  const away = (w) => {
    if (w.isDestroyed()) return;
    w.setSkipTaskbar(true);
    w.setPosition(-9000, 60);
    quiet.call(w);
  };
  BrowserWindow.prototype.show = function show() { away(this); };
  BrowserWindow.prototype.focus = function focus() {};
  shell.openExternal = async (url) => { uv.opened.push(String(url)); };
  shell.openPath = async (p) => { uv.opened.push(String(p)); return ''; };
  shell.showItemInFolder = (p) => { uv.opened.push(String(p)); };
  app.setLoginItemSettings = (s) => { uv.login.push(s); };
  dialog.showErrorBox = (title, text) => { uv.boxes.push(`${title}: ${text}`); };
  dialog.showMessageBox = async (...a) => { uv.boxes.push(JSON.stringify(a[a.length - 1])); return { response: 0, checkboxChecked: false }; };
  dialog.showOpenDialog = async (...a) => { uv.asked.push(a[a.length - 1].title || 'open'); const f = uv.pick; return f ? { canceled: false, filePaths: [].concat(f) } : { canceled: true, filePaths: [] }; };
  dialog.showSaveDialog = async (...a) => { uv.asked.push(a[a.length - 1].title || 'save'); return uv.save ? { canceled: false, filePath: uv.save } : { canceled: true, filePath: undefined }; };
  Tray.prototype.displayBalloon = (b) => { uv.balloons.push(`${b.title}: ${b.content}`); };
  const main = BrowserWindow.getAllWindows().find((w) => /index\.html/.test(w.webContents.getURL())) || BrowserWindow.getAllWindows()[0];
  if (main) away(main);
}

const auditSource = (() => {
  const src = fs.readFileSync(path.join(__dirname, 'ui-preview.js'), 'utf8').replace(/\r\n/g, '\n');
  const m = /\nfunction pageAudit\(\) \{\n[\s\S]*?\n\}\n/.exec(src);
  if (!m) throw new Error('scripts/ui-preview.js has no pageAudit() any more');
  return `(${m[0].trim()})()`;
})();

// The text a person can read now (the top layer only), one line per piece.
function readText() {
  const vis = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const top = (sel) => Array.from(document.querySelectorAll(sel)).filter(vis);
  let roots = top('.dialog-backdrop:not(.leaving) .dialog').slice(-1);
  if (!roots.length) roots = top('#terminal-layer');
  if (!roots.length) roots = top('#desktop-layer');
  if (!roots.length) roots = top('#app, #boot, #block-layer .block-card').concat(top('.popover:not(.leaving)'));
  roots = roots.concat(top('#toasts'));
  return roots.map((r) => r.innerText).join('\n');
}

class Person {
  constructor(name) {
    this.name = name;
    this.profile = name.toLowerCase();
    this.base = path.join(RUN, this.profile);
    this.data = path.join(this.base, 'FastCompute');
    this.size = BIG;
  }

  async open({ firstTime = false } = {}) {
    if (this.app) return this;
    if (!this.cable) {
      this.cable = new Cable();
      await this.cable.start();
    }
    fs.mkdirSync(this.data, { recursive: true });
    fs.writeFileSync(path.join(this.data, 'config.json'), JSON.stringify({
      hub: { mode: 'local', url: `http://127.0.0.1:${this.cable.hubPort}`, autoStart: false },
      transport: 'tcp', loopbackOnly: true, updates: false, hotfix: false, ...(REAL_VM ? {} : { fakeVm: true }),
    }));
    const settings = path.join(this.data, 'profiles', this.profile, 'settings.json');
    if (!firstTime && !fs.existsSync(settings)) {
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, JSON.stringify({ privateMode: false, privacyVersion: 2 }));
    }
    if (REAL_VM && !IMAGES) copyAlpine(path.join(this.data, 'images'));
    const deps = process.env.FASTCOMPUTE_DEPS || path.join(REAL, 'dev', 'node_modules');
    const env = { ...process.env };
    for (const k of ['FASTCOMPUTE_HUB', 'FASTCOMPUTE_OS_STORAGE', 'FASTCOMPUTE_TRANSPORT', 'ELECTRON_RUN_AS_NODE']) delete env[k];
    fs.mkdirSync(path.join(this.base, 'tmp'), { recursive: true });
    Object.assign(env, {
      LOCALAPPDATA: this.base, APPDATA: this.base, TEMP: path.join(this.base, 'tmp'), TMP: path.join(this.base, 'tmp'),
      FASTCOMPUTE_ROOT: this.data, NODE_PATH: deps, FASTCOMPUTE_VENDOR: path.join(REAL, 'vendor'), FASTCOMPUTE_PREPARE_IMAGES: '0',
      FASTCOMPUTE_IMAGES: IMAGES || path.join(this.data, 'images'), FASTCOMPUTE_DOWNLOADS: path.join(this.data, 'downloads'),
    });
    this.app = await electron.launch({
      executablePath: path.join(deps, 'electron', 'dist', 'electron.exe'), env, timeout: 90000,
      args: [this.root || ROOT, `--profile=${this.profile}`, '--hidden', '--force-device-scale-factor=1', '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion',
        `--user-data-dir=${path.join(this.data, 'electron')}`, '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
    });
    this.pid = this.app.process().pid;
    this.page = await this.app.firstWindow();
    await this.app.evaluate(patchMain);
    this.listen(this.page);
    this.app.on('window', (w) => this.listen(w));
    await this.wait(() => !document.body.classList.contains('is-loading'), 60000, 'the app to load');
    // Moving things a person did not cause: "jumps".
    await this.page.evaluate(() => {
      // "Copy" buttons must not change the clipboard of the person who really sits at this PC.
      navigator.clipboard.writeText = async (t) => { window.uvClip = String(t); };
      window.uvShift = [];
      window.uvCalm = 0;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (e.value < 0.02 || e.hadRecentInput || performance.now() < window.uvCalm) continue;
          window.uvShift.push({ v: Math.round(e.value * 100) / 100, tab: document.body.dataset.tab || '',
            what: e.sources.map((s) => s.node && s.node.nodeType === 1 ? (s.node.id ? `#${s.node.id}` : `.${String(s.node.className).split(' ')[0]}`) : '').filter(Boolean).slice(0, 4).join(' ') });
        }
      }).observe({ type: 'layout-shift' });
      window.uvTold = []; // every message that shows, also the short ones
      new MutationObserver((list) => {
        for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1) setTimeout(() => window.uvTold.push(n.innerText.replace(/\s+/g, ' ').trim()), 0);
      }).observe(document.getElementById('toasts'), { childList: true });
    });
    await this.resize(BIG);
    return this;
  }

  listen(page) {
    if (page.uvHeard) return;
    page.uvHeard = true;
    page.on('pageerror', (e) => odd(`${this.name}: program error in the window: ${oneLine(e.message).slice(0, 300)}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && !/net::ERR|favicon/.test(m.text())) odd(`${this.name}: error in the window's console: ${oneLine(m.text()).slice(0, 300)}`);
    });
  }

  async resize([w, h]) {
    await this.app.evaluate(({ BrowserWindow }, [a, b]) => {
      const win = BrowserWindow.getAllWindows().find((x) => /index\.html/.test(x.webContents.getURL())) || BrowserWindow.getAllWindows()[0];
      win.setSize(a, b);
    }, [w, h]);
    await this.page.evaluate(() => { window.uvCalm = performance.now() + 900; });
    this.size = [w, h];
    await sleep(180);
  }

  js(fn, a) {
    return this.page.evaluate(fn, a);
  }

  async wait(fn, ms, what, a) {
    try {
      return await (await this.page.waitForFunction(fn, a, { timeout: ms, polling: 200 })).jsonValue();
    } catch (e) {
      if (/Target .*closed|crash/i.test(e.message)) throw e;
      await this.see(`FAIL-${what}`, { both: false }).catch(() => {});
      throw new Error(`${this.name}: waited ${Math.round(ms / 1000)} s for ${what}`);
    }
  }

  // A person's click: the button must be visible, not covered and enabled.
  async click(sel, ms = 8000) {
    try {
      await this.page.locator(sel).first().click({ timeout: ms });
    } catch (e) {
      await this.see(`FAIL-click`, { both: false }).catch(() => {});
      const why = oneLine(e.message).replace(/.*(intercepts pointer events|not visible|not enabled|not stable|waiting for locator).*/, '$1').slice(0, 160);
      throw new Error(`${this.name}: could not click ${sel} (${why})`);
    }
  }

  has(sel) {
    return this.js((s) => Array.from(document.querySelectorAll(s)).some((e) => e.getClientRects().length > 0 && !e.closest('.leaving')), sel);
  }

  text(sel) {
    return this.js((s) => { const e = Array.from(document.querySelectorAll(s)).find((x) => x.getClientRects().length > 0); return e ? e.innerText.replace(/\s+/g, ' ').trim() : ''; }, sel);
  }

  toasts() {
    return this.js(() => Array.from(document.querySelectorAll('#toasts > *')).map((e) => e.innerText.replace(/\s+/g, ' ').trim()).filter(Boolean));
  }

  state(pick) {
    return this.js(pick || (() => JSON.parse(JSON.stringify(window.FC.state))));
  }

  outside(clear = true) {
    return this.app.evaluate((_e, c) => { const x = JSON.parse(JSON.stringify(global.uv)); if (c) for (const k of ['opened', 'boxes', 'balloons', 'asked']) global.uv[k] = []; return x; }, clear);
  }

  // Looks at the window like a person: a picture in both sizes, the text for proof-reading, and what is cut or unreadable.
  async see(name, { both = true, scroll = false, page = this.page } = {}) {
    await sleep(380);
    const safe = name.replace(/[^\w.-]+/g, '-').slice(0, 60);
    const base = `${part}-${String(++shotNo).padStart(3, '0')}-${this.profile}-${safe}`;
    const main = page === this.page;
    const old = this.size;
    for (const size of main && both ? [BIG, SMALL] : [old]) {
      if (main && size !== this.size) await this.resize(size);
      const file = main ? `${base}-${size[0]}.png` : `${base}.png`;
      await page.screenshot({ path: path.join(OUT, file), timeout: 15000 }).catch((e) => info(`(no picture ${file}: ${e.message.split('\n')[0]})`));
      const a = await page.evaluate(auditSource).catch((e) => ({ cut: [], lowContrast: [], small: [], overlaps: [], primary: [], failed: e.message }));
      for (const [k, word] of [['cut', 'text cut off'], ['lowContrast', 'hard to read colour'], ['small', 'very small text'], ['overlaps', 'on top of each other']]) {
        for (const x of new Set(a[k] || [])) odd(`${name} at ${main ? size.join('x') : 'its window'}: ${word}: ${x} (${file})`);
      }
      for (const x of (a.primary || []).filter((s) => /BELOW-FOLD/.test(s) && a.layer && /dialog/.test(a.layer))) odd(`${name} at ${size.join('x')}: main button not visible without scrolling: ${x} (${file})`);
      if (scroll && main) {
        const more = await this.js(() => { const p = document.getElementById('panels'); return Math.min(3, Math.ceil((p.scrollHeight - p.clientHeight) / (p.clientHeight * 0.9))); });
        for (let i = 1; i <= more; i++) {
          await this.js((n) => { const p = document.getElementById('panels'); p.scrollTop = n * p.clientHeight * 0.9; }, i);
          await sleep(150);
          await page.screenshot({ path: path.join(OUT, `${base}-${size[0]}-${i + 1}.png`), timeout: 15000 }).catch(() => {});
        }
        await this.js(() => { document.getElementById('panels').scrollTop = 0; });
      }
    }
    if (main && this.size !== old) await this.resize(old);
    const text = await page.evaluate(readText).catch(() => '');
    fs.appendFileSync(path.join(OUT, 'texts.txt'), `\n##### ${base}\n${text}\n`);
    for (const l of text.split('\n').map(oneLine).filter(Boolean)) {
      if (!sentences.has(l)) sentences.set(l, base);
      if (/\b(undefined|NaN|Infinity)\b|\[object|\bnull\b/.test(l)) odd(`${name}: broken text "${l}" (${base})`);
    }
    return base;
  }

  async go(tab, view) {
    await this.click(`#tab-${tab}`);
    if (view) await this.click(`#rent-view-${view}`);
    await sleep(200);
  }

  // Back to a clean page: closes the terminal, menus and dialogs like a person would (Escape), at most 6 times.
  async tidy() {
    for (let i = 0; i < 6; i++) {
      const open = await this.js((keep) => {
        const vis = (s) => Array.from(document.querySelectorAll(s)).some((e) => e.getClientRects().length > 0 && !e.closest('.leaving'));
        return vis('#terminal-layer') ? 'terminal' : !keep && vis('#desktop-layer') ? 'desktop' : vis('.dialog-backdrop') ? 'dialog' : vis('.popover') ? 'popover' : '';
      }, this.keepDesktop === true);
      if (!open) return true;
      if (open === 'terminal') await this.click('#term-close', 3000).catch(() => {});
      else if (open === 'desktop') await this.click('#desktop-close', 3000).catch(() => {});
      else await this.page.keyboard.press('Escape');
      await sleep(350);
    }
    return false;
  }

  // "Quit (stops sharing)" in the tray menu.
  async quit() {
    if (!this.app) return;
    const pid = this.pid;
    const from = Date.now();
    await this.app.evaluate(({ app: a }) => { setTimeout(() => a.quit(), 50); }).catch(() => {});
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    while (alive() && Date.now() - from < 60000) await sleep(250);
    const took = Math.round((Date.now() - from) / 1000);
    if (alive()) odd(`${this.name}: the app still runs ${took} s after Quit`);
    else if (took > 5) odd(`${this.name}: the app needed ${took} s to quit`);
    else info(`${this.name}: the app quit in ${took} s`);
    await this.kill();
  }

  // The PC loses power: the app is gone at once, without a goodbye.
  async kill() {
    if (!this.app) return;
    const pid = this.pid;
    this.app = null;
    this.page = null;
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // already gone
    }
    await sleep(500);
  }
}

function copyAlpine(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['fc-base-v4.qcow2', 'fc-base-v4.json', 'fc-base-v4.verified.json']) {
    if (!fs.existsSync(path.join(dir, f))) fs.copyFileSync(path.join(REAL, 'images', f), path.join(dir, f));
  }
}

const people = {};
const person = (name) => people[name] || (people[name] = new Person(name));

// ---------------------------------------------------------------- things people do
async function signIn(p, name = p.name, { look = false } = {}) {
  await p.wait(() => ['#credits-pill', '#btn-test-login'].some((s) => document.querySelector(s)?.getClientRects().length > 0), 60000, 'signed in, or the test login');
  if (p.wasIn && !(await p.has('#credits-pill'))) {
    const t = Date.now();
    await p.see('opened-again-first-look', { both: false });
    const back = await p.wait(() => document.querySelector('#credits-pill')?.getClientRects().length > 0, 40000, 'to be signed in by itself').catch(() => false);
    odd(`${p.name}: the app was signed in before, but after opening it shows the sign-in page for ${((Date.now() - t) / 1000).toFixed(1)} s${back ? '' : ' (and stays there)'}`);
  }
  p.wasIn = true;
  if (await p.has('#credits-pill') && await p.state(() => window.FC.state.user?.name) !== name) await signOut(p);
  if (!(await p.has('#credits-pill'))) {
    await p.click('#btn-test-login');
    if (look) await p.see('test-login');
    await p.page.locator('#test-login-name').fill(name);
    await p.click('#btn-test-login-go');
    await p.wait(() => !!document.querySelector('.dialog-terms #btn-terms-agree'), 30000, 'the Terms');
    if (look) {
      await p.see('terms');
      check(await p.js(() => document.querySelector('#btn-terms-agree').disabled), 'Terms: Agree is off until an age is picked');
      const under = 'label[for="terms-age-under13"]';
      if (await p.has(under)) {
        await p.click(under);
        await p.see('terms-under-13');
      }
    }
    await p.click('label[for="terms-age-adult"]');
    if (look) await p.see('terms-adult', { both: false });
    await p.click('#btn-terms-agree');
    await p.wait(() => document.querySelector('#credits-pill')?.getClientRects().length > 0, 30000, 'signed in');
    if (look) await p.see('signed-in');
  }
  for (const s of ['#btn-whats-new-ok', '#btn-update-later']) if (await p.has(s)) await p.click(s).catch(() => {});
  const dev = await one('select d.id from devices d where d.owner = $1 order by d.created_at desc limit 1', [await uid(name)]);
  if (dev) {
    await q('delete from uv_cable where port = $1 and device <> $2', [p.cable.port, dev.id]);
    await q('insert into uv_cable (device, port) values ($1, $2) on conflict (device) do update set port = excluded.port', [dev.id, p.cable.port]);
    await q('update devices set address = address where id = $1', [dev.id]);
  }
}

async function signOut(p) {
  await p.tidy();
  await p.click('#avatar-btn');
  await p.click('#btn-signout');
  await sleep(700);
  for (const s of ['.dialog-switch .btn-danger-solid', '#btn-confirm-yes']) if (await p.has(s)) { await p.click(s); break; }
  await p.wait(() => !window.FC.state.user, 40000, 'signed out');
}

async function ready(name, opts) {
  const p = person(name);
  await p.open(opts);
  await signIn(p);
  await p.tidy();
  return p;
}

const setSelect = (p, sel, v) => p.js(([s, val]) => {
  const el = document.querySelector(s);
  if (!el || !Array.from(el.options).some((o) => o.value === String(val) && !o.disabled)) return false;
  el.value = String(val);
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}, [sel, v]);

// Types into a field like a person: select all, type, leave the field with Tab.
async function typeIn(p, sel, text) {
  const f = p.page.locator(sel).first();
  await f.click({ timeout: 5000 });
  await p.page.keyboard.press('Control+A');
  await p.page.keyboard.press('Delete');
  if (text) await p.page.keyboard.type(text);
  await p.page.keyboard.press('Tab');
  await sleep(700);
}

async function share(p, kind = 'minipc', { price } = {}) {
  if (await p.state(new Function(`return !!window.FC.state.sharing.${kind}.enabled && !window.FC.state.sharing.${kind}.stoppingAt`))) return;
  await p.tidy();
  await p.go('rent', 'share-pc');
  if (price && kind === 'minipc') for (const x of ['core', 'ram', 'disk']) await typeIn(p, `#share-price-${x}`, String(price[x]));
  await p.click(`#share-${kind}-toggle`);
  await p.wait(() => !!document.querySelector('.dialog-host #btn-host-agree'), 15000, 'the host rules');
  await p.click('.dialog-host #btn-host-agree');
  await p.wait((k) => { const s = window.FC.state.sharing[k]; return s.enabled && !['busy', 'error'].includes(s.status?.kind); }, REAL_VM ? 600000 : 60000, `${kind} sharing to be on`, kind);
}

async function unshare(p, kind = 'minipc') {
  await p.js(async (k) => { if (window.FC.state.sharing[k].enabled) await window.fc.call('sharing.update', { kind: k, enabled: false }); }, kind);
}

const alias = async (name) => (await one('select alias from devices where owner = $1 order by created_at desc limit 1', [await uid(name)])).alias;

// The row of `host`'s offer on the Rent page.
async function findOffer(p, host, kind = 'minipc') {
  await p.tidy();
  await p.go('rent', 'market');
  if (kind === 'storage') await p.js(() => window.FC.goRent('storage'));
  else await p.click(kind === 'gpu' ? '#rent-cat-gpu' : '#rent-cat-cpu');
  const a = await alias(host.name);
  const offer = p.page.locator(`#rent-results .offer[data-kind="${kind}"]:not(.is-offline)`).filter({ has: p.page.locator('.market-host', { hasText: a }) });
  for (let i = 0; i < 15 && !(await offer.count()); i++) {
    await p.click('#rent-refresh').catch(() => {});
    await sleep(2000);
  }
  if (!(await offer.count())) {
    await p.see('FAIL-no-offer');
    throw new Error(`${host.name}'s offer (${kind}, ${a}) is not on ${p.name}'s Rent page`);
  }
  return offer.first();
}

// Writes down what the mouse really hits and which windows and messages come and go (for "the button did nothing").
const watchMouse = (p) => p.js(() => {
  if (window.uvSeen) {
    window.uvSeen.length = 0;
    return;
  }
  const seen = (window.uvSeen = []);
  const name = (e) => (e?.tagName ? `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}.${String(e.getAttribute('class') || '').trim().replace(/\s+/g, '.')}` : '?');
  const add = (what, e) => seen.push(`${Math.round(performance.now())} ${what} ${name(e)}`);
  for (const k of ['mousedown', 'mouseup', 'click']) document.addEventListener(k, (e) => add(k, e.target), true);
  for (const id of ['dialog-layer', 'toasts']) {
    new MutationObserver((list) => {
      for (const m of list) {
        for (const n of m.addedNodes) add(`${id} +`, n);
        for (const n of m.removedNodes) add(`${id} -`, n);
      }
    }).observe(document.getElementById(id), { childList: true });
  }
});

// Rents a PC from `host` on the Rent page. Returns the rental's id.
async function rentPc(p, host, { cores = 1, ram = 1, disk = 10, backup = true, look = false, act = 'rent', system = 'terminal', edition = 'desktop' } = {}) {
  const offer = await findOffer(p, host);
  if (look) await p.see('rent-page', { scroll: true });
  const before = await p.state(() => window.FC.state.rentals.map((r) => r.id));
  const btn = offer.locator(`[data-act="${act}"]`);
  await watchMouse(p);
  await btn.click({ timeout: 8000 });
  await p.wait(() => !!document.querySelector('#rent-confirm'), 6000, 'the Rent window').catch(async () => {
    const where = await btn.evaluate((b) => {
      const r = b.getBoundingClientRect();
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return { button: [r.x, r.y, r.width, r.height].map(Math.round), under: top ? `${top.tagName}.${top.className}` : 'nothing', toasts: document.querySelectorAll('#toasts .toast').length, dialogs: window.FC.dialogCount(), off: b.disabled, seen: window.uvSeen };
    });
    odd(`${p.name}: "Rent now" for ${host.name}'s PC did nothing: ${JSON.stringify(where)}, messages ${JSON.stringify(await p.toasts())}`);
    await p.see('rent-now-did-nothing');
    await p.page.mouse.move(400, 60);
    await sleep(3500);
    await btn.click({ timeout: 8000 });
    await p.wait(() => !!document.querySelector('#rent-confirm'), 9000, 'the Rent window');
  });
  if (look) await p.see('rent-window');
  await setSelect(p, '#rent-cores', cores);
  await setSelect(p, '#rent-ram', ram);
  await setSelect(p, '#rent-disk', disk);
  if (!backup && await p.js(() => document.querySelector('#rent-backup')?.checked)) await p.click('label[for="rent-backup"]');
  if (await p.has(`label[for="rent-os-${system}"]`)) await p.click(`label[for="rent-os-${system}"]`);
  else if (system !== 'terminal') throw new Error(`${system} can't be picked: ${await p.text('.dialog-rent')}`);
  if (look) await p.see('rent-window-changed');
  await p.click('#rent-confirm');
  if (system !== 'terminal') {
    await p.wait(() => !!document.querySelector('#edition-pick'), 15000, 'Desktop or Server');
    if (look) await p.see('desktop-or-server');
    info(`Desktop or Server: ${await p.text('#edition-pick')}`);
    await p.click(`#edition-${edition}`);
    await sleep(400);
  }
  await p.wait(() => ['#btn-rules-agree', '#reason-skip'].some((s) => document.querySelector(s)?.getClientRects().length > 0), 15000, 'the rules');
  if (await p.has('#reason-skip')) await p.click('#reason-skip');
  await p.wait(() => !!document.querySelector('#btn-rules-agree'), 15000, 'the rules');
  if (look) await p.see('rules-before-renting');
  await p.js(() => { window.uvTold.length = 0; });
  await p.click('#btn-rules-agree');
  return p.wait((old) => window.FC.state.rentals.find((r) => !old.includes(r.id) && r.kind === 'minipc')?.id, 30000, 'the new rental', before)
    .catch(async (e) => { throw new Error(`${e.message}; messages meanwhile: ${JSON.stringify(await p.js(() => window.uvTold))}`); });
}

const active = (p, id, ms = REAL_VM ? 600000 : 90000) => p.wait((i) => window.FC.state.rentals.find((r) => r.id === i)?.state === 'active', ms, 'the PC to be ready', id);

// Closes the "Starting your computer" windows and the terminal that opens by itself.
async function settleStart(p) {
  for (const end = Date.now() + 12000; Date.now() < end; await sleep(400)) {
    if (await p.has('#terminal-layer')) {
      await p.click('#term-close').catch(() => {});
      return true;
    }
  }
  return false;
}

async function endAll(p) {
  await p.js(async () => {
    for (const r of window.FC.state.rentals) if (!['ended', 'out_of_credit', 'denied'].includes(r.state)) await window.fc.call('rental.end', { rentalId: r.id }).catch(() => {});
    if (window.FC.state.cart?.items?.length) await window.fc.call('cart.clear').catch(() => {});
  });
  await p.wait(() => !window.FC.state.rentals.some((r) => !['ended', 'out_of_credit', 'denied'].includes(r.state)), 30000, 'all rentals to be over');
}

// What one card on the Rented page says now.
const card = (p, key) => p.js((k) => {
  const el = document.querySelector(`#rented-list > .rented-card[data-key="${k}"]`);
  if (!el) return null;
  const t = (s) => Array.from(el.querySelectorAll(s)).filter((e) => e.getClientRects().length > 0).map((e) => e.innerText.replace(/\s+/g, ' ').trim());
  return {
    flow: el.dataset.flow, backup: el.dataset.backup, copy: el.dataset.copy, title: t('.rented-title')[0], text: t('.rented-text').join(' / '), label: t('.rented-label').join(' / '),
    clock: t('.rented-clock').join(' '), price: t('.rented-price').join(' / '), names: t('.rented-name').join(' / '), roles: t('.rented-role').join(' / '), chips: t('.rented-chip').join(' / '),
    link: t('.rented-link-text').join(' / '), copyText: t('.rented-copy').join(' / '), timer: t('.rented-timer').join(' '), backupPrice: t('.rented-backup-price').join(' / '),
    none: t('.rented-none-title, .rented-none-text').join(' / '), steps: t('.rented-step-text, .rented-step-sub').join(' / '), ask: t('.rented-ask').join(' / '), all: el.innerText.replace(/\s+/g, ' ').trim(),
  };
}, key);

// Watches a card (without its running clocks) and writes down every change, until `done` says stop.
async function follow(p, key, ms, done) {
  const list = [];
  let last = '';
  const from = Date.now();
  for (; Date.now() - from < ms; await sleep(400)) {
    const c = await card(p, key).catch(() => null);
    const sig = c ? [c.flow, c.backup, c.title, c.text, c.label, c.price, c.names, c.link, c.none, c.steps, c.ask].join(' | ') : '(no card)';
    if (sig !== last) {
      last = sig;
      list.push({ s: Math.round((Date.now() - from) / 100) / 10, sig, clock: c?.clock });
      info(`${p.name} sees after ${((Date.now() - from) / 1000).toFixed(1)} s: ${sig} [clock ${c?.clock || '-'}]`);
    }
    if (done && await done(c)) return { ok: true, list };
  }
  return { ok: false, list };
}

const seconds = (clock) => { // "1 h 02 min 05 s", "02:05", "0:01:02:05" -> seconds
  const s = String(clock || '');
  if (/:/.test(s)) return (s.match(/\d+/g) || []).map(Number).reduce((a, b) => a * 60 + b, 0);
  let n = 0;
  for (const [, v, u] of s.matchAll(/(\d+)\s*([a-z]+)/gi)) n += Number(v) * (/^d/i.test(u) ? 86400 : /^h/i.test(u) ? 3600 : /^m/i.test(u) ? 60 : 1);
  return n;
};

// ---------------------------------------------------------------- press everything once
const signature = (p) => p.js(() => {
  const vis = (e) => e.getClientRects().length > 0;
  const inputs = Array.from(document.querySelectorAll('input, select, textarea')).filter(vis).map((e) => (/checkbox|radio/.test(e.type) ? e.checked : e.value));
  const aria = Array.from(document.querySelectorAll('[aria-checked], [aria-pressed], [aria-expanded], [aria-selected], details')).filter(vis)
    .map((e) => `${e.getAttribute('aria-checked')}${e.getAttribute('aria-pressed')}${e.getAttribute('aria-expanded')}${e.getAttribute('aria-selected')}${e.open || ''}`);
  return [document.body.dataset.tab, document.body.innerText.replace(/\d+/g, '#'), JSON.stringify(inputs), aria.join(), Math.round((document.getElementById('panels')?.scrollTop || 0) / 40)].join('\u00a6');
});
const controls = (p, scope) => p.js((sc) => {
  const vis = (e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const root = Array.from(document.querySelectorAll(sc)).filter((e) => vis(e) && !e.closest('.leaving')).pop();
  if (!root) return [];
  const seen = {};
  return Array.from(root.querySelectorAll('button, a[href], [role="button"], [role="switch"], [role="tab"], summary, label')).filter(vis).map((e) => {
    const label = (e.innerText || e.getAttribute('aria-label') || e.title || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const base = e.id ? `#${e.id}` : e.htmlFor ? `label[for="${e.htmlFor}"]` : `${e.tagName}.${String(e.className).split(' ')[0]}|${e.dataset.act || ''}|${label}`;
    const n = seen[base] = (seen[base] ?? -1) + 1;
    e.dataset.uv = `${base}@${n}`;
    return { key: e.dataset.uv, label, off: !!e.disabled || e.getAttribute('aria-disabled') === 'true', title: e.title || '' };
  });
}, scope);

// Goes to the view, presses one control, looks what changed, and starts over for the next one.
async function pressAll(p, where, scope, goThere, { skip = null } = {}) {
  await goThere();
  const list = await controls(p, scope);
  let pressed = 0;
  for (const c of list) {
    if (NEVER.test(c.key) || (skip && skip.test(`${c.key} ${c.label}`))) continue;
    if (c.off) {
      note('text', `${where}: "${c.label || c.key}" is off${c.title ? ` (${c.title})` : ''}`);
      continue;
    }
    await goThere();
    await controls(p, scope); // the page may have painted itself again
    const before = await signature(p);
    await p.outside();
    const loc = p.page.locator(`[data-uv=${JSON.stringify(c.key)}]`).first();
    try {
      await loc.click({ timeout: 2500 });
    } catch (e) {
      if (await loc.count()) odd(`${where}: "${c.label || c.key}" can't be pressed (${/intercepts/.test(e.message) ? 'something covers it' : oneLine(e.message).slice(0, 80)})`);
      continue;
    }
    pressed++;
    await sleep(550);
    const after = await signature(p);
    const out = await p.outside();
    const did = [...out.opened.map((x) => `opens ${x}`), ...out.asked.map((x) => `asks: ${x}`), ...out.boxes, ...out.balloons];
    const dialog = await p.text('.dialog-backdrop:not(.leaving) .dialog .dialog-title');
    const toast = (await p.toasts()).join(' / ');
    if (before === after && !did.length) odd(`${where}: "${c.label || c.key}" does nothing one can see`);
    else note('text', `${where}: "${c.label || c.key}" -> ${[dialog && `window "${dialog}"`, toast && `message "${toast}"`, ...did].filter(Boolean).join('; ') || 'the page changed'}`);
    if (!(await p.tidy())) odd(`${where}: after "${c.label || c.key}" the window can't be closed with Escape`);
  }
  await p.tidy();
  ok(`${where}: pressed ${pressed} of ${list.length} buttons and switches`);
}

// ---------------------------------------------------------------- the parts
const parts = {};

// 1. First start: Terms, age, sign in, 200 credits, the main pages, everything pressed once
parts.first = async () => {
  const rita = person('Rita');
  await rita.open({ firstTime: true });
  await rita.see('first-start');
  for (const t of ['rent', 'cart', 'mystuff', 'rented', 'home']) {
    await rita.go(t);
    await rita.see(`signed-out-${t}`);
  }
  await rita.go('rent', 'share-pc');
  await rita.see('signed-out-share');
  await rita.click('#share-minipc-toggle');
  await rita.see('signed-out-share-pressed');
  await rita.tidy();
  await rita.click('#btn-wallet');
  await rita.see('signed-out-wallet');
  await rita.tidy();
  await signIn(rita, 'Rita', { look: true });
  await rita.tidy();
  const credits = await rita.state(() => window.FC.state.user.credits);
  check(credits === 200, 'a new person gets 200 credits', String(credits));
  check(/200/.test(await rita.text('#credits-pill')), 'the credits stand next to the name', await rita.text('#credits-pill'));
  for (const t of ['home', 'rent', 'cart', 'mystuff', 'rented']) {
    await rita.go(t);
    await rita.see(`new-${t}`, { scroll: true });
  }
  await rita.go('rent', 'share-pc');
  await rita.see('new-share', { scroll: true });
  await rita.click('#btn-wallet');
  await rita.see('new-wallet');
  await rita.tidy();
  await rita.click('#btn-settings');
  await rita.see('new-settings');
  await rita.tidy();
  await rita.click('#btn-help');
  await rita.see('new-help');
  await rita.tidy();
  await rita.click('#avatar-btn');
  await rita.see('new-account-menu');
  await rita.tidy();
};

parts.press = async () => {
  const rita = await ready('Rita');
  const at = (tab, view) => async () => { await rita.tidy(); await rita.go(tab, view); };
  for (const t of ['home', 'cart', 'mystuff', 'rented']) await pressAll(rita, `page ${t}`, `#panel-${t}`, at(t));
  await pressAll(rita, 'page rent', '#panel-rent', at('rent', 'market'));
  await pressAll(rita, 'page share', '#panel-rent', at('rent', 'share-pc'), { skip: /rent-view|rent-pane/ });
  for (const [name, btn] of [['wallet', '#btn-wallet'], ['settings', '#btn-settings'], ['help', '#btn-help']]) {
    await pressAll(rita, `window ${name}`, '.dialog-backdrop .dialog', async () => { await rita.tidy(); await rita.click(btn); await sleep(500); });
  }
  await pressAll(rita, 'account menu', '#account-menu', async () => { await rita.tidy(); await rita.click('#avatar-btn'); await sleep(300); });
};

// 2. Sharing: rules, price, amount, off and on again, limits, nonsense
parts.share = async () => {
  const p = await ready('Hanna');
  await p.go('rent', 'share-pc');
  await p.see('before', { scroll: true });
  await p.click('#share-minipc-toggle');
  await p.wait(() => !!document.querySelector('.dialog-host #btn-host-agree'), 15000, 'the host rules');
  await p.see('host-rules');
  await p.click('#btn-host-cancel');
  await sleep(500);
  check(!(await p.state(() => window.FC.state.sharing.minipc.enabled)), 'Cancel in the host rules leaves sharing off');
  const nonsense = ['abc', '0', '-5', '999999999', '1e9', '1,5', '1.23456789', '', '  2  ', '0.0001'];
  const fields = [['#share-price-core', 'cpuCoreHour'], ['#share-price-ram', 'ramGbHour'], ['#share-price-disk', 'diskGbDay'], ['#share-price-storage', 'storageGb'], ['#share-storage-gb', 'gb'], ['#share-price-gpu', 'gpuHour']];
  const read = (sel) => p.js((s) => {
    const el = document.querySelector(s);
    const box = el.closest('.field, .price-field, .row, .setting, .share-row') || el.parentElement.parentElement;
    return { value: el.value, bad: el.getAttribute('aria-invalid'), near: box.innerText.replace(/\s+/g, ' ').trim().slice(0, 160) };
  }, sel);
  for (const [sel, key] of fields) {
    if (!(await p.has(sel))) {
      info(`${sel} is not on the page`);
      continue;
    }
    const good = await read(sel);
    info(`${key}: first shows "${good.value}" (${good.near})`);
    for (const v of nonsense) {
      await typeIn(p, sel, v);
      const r = await read(sel);
      const st = await p.state(() => JSON.parse(JSON.stringify(window.FC.state.sharing)));
      const real = key === 'gb' ? st.storage.gb : JSON.stringify(st.storage.prices && key === 'storageGb' ? st.storage.prices : key === 'gpuHour' ? st.gpu.prices : st.minipc.prices);
      info(`${key}: typed "${v}" -> shows "${r.value}"${r.bad === 'true' ? ' (red)' : ''}, saved ${real}, text "${r.near}", messages ${JSON.stringify(await p.toasts())}`);
      if (/^(abc|-5|)$/.test(v) || v === '999999999') await p.see(`${key}-${v || 'empty'}`, { both: false });
    }
    await typeIn(p, sel, good.value);
  }
  for (const sel of ['#share-cores', '#share-ram', '#share-disk', '#share-people']) {
    const o = await p.js((s) => { const e = document.querySelector(s); return { value: e.value, options: Array.from(e.options).map((x) => x.text + (x.disabled ? ' (off)' : '')) }; }, sel);
    info(`${sel}: ${o.value} of ${o.options.join(', ')}`);
  }
  await share(p, 'minipc');
  await p.see('sharing-on', { scroll: true });
  const most = await p.js(() => { const e = document.querySelector('#share-cores'); return Array.from(e.options).filter((o) => !o.disabled).pop().value; });
  await setSelect(p, '#share-cores', most);
  await setSelect(p, '#share-people', 4);
  await sleep(1500);
  await p.see('sharing-on-most');
  const kept = await p.state(() => { const s = window.FC.state.sharing.minipc; return [s.cores, s.ramGb, s.diskGb, s.slots, JSON.stringify(s.prices)].join(); });
  await p.click('#share-minipc-toggle');
  await p.wait(() => !window.FC.state.sharing.minipc.enabled, 15000, 'sharing to be off');
  await p.see('sharing-off-again');
  await share(p, 'minipc');
  const again = await p.state(() => { const s = window.FC.state.sharing.minipc; return [s.cores, s.ramGb, s.diskGb, s.slots, JSON.stringify(s.prices)].join(); });
  check(kept === again, 'amounts and prices stay after switching off and on again', `${kept} -> ${again}`);
  await share(p, 'storage');
  await p.see('storage-on', { scroll: true });
  await unshare(p, 'storage');
  await unshare(p, 'minipc');
  await setSelect(p, '#share-cores', 4);
  await setSelect(p, '#share-people', 1);
};

// 3. Rent a PC, use it, a second one at the same time
parts.rent = async () => {
  const hanna = await ready('Hanna');
  const ben = await ready('Ben');
  const rita = await ready('Rita');
  await setSelectOnShare(hanna, 2);
  await setSelectOnShare(ben, 2);
  await share(hanna);
  await share(ben);
  await hubUpLong();
  const id = await rentPc(rita, hanna, { look: true });
  await sleep(700);
  await rita.see('starting');
  const boot = rita.app.windows().find((w) => /boot\.html/.test(w.url()));
  if (boot) await rita.see('starting-window', { page: boot });
  else odd('no "Starting your computer" window opened');
  await active(rita, id);
  if (boot && !boot.isClosed()) await rita.see('ready-window', { page: boot });
  const opened = await rita.wait(() => document.querySelector('#terminal-layer')?.getClientRects().length > 0, 20000, 'the terminal to open by itself').catch(() => false);
  if (!opened) await rita.click('#mystuff-rentals [data-act="terminal"]');
  await rita.wait(() => /\$ ?$/m.test(window.FC.terminalText()), 60000, 'a prompt');
  await rita.page.locator('#term-host .xterm-helper-textarea').focus();
  await rita.page.keyboard.type('echo hello $((20+22))\n', { delay: 15 });
  await rita.wait(() => /hello 42/.test(window.FC.terminalText()), 30000, 'the answer in the terminal');
  await rita.see('terminal');
  await rita.click('#term-close');
  await sleep(800);
  await rita.go('mystuff');
  await rita.see('mystuff-one-pc', { scroll: true });
  await hanna.go('mystuff');
  await hanna.see('host-mystuff', { scroll: true });
  await hanna.go('home');
  await hanna.see('host-home');
  await hanna.go('rent', 'share-pc');
  await hanna.see('host-share-in-use', { scroll: true });
  const id2 = await rentPc(rita, ben, { backup: false });
  await active(rita, id2);
  await settleStart(rita);
  await rita.tidy();
  await rita.go('mystuff');
  await rita.see('mystuff-two-pcs', { scroll: true });
  world.rentals = [id, id2];
};

const world = { rentals: [] };
async function setSelectOnShare(p, cores) {
  if (await p.state(() => window.FC.state.sharing.minipc.enabled)) return;
  await p.go('rent', 'share-pc');
  await setSelect(p, '#share-cores', cores);
  await sleep(400);
}

// A renter, a host and a backup host with one running PC. Used by the parts below.
async function trio({ hostName = 'Hanna', backupName = 'Ben', prices, calm = true } = {}) {
  const host = await ready(hostName);
  const back = backupName ? await ready(backupName) : null;
  const rita = await ready('Rita');
  await endAll(rita);
  for (const n of ['Hanna', 'Ben', 'Cleo']) if (people[n]?.app && n !== hostName && n !== backupName) await unshare(people[n]);
  await share(host);
  if (back) await share(back, 'minipc', { price: prices });
  await hubUpLong();
  await q("update profiles set credits_micro = 200000000 where id = $1", [await uid('Rita')]);
  const id = await rentPc(rita, host, { backup: true });
  await active(rita, id);
  await settleStart(rita);
  await rita.tidy();
  await rita.go('rented');
  if (back) {
    await rita.wait((i) => window.FC.state.rented.find((r) => r.id === i)?.backup?.name || window.FC.state.rented.find((r) => r.id === i)?.backup?.since, 90000, 'the backup PC', id);
    await back.wait((i) => window.FC.state.rented.some((r) => r.id === i && r.role === 'backup'), 60000, 'the backup job on the Rented page', id);
    await back.go('rented');
  }
  await host.tidy();
  await host.go('rented');
  if (calm) {
    // Until the hub knows that the PC runs, the pages still say "getting ready". How long does a person see that?
    const from = Date.now();
    await rita.wait((i) => window.FC.state.rented.find((r) => r.id === i)?.state === 'active', 120000, 'the Rented page to say that the PC runs', id);
    const real = await one('select extract(epoch from now() - ready_at)::int as s from rentals where id = $1', [id]);
    info(`the PC could be used for ${real.s} s before the Rented page said so (${Math.round((Date.now() - from) / 1000)} s after everybody was there)`);
  }
  return { host, back, rita, id };
}

// 3b. "Rent now" pressed soon after opening the page, again and again: its window must come every time
parts.again = async () => {
  const hanna = await ready('Hanna');
  const ben = await ready('Ben');
  const rita = await ready('Rita');
  await share(hanna);
  await share(ben);
  await attempt('"Rent now" soon after opening the page', async () => {
    const dead = [];
    for (let i = 0; i < 40; i++) {
      const host = i % 2 ? ben : hanna;
      const press = i % 4 < 2 ? 0 : 90; // a person holds the button for about 90 ms
      await rita.go(i % 3 ? 'home' : 'mystuff');
      const offer = await findOffer(rita, host);
      const row = await offer.evaluate((e) => Array.from(e.parentElement.children).indexOf(e) + 1);
      await sleep((i % 10) * 150);
      await watchMouse(rita);
      await offer.locator('[data-act="rent"]').click({ timeout: 8000, delay: press });
      let came = false;
      for (let k = 0; k < 12 && !came; k++) {
        await sleep(100);
        came = await rita.has('#rent-confirm');
      }
      if (!came) {
        dead.push(i);
        info(`press ${i}: no window. ${host.name}, row ${row}, ${(i % 10) * 150} ms after the list, held ${press} ms: ${JSON.stringify(await rita.js(() => window.uvSeen))} messages ${JSON.stringify(await rita.toasts())}`);
        await rita.see('rent-now-dead', { both: false });
      } else if (i < 2) info(`press ${i}, as it should be: ${JSON.stringify(await rita.js(() => window.uvSeen))}`);
      await rita.tidy();
    }
    check(!dead.length, '"Rent now" opened its window every time', `40 presses, dead: ${dead.join(', ') || 'none'}`);
  });
  // The same while things change: credits go down and up, the other host comes and goes, a rental has just ended.
  await attempt('"Rent now" while credits, hosts and rentals change', async () => {
    let heard = 0;
    const hear = () => { heard++; };
    rita.page.on('pageerror', hear);
    await rita.js(() => { setTimeout(() => { throw new Error('test: does the script hear program errors?'); }, 0); });
    await sleep(500);
    rita.page.off('pageerror', hear);
    check(heard === 1, 'the script hears program errors in the window (the ODD line above is this test)', String(heard));
    const id = await rentPc(rita, hanna, { backup: false });
    await active(rita, id);
    await settleStart(rita);
    let presses = 0;
    const dead = [];
    for (let round = 0; round < 6; round++) {
      await endAll(rita);
      await q('update profiles set credits_micro = $2 where id = $1', [await uid('Rita'), round % 2 ? 200000000 : 100000]);
      const hosts = round === 1 || round === 4 ? unshare(ben) : round === 2 || round === 5 ? share(ben) : null;
      const from = Date.now();
      while (Date.now() - from < 17000) {
        if (presses % 4 === 0) await rita.go('home');
        const offer = await findOffer(rita, hanna);
        await watchMouse(rita);
        await offer.locator('[data-act="rent"]').click({ timeout: 8000 });
        presses++;
        let came = false;
        for (let k = 0; k < 15 && !came; k++) {
          await sleep(60);
          came = await rita.has('#rent-confirm');
        }
        if (!came) {
          dead.push(presses);
          info(`press ${presses} in round ${round}, ${Date.now() - from} ms after the change: no window: ${JSON.stringify(await rita.js(() => ({ seen: window.uvSeen, told: window.uvTold.slice(-3), dialogs: window.FC.dialogCount(), credits: window.FC.state.user?.credits, active: document.activeElement?.className })))}`);
          await rita.see('rent-now-dead', { both: false });
        }
        await rita.tidy();
      }
      if (hosts) await hosts;
    }
    check(!dead.length, '"Rent now" opened its window every time while things changed', `${presses} presses, dead: ${dead.join(', ') || 'none'}`);
  });
};

// 4. The Rented page for all three people
parts.rented = async () => {
  const { host, back, rita, id } = await trio();
  await sleep(1500);
  for (const [p, role] of [[rita, 'renter'], [host, 'host'], [back, 'backup']]) {
    const c = await card(p, `${role}:${id}`);
    check(!!c, `${p.name} has a card as ${role}`);
    if (!c) continue;
    info(`${p.name} (${role}): ${c.all}`);
    await p.see(`rented-as-${role}`, { scroll: true });
    if (role !== 'backup') {
      const a = seconds((await card(p, `${role}:${id}`)).clock);
      await sleep(5000);
      const b = seconds((await card(p, `${role}:${id}`)).clock);
      check(b - a >= 4 && b - a <= 7, `${p.name}: the clock really runs`, `${a} -> ${b} seconds in 5 s`);
      const real = await one('select extract(epoch from now() - ready_at)::int as s from rentals where id = $1', [id]);
      check(Math.abs(real.s - b) <= 4, `${p.name}: the clock is right`, `shows ${b} s, really ${real.s} s`);
    }
  }
  await rita.go('home');
  await sleep(6000);
  await rita.go('rented');
  await sleep(500);
  const c = await card(rita, `renter:${id}`);
  const real = await one('select extract(epoch from now() - ready_at)::int as s from rentals where id = $1', [id]);
  check(Math.abs(real.s - seconds(c.clock)) <= 4, 'the clock is right after leaving the page and coming back', `shows ${c.clock}, really ${real.s} s`);
  check(!(await rita.has('.is-moving, .rented-ghost')), 'no moving picture is played again after coming back');
  const row = await one('select prices, spec, charged_micro::text as c, backup_ok_at from rentals where id = $1', [id]);
  info(`the hub: prices ${JSON.stringify(row.prices)}, size ${JSON.stringify(row.spec)}, charged ${Number(row.c) / 1e6}; the page says "${c.price}"`);
  const list = await rita.state(() => ({ rated: window.FC.state.rented, rentals: window.FC.state.rentals.map((r) => ({ id: r.id, ratePerHour: r.ratePerHour, state: r.state, spent: r.spentCredits ?? r.spent })) }));
  info(`state for the price: ${JSON.stringify(list.rentals)}`);
  await endAll(rita);
  await sleep(1500);
  await rita.see('rented-empty');
  await host.wait(() => !window.FC.state.rented.length, 40000, 'the host\'s Rented page to be empty');
  await host.see('rented-empty-host');
};

// 5. The host goes away
parts.move = async () => {
  const cases = {
    async 'internet lost'(t) {
      t.host.cable.cut();
      await q("update devices set last_seen = now() - interval '10 minutes' where owner = $1", [await uid(t.host.name)]);
    },
    async 'app closed'(t) {
      await t.host.quit();
    },
    async 'I have to go'(t) {
      await t.host.go('rent', 'share-pc');
      await t.host.click('#share-minipc-toggle');
      await t.host.wait(() => !!document.querySelector('#stop-notice-30'), 15000, 'the question when to stop');
      await t.host.see('when-to-stop');
      await t.host.click('#stop-notice-30');
      await t.rita.wait((i) => !!window.FC.state.rentals.find((r) => r.id === i)?.quitAt, 60000, 'the notice at the renter', t.id);
      await t.rita.see('host-gave-notice');
      await t.rita.go('mystuff');
      await t.rita.see('host-gave-notice-mystuff');
      await t.rita.go('rented');
      await t.host.go('rented');
      await t.host.see('host-leaving-rented');
      await sleep(3000);
      await q("update rentals set quit_notice_at = now() - interval '30 minutes', quit_at = now() - interval '1 second' where id = $1", [t.id]);
    },
  };
  for (const [name, leave] of Object.entries(cases)) {
    await attempt(`the host goes: ${name}`, async () => {
      const t = await trio();
      const key = `renter:${t.id}`;
      const before = await card(t.rita, key);
      info(`before: ${before.all}`);
      const watchBen = follow(t.back, `backup:${t.id}`, 100000, (c) => !c);
      await leave(t);
      const r = await follow(t.rita, key, 150000, async () => (await t.rita.state(new Function(`const r = window.FC.state.rented.find((x) => x.id === '${t.id}'); return !!r && r.state === 'active' && r.switches.length > 0;`))));
      check(r.ok, `the backup took over (${name})`);
      await t.rita.see(`after-move-${name}`, { scroll: true });
      await sleep(2500);
      const after = await card(t.rita, key);
      info(`after: ${after?.all}`);
      const real = await one('select extract(epoch from now() - ready_at)::int as s, state from rentals where id = $1', [t.id]);
      info(`clock after the move: page "${after?.clock}", hub ${real.s} s since ready, state ${real.state}`);
      await watchBen;
      await t.back.see(`new-host-${name}`, { scroll: true });
      await t.rita.go('mystuff');
      await t.rita.see(`after-move-mystuff-${name}`, { scroll: true });
      if (await t.rita.has('#mystuff-rentals [data-act="terminal"]')) {
        await t.rita.click('#mystuff-rentals [data-act="terminal"]');
        const typed = await t.rita.wait(() => /\$ ?$/m.test(window.FC.terminalText()), 60000, 'a prompt on the new PC').catch((e) => e);
        check(!(typed instanceof Error), `the PC can be used after the move (${name})`, String(typed.message || ''));
      }
      await t.rita.tidy();
      await endAll(t.rita);
    });
    const h = person('Hanna');
    h.cable.plug();
    if (!h.app) await ready('Hanna');
    else {
      await h.wait(() => window.FC.state.hub.connected, 60000, 'the internet to be back').catch((e) => odd(e.message));
      await h.go('rent', 'share-pc').catch(() => {});
      await h.see(`old-host-back-${name}`);
    }
  }
  await attempt('the host goes: no backup PC at all', async () => {
    const t = await trio({ backupName: null });
    await unshare(await ready('Ben'));
    await t.rita.see('no-backup-searching');
    t.host.cable.cut();
    await q("update devices set last_seen = now() - interval '10 minutes' where owner = $1", [await uid(t.host.name)]);
    await follow(t.rita, `renter:${t.id}`, 60000, (c) => !c);
    await t.rita.see('no-backup-host-gone');
    await t.rita.go('mystuff');
    await t.rita.see('no-backup-host-gone-mystuff', { scroll: true });
    t.host.cable.plug();
    await endAll(t.rita);
  });
};

// 5b. The only backup PC is much dearer: the question with yes, no and no answer
parts.dear = async () => {
  for (const answer of ['yes', 'no', 'none']) {
    await attempt(`a dearer backup PC, answer ${answer}`, async () => {
      const t = await trio({ backupName: 'Cleo', prices: { core: 3, ram: 2, disk: 1 } });
      const key = `renter:${t.id}`;
      if (answer === 'yes') {
        info(`before: ${(await card(t.rita, key)).all}`);
        await t.rita.see('dear-backup-waiting', { scroll: true });
      }
      const page = answer === 'no' ? 'home' : 'rented'; // the question must find the person on other pages too
      await t.rita.go(page);
      t.host.cable.cut();
      await q("update devices set last_seen = now() - interval '10 minutes' where owner = $1", [await uid(t.host.name)]);
      await t.rita.wait((i) => !!window.FC.state.rented.find((r) => r.id === i)?.ask, 120000, 'the price question', t.id);
      await sleep(800);
      await t.rita.see(`dear-question-${page}`);
      await t.back.go('rented');
      await sleep(800);
      await t.back.see('dear-new-host-waits');
      const ask = await t.rita.state(new Function(`return window.FC.state.rented.find((r) => r.id === '${t.id}').ask`));
      const row = async () => one('select state, charged_micro::text as c, prices, price_ask_micro::text as ask, end_reason from rentals where id = $1', [t.id]);
      const r0 = await row();
      info(`the question: ${JSON.stringify(ask)}; hub ${JSON.stringify(r0)}`);
      if (answer === 'yes') {
        await t.rita.click('.rented-ask button');
        await follow(t.rita, key, 90000, async (c) => c && !c.ask && c.flow === 'on');
        await t.rita.see('dear-accepted', { scroll: true });
        info(`after yes: ${(await card(t.rita, key))?.all}`);
      } else if (answer === 'no') {
        await t.rita.click('#btn-ask-stop');
        await sleep(1200);
        if (await t.rita.has('#btn-confirm-yes')) {
          await t.rita.see('dear-refuse-sure');
          await t.rita.click('#btn-confirm-yes');
        }
        await t.rita.wait((i) => !window.FC.state.rented.some((r) => r.id === i), 40000, 'the rental to end after "Stop"', t.id);
        await sleep(1000);
        await t.rita.see('dear-refused');
        await t.rita.tidy();
        await t.rita.go('mystuff');
        await t.rita.see('dear-refused-mystuff');
      } else {
        await q("update rentals set started_at = started_at - interval '46 minutes', moved_at = now() - interval '46 minutes' where id = $1", [t.id]);
        await t.rita.wait((i) => !window.FC.state.rented.some((r) => r.id === i), 90000, 'the rental to end without an answer', t.id);
        await t.rita.see('dear-no-answer');
        await t.rita.go('mystuff');
        await t.rita.see('dear-no-answer-mystuff');
      }
      const r1 = await row();
      info(`hub at the end: ${JSON.stringify(r1)}`);
      if (answer !== 'yes') check(r1.c === r0.c, 'nothing was charged for the dearer PC', `${r0.c} -> ${r1.c}`);
      t.host.cable.plug();
      await endAll(t.rita);
    });
    person('Hanna').cable.plug();
  }
};

// 6. The backup host: turn over, leaving early, internet gone for a moment
parts.backup = async () => {
  const trust = async (n) => Number((await one('select trust_minipc as t from profiles where id = $1', [await uid(n)])).t);
  await attempt('the backup turn of 30 minutes ends', async () => {
    const t = await trio();
    const cleo = await ready('Cleo');
    await cleo.go('rent', 'share-pc');
    for (const x of ['core', 'ram', 'disk']) await typeIn(cleo, `#share-price-${x}`, { core: '1', ram: '0.5', disk: '0.2' }[x]);
    await share(cleo);
    const was = await trust('Ben');
    await q("update rentals set standby_since = now() - interval '31 minutes', standby_turn_at = now() - interval '31 minutes' where id = $1", [t.id]);
    await follow(t.back, `backup:${t.id}`, 150000, (c) => !c);
    await t.back.see('turn-over');
    check(await trust('Ben') === was, 'a finished turn costs no Trust Score', `${was} -> ${await trust('Ben')}`);
    await t.rita.see('turn-over-renter');
    const now = await one('select p.display_name as n from rentals r join devices d on d.id = r.standby_device join profiles p on p.id = d.owner where r.id = $1', [t.id]);
    check(now?.n === 'Cleo', 'the next PC became the backup', JSON.stringify(now));
    await endAll(t.rita);
    await unshare(cleo);
  });
  await q('update profiles set backup_strikes = 0');
  await q("update profiles set trust_minipc = 20 where id = $1", [await uid('Ben')]);
  const lost = [];
  for (const n of [1, 2, 3]) {
    await attempt(`the backup host leaves early (${n})`, async () => {
      const t = await trio();
      const was = await trust('Ben');
      await t.back.go('rent', 'share-pc');
      await t.back.click('#share-minipc-toggle');
      await sleep(900);
      const warned = await t.back.has('.dialog-backdrop');
      if (n !== 2) await t.back.see(`leave-early-${n}`);
      check(warned, 'a backup host is warned before leaving early');
      if (warned) {
        info(`the warning: ${await t.back.text('.dialog-backdrop:not(.leaving) .dialog')}`);
        const yes = ['#btn-confirm-yes', '#stop-notice-now', '.dialog-backdrop:not(.leaving) .btn-danger-solid', '.dialog-backdrop:not(.leaving) .btn-primary'];
        for (const s of yes) if (await t.back.has(s)) { await t.back.click(s); break; }
      }
      await t.back.wait(() => !window.FC.state.sharing.minipc.enabled, 20000, 'sharing to be off');
      await sleep(2500);
      lost.push(await trust('Ben') - was);
      await t.back.see(`left-early-${n}`, { both: false });
      await endAll(t.rita);
      await q("update backup_leaves set noticed_at = noticed_at - interval '20 minutes'"); // the next one is a new incident
    });
  }
  check(lost.join() === '-3,-3,-10', 'leaving early costs 3, 3 and then 10 Trust Score', lost.join());
  await attempt('the backup host is offline for under 5 minutes', async () => {
    const t = await trio();
    const was = await trust('Ben');
    t.back.cable.cut();
    await q("update devices set last_seen = now() - interval '3 minutes' where owner = $1", [await uid('Ben')]);
    await sleep(20000);
    await t.back.see('backup-offline');
    await t.rita.see('backup-offline-renter');
    t.back.cable.plug();
    await t.back.wait(() => window.FC.state.hub.connected, 60000, 'the internet to be back');
    await sleep(8000);
    await t.back.see('backup-back');
    check(await trust('Ben') === was, 'no Trust Score lost for a short break', `${was} -> ${await trust('Ben')}`);
    await endAll(t.rita);
  });
  await (await ready('Ben')).click('#btn-wallet');
  await people.Ben.see('trust-list');
  if (await people.Ben.has('#wallet-trust-details')) await people.Ben.click('#wallet-trust-details').catch(() => {});
  await people.Ben.see('trust-list-open');
  await people.Ben.tidy();
};

// 7. Stopping from every place; the credits must add up on both sides
parts.stop = async () => {
  const sums = async (id) => one(`select r.charged_micro::text as charged, r.state, r.end_reason,
      (select coalesce(-sum(delta_micro), 0)::text from ledger where rental_id = r.id and reason = 'rent') as paid,
      (select coalesce(sum(delta_micro), 0)::text from ledger where rental_id = r.id and reason = 'earn') as earned,
      (select coalesce(sum(delta_micro), 0)::text from ledger where rental_id = r.id and reason = 'earn_backup') as backup,
      (select coalesce(sum(cost_micro), 0)::text from usage_reports where rental_id = r.id) as reported from rentals r where r.id = $1`, [id]);
  const ways = {
    async 'My stuff'(t) {
      await t.rita.go('mystuff');
      await t.rita.click('#mystuff-rentals > [data-state="active"] [data-act="stop"], #mystuff-rentals > .computer [data-act="stop"]');
      await t.rita.see('stop-question');
      await t.rita.click('#btn-confirm-yes');
    },
    async 'stop now as host'(t) {
      await t.host.go('rent', 'share-pc');
      await t.host.click('#share-minipc-toggle');
      await t.host.click('#stop-notice-now');
      await sleep(1500);
      await t.host.see('host-stopped-now');
      await sleep(8000);
      await t.rita.go('mystuff');
      await t.rita.see('host-stopped-now-renter', { scroll: true });
      await endAll(t.rita);
    },
    async 'stop timer'(t) {
      await t.rita.go('mystuff');
      await t.rita.click('#mystuff-rentals [data-act="timer"]');
      await t.rita.see('stop-timer');
      await t.rita.click('#stop-timer-save');
      await sleep(1500);
      await t.rita.see('stop-timer-saved');
      await q("update rentals set stop_at = now() - interval '1 second' where id = $1", [t.id]);
    },
  };
  for (const [name, stop] of Object.entries(ways)) {
    await attempt(`stopping: ${name}`, async () => {
      await q('update profiles set credits_micro = 200000000 where id = $1', [await uid('Rita')]);
      const c0 = 200;
      const t = await trio();
      await q("update rentals set last_report = now() - interval '3 minutes', ready_at = now() - interval '4 minutes', started_at = now() - interval '5 minutes' where id = $1", [t.id]);
      await sleep(62000); // one real usage report
      await stop(t);
      await t.rita.wait((i) => !window.FC.state.rented.some((r) => r.id === i), 60000, 'the rental to be over', t.id);
      await sleep(3000);
      const s = await sums(t.id);
      const c1 = await creditsOf('Rita');
      info(`${name}: credits ${c0} -> ${c1}; ${JSON.stringify(s)}`);
      check(s.charged === s.paid, `${name}: what the PC cost is what was taken from the wallet`, JSON.stringify(s));
      check(Math.abs(c0 - c1 - Number(s.paid) / 1e6) < 1e-6 || Number(s.paid) === 0, `${name}: the wallet went down by exactly that`, `${c0} -> ${c1}, paid ${Number(s.paid) / 1e6}`);
      const shown = await t.rita.state(() => window.FC.state.user.credits);
      check(Math.abs(shown - c1) < 0.011, `${name}: the app shows the same credits as the hub`, `${shown} / ${c1}`);
      await t.rita.go('mystuff');
      await t.rita.see(`stopped-${name}`, { scroll: true });
    });
  }
  for (const n of ['Rita', 'Hanna']) {
    const p = await ready(n);
    await p.click('#btn-wallet');
    await sleep(1500);
    await p.see('wallet-list');
    await p.js(() => { const b = document.querySelector('.dialog-backdrop:not(.leaving) .dialog-body'); if (b) b.scrollTop = b.scrollHeight; });
    await p.see('wallet-list-end');
    await p.tidy();
  }
};

// 8. Trouble: credits run out, app closed during a rental, hub away, signing out, second PC
parts.trouble = async () => {
  await attempt('not enough credits to start', async () => {
    const hanna = await ready('Hanna');
    const rita = await ready('Rita');
    await endAll(rita);
    await share(hanna);
    await q('update profiles set credits_micro = 100000 where id = $1', [await uid('Rita')]);
    await rita.wait(() => window.FC.state.user.credits < 1, 40000, 'the small balance');
    await rentPc(rita, hanna).catch((e) => info(`with 0.1 credits: ${e.message}`));
    await rita.see('not-enough-credits');
    await rita.tidy();
    await q('update profiles set credits_micro = 200000000 where id = $1', [await uid('Rita')]);
    await endAll(rita);
    await rita.wait(() => window.FC.state.user.credits > 100, 40000, 'the credits to be back');
    await sleep(6000);
    info(`the credits are back, messages now: ${JSON.stringify(await rita.toasts())}`);
  });
  await attempt('credits run out while renting', async () => {
    const t = await trio();
    await q("update rentals set last_report = now() - interval '5 minutes', ready_at = now() - interval '6 minutes', started_at = now() - interval '7 minutes' where id = $1", [t.id]);
    await q('update profiles set credits_micro = 300 where id = $1', [await uid('Rita')]);
    await t.rita.wait(() => window.FC.state.user.credits < 1, 40000, 'the small balance');
    await t.rita.see('almost-no-credits');
    await t.rita.wait((i) => !window.FC.state.rented.some((r) => r.id === i), 150000, 'the PC to stop without credits', t.id);
    await t.rita.see('credits-gone');
    await t.rita.go('mystuff');
    await t.rita.see('credits-gone-mystuff', { scroll: true });
    const c = await creditsOf('Rita');
    check(c >= 0, 'the balance never goes below 0', String(c));
    await q('update profiles set credits_micro = 200000000 where id = $1', [await uid('Rita')]);
  });
  await attempt('the renter closes and opens the app', async () => {
    const t = await trio();
    await t.rita.quit();
    const st = await one('select state from rentals where id = $1', [t.id]);
    info(`after closing the app the rental is ${st.state}`);
    const rita = await ready('Rita');
    await rita.go('mystuff');
    await sleep(6000);
    await rita.see('reopened-mystuff', { scroll: true });
    await rita.go('rented');
    await rita.see('reopened-rented');
    await endAll(rita);
  });
  await attempt('the hub is gone for two minutes', async () => {
    const t = await trio();
    const all = [t.rita, t.host, t.back];
    for (const p of all) p.cable.cutHub();
    await sleep(25000);
    await t.rita.see('hub-gone-rented');
    await t.host.see('hub-gone-host');
    for (const tab of ['home', 'rent', 'mystuff', 'cart']) {
      await t.rita.go(tab);
      await t.rita.see(`hub-gone-${tab}`);
    }
    await sleep(95000);
    for (const p of all) p.cable.plug();
    await t.rita.go('rented');
    await t.rita.wait(() => window.FC.state.hub.connected, 60000, 'the hub to be back');
    await sleep(20000);
    await t.rita.see('hub-back-rented');
    await t.host.see('hub-back-host');
    const r = await one('select state, (select count(*)::int from rental_switches s where s.rental_id = r.id) as moves from rentals r where id = $1', [t.id]);
    check(r.state === 'active' && r.moves === 0, 'the rental goes on after the hub was away', JSON.stringify(r));
    await endAll(t.rita);
  });
  await attempt('signing out during a rental and during a share', async () => {
    const t = await trio();
    await t.rita.click('#avatar-btn');
    await t.rita.click('#btn-signout');
    await sleep(700);
    await t.rita.see('sign-out-while-renting');
    for (const s of ['.dialog-switch .btn-danger-solid', '#btn-confirm-yes']) if (await t.rita.has(s)) { await t.rita.click(s); break; }
    await t.rita.wait(() => !window.FC.state.user, 40000, 'signed out');
    t.rita.wasIn = false;
    await t.rita.see('signed-out-after-renting');
    await sleep(3000);
    const r = await one('select state, end_reason from rentals where id = $1', [t.id]);
    check(r.state === 'ended', 'signing out ends the rental', JSON.stringify(r));
    await t.host.click('#avatar-btn');
    await t.host.see('host-account-menu');
    await t.host.click('#btn-signout');
    await sleep(700);
    await t.host.see('sign-out-while-sharing');
    for (const s of ['.dialog-switch .btn-danger-solid', '#btn-confirm-yes']) if (await t.host.has(s)) { await t.host.click(s); break; }
    await t.host.wait(() => !window.FC.state.user, 40000, 'signed out').catch((e) => odd(e.message));
    t.host.wasIn = false;
    const o = await one('select count(*)::int as n from offers o join devices d on d.id = o.device_id where d.owner = $1 and o.active', [await uid('Hanna')]);
    check(o.n === 0, 'signing out stops sharing', JSON.stringify(o));
    await signIn(t.host, 'Zoe');
    await t.host.see('another-person-on-this-pc');
    await t.host.go('rented');
    await t.host.see('another-person-rented');
    await t.host.go('rent', 'share-pc');
    await t.host.see('another-person-share');
    info(`Zoe on Hanna's PC has ${await t.host.state(() => window.FC.state.user.credits)} credits`);
    const zoeName = await t.host.state(() => window.FC.state.user.alias);
    await signOut(t.host);
    t.host.wasIn = false;
    await signIn(t.host, 'Hanna');
    const back = await t.host.state(() => ({ name: window.FC.state.user.name, alias: window.FC.state.user.alias, credits: window.FC.state.user.credits, prices: window.FC.state.sharing.minipc.prices, on: window.FC.state.sharing.minipc.enabled }));
    check(back.name === 'Hanna' && back.alias === await alias('Hanna') && back.alias !== zoeName, 'Hanna gets her own account, name and settings back on her PC', JSON.stringify(back));
    await t.host.go('rent', 'share-pc');
    await t.host.see('first-person-back-share');
  });
  await attempt('the same account on two PCs', async () => {
    const cleo = await ready('Cleo');
    const ben = await ready('Ben');
    const rita = await ready('Rita');
    await share(ben);
    const id = await rentPc(rita, ben, { backup: false });
    await active(rita, id);
    await settleStart(rita);
    await cleo.tidy();
    await cleo.click('#avatar-btn');
    await cleo.click('#btn-add-account');
    await sleep(500);
    await cleo.see('add-account');
    if (await cleo.has('#btn-add-account-test')) await cleo.click('#btn-add-account-test');
    await cleo.page.locator('#test-login-name').fill('Rita');
    await cleo.click('#btn-test-login-go');
    await sleep(1500);
    if (await cleo.has('.dialog-terms #btn-terms-agree')) {
      await cleo.click('label[for="terms-age-adult"]');
      await cleo.click('#btn-terms-agree');
    }
    await cleo.wait(() => window.FC.state.user?.name === 'Rita', 40000, 'Rita on the second PC');
    await cleo.see('second-pc-home');
    await cleo.go('rented');
    await sleep(2000);
    await cleo.see('second-pc-rented');
    await cleo.go('mystuff');
    await cleo.see('second-pc-mystuff', { scroll: true });
    await rita.go('rented');
    await rita.see('first-pc-rented');
    if (await cleo.has('#terminal-layer')) odd('the second PC opened a terminal by itself');
    // the buttons of this rental on the second PC
    for (const act of ['terminal', 'stop']) {
      const b = cleo.page.locator(`#mystuff-rentals > .rental[data-key="${id}"] [data-act="${act}"]`).first();
      const there = await b.count();
      info(`second PC, button "${act}": ${there ? (await b.isDisabled() ? 'off' : 'on') : 'not there'}`);
      if (act === 'terminal' && there && !(await b.isDisabled())) {
        await b.click().catch((e) => info(oneLine(e.message)));
        await sleep(4000);
        await cleo.see('second-pc-terminal');
        info(`terminal on the second PC: ${JSON.stringify({ open: await cleo.has('#terminal-layer'), text: (await cleo.text('#terminal-layer')).slice(0, 300), messages: await cleo.toasts() })}`);
        await cleo.click('#term-close').catch(() => {});
      }
    }
    await endAll(rita);
    await sleep(2500);
    await cleo.see('second-pc-after-stop');
    // back to the first account on this PC
    await cleo.tidy();
    await cleo.click('#avatar-btn');
    await cleo.see('second-pc-account-menu');
    const row = cleo.page.locator('#account-switch-list .account-switch-row', { hasText: 'Cleo' }).first();
    if (await row.count()) await row.click();
    else odd('the first account is not in the account menu any more');
    await sleep(700);
    for (const s of ['.dialog-switch .btn-danger-solid', '.dialog-switch .btn-primary', '#btn-confirm-yes']) if (await cleo.has(s)) { await cleo.see('switch-back-question'); await cleo.click(s); break; }
    check(await cleo.wait(() => window.FC.state.user?.name === 'Cleo', 40000, 'Cleo again').then(() => true, () => false), 'switching back to the first account works');
    await cleo.see('second-pc-switched-back');
  });
};

// 9. Friends, storage, settings, help
parts.rest = async () => {
  await attempt('free for a friend', async () => {
    const hanna = await ready('Hanna');
    const rita = await ready('Rita');
    await endAll(rita);
    await unshare(hanna);
    await rita.click('#btn-settings');
    await rita.see('settings');
    if (await rita.has('#set-public-name') || await rita.has('label[for="set-public-name"]')) {
      await rita.click(await rita.has('label[for="set-public-name"]') ? 'label[for="set-public-name"]' : '#set-public-name').catch((e) => info(e.message));
      await sleep(600);
      await rita.see('settings-name');
    }
    for (const bad of ['', 'a', 'x y z !!', 'ThisNameIsMuchTooLongForAnybodyToRead1234567890', 'Rita99']) {
      if (!(await rita.has('#set-name-input'))) break;
      await rita.page.locator('#set-name-input').fill(bad);
      await rita.click('#btn-set-name-save').catch((e) => info(e.message));
      await sleep(900);
      info(`username "${bad}": ${await rita.text('#set-name-error') || 'no message'} ${JSON.stringify(await rita.toasts())}`);
    }
    await rita.see('settings-name-saved');
    await rita.tidy();
    await hanna.go('rent', 'share-pc');
    await setSelect(hanna, '#share-minipc-mode', 'friend');
    await sleep(700);
    await hanna.see('share-friend');
    if (await hanna.has('#share-minipc-friend-name')) {
      for (const n of ['nobody-here', 'nobody_here', 'Rita99']) {
        await hanna.page.locator('#share-minipc-friend-name').fill(n);
        await hanna.click('#share-minipc-friend-name-save').catch((e) => info(e.message));
        await sleep(1500);
        info(`friend "${n}": ${await hanna.text('#share-minipc-friend-name-error') || 'no message'} ${JSON.stringify(await hanna.toasts())}`);
        await hanna.see(`share-friend-${n}`, { both: false });
      }
    }
    await share(hanna);
    await hanna.see('share-friend-on', { scroll: true });
    const id = await rentPc(rita, hanna, { look: true });
    await active(rita, id);
    await settleStart(rita);
    await rita.go('rented');
    await rita.see('free-pc-rented');
    await hanna.go('rented');
    await sleep(1500);
    await hanna.see('free-pc-rented-host');
    await endAll(rita);
    await unshare(hanna);
    await setSelect(hanna, '#share-minipc-mode', 'paid');
  });
  await attempt('renting storage', async () => {
    const ben = await ready('Ben');
    const rita = await ready('Rita');
    await share(ben, 'storage');
    await q('update profiles set credits_micro = 200000000 where id = $1', [await uid('Rita')]);
    await rita.go('rent', 'market');
    await rita.js(() => window.FC.goRent && window.FC.goRent('storage'));
    await sleep(4000);
    await rita.click('#rent-refresh').catch(() => {});
    await sleep(2500);
    await rita.see('storage-offers');
    await rita.page.locator('#rent-results .offer[data-kind="storage"]:not(.is-offline) [data-act="rent"]').first().click({ timeout: 8000 });
    await rita.see('storage-use');
    await rita.click('#use-files');
    await sleep(1500);
    await rita.see('storage-window');
    await rita.page.locator('.dialog-rent [id$="-confirm"]').click({ timeout: 8000 });
    await sleep(800);
    if (await rita.has('#btn-rules-agree')) await rita.click('#btn-rules-agree');
    await rita.wait(() => window.FC.state.rentals.some((r) => r.kind === 'storage' && r.state === 'active'), 60000, 'the storage');
    await rita.go('mystuff');
    await rita.see('storage-mystuff', { scroll: true });
    await rita.go('rented');
    await sleep(1500);
    await rita.see('storage-rented');
    await ben.go('rented');
    await sleep(1500);
    await ben.see('storage-rented-host');
    await endAll(rita);
    await unshare(ben, 'storage');
  });
  await attempt('settings are still set after a restart', async () => {
    const rita = await ready('Rita');
    await rita.click('#btn-settings');
    await sleep(400);
    const read = () => rita.js(() => Array.from(document.querySelectorAll('.dialog-settings [role="switch"], .dialog-settings input[type="checkbox"]')).map((e) => `${e.id}=${e.getAttribute('aria-checked') ?? e.checked}`).join(' '));
    info(`settings: ${await read()}`);
    if (await rita.has('#set-autostart')) await rita.click('#set-autostart').catch((e) => info(e.message));
    await sleep(800);
    const set = await read();
    info(`after pressing "Start with Windows": ${set}; Windows was told ${JSON.stringify((await rita.outside()).login)}`);
    await rita.tidy();
    await rita.quit();
    await ready('Rita');
    await rita.click('#btn-settings');
    await sleep(500);
    check(await read() === set, 'the settings are the same after a restart', `${set} -> ${await read()}`);
    await rita.see('settings-after-restart');
    for (const [b, close] of [['#btn-settings-terms', '#btn-terms-close'], ['#btn-settings-rules', '#btn-rules-close'], ['#btn-settings-host', '#btn-host-close'], ['#btn-settings-licenses', '#btn-licenses-close']]) {
      if (!(await rita.has(b))) continue;
      await rita.click(b);
      await sleep(1200);
      await rita.see(b.replace('#btn-', ''));
      await rita.click(close).catch((e) => odd(e.message));
      await sleep(400);
    }
    await rita.click('#btn-check-updates').catch((e) => info(e.message));
    await sleep(2500);
    info(`updates: ${await rita.text('#about-version')} / ${await rita.text('#about-update-text')}`);
    await rita.see('updates');
    await rita.tidy();
  });
  await attempt('help', async () => {
    const rita = await ready('Rita');
    await rita.click('#btn-help');
    await rita.wait(() => document.querySelectorAll('.dialog-help .faq-q').length > 0, 15000, 'the questions');
    const n = await rita.js(() => document.querySelectorAll('.dialog-help .faq-q').length);
    for (let i = 0; i < n; i++) {
      await rita.page.locator('.dialog-help .faq-q').nth(i).click({ timeout: 4000 });
      await sleep(150);
      const t = await rita.js((k) => { const a = document.querySelectorAll('.dialog-help .faq-a'); return a[k] ? a[k].innerText : ''; }, i);
      fs.appendFileSync(path.join(OUT, 'texts.txt'), `\n##### help question ${i + 1}\n${await rita.js((k) => document.querySelectorAll('.dialog-help .faq-q')[k].innerText, i)}\n${t}\n`);
      if (!t) odd(`Help: question ${i + 1} opens without an answer`);
    }
    await rita.see('help-open');
    await rita.click('#btn-help-report');
    await rita.see('help-report');
    await rita.click('#btn-help-send');
    await sleep(700);
    await rita.see('help-report-empty');
    await rita.page.locator('#help-problem-text').fill('This is a test.');
    await rita.click('#btn-help-send');
    await rita.wait(() => /FC-\d{6}/.test(document.getElementById('help-ticket-text')?.textContent || ''), 30000, 'the ticket number');
    await rita.see('help-sent');
    await rita.tidy();
  });
};

// 3b. The cart: parts from two people, the sum, wrong numbers, and "Assemble" up to the running computer
async function inCart(p, host, kind, set = {}, look = false) {
  const offer = await findOffer(p, host, kind);
  const offerId = await offer.getAttribute('data-offer');
  await offer.locator('[data-act="add"]').click({ timeout: 8000 });
  await sleep(900);
  if (await p.has('#btn-confirm-yes')) {
    await p.see('cart-replace-question');
    await p.click('#btn-confirm-yes');
    await sleep(900);
  }
  if (await p.has('#use-files')) {
    if (look) await p.see('storage-use');
    await p.click('#use-files');
    await sleep(900);
  }
  if (await p.has('.dialog-cart-add')) {
    if (look) await p.see(`cart-add-${kind}`);
    for (const [id, v] of Object.entries(set)) {
      if (id === 'gb') await typeIn(p, '#cart-add-gb', String(v));
      else check(await setSelect(p, `#cart-add-${id}`, v), `cart: ${id} ${v} can be picked`);
    }
    await sleep(700);
    info(`the Add window says: ${await p.text('#cart-add-estimate')}`);
    await p.click('#cart-add-confirm');
  }
  await p.wait((o) => window.FC.cartOf(window.FC.state).items.some((it) => it.offerId === o), 15000, 'the cart to have it', offerId);
  await sleep(400);
  info(`message after adding: ${JSON.stringify(await p.toasts())}`);
}

const dialogTitle = (p) => p.text('.dialog-backdrop:not(.leaving) .dialog .dialog-title');

// "Assemble" and every question after it, like a person who wants a simple computer. Returns the PC's rental id.
async function assemble(p, { system = 'terminal', look = false } = {}) {
  const before = await p.state(() => window.FC.state.rentals.map((r) => r.id));
  await p.click('#cart-assemble');
  let agreed = false;
  for (let i = 0; i < 14 && !agreed; i++) {
    await sleep(800);
    const title = await dialogTitle(p);
    if (!title) {
      const t = await p.toasts();
      if (i > 4) throw new Error(`Assemble opened no window; messages: ${JSON.stringify(t)}`);
      continue;
    }
    if (look) await p.see(`assemble-${title}`);
    if (await p.has('#assemble-anyway')) await p.click('#assemble-anyway');
    else if (await p.has('#sys-terminal')) {
      check(await p.js(() => document.querySelector('#assemble-build').disabled), 'Pick a system: Next is off until one is picked');
      await p.click(`#sys-${system}`);
      if (look) await p.see(`assemble-picked-${system}`);
      await p.click('#assemble-build');
    } else if (await p.has('#reason-general')) await p.click('#reason-general');
    else if (await p.has('#btn-rules-agree')) {
      info(`the last window says: ${await p.text('#checkout-summary')}`);
      await p.click('#btn-rules-agree');
      agreed = true;
    } else throw new Error(`Assemble stopped at the window "${title}": ${(await p.text('.dialog-backdrop:not(.leaving) .dialog')).slice(0, 200)}`);
  }
  return p.wait((old) => window.FC.state.rentals.find((r) => !old.includes(r.id) && r.kind === 'minipc')?.id, 40000, 'the new computer', before);
}

parts.cart = async () => {
  const hanna = await ready('Hanna');
  const ben = await ready('Ben');
  const rita = await ready('Rita');
  await endAll(rita);
  await share(hanna);
  await share(ben, 'storage');
  await q('update profiles set credits_micro = 200000000 where id = $1', [await uid('Rita')]);
  await attempt('storage alone in the cart', async () => {
    await rita.go('cart');
    await rita.see('cart-empty');
    await inCart(rita, ben, 'storage', { gb: 5 }, true);
    await rita.go('cart');
    await rita.see('cart-storage-only', { scroll: true });
    if (await rita.js(() => document.querySelector('#cart-assemble')?.disabled)) info(`Assemble is off: ${await rita.js(() => document.querySelector('#cart-assemble').title)}`);
    else {
      await rita.click('#cart-assemble');
      await sleep(700);
      await rita.see('cart-no-pc');
      check(await dialogTitle(rita) === 'Add a PC first', 'Assemble without a PC says so', await dialogTitle(rita));
    }
  });
  await attempt('a PC and storage from the cart to a running computer', async () => {
    await inCart(rita, hanna, 'minipc', { cores: 2, ram: 2, disk: 10 }, true);
    await rita.go('cart');
    await rita.see('cart-pc-and-storage', { scroll: true });
    const sums = () => rita.js(() => ['#cart-per-hour', '#cart-with-backup', '#cart-one-time', '#cart-balance', '#cart-notes'].map((s) => { const e = document.querySelector(s); return e && e.getClientRects().length ? e.innerText.replace(/\s+/g, ' ').trim() : '-'; }).join(' | '));
    info(`cart: ${await sums()}`);
    const gb = await rita.js(() => document.querySelector('#cart-items input[id$="-gb"]')?.id || '');
    for (const bad of gb ? ['abc', '0', '-5', '99999', '1,5', ''] : []) {
      await typeIn(rita, `#${gb}`, bad);
      await sleep(900);
      info(`cart storage "${bad}": field "${await rita.js((i) => document.getElementById(i)?.value, gb)}", ${await sums()}, messages ${JSON.stringify(await rita.toasts())}`);
    }
    await rita.see('cart-wrong-storage');
    if (gb) await typeIn(rita, `#${gb}`, '5');
    const cores = await rita.js(() => document.querySelector('#cart-items select[id$="-cores"]')?.id || '');
    if (cores) {
      await setSelect(rita, `#${cores}`, 1);
      await sleep(1500);
      info(`cart with 1 core: ${await sums()}`);
      await setSelect(rita, `#${cores}`, 2);
      await sleep(1500);
    }
    const perHour = await sums();
    info(`cart at the end: ${perHour}`);
    const id = await assemble(rita, { look: true });
    await rita.see('computer-starting');
    await active(rita, id);
    await settleStart(rita);
    await rita.tidy();
    await rita.go('mystuff');
    await sleep(3000);
    await rita.see('computer-mystuff', { scroll: true });
    info(`computer: ${await rita.text('#mystuff-rentals .computer')}`);
    await rita.go('rented');
    await sleep(1500);
    await rita.see('computer-rented', { scroll: true });
    info(`rented: ${await rita.js(() => Array.from(document.querySelectorAll('#rented-list > .rented-card')).map((e) => `${e.dataset.key}: ${e.innerText.replace(/\s+/g, ' ')}`).join(' || '))}`);
    await ben.go('rented');
    await sleep(1200);
    await ben.see('computer-storage-host');
    const book = await q('select kind, state, prices, spec, charged_micro::text as charged from rentals where renter = $1 order by created_at desc limit 3', [await uid('Rita')]).catch((e) => e.message);
    info(`the hub booked: ${JSON.stringify(book.rows || book)}`);
    await rita.go('mystuff');
    await rita.click('#mystuff-rentals .computer [data-act="stop"]');
    await rita.see('computer-stop-question');
    await rita.click('#btn-confirm-yes');
    await rita.wait((i) => !window.FC.state.rentals.some((r) => r.id === i && !['ended', 'out_of_credit'].includes(r.state)), 40000, 'the computer to stop', id);
    await sleep(1200);
    info(`after stopping: ${JSON.stringify(await rita.toasts())}`);
    await rita.see('computer-stopped', { scroll: true });
    info(`still on: ${JSON.stringify(await rita.state(() => window.FC.state.rentals.filter((r) => !['ended', 'out_of_credit'].includes(r.state)).map((r) => `${r.kind} ${r.state}`)))}`);
  });
  await attempt('two PCs in the cart, and the host changes its mind', async () => {
    await endAll(rita);
    await share(ben);
    await inCart(rita, hanna, 'minipc', { cores: 1, ram: 1, disk: 10 });
    await inCart(rita, ben, 'minipc', { cores: 1, ram: 1, disk: 10 }).catch((e) => info(`a second PC: ${e.message}`));
    await rita.go('cart');
    await rita.see('cart-two-pcs', { scroll: true });
    info(`cart with a second PC: ${await rita.js(() => Array.from(document.querySelectorAll('#cart-items .cart-item')).map((e) => e.innerText.replace(/\s+/g, ' ')).join(' || '))}`);
    await rita.js(() => window.fc.call('cart.clear'));
    await inCart(rita, hanna, 'minipc', { cores: 1, ram: 1, disk: 10 });
    await hanna.go('rent', 'share-pc');
    await typeIn(hanna, '#share-price-core', '3');
    await sleep(3000);
    await rita.go('cart');
    await rita.see('cart-price-went-up');
    await rita.click('#cart-assemble').catch((e) => info(e.message));
    await sleep(1500);
    await rita.see('cart-price-went-up-assemble');
    await rita.tidy();
    if (await rita.has('#cart-items [data-act="refresh"]')) {
      await rita.click('#cart-items [data-act="refresh"]');
      await sleep(1500);
      await rita.see('cart-price-refreshed');
    }
    await typeIn(hanna, '#share-price-core', '1');
    await unshare(hanna);
    await sleep(3000);
    await rita.go('home');
    await rita.go('cart');
    await rita.see('cart-host-gone');
    await rita.click('#cart-assemble').catch((e) => info(e.message));
    await sleep(2500);
    await rita.see('cart-host-gone-assemble');
    await rita.tidy();
    if (await rita.has('#cart-items [data-act="remove"]')) await rita.click('#cart-items [data-act="remove"]');
    await sleep(800);
    await rita.see('cart-removed');
    await endAll(rita);
  });
};

// 9b. A rented graphics card: the two demo jobs on My stuff (short ones, on this PC's real card)
parts.gpu = async () => {
  const hanna = await ready('Hanna');
  const rita = await ready('Rita');
  await endAll(rita);
  await hanna.go('rent', 'share-pc');
  if (await hanna.state(() => window.FC.state.machine.gpuSupported === false)) {
    await hanna.see('gpu-not-supported', { scroll: true });
    return info('this PC says its graphics card cannot be shared');
  }
  await share(hanna, 'gpu');
  await hanna.see('gpu-shared', { scroll: true });
  await q('update profiles set credits_micro = 200000000 where id = $1', [await uid('Rita')]);
  await attempt('renting a graphics card and using it', async () => {
    const offer = await findOffer(rita, hanna, 'gpu');
    await rita.see('gpu-offers', { scroll: true });
    await offer.locator('[data-act="rent"]').click({ timeout: 8000 });
    await rita.wait(() => !!document.querySelector('#rent-confirm'), 15000, 'the Rent window');
    await rita.see('gpu-window');
    await rita.click('#rent-confirm');
    const id = await rita.wait(() => window.FC.state.rentals.find((r) => r.kind === 'gpu' && r.state === 'active')?.id, 60000, 'the graphics card');
    await rita.tidy();
    await rita.go('mystuff');
    await sleep(1500);
    await rita.see('gpu-mystuff', { scroll: true });
    for (const [btn, mode] of [['#gpu-demo-speed', 'text'], ['#gpu-demo-fractal', 'image']]) {
      await rita.click(btn);
      await rita.wait((m) => [m, 'error'].includes(document.querySelector('#gpu-result')?.dataset.mode), 60000, `the result of ${btn}`, mode);
      check(await rita.js((m) => document.querySelector('#gpu-result').dataset.mode === m, mode), `${btn} works`, await rita.text('#gpu-result'));
      info(`${btn}: ${await rita.text('#gpu-result')} | ${await rita.text('#gpu-cost')}`);
      await rita.js(() => document.querySelector('#gpu-result').scrollIntoView({ block: 'center' }));
      await rita.see(`gpu-${mode}`);
    }
    await rita.go('rented');
    await sleep(1500);
    await rita.see('gpu-rented');
    await hanna.go('rented');
    await sleep(1500);
    await hanna.see('gpu-rented-host');
    await hanna.go('rent', 'share-pc');
    await hanna.click('#share-gpu-toggle');
    await sleep(700);
    await hanna.see('gpu-stop-question');
    if (await hanna.has('#stop-notice-cancel')) await hanna.click('#stop-notice-cancel');
    await rita.go('mystuff');
    await rita.click('#mystuff-rentals .rental [data-act="stop"]');
    await rita.see('gpu-stop-renter');
    await rita.click('#btn-confirm-yes');
    await rita.wait((i) => !window.FC.state.rentals.some((r) => r.id === i && !['ended', 'out_of_credit'].includes(r.state)), 40000, 'the graphics card to stop', id);
    await sleep(2500);
    const b = await one("select coalesce(sum(-delta_micro) filter (where reason = 'rent'), 0)::bigint as paid, coalesce(sum(delta_micro) filter (where reason like 'earn%'), 0)::bigint as earned from ledger where rental_id = $1", [id]);
    info(`the graphics card cost ${b.paid} and earned ${b.earned} (millionths of a credit)`);
    await rita.see('gpu-stopped', { scroll: true });
  });
  await unshare(hanna, 'gpu');
};

// 9c. "My safe files": up, down, delete, one copy or two, a file that does not fit, and a host that is away
async function rentStorage(p, host, gb) {
  const offer = await findOffer(p, host, 'storage');
  const n = await p.state(() => window.FC.state.rentals.filter((r) => r.kind === 'storage' && r.state === 'active').length);
  await offer.locator('[data-act="rent"]').click({ timeout: 8000 });
  await p.click('#use-files');
  await p.wait(() => !!document.querySelector('.dialog-rent [id$="-confirm"]'), 15000, 'the storage window');
  if (await p.has('#rent-gb')) await typeIn(p, '#rent-gb', String(gb));
  await sleep(1500);
  info(`storage window: ${await p.text('.dialog-rent .estimate')} | ${await p.text('#rent-balance')}`);
  await p.page.locator('.dialog-rent [id$="-confirm"]').click({ timeout: 8000 });
  await sleep(900);
  if (await p.has('#btn-rules-agree')) await p.click('#btn-rules-agree');
  await p.wait((k) => window.FC.state.rentals.filter((r) => r.kind === 'storage' && r.state === 'active').length > k, 60000, 'the storage', n);
}
parts.files = async () => {
  const ben = await ready('Ben');
  const cleo = await ready('Cleo');
  const rita = await ready('Rita');
  await endAll(rita);
  await share(ben, 'storage');
  await share(cleo, 'storage');
  await q('update profiles set credits_micro = 200000000 where id = $1', [await uid('Rita')]);
  const dir = path.join(rita.base, 'my files');
  fs.mkdirSync(dir, { recursive: true });
  const make = (name, bytes) => { const f = path.join(dir, name); fs.writeFileSync(f, crypto.randomBytes(bytes)); return f; };
  const same = (a, b) => fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));
  const pick = (f) => rita.app.evaluate((_e, v) => { global.uv.pick = v; }, f);
  const saveAs = (f) => rita.app.evaluate((_e, v) => { global.uv.save = v; }, f);
  const names = () => rita.js(() => Array.from(document.querySelectorAll('#files-list .file')).map((e) => e.innerText.replace(/\s+/g, ' ').trim()));
  const up = async (f, what) => {
    await pick(f);
    await rita.click('#files-upload');
    await sleep(1200);
    info(`${what}: messages ${JSON.stringify(await rita.toasts())}`);
    await sleep(3500);
    info(`${what}: list ${JSON.stringify(await names())}, messages ${JSON.stringify(await rita.toasts())}`);
  };
  await rita.go('mystuff');
  await rita.see('files-no-space', { scroll: true });
  await attempt('one copy: upload, download, delete', async () => {
    await rentStorage(rita, ben, 5);
    await rita.tidy();
    await rita.go('mystuff');
    await sleep(1500);
    await rita.see('files-empty', { scroll: true });
    const photo = make('holiday photo (1).jpg', 300000);
    await up(photo, 'a photo of 300 KB');
    await rita.js(() => document.querySelector('#files-dropzone')?.scrollIntoView({ block: 'center' }));
    await rita.see('files-one-copy');
    const back = path.join(dir, 'back.jpg');
    await saveAs(back);
    await rita.click('#files-list .file [data-act="download"]');
    await sleep(3500);
    check(same(photo, back), 'the downloaded file is the same as the uploaded one', JSON.stringify(await rita.toasts()));
    info(`after the download: ${JSON.stringify(await rita.toasts())}`);
    await rita.see('files-downloaded');
  });
  await attempt('two copies, strange files, one host away', async () => {
    await rentStorage(rita, cleo, 5);
    await rita.tidy();
    await rita.go('mystuff');
    await sleep(2500);
    await up([make('Fotos från sommaren \u2713.txt', 2000), make('empty.txt', 0)], 'two files, one of them empty');
    await rita.see('files-two-copies', { scroll: true });
    const n = (await names()).length;
    await rita.js(() => {
      const el = document.querySelector('#files-dropzone');
      const dt = new DataTransfer();
      dt.items.add(new File(['hello'], 'dropped.txt'));
      for (const t of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await pick(null);
    await sleep(1500);
    info(`dropping a file asks Windows for: ${JSON.stringify((await rita.outside()).asked)}; files ${n} -> ${(await names()).length}`);
    ben.cable.cut();
    await sleep(3000);
    const back = path.join(dir, 'back2.jpg');
    await saveAs(back);
    await rita.page.locator('#files-list .file', { hasText: 'Fotos' }).locator('[data-act="download"]').click({ timeout: 8000 });
    await sleep(15000);
    info(`download with one host away: ${JSON.stringify(await rita.toasts())}`);
    check(fs.existsSync(back) && fs.statSync(back).size === 2000, 'a file with two copies can be downloaded while one host is away');
    await rita.see('files-one-host-away');
    ben.cable.plug();
    await sleep(16000);
    await rita.page.locator('#files-list .file [data-act="delete"]').first().click({ timeout: 8000 });
    await rita.see('files-delete-question');
    await rita.click('#btn-confirm-yes');
    await sleep(3000);
    info(`after deleting: ${JSON.stringify(await names())}, messages ${JSON.stringify(await rita.toasts())}`);
    await rita.see('files-after-delete', { scroll: true });
  });
  await attempt('stopping storage that has files', async () => {
    await rita.go('mystuff');
    await rita.click('#mystuff-rentals .rental [data-act="stop"]');
    await rita.see('storage-stop-question');
    await rita.click('#btn-confirm-yes');
    await sleep(3000);
    info(`after stopping one copy: ${JSON.stringify(await rita.toasts())}`);
    await rita.see('storage-stopped', { scroll: true });
    await endAll(rita);
  });
  await unshare(ben, 'storage');
  await unshare(cleo, 'storage');
};

// 7a. Bugs seen only once: each case shows one of them again.
parts.proof = async () => {
  const hanna = await ready('Hanna');
  const rita = await ready('Rita');
  const cleo = await ready('Cleo');
  const h = await uid('Hanna');
  const trust = async () => (await one('select trust_minipc as t from profiles where id = $1', [h])).t;
  for (const p of [rita, cleo]) {
    await endAll(p);
    await q('update profiles set credits_micro = 200000000 where id = $1', [await uid(p.name)]);
  }
  await attempt('proof: what a stop notice costs with two renters', async () => {
    await unshare(hanna);
    await hanna.go('rent', 'share-pc');
    await setSelectOnShare(hanna, 4);
    await setSelect(hanna, '#share-people', 2);
    await sleep(900);
    await share(hanna);
    await q('update profiles set trust_minipc = 50 where id = $1', [h]);
    const ids = [];
    for (const p of [rita, cleo]) {
      ids.push(await rentPc(p, hanna, { backup: false }));
      await active(p, ids[ids.length - 1]);
      await settleStart(p);
    }
    await hanna.go('rent', 'share-pc');
    const say = async (what) => info(`${what}: Trust Score ${await trust()}, messages ${JSON.stringify(await hanna.toasts())}`);
    await hanna.click('#share-minipc-toggle');
    await sleep(600);
    await hanna.see('proof-stop-question');
    await hanna.click('#stop-notice-30');
    await sleep(1500);
    await say('after "In 30 minutes (-2 Trust Score)"');
    await hanna.see('proof-stop-message');
    check((await trust()) === 50 && !/went down/.test(JSON.stringify(await hanna.toasts())), 'the message about the Trust Score is true', 'it says the score went down, but nothing was taken');
    await hanna.click('#share-minipc-keep');
    await sleep(1500);
    await say('after "Keep sharing"');
    await sleep(6000);
    await hanna.click('#share-minipc-toggle');
    await sleep(600);
    await hanna.click('#stop-notice-30');
    await sleep(1500);
    await say('"In 30 minutes" again');
    await q("update rentals set quit_notice_at = now() - interval '30 minutes', quit_at = now() - interval '1 second' where id = any($1)", [ids]);
    for (const [i, p] of [rita, cleo].entries()) {
      await p.wait((id) => !window.FC.state.rentals.some((r) => r.id === id && ['active', 'starting', 'waiting', 'failover'].includes(r.state)), 90000, 'the rental to end', ids[i]).catch((e) => info(e.message));
    }
    await sleep(2000);
    await say('after the 30 minutes');
    info(`Trust Score list: ${JSON.stringify(await q('select delta, reason, rental_id from trust_events where user_id = $1 order by created_at desc limit 5', [h]).catch((e) => e.message))}`);
    check((await trust()) === 48, 'the button said -2', `the score went from 50 to ${await trust()}`);
    await hanna.click('#btn-wallet');
    await sleep(700);
    if (await hanna.has('#wallet-trust-details')) await hanna.click('#wallet-trust-details').catch(() => {});
    await sleep(600);
    await hanna.see('proof-trust-list', { scroll: true });
    await hanna.tidy();
  });
  await attempt('proof: "The host said no" in My stuff', async () => {
    await endAll(rita);
    await unshare(hanna).catch(() => {});
    await hanna.go('rent', 'share-pc');
    const label = (await hanna.has('label[for="share-minipc-approval"]')) ? 'label[for="share-minipc-approval"]' : '#share-minipc-approval';
    await hanna.click(label);
    await sleep(900);
    await share(hanna);
    const id = await rentPc(rita, hanna, { act: 'ask', backup: false });
    await hanna.wait(() => document.querySelectorAll('#home-requests .request-row').length > 0, 40000, 'the request on Home');
    await hanna.go('home');
    await hanna.click('#home-requests [data-act="deny"]');
    await rita.wait((i) => !window.FC.state.rentals.some((r) => r.id === i && r.state === 'requested'), 40000, 'the answer', id);
    await rita.go('mystuff');
    await sleep(1000);
    await rita.see('proof-said-no', { scroll: true });
    const text = await rita.js(() => document.querySelector('#tab-mystuff').innerText);
    check(!/1970/.test(text), 'no date from 1970 in My stuff', (text.match(/.*1970.*/g) || []).join(' | '));
    await unshare(hanna);
    await hanna.go('rent', 'share-pc');
    await hanna.click(label);
    await sleep(700);
  });
  await attempt('proof: a file whose storage has ended', async () => {
    await share(hanna, 'storage');
    await rentStorage(rita, hanna, 5);
    await rita.tidy();
    await rita.go('mystuff');
    await sleep(1500);
    const dir = path.join(rita.base, 'my files');
    fs.mkdirSync(dir, { recursive: true });
    const photo = path.join(dir, 'my photo.jpg');
    fs.writeFileSync(photo, crypto.randomBytes(200000));
    await rita.app.evaluate((_e, v) => { global.uv.pick = v; }, photo);
    await rita.click('#files-upload');
    await rita.wait(() => /1 cop/.test(document.querySelector('#files-list')?.innerText || ''), 30000, 'the file to be locked away');
    await rita.click('#mystuff-rentals .rental [data-act="stop"]');
    await rita.see('proof-storage-stop-question');
    await rita.click('#btn-confirm-yes');
    await sleep(20000);
    await rita.see('proof-file-without-copy', { scroll: true });
    info(`the list: ${JSON.stringify(await rita.js(() => document.querySelector('#files-list')?.innerText))}`);
    if (!(await rita.has('#files-list .file [data-act="download"]'))) return void ok('a file without a copy has no Download button');
    const back = path.join(dir, 'back photo.jpg');
    await rita.app.evaluate((_e, v) => { global.uv.save = v; }, back);
    await rita.click('#files-list .file [data-act="download"]');
    await sleep(1500);
    info(`1.5 s after Download: ${JSON.stringify(await rita.toasts())} ${JSON.stringify(await rita.js(() => document.querySelector('#files-list')?.innerText))}`);
    for (let n = 0; n < 20 && !(await rita.toasts()).length; n++) await sleep(1500);
    await rita.see('proof-file-download');
    odd(`the file is gone, but it is still listed with a Download button; pressing it: ${JSON.stringify(await rita.toasts())}, file there: ${fs.existsSync(back)}`);
    return undefined;
  });
  await attempt('proof: the list of old rentals', async () => {
    await share(hanna);
    const id = await rentPc(rita, hanna, { backup: false });
    await active(rita, id);
    await settleStart(rita);
    await endAll(rita);
    await sleep(12000);
    await rita.go('mystuff');
    await sleep(1000);
    await rita.see('proof-old-list', { scroll: true });
    const old = await rita.js(() => document.querySelector('#tab-mystuff').innerText);
    check(!/1970/.test(old), 'no date from 1970 in the list of old rentals', (old.match(/.*1970.*/g) || []).join(' | '));
    return undefined;
  });
  await unshare(hanna);
  await unshare(hanna, 'storage').catch(() => {});
};

// 7b. Two people on one PC, a stop notice and "Keep sharing", asking first, daily hours, limits, reporting a host
parts.people = async () => {
  const hanna = await ready('Hanna');
  const rita = await ready('Rita');
  const cleo = await ready('Cleo');
  const trust = async (name) => (await one('select trust_minipc as t from profiles where id = $1', [await uid(name)])).t;
  for (const p of [rita, cleo]) {
    await endAll(p);
    await q('update profiles set credits_micro = 200000000 where id = $1', [await uid(p.name)]);
  }
  await attempt('two people on one PC, a stop notice, keep sharing', async () => {
    await unshare(hanna);
    await hanna.go('rent', 'share-pc');
    await setSelectOnShare(hanna, 4);
    check(await setSelect(hanna, '#share-people', 2), 'Share: 2 people at the same time can be picked');
    await sleep(900);
    await share(hanna);
    const a = await rentPc(rita, hanna, { backup: false });
    await active(rita, a);
    await settleStart(rita);
    const b = await rentPc(cleo, hanna, { backup: false });
    await active(cleo, b);
    await settleStart(cleo);
    await hanna.go('rented');
    await sleep(1500);
    await hanna.see('two-renters-host', { scroll: true });
    await hanna.go('mystuff');
    await hanna.see('two-renters-host-mystuff', { scroll: true });
    await hanna.go('home');
    await hanna.see('two-renters-host-home');
    await hanna.go('rent', 'share-pc');
    await hanna.click('#share-minipc-toggle');
    await sleep(600);
    await hanna.see('two-renters-stop-question');
    const before = await trust('Hanna');
    await hanna.click('#stop-notice-30');
    await sleep(1500);
    const said = await hanna.toasts();
    const after = await trust('Hanna');
    info(`"In 30 minutes (-2 Trust Score)" with two renters: Trust Score ${before} -> ${after}, message ${JSON.stringify(said)}`);
    check(before - after === 2, 'the stop question shows the Trust Score it really costs (two renters)', `it says -2, it cost ${before - after}`);
    await hanna.see('two-renters-stopping');
    await rita.go('rented');
    await sleep(3000);
    await rita.see('host-leaves-in-30');
    await rita.go('mystuff');
    await rita.see('host-leaves-in-30-mystuff', { scroll: true });
    await hanna.click('#share-minipc-keep');
    await sleep(2500);
    info(`Keep sharing: ${JSON.stringify(await hanna.toasts())}, Trust Score ${await trust('Hanna')}`);
    await hanna.see('kept-sharing');
    await sleep(16000);
    await rita.see('host-stays-after-all', { scroll: true });
    check(!(await rita.has('#mystuff-rentals .rental-quit:not([hidden])')), 'after Keep sharing the renter is not told any more that the host leaves');
  });
  await attempt('reporting a host', async () => {
    await rita.go('mystuff');
    await rita.click('#mystuff-rentals .rental [data-act="report"]');
    await rita.see('report-host');
    check(await rita.js(() => document.querySelector('#btn-report-send').disabled), 'Report: Send is off until a reason is picked');
    await rita.click('label[for="report-reason-rude"]');
    await rita.click('#btn-report-send');
    await rita.wait(() => /FC-\d{6}/.test(document.getElementById('report-ticket-text')?.textContent || ''), 20000, 'the ticket number');
    await rita.see('report-sent');
    await rita.click('#btn-report-done');
    await endAll(rita);
    await endAll(cleo);
  });
  await attempt('the host is asked first', async () => {
    await unshare(hanna);
    await hanna.go('rent', 'share-pc');
    const label = (await hanna.has('label[for="share-minipc-approval"]')) ? 'label[for="share-minipc-approval"]' : '#share-minipc-approval';
    await hanna.click(label);
    await sleep(900);
    await hanna.see('ask-me-first-on', { scroll: true });
    await share(hanna);
    for (const yes of [false, true]) {
      const id = await rentPc(rita, hanna, { act: 'ask', backup: false, look: !yes });
      await sleep(1500);
      await rita.go('mystuff');
      await rita.see('waiting-for-yes', { scroll: true });
      await rita.go('rented');
      await rita.see('waiting-for-yes-rented');
      await hanna.wait(() => document.querySelectorAll('#home-requests .request-row').length > 0, 40000, 'the request on Home');
      await hanna.go('home');
      await hanna.see('a-request');
      await hanna.click(`#home-requests [data-act="${yes ? 'accept' : 'deny'}"]`);
      await sleep(1500);
      info(`the host says ${yes ? 'yes' : 'no'}: ${JSON.stringify(await hanna.toasts())}`);
      if (yes) {
        await active(rita, id);
        await settleStart(rita);
      } else await rita.wait((i) => !window.FC.state.rentals.some((r) => r.id === i && r.state === 'requested'), 40000, 'the answer', id);
      await rita.go('mystuff');
      await rita.see(yes ? 'host-said-yes' : 'host-said-no', { scroll: true });
      await endAll(rita);
    }
    await unshare(hanna);
    await hanna.go('rent', 'share-pc');
    await hanna.click(label);
    await sleep(700);
  });
  await attempt('daily hours', async () => {
    await hanna.go('rent', 'share-pc');
    await hanna.click('#share-minipc-hours');
    await sleep(500);
    await hanna.see('hours-window');
    const set = async (a, b) => {
      await hanna.page.locator('#share-hours-start').fill(a);
      await hanna.page.locator('#share-hours-end').fill(b);
      await hanna.click('#share-hours-save');
      await sleep(1200);
      info(`hours ${a} to ${b}: ${await hanna.text('#share-hours-error') || 'no error'} | ${await hanna.text('#share-minipc-window')} | ${JSON.stringify(await hanna.toasts())}`);
    };
    await set('09:00', '09:00');
    await hanna.see('hours-same');
    const h = new Date().getHours();
    const two = (n) => `${String((n + 24) % 24).padStart(2, '0')}:00`;
    if (!(await hanna.has('#share-hours-save'))) await hanna.click('#share-minipc-hours');
    await set(two(h + 3), two(h + 5));
    await share(hanna).catch((e) => info(e.message));
    await sleep(3000);
    await hanna.see('hours-outside', { scroll: true });
    await rita.go('rent', 'market');
    await rita.click('#rent-cat-cpu');
    await rita.click('#rent-refresh').catch(() => {});
    await sleep(2500);
    await rita.see('hours-outside-rent-page');
    await hanna.click('#share-minipc-hours');
    await sleep(400);
    await hanna.click('#share-hours-remove');
    await sleep(1200);
    await hanna.see('hours-any-time');
  });
  await attempt('spending limits', async () => {
    await rita.click('#btn-wallet');
    await sleep(500);
    await rita.click('#wallet-edit-limits');
    await sleep(500);
    await rita.see('wallet-limits');
    check(await setSelect(rita, '#wallet-limit-action', 'start'), 'Wallet: a new limit can be started');
    await sleep(300);
    for (const bad of ['', 'abc', '0', '-1', '1,5']) {
      if (!(await rita.has('#wallet-limit'))) break;
      await rita.page.locator('#wallet-limit').click();
      await rita.page.keyboard.press('Control+A');
      await rita.page.keyboard.press('Delete');
      if (bad) await rita.page.keyboard.type(bad);
      await rita.click('#wallet-save');
      await sleep(900);
      info(`wallet limit "${bad}": still open ${await rita.has('#wallet-save')}, field "${await rita.js(() => document.querySelector('#wallet-limit')?.value)}", messages ${JSON.stringify(await rita.toasts())}, text ${(await rita.text('.dialog-backdrop:not(.leaving) .dialog .field-error, .dialog-backdrop:not(.leaving) .dialog .status')) || '-'}`);
    }
    if (await rita.has('#wallet-limit')) {
      await rita.page.locator('#wallet-limit').fill('1');
      await rita.click('#wallet-save');
      await sleep(1500);
    }
    await rita.see('wallet-limit-set');
    info(`wallet: ${await rita.text('#wallet-limit-text')}`);
    await rita.tidy();
    await share(hanna);
    const id = await rentPc(rita, hanna, { backup: false }).catch((e) => { info(`renting over the wallet limit: ${e.message}`); return null; });
    await sleep(1500);
    await rita.see('rent-with-a-small-limit');
    if (id) {
      await active(rita, id);
      await settleStart(rita);
      await q('update profiles set wallet_left_micro = 5000 where id = $1', [await uid('Rita')]);
      await q("update rentals set last_report = now() - interval '10 minutes', ready_at = now() - interval '11 minutes', started_at = now() - interval '12 minutes' where id = $1", [id]);
      await rita.wait((i) => !window.FC.state.rentals.some((r) => r.id === i && !['ended', 'out_of_credit'].includes(r.state)), 150000, 'the wallet limit to stop the PC', id).catch((e) => odd(e.message));
      await rita.go('mystuff');
      await rita.see('stopped-by-the-limit', { scroll: true });
      const r = await one('select state, end_reason, charged_micro from rentals where id = $1', [id]);
      info(`the hub says: ${JSON.stringify(r)}`);
    }
    await endAll(rita);
    await rita.click('#btn-wallet');
    await rita.click('#wallet-edit-limits');
    await sleep(500);
    await setSelect(rita, '#wallet-limit-action', 'remove');
    await rita.click('#wallet-save');
    await sleep(1000);
    await rita.see('wallet-limit-removed');
    await rita.tidy();
  });
};

// 9d. The update from V0.0.2.1: a copy of the installed old app is used first, then this version with the same data
parts.update = async () => {
  await attempt('update from V0.0.2.1 with old settings', async () => {
    const from = path.join(process.env.LOCALAPPDATA, 'Programs', 'FastCompute', 'resources', 'app');
    const v = fs.existsSync(from) ? JSON.parse(fs.readFileSync(path.join(from, 'package.json'), 'utf8')).version : 'none';
    if (v !== '0.0.2.1') throw new Error(`the installed version is ${v}, not 0.0.2.1`);
    const old = path.join(RUN, 'old-app');
    fs.cpSync(from, old, { recursive: true });
    // The copy never talks to the home router (this version has a test switch for that, the old one has not).
    const eng = path.join(old, 'engine', 'engine.js');
    const src = fs.readFileSync(eng, 'utf8');
    const calm = src.replace("const portmap = typeof this.bridge?.relayStart === 'function' ?", 'const portmap = false ?');
    if (calm === src) throw new Error('could not keep the old version away from the router');
    fs.writeFileSync(eng, calm);
    const olga = person('Olga');
    olga.root = old;
    await olga.open();
    await signIn(olga);
    await olga.tidy();
    await olga.see('old-version-home');
    await olga.click('#btn-settings');
    await sleep(500);
    if (await olga.has('#set-autostart')) await olga.click('#set-autostart').catch((e) => info(e.message));
    const name = (await olga.has('label[for="set-public-name"]')) ? 'label[for="set-public-name"]' : '#set-public-name';
    await olga.click(name).catch((e) => info(e.message));
    await sleep(600);
    if (await olga.has('#set-name-input')) {
      await olga.page.locator('#set-name-input').fill('Olga77');
      await olga.click('#btn-set-name-save').catch((e) => info(e.message));
      await sleep(900);
    }
    await olga.see('old-version-settings');
    await olga.tidy();
    await olga.go('rent', 'share-pc');
    await typeIn(olga, '#share-price-core', '2.5');
    await typeIn(olga, '#share-price-ram', '0.75');
    await setSelect(olga, '#share-cores', 4);
    await sleep(800);
    await share(olga).catch((e) => info(`old version: ${e.message}`));
    await share(olga, 'storage').catch((e) => info(`old version: ${e.message}`));
    await olga.see('old-version-share', { scroll: true });
    const look = () => olga.state(() => {
      const s = window.FC.state;
      const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o?.[k]]));
      return { version: s.app.version, name: s.user?.name, credits: s.user?.credits, settings: s.settings, minipc: pick(s.sharing.minipc, ['enabled', 'cores', 'ramGb', 'diskGb', 'slots', 'prices', 'price', 'shareMode', 'requireApproval']), storage: pick(s.sharing.storage, ['enabled', 'gb', 'price', 'prices']) };
    });
    const was = await look();
    await olga.quit();
    olga.root = null;
    await olga.open();
    await olga.wait(() => ['#credits-pill', '#btn-test-login', '.dialog-terms'].some((s) => document.querySelector(s)?.getClientRects().length > 0), 60000, 'the new version to start');
    await sleep(2500);
    await olga.see('after-the-update-first-look');
    const terms = await olga.has('.dialog-terms #btn-terms-agree');
    info(`after the update: signed in ${await olga.has('#credits-pill')}, Terms again ${terms}, window "${await dialogTitle(olga)}"`);
    if (terms) {
      if (await olga.has('label[for="terms-age-adult"]')) await olga.click('label[for="terms-age-adult"]');
      await olga.click('#btn-terms-agree');
      await sleep(1500);
      await olga.see('after-the-update-second-look');
    }
    for (const s of ['#btn-whats-new-ok', '#btn-update-later']) {
      if (await olga.has(s)) {
        await olga.see('after-the-update-news');
        await olga.click(s);
        await sleep(500);
      }
    }
    await olga.tidy();
    await olga.wait(() => !!window.FC.state.user, 40000, 'Olga to be signed in');
    await sleep(6000);
    const now = await look();
    info(`before the update: ${JSON.stringify(was)}`);
    info(`after the update:  ${JSON.stringify(now)}`);
    for (const k of ['name', 'credits', 'minipc', 'storage']) check(JSON.stringify(was[k]) === JSON.stringify(now[k]), `update: ${k} is the same`, `${JSON.stringify(was[k])} -> ${JSON.stringify(now[k])}`);
    const lost = Object.keys(was.settings || {}).filter((k) => JSON.stringify(was.settings[k]) !== JSON.stringify(now.settings?.[k]));
    check(!lost.length, 'update: all old settings are the same', lost.map((k) => `${k}: ${JSON.stringify(was.settings[k])} -> ${JSON.stringify(now.settings?.[k])}`).join(', '));
    for (const t of ['home', 'cart', 'mystuff', 'rented']) {
      await olga.go(t);
      await olga.see(`after-the-update-${t}`);
    }
    await olga.go('rent', 'share-pc');
    await olga.see('after-the-update-share', { scroll: true });
    await olga.click('#btn-settings');
    await sleep(500);
    await olga.see('after-the-update-settings');
    await olga.tidy();
    for (const k of ['minipc', 'storage']) await unshare(olga, k);
    await olga.quit();
  });
};

// ---------------------------------------------------------------- real PCs (--real-vm)
const hashOf = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
const promptOf = (p) => p.wait(() => /[$#] ?$/m.test(window.FC.terminalText()), 90000, 'a prompt in the terminal');

// Types one line in the open terminal and waits for the answer.
async function typeLine(p, line, want, ms = 30000) {
  await p.page.locator('#term-host .xterm-helper-textarea').focus();
  await p.page.keyboard.type(`${line}\n`, { delay: 4 });
  await p.wait((re) => new RegExp(re).test(window.FC.terminalText()), ms, `${want} in the terminal`, want).catch(async (e) => {
    throw new Error(`${e.message}; the terminal says: ${oneLine(await p.js(() => window.FC.terminalText())).slice(-300)}`);
  });
  return p.js(() => window.FC.terminalText());
}

async function openTerminal(p) {
  await p.tidy();
  await p.go('mystuff');
  await p.click('#mystuff-rentals [data-act="terminal"]:not([disabled])', 20000);
  await promptOf(p);
}

// Opens the terminal of the rented PC, runs a line and gives back what it printed.
async function inUbuntu(p, line, ms = 40000) {
  await openTerminal(p);
  const all = await typeLine(p, `clear; ${line}; echo THE-""END`, 'THE-END', ms);
  await p.click('#term-close').catch(() => {});
  return all.split('\n').map((x) => x.trimEnd()).filter(Boolean).slice(-70).join('\n');
}

const copyTimes = (id) => one("select r.epoch, r.state, extract(epoch from now() - r.backup_copy_at)::int as copy_s, extract(epoch from now() - r.backup_ok_at)::int as ok_s, (select alias from devices where id = r.standby_device) as backup from rentals r where r.id = $1", [id]);
const runsAgain = (p, id, epoch) => async (card) => {
  const now = await one('select epoch from rentals where id = $1', [id]);
  return Number(now.epoch) > epoch && card?.flow === 'on' && (await p.js((i) => window.FC.state.rentals.find((x) => x.id === i)?.state, id)) === 'active';
};

// 11. Two small real PCs: are the renter's files really there after the move to the backup PC?
parts.realmove = async () => {
  if (!REAL_VM) return void info('needs --real-vm');
  const from = Date.now();
  const t = await trio();
  info(`a real small PC with a backup PC was ready after ${Math.round((Date.now() - from) / 1000)} s`);
  let sum = '';
  await attempt('real PC: files written in the terminal', async () => {
    await openTerminal(t.rita);
    await t.rita.see('real-terminal');
    await typeLine(t.rita, 'ls -la ~ ; df -h ~/data | tail -1; printf "SEEN-%s\\n" OK', 'SEEN-OK');
    await typeLine(t.rita, 'mkdir -p ~/data/"my folder" && echo "treasure is under the bed" > ~/data/note.txt && echo two > ~/data/"my folder"/"letter 1.txt" && head -c 20000000 /dev/urandom > ~/data/big.bin && sync && printf "WROTE-%s\\n" OK', 'WROTE-OK', 60000);
    const text = await typeLine(t.rita, 'printf "SUM-%s-END\\n" $(sha256sum ~/data/big.bin | cut -c1-16)', 'SUM-[0-9a-f]{16}-END');
    sum = /SUM-([0-9a-f]{16})-END/.exec(text)[1];
    await t.rita.see('real-terminal-files');
    await t.rita.click('#term-close');
    ok(`wrote a note, a folder and 20 MB (${sum})`);
    info(`the copy on the backup PC: ${JSON.stringify(await copyTimes(t.id))}`);
  });
  await attempt('real PC: the login and the password', async () => {
    await t.rita.go('mystuff');
    await t.rita.see('real-mystuff', { scroll: true });
  });
  await attempt('real PC: the host gives notice, the PC moves with its disk', async () => {
    await t.rita.tidy();
    await t.rita.go('rented');
    await t.host.go('rent', 'share-pc');
    await t.host.click('#share-minipc-toggle');
    await t.host.wait(() => !!document.querySelector('#stop-notice-10'), 10000, 'the question when to stop');
    const noticeAt = Date.now();
    await t.host.click('#stop-notice-10');
    let fresh = null;
    for (; Date.now() - noticeAt < 150000 && !fresh; await sleep(1000)) {
      const c = await copyTimes(t.id);
      if (c.copy_s !== null && c.copy_s < (Date.now() - noticeAt) / 1000 - 1) fresh = c;
    }
    check(!!fresh, 'a fresh copy of the disk went to the backup PC after the notice', JSON.stringify(await copyTimes(t.id)));
    info(`the copy was there ${Math.round((Date.now() - noticeAt) / 1000)} s after the notice`);
    await t.rita.see('real-move-announced');
    await t.back.see('real-move-announced');
    await hubUpLong();
    await q("update rentals set quit_notice_at = now() - interval '30 minutes', quit_at = now() - interval '1 second' where id = $1", [t.id]);
    const moveAt = Date.now();
    const seen = await follow(t.rita, `renter:${t.id}`, 300000, runsAgain(t.rita, t.id, 1));
    check(seen.ok, `the PC runs again on the backup PC (${Math.round((Date.now() - moveAt) / 1000)} s after the first one stopped)`);
    await t.rita.see('real-moved', { scroll: true });
    info(`messages: ${JSON.stringify(await t.rita.js(() => window.uvTold))}`);
    await openTerminal(t.rita);
    const text = await typeLine(t.rita, 'cat ~/data/note.txt; ls -la ~/data ~/data/"my folder"; printf "SUM-%s-END\\n" $(sha256sum ~/data/big.bin | cut -c1-16)', 'SUM-[0-9a-f]*-END', 60000);
    await t.rita.see('real-files-after-the-move');
    check(/treasure is under the bed/.test(text), 'the note came along to the backup PC', text.slice(-600));
    check(/letter 1\.txt/.test(text), 'the folder came along to the backup PC', text.slice(-600));
    check(text.includes(`SUM-${sum}-END`), 'the 20 MB file is the same after the move', text.slice(-200));
    await typeLine(t.rita, 'echo "second note" > ~/data/second.txt && sync && printf "WROTE-%s\\n" TWO', 'WROTE-TWO');
    await t.rita.click('#term-close');
  });
  await attempt('real PC: the new host loses power, the first one takes over again', async () => {
    await t.host.tidy();
    await share(t.host);
    await hubUpLong();
    const wait = Date.now();
    let c = null;
    for (; Date.now() - wait < 240000; await sleep(1500)) {
      c = await copyTimes(t.id);
      if (c.backup && c.copy_s !== null) break;
    }
    check(!!c?.backup && c.copy_s !== null, `the first host became the backup PC and got a copy after ${Math.round((Date.now() - wait) / 1000)} s`, JSON.stringify(c));
    await t.rita.go('rented');
    await t.back.kill();
    const ben = await uid('Ben');
    await q("update devices set last_seen = now() - interval '10 minutes' where owner = $1", [ben]);
    const at = Date.now();
    const again = runsAgain(t.rita, t.id, Number(c.epoch));
    const seen = await follow(t.rita, `renter:${t.id}`, 420000, async (card) => {
      await q("update devices set last_seen = now() - interval '10 minutes' where owner = $1 and last_seen > now() - interval '5 minutes'", [ben]);
      return again(card);
    });
    check(seen.ok, `the PC runs again ${Math.round((Date.now() - at) / 1000)} s after the host lost power`);
    await t.rita.see('real-after-power-loss', { scroll: true });
    info(`messages: ${JSON.stringify(await t.rita.js(() => window.uvTold))}`);
    await openTerminal(t.rita);
    const text = await typeLine(t.rita, 'cat ~/data/note.txt ~/data/second.txt; ls ~/data; printf "SUM-%s-END\\n" $(sha256sum ~/data/big.bin | cut -c1-16)', 'SUM-[0-9a-f]*-END', 60000);
    await t.rita.see('real-files-after-power-loss');
    check(/treasure is under the bed/.test(text) && /second note/.test(text) && text.includes(`SUM-${sum}-END`), 'all files are there after the host lost power', text.slice(-500));
    await t.rita.click('#term-close');
  });
  await attempt('real PC: stop', async () => {
    await t.rita.tidy();
    await t.rita.go('mystuff');
    await t.rita.click('#mystuff-rentals [data-act="stop"]');
    await sleep(600);
    await t.rita.see('real-stop-question');
    const at = Date.now();
    if (await t.rita.has('#btn-confirm-yes')) await t.rita.click('#btn-confirm-yes');
    await t.rita.wait((i) => ['ended', undefined].includes(window.FC.state.rentals.find((r) => r.id === i)?.state), 60000, 'the rental to be over', t.id);
    info(`stopped in ${((Date.now() - at) / 1000).toFixed(1)} s`);
    await t.rita.see('real-stopped');
  });
  for (const p of [t.host, t.back]) if (p.app) await unshare(p).catch(() => {});
};

// ---- the screen of a rented Ubuntu PC
const viewerOf = (p) => p.page.frames().find((f) => /desktop\.html/.test(f.url()));
// What is on the rented screen: size, how many colours, and a number that changes with the picture.
async function rentedScreen(p) {
  const f = viewerOf(p);
  if (!f) return null;
  return f.evaluate(() => {
    const c = document.querySelector('#screen canvas');
    if (!c || !c.width) return null;
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    const set = new Set();
    let n = 0;
    for (let i = 0; i < d.length; i += 4 * 37) {
      const v = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
      set.add(v);
      n = (Math.imul(n, 31) + v) | 0;
    }
    const r = c.getBoundingClientRect();
    return { w: c.width, h: c.height, colours: set.size, picture: n, box: [r.x, r.y, r.width, r.height].map(Math.round) };
  }).catch(() => null);
}
const connected = (p, ms, what = 'the desktop to be connected') => p.wait(() => {
  const l = document.querySelector('#desktop-layer');
  return !!l && l.getClientRects().length > 0 && !!l.querySelector('[data-mode="ok"]') && !(document.querySelector('#desktop-cover')?.getClientRects().length > 0);
}, ms, what);
// Like connected(), and writes down every text of the desktop window with its time.
async function connects(p, ms) {
  const at = Date.now();
  let last = '';
  for (; Date.now() - at < ms; await sleep(400)) {
    const now = await p.js(() => {
      const l = document.querySelector('#desktop-layer');
      if (!l || !l.getClientRects().length) return 'closed';
      const c = document.querySelector('#desktop-cover');
      const open = c && c.getClientRects().length > 0;
      return [l.querySelector('[data-mode]')?.innerText, open ? document.querySelector('#desktop-cover-text')?.innerText : 'no cover'].join(' | ');
    }).catch((e) => String(e.message).slice(0, 60));
    if (now !== last) info(`desktop window after ${((Date.now() - at) / 1000).toFixed(1)} s: ${now}`);
    last = now;
    if (/^Connected \| no cover/.test(now)) return true;
    if (/^Not connected/.test(now)) return false;
  }
  return false;
}
// The line between the app and the rented screen: when it opens and closes and how much goes over it (no address).
function watchScreenLine(p) {
  let n = 0;
  p.page.on('websocket', (w) => {
    const me = ++n;
    const at = Date.now();
    const size = { got: 0, sent: 0, first: '' };
    w.on('framereceived', (x) => {
      const b = Buffer.from(x.payload || '');
      size.got += b.length;
      if (!size.first) size.first = b.subarray(0, 11).toString('latin1').replace(/[^ -~]/g, '.');
    });
    w.on('framesent', (x) => { size.sent += Buffer.from(x.payload || '').length; });
    w.on('socketerror', (e) => info(`screen line ${me}: error ${String(e).slice(0, 120)}`));
    w.on('close', () => info(`screen line ${me}: closed after ${((Date.now() - at) / 1000).toFixed(1)} s, got ${size.got} bytes (first "${size.first}"), sent ${size.sent}`));
    info(`screen line ${me}: opened`);
  });
  p.page.on('console', (m) => { if (/desktop|rfb|websocket|vnc|refused/i.test(m.text() + m.location().url)) info(`page says: ${m.type()} ${m.text().replace(/ws:\S+/g, 'ws:...').slice(0, 200)}`); });
}
// Waits until the rented screen changed and says how long it took.
async function changes(p, from, ms = 8000) {
  const at = Date.now();
  for (; Date.now() - at < ms; await sleep(150)) {
    const s = await rentedScreen(p);
    if (s && s.picture !== from?.picture) return { ms: Date.now() - at, s };
  }
  return null;
}
// Keys go to the rented PC (its picture has the focus, like after a click into it).
async function typeInUbuntu(p, text, delay = 25) {
  await viewerOf(p).evaluate(() => window.fcDesktop.focus());
  await p.page.keyboard.type(text, { delay });
}
const fileList = (p) => p.js(() => Array.from(document.querySelectorAll('#desktop-file-list .file')).map((e) => e.innerText.replace(/\s+/g, ' ').trim()));
async function filesWindow(p) {
  if (!(await p.has('#desktop-file-list'))) await p.click('#desktop-files');
  await p.wait(() => document.querySelector('#desktop-file-refresh') && !document.querySelector('#desktop-file-refresh').disabled, 40000, 'the list of files in Ubuntu');
}
async function sendFile(p, file, { ms = 60000, cancelAt = null } = {}) {
  await filesWindow(p);
  await p.page.locator('#desktop-file-picker').setInputFiles(file);
  await sleep(250);
  const preview = await p.text('#desktop-file-name');
  const at = Date.now();
  await p.click('#desktop-file-send');
  const seen = [];
  let stop = cancelAt;
  for (; Date.now() - at < ms; await sleep(stop === null ? 250 : 60)) {
    const s = await p.text('#desktop-file-status');
    if (s && s !== seen[seen.length - 1]) seen.push(s);
    if (stop !== null && Number((/(\d+)\s?%/.exec(s) || [])[1]) >= stop) {
      await p.click('#desktop-file-cancel');
      stop = null;
    }
    if (!(await p.js(() => document.querySelector('#desktop-file-refresh')?.disabled)) && s && !/Sending|Cancelling/.test(s)) break;
  }
  const s = (Date.now() - at) / 1000;
  await sleep(300);
  return { preview, s, last: await p.text('#desktop-file-status'), steps: seen, list: await fileList(p) };
}
async function saveFile(p, name, to, ms = 60000) {
  await filesWindow(p);
  await p.app.evaluate((_e, v) => { global.uv.save = v; }, to);
  const at = Date.now();
  await p.page.locator('#desktop-file-list .file').filter({ hasText: name }).first().locator('button').click({ timeout: 8000 });
  await sleep(150);
  await p.wait(() => !document.querySelector('#desktop-file-refresh').disabled && !/Saving|\d\s?%/.test(document.querySelector('#desktop-file-status')?.innerText || ''), ms, `"${name}" to be saved`);
  return { s: (Date.now() - at) / 1000, last: await p.text('#desktop-file-status') };
}
// Drags real files or folders from Windows onto a place in the window.
async function dropOn(p, sel, files) {
  const box = await p.page.locator(sel).first().boundingBox();
  const cdp = await p.page.context().newCDPSession(p.page);
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2, data: { items: [], files, dragOperationsMask: 1 } };
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await cdp.send('Input.dispatchDragEvent', { type, ...at });
    await sleep(150);
  }
  await cdp.detach();
}

// 12. A real Ubuntu 26.04 desktop: open, mouse, keyboard, copy text and files, full screen, close, restart, stop
// --go <file>: real PCs start only when this file is there (so two runs never have more real PCs than the memory allows).
async function waitForGo() {
  const file = arg('--go');
  if (!file) return;
  info(`waiting for ${file}`);
  for (const from = Date.now(); !fs.existsSync(file) && Date.now() - from < 20 * 60000;) await sleep(1000);
}

parts.realdesk = async () => {
  if (!REAL_VM || !IMAGES) return void info('needs --real-vm --images <folder>');
  const hanna = await ready('Hanna');
  const rita = await ready('Rita');
  await endAll(rita);
  await hanna.go('rent', 'share-pc');
  info(`Hanna shares 4 cores: ${await setSelect(hanna, '#share-cores', 4)}, 4 GB: ${await setSelect(hanna, '#share-ram', 4)}`);
  await sleep(500);
  await share(hanna);
  await hanna.see('real-share-on', { scroll: true });
  await hubUpLong();
  await q('update profiles set credits_micro = 200000000 where id = $1', [await uid('Rita')]);
  const mine = path.join(rita.base, 'my files');
  fs.mkdirSync(path.join(mine, 'Urlaub 2026'), { recursive: true });
  const small = path.join(mine, 'shopping list.txt');
  const umlaut = path.join(mine, 'Grüße aus Köln (1) – final.txt');
  const big = path.join(mine, 'Big film.bin');
  fs.writeFileSync(small, 'milk\nbread\n');
  fs.writeFileSync(umlaut, 'Schöne Grüße\n'.repeat(50));
  fs.writeFileSync(path.join(mine, 'Urlaub 2026', 'photo.txt'), 'a photo');
  fs.writeFileSync(big, crypto.randomBytes(200 * 1024 * 1024));
  let id = null;
  await waitForGo();
  watchScreenLine(rita);
  rita.keepDesktop = true; // the next case goes on in the open desktop
  const rentedAt = Date.now();
  await attempt('Ubuntu desktop: rent it and wait until it can be used', async () => {
    id = await rentPc(rita, hanna, { cores: 4, ram: 4, disk: 10, backup: false, system: 'ubuntu2604', edition: 'desktop', look: true });
    await sleep(1500);
    await rita.see('real-desktop-starting', { scroll: true });
    const boot = rita.app.windows().find((w) => /boot\.html/.test(w.url()));
    if (boot) await rita.see('real-desktop-starting-window', { page: boot });
    await active(rita, id);
    info(`the PC is ready ${Math.round((Date.now() - rentedAt) / 1000)} s after renting`);
    if (boot && !boot.isClosed()) await rita.see('real-desktop-ready-window', { page: boot });
    const itself = await rita.wait(() => document.querySelector('#desktop-layer')?.getClientRects().length > 0, 20000, 'the desktop to open by itself').catch(() => false);
    check(itself, 'the desktop opens by itself when the PC is ready');
    if (!itself) {
      await rita.see('real-desktop-not-open');
      await rita.tidy();
      await rita.go('mystuff');
      await rita.click('#mystuff-rentals [data-act="desktop"]');
    }
    await rita.see('real-desktop-connecting', { both: false });
    let on = await connects(rita, 180000);
    for (let k = 1; !on && k <= 3; k++) {
      await rita.see('real-desktop-not-connected');
      odd(`the desktop is not connected ${Math.round((Date.now() - rentedAt) / 1000)} s after renting, now "Reconnect" number ${k}`);
      if (!(await rita.has('#desktop-reconnect'))) break;
      await rita.click('#desktop-reconnect');
      on = await connects(rita, 100000);
    }
    if (!on) {
      rita.keepDesktop = false;
      await rita.tidy();
      await rita.go('mystuff');
      await rita.see('real-desktop-closed', { scroll: true });
      const said = await inUbuntu(rita, 'tail -n 45 ~/.cache/fc-desktop.log; echo ---; ps -eo etimes,comm | grep -E "Xvnc|freerdp|gnome-shell|gnome-remote|gdm" ; uptime; free -m | head -n 2');
      info(`inside Ubuntu:\n${said}`);
      throw new Error('the desktop never connected');
    }
    info(`connected ${Math.round((Date.now() - rentedAt) / 1000)} s after renting`);
    let s = null;
    const at = Date.now();
    for (; Date.now() - at < 120000; await sleep(500)) {
      s = await rentedScreen(rita);
      if (s && s.colours > 40) break;
    }
    check(s?.colours > 40, `a picture of the desktop came ${Math.round((Date.now() - at) / 1000)} s after "Connected"`, JSON.stringify(s));
    await sleep(4000);
    info(`the rented screen: ${JSON.stringify(await rentedScreen(rita))}`);
    await rita.see('real-desktop');
  });
  if (!id || !(await rita.has('#desktop-layer'))) throw new Error('no desktop, so nothing more to test here');
  const typed = `typed ${crypto.randomBytes(3).toString('hex')}`;
  const signs = "{} [] | ~ @ # % & * ' / ? ! < > = + ; : _ -";
  await attempt('Ubuntu desktop: mouse and keyboard', async () => {
    let s = await rentedScreen(rita);
    const [x, y, w, h] = s.box;
    const layer = await rita.page.locator('#desktop-frame').boundingBox();
    const point = (fx, fy) => [layer.x + x + w * fx, layer.y + y + h * fy];
    await rita.page.mouse.move(...point(0.5, 0.5));
    await sleep(800);
    s = await rentedScreen(rita);
    await rita.page.mouse.click(...point(0.5, 0.5), { button: 'right' });
    const menu = await changes(rita, s);
    check(!!menu, 'a right click on the desktop opens a menu', 'nothing changed on the screen in 8 s');
    if (menu) info(`the menu came after ${menu.ms} ms`);
    await sleep(700);
    await rita.see('real-desktop-right-click', { both: false });
    await rita.page.keyboard.press('Escape');
    await sleep(700);
    s = await rentedScreen(rita);
    await viewerOf(rita).evaluate(() => window.fcDesktop.focus());
    await rita.page.keyboard.press('Control+Alt+t');
    const term = await changes(rita, s, 15000);
    check(!!term, 'Ctrl+Alt+T opens a terminal in Ubuntu', 'nothing changed on the screen in 15 s');
    await sleep(6000);
    await rita.see('real-desktop-terminal', { both: false });
    await typeInUbuntu(rita, `echo "${typed} ${signs}" > ~/data/typed.txt; ls ~ > ~/data/home.txt\n`);
    await sleep(1500);
    await rita.see('real-desktop-typed', { both: false });
    await filesWindow(rita);
    const list = await fileList(rita);
    check(list.some((l) => /typed\.txt/.test(l)), 'what was typed on the keyboard arrived in Ubuntu', JSON.stringify(list));
    const back = path.join(mine, 'typed back.txt');
    info(`save the typed file: ${JSON.stringify(await saveFile(rita, 'typed.txt', back))}`);
    const text = fs.existsSync(back) ? fs.readFileSync(back, 'utf8') : '(no file)';
    check(text.trim() === `${typed} ${signs}`, 'every key arrived right', JSON.stringify(text));
    await rita.page.keyboard.press('Escape');
  });
  await attempt('Ubuntu desktop: copy text in and out', async () => {
    const line = 'Grüße from Windows – 100 % ✓';
    await typeInUbuntu(rita, 'cat > ~/data/clip.txt\n');
    await rita.click('#desktop-clipboard');
    await sleep(500);
    await rita.see('real-desktop-clipboard');
    await rita.page.locator('#clipboard-out').fill(line);
    await rita.click('#clipboard-send');
    await sleep(900);
    info(`after "Send to Ubuntu": window open ${await rita.has('#clipboard-out')}, status "${await rita.text('#clipboard-status')}", title "${await rita.js(() => document.querySelector('#desktop-layer .term-titles')?.innerText)}"`);
    if (await rita.has('#clipboard-out')) await rita.page.keyboard.press('Escape');
    await sleep(300);
    await viewerOf(rita).evaluate(() => window.fcDesktop.focus());
    await rita.page.keyboard.press('Control+Shift+v');
    await sleep(900);
    await rita.page.keyboard.press('Enter');
    await rita.page.keyboard.press('Control+d');
    await sleep(900);
    await rita.see('real-desktop-pasted', { both: false });
    const back = path.join(mine, 'clip back.txt');
    const saved = await saveFile(rita, 'clip.txt', back);
    await rita.page.keyboard.press('Escape');
    const text = fs.existsSync(back) ? fs.readFileSync(back, 'utf8') : '(no file)';
    check(text.trim() === line, 'text copied from this PC arrives in Ubuntu', `${JSON.stringify(text)} ${JSON.stringify(saved)}`);
    await typeInUbuntu(rita, 'clear; echo from-ubuntu-to-windows\n');
    await sleep(900);
    await rita.page.keyboard.press('Control+Shift+a');
    await sleep(400);
    await rita.page.keyboard.press('Control+Shift+c');
    await sleep(1500);
    await rita.click('#desktop-clipboard');
    await sleep(500);
    const incoming = await rita.js(() => document.querySelector('#clipboard-in')?.value);
    check(/from-ubuntu-to-windows/.test(incoming || ''), 'text copied in Ubuntu arrives on this PC', JSON.stringify(incoming));
    await rita.see('real-desktop-clipboard-in');
    if (incoming) {
      await rita.click('#clipboard-copy');
      await sleep(400);
      check((await rita.js(() => window.uvClip)) === incoming, '"Copy to this PC" copies it', await rita.text('#clipboard-status'));
    }
    await rita.page.keyboard.press('Escape');
  });
  await attempt('Ubuntu desktop: copy files both ways', async () => {
    await filesWindow(rita);
    await rita.see('real-files-window');
    for (const f of [small, umlaut]) {
      const r = await sendFile(rita, f);
      check(r.last === 'Sent to Home > data.' && r.list.some((l) => l.normalize('NFC').includes(path.basename(f))), `"${path.basename(f)}" was sent in ${r.s.toFixed(1)} s`, JSON.stringify(r));
    }
    await rita.see('real-files-sent');
    const twice = await sendFile(rita, small);
    info(`the same file again: ${JSON.stringify({ last: twice.last, preview: twice.preview })}`);
    await rita.see('real-files-same-again', { both: false });
    for (const f of [small, umlaut]) {
      const to = path.join(mine, `back ${path.basename(f)}`);
      const r = await saveFile(rita, path.basename(f), to);
      check(fs.existsSync(to) && hashOf(to) === hashOf(f), `"${path.basename(f)}" came back the same`, JSON.stringify(r));
    }
    await dropOn(rita, '#desktop-file-drop', [path.join(mine, 'Urlaub 2026')]);
    await sleep(500);
    info(`a folder dropped: "${await rita.text('#desktop-file-status')}", ready to send: ${await rita.has('#desktop-file-send')}`);
    await rita.see('real-files-folder', { both: false });
    await dropOn(rita, '#desktop-file-drop', [small, umlaut]);
    await sleep(500);
    info(`two files dropped: "${await rita.text('#desktop-file-status')}"`);
    const other = path.join(mine, 'dropped file.txt');
    fs.writeFileSync(other, 'dropped');
    await dropOn(rita, '#desktop-file-drop', [other]);
    await sleep(500);
    check(/dropped file\.txt/.test(await rita.text('#desktop-file-name')), 'a file dropped on the window is ready to be sent', await rita.text('#desktop-file-status'));
    if (await rita.has('#desktop-file-send')) await rita.click('#desktop-file-send');
    await sleep(2500);
    info(`the dropped file: "${await rita.text('#desktop-file-status')}" ${JSON.stringify(await fileList(rita))}`);
  });
  await attempt('Ubuntu desktop: a file of 200 MB, cancelled and complete', async () => {
    const stopped = await sendFile(rita, big, { ms: 120000, cancelAt: 20 });
    info(`cancelled: ${JSON.stringify({ s: stopped.s, last: stopped.last, steps: stopped.steps.slice(0, 3), n: stopped.steps.length })}`);
    await rita.see('real-files-cancelled', { both: false });
    await rita.click('#desktop-file-refresh').catch(() => {});
    await sleep(1500);
    const list = await fileList(rita);
    check(stopped.last === 'Transfer cancelled.' && !list.some((l) => /Big film/.test(l)), 'a cancelled file leaves nothing behind in Ubuntu', `${stopped.last} ${JSON.stringify(list)}`);
    const whole = await sendFile(rita, big, { ms: 300000 });
    check(whole.last === 'Sent to Home > data.' && whole.list.some((l) => /Big film/.test(l)), `200 MB were sent in ${Math.round(whole.s)} s`, JSON.stringify({ last: whole.last, list: whole.list }));
    await rita.see('real-files-200mb');
    const to = path.join(mine, 'Big film back.bin');
    const r = await saveFile(rita, 'Big film', to, 300000);
    check(fs.existsSync(to) && hashOf(to) === hashOf(big), `200 MB came back the same in ${Math.round(r.s)} s`, JSON.stringify(r));
    fs.rmSync(to, { force: true });
    await rita.page.keyboard.press('Escape');
  });
  await attempt('Ubuntu desktop: full screen and back', async () => {
    // The window must not jump onto the screen of the person at this PC: only the page fills its window.
    await rita.app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) w.setFullScreenable(false); });
    const before = await rentedScreen(rita);
    await rita.click('#desktop-fullscreen');
    await sleep(3000);
    const full = await rentedScreen(rita);
    info(`full screen: ${await rita.js(() => !!document.fullscreenElement)}, screen ${before?.w}x${before?.h} -> ${full?.w}x${full?.h}, box ${JSON.stringify(full?.box)}`);
    const at = await rita.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getBounds().x));
    if (at.some((x) => x > -5000)) odd(`(test) a window came onto the real screen: ${JSON.stringify(at)}`);
    await rita.see('real-desktop-full-screen', { both: false });
    await rita.js(() => document.fullscreenElement && document.exitFullscreen());
    await sleep(2500);
    const after = await rentedScreen(rita);
    check(after && before && after.w === before.w && after.h === before.h, 'after full screen the desktop has its old size', JSON.stringify([before, after]));
    for (const size of [SMALL, BIG]) {
      await rita.resize(size);
      await sleep(2500);
      const s = await rentedScreen(rita);
      const stage = await rita.page.locator('#desktop-frame').boundingBox();
      check(s && Math.abs(s.box[2] - stage.width) <= 2 && Math.abs(s.box[3] - stage.height) <= 2, `the desktop fills the window at ${size.join('x')}`, JSON.stringify([s, stage]));
    }
  });
  await attempt('Ubuntu desktop: close and open again', async () => {
    await rita.click('#desktop-close');
    await sleep(800);
    await rita.see('real-desktop-closed', { scroll: true });
    await rita.go('mystuff');
    const at = Date.now();
    await rita.click('#mystuff-rentals [data-act="desktop"]');
    await connected(rita, 60000);
    info(`open again in ${((Date.now() - at) / 1000).toFixed(1)} s`);
    await sleep(1500);
    check((await rentedScreen(rita))?.colours > 40, 'the desktop is there again after closing it');
    await rita.see('real-desktop-again', { both: false });
  });
  await attempt('Ubuntu desktop: the app closed and opened again while it runs', async () => {
    await rita.quit();
    await rita.open();
    await signIn(rita);
    await rita.wait((i) => window.FC.state.rentals.find((r) => r.id === i)?.state === 'active', 120000, 'the PC to be there again', id);
    await rita.see('real-desktop-app-again', { both: false });
    if (!(await rita.has('#desktop-layer'))) {
      await rita.tidy();
      await rita.go('mystuff');
      await rita.click('#mystuff-rentals [data-act="desktop"]', 30000);
    }
    await connected(rita, 90000);
    await filesWindow(rita);
    const list = await fileList(rita);
    check(list.some((l) => /shopping list/.test(l)), 'the files are still there after the app was closed', JSON.stringify(list));
    await rita.page.keyboard.press('Escape');
  });
  await attempt('Ubuntu desktop: Ubuntu restarted from inside', async () => {
    const at = Date.now();
    await viewerOf(rita).evaluate(() => window.fcDesktop.focus());
    const s = await rentedScreen(rita);
    await rita.page.keyboard.press('Control+Alt+t');
    await changes(rita, s, 10000);
    await sleep(3500);
    await typeInUbuntu(rita, 'systemctl reboot\n');
    const steps = [];
    let gone = false;
    for (; Date.now() - at < 240000; await sleep(500)) {
      const now = await rita.js((i) => {
        const l = document.querySelector('#desktop-layer');
        const r = window.FC.state.rentals.find((x) => x.id === i);
        return `${l?.querySelector('[data-mode]')?.innerText || '-'} | ${document.querySelector('#desktop-cover')?.getClientRects().length ? document.querySelector('#desktop-cover-text').innerText : ''} | ${r?.state} ${r?.message || ''}`;
      }, id).catch((e) => e.message);
      if (now !== steps[steps.length - 1]?.now) steps.push({ s: Math.round((Date.now() - at) / 1000), now });
      if (!/^Connected/.test(now)) gone = true;
      if (gone && /^Connected \|\s*\| active/.test(now)) break;
      if (!gone && Date.now() - at > 45000) break;
    }
    info(`restart: ${JSON.stringify(steps).slice(0, 1500)}`);
    await rita.see('real-desktop-after-restart');
    if (!gone) return void info('Ubuntu did not restart from the terminal of its desktop (it may ask for the password)');
    await connected(rita, 60000);
    await filesWindow(rita);
    const list = await fileList(rita);
    check(list.some((l) => /shopping list/.test(l)), 'the files are still there after Ubuntu was restarted', JSON.stringify(list));
    await rita.page.keyboard.press('Escape');
    return undefined;
  });
  rita.keepDesktop = false;
  await attempt('Ubuntu desktop: the terminal window of the app, and the Rented page', async () => {
    await rita.tidy();
    await rita.go('mystuff');
    if (await rita.has('#mystuff-rentals [data-act="terminal"]')) {
      await openTerminal(rita);
      const text = await typeLine(rita, 'ls ~/data; printf "SEEN-%s\\n" OK', 'SEEN-OK');
      check(/shopping list/.test(text), 'the terminal shows the same files', text.slice(-300));
      await rita.see('real-desktop-app-terminal');
      await rita.click('#term-close');
    } else info('My stuff has no Terminal button for an Ubuntu desktop');
    await rita.go('rented');
    await rita.see('real-desktop-rented', { scroll: true });
    await hanna.go('rented');
    await hanna.see('real-desktop-rented', { scroll: true });
  });
  await attempt('Ubuntu desktop: stop', async () => {
    await rita.tidy();
    await rita.go('mystuff');
    await rita.click('#mystuff-rentals [data-act="stop"]');
    await sleep(700);
    await rita.see('real-desktop-stop-question');
    info(`the question: ${await rita.text('.dialog-backdrop:not(.leaving) .dialog')}`);
    if (await rita.has('#btn-confirm-yes')) await rita.click('#btn-confirm-yes');
    await rita.wait((i) => ['ended', undefined].includes(window.FC.state.rentals.find((r) => r.id === i)?.state), 60000, 'the rental to be over', id);
    await rita.see('real-desktop-stopped', { scroll: true });
  });
  await endAll(rita).catch(() => {});
  await unshare(hanna).catch(() => {});
};

async function attempt(what, fn) {
  if (CASE && !what.startsWith('part ') && !CASE.test(what)) return;
  info(`--- ${what}`);
  try {
    await fn();
  } catch (e) {
    note('FAIL', `${what}: ${oneLine(e.message).slice(0, 300)}`);
  }
  for (const p of Object.values(people)) {
    if (!p.app) continue;
    const told = await p.js(() => window.uvTold.splice(0)).catch(() => []);
    if (told.length) note('text', `${what}: messages ${p.name} got: ${JSON.stringify(told)}`);
    for (const t of told) if (!sentences.has(t)) sentences.set(t, `message in "${what}"`);
    await p.tidy().catch(() => {});
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of ['user-view.log', 'texts.txt', 'sentences.txt']) fs.rmSync(path.join(OUT, f), { force: true });
  const names = ONLY.length ? ONLY.filter((n) => parts[n]) : Object.keys(parts); // in the order asked for
  const wrong = ONLY.filter((n) => !parts[n]);
  if (wrong.length) throw new Error(`unknown part ${wrong.join(', ')}; there are ${Object.keys(parts).join(', ')}`);
  try {
    await startWorld();
    info(`test hub on port ${hub.port}, data in ${RUN}, pictures in ${OUT}`);
    for (const n of names) {
      part = n;
      const from = Date.now();
      await attempt(`part ${n}`, parts[n]);
      for (const p of Object.values(people)) {
        if (!p.app) continue;
        const s = await p.js(() => { const x = window.uvShift || []; window.uvShift = []; return x; }).catch(() => []);
        for (const x of s) odd(`${p.name}: things jumped by themselves on page ${x.tab}: ${x.what} (${x.v})`);
        const out = await p.outside().catch(() => null);
        for (const b of out?.boxes || []) odd(`${p.name}: a Windows message box: ${b}`);
      }
      info(`part ${n} took ${Math.round((Date.now() - from) / 1000)} s`);
    }
  } finally {
    part = 'end';
    fs.writeFileSync(path.join(OUT, 'sentences.txt'), Array.from(sentences, ([l, w]) => `${l}\t(${w})`).join('\n'));
    for (const p of Object.values(people)) {
      await p.quit().catch(() => {});
      const logs = path.join(p.data, 'logs');
      if (fs.existsSync(logs)) fs.cpSync(logs, path.join(OUT, 'logs', p.profile), { recursive: true, force: true });
      p.cable?.stop();
    }
    await hub?.close().catch(() => {});
    if (!KEEP) {
      try {
        const inside = path.relative(RUN, OUT);
        if (inside.startsWith('..') || path.isAbsolute(inside)) fs.rmSync(RUN, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      } catch (e) {
        info(`could not remove ${RUN}: ${e.message}`);
      }
    }
    const count = (k) => notes.filter((n) => n.kind === k).length;
    info(`done: ${count('ok')} fine, ${count('ODD')} odd, ${count('FAIL')} failed`);
  }
}

main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
