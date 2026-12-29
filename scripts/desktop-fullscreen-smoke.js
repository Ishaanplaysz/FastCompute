'use strict';
// Disposable local rental, real Electron window and full Ubuntu Desktop. Leave the test window visible.
// Set FASTCOMPUTE_IMAGES to an isolated cache, then:
// node scripts\dev.mjs node scripts\desktop-fullscreen-smoke.js --out <shots> [--restart] [--os ubuntu2610]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { parseArgs } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const { _electron: electron } = require('playwright');
const { Client } = require('ssh2');

const { values } = parseArgs({ options: {
  app: { type: 'string' }, out: { type: 'string' },
  os: { type: 'string', default: 'ubuntu2604' }, scale: { type: 'string' },
  restart: { type: 'boolean' },
} });
const system = values.os;
assert(['ubuntu2604', 'ubuntu2610'].includes(system));
assert(values.out && process.env.FASTCOMPUTE_IMAGES, 'Pass --out and set FASTCOMPUTE_IMAGES to an isolated image folder');
assert(os.freemem() >= 7.5 * 2 ** 30, 'Need 7.5 GiB available to start this 4 GiB desktop test');
const local = path.join(process.env.LOCALAPPDATA, 'FastCompute');
const appDir = path.resolve(values.app || path.join(__dirname, '..'));
const load = createRequire(path.join(appDir, 'package.json'));
const { startHub } = load('./hub-local/server');
const { Engine } = load('./engine/engine');
const { createStandaloneBridge } = load('./engine/bridge');
const { termsVersion, rulesVersion, hostVersion } = load('./engine/legal').load();
const { newSshKey } = load('./engine/identity');
const base = load('./engine/vm/base-image');
const images = load('./engine/vm/ubuntu-image');
const image = images.systemFor(system, 'desktop', { ramGb: 4 });
assert(fs.existsSync(base.imagePath()) && base.baseImageInfo()?.sha256, 'Need a cached mini-PC base image');
assert(image.real && image.ready() && images.ubuntuImageReady(system), 'Need full and light images; refusing to fall back or download');
const start = Date.now();
const seconds = (since) => ((Date.now() - since) / 1000).toFixed(2);
const log = (msg) => console.log(`${seconds(start)}s  ${msg}`);

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms;
  do {
    const v = await fn();
    if (v) return v;
    await sleep(250);
  } while (Date.now() < until);
  throw new Error(`Timed out: ${what}`);
}

function guestCommand(guest, command) {
  return new Promise((resolve, reject) => guest.ssh.exec(command, (err, ch) => {
    if (err) return reject(err);
    let out = '', stderr = '';
    ch.on('error', reject);
    ch.on('data', (d) => { out += d; });
    ch.stderr.on('data', (d) => { stderr += d; });
    ch.on('close', (code) => {
      if (code !== 0) reject(new Error(`Guest check exited ${code}: ${stderr}`));
      else resolve(out.trim());
    });
  }));
}

// Puts this test's own SSH key into the rented PC through its terminal, as a renter could do by hand.
async function addKey(page, rentalId, key) {
  await page.evaluate(async ([id, line]) => {
    const { termId } = await window.fc.call('terminal.open', { rentalId: id });
    let off;
    let text = '';
    try {
      await new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error(`The key did not go in: ${text}`)), 30000);
        off = window.fc.on('terminal.data', (d) => {
          if (d.termId === termId && (text += d.data).includes('KEY-IN')) resolve();
        });
        window.fc.call('terminal.write', { termId, data: `${line} && echo KEY-""IN\n` }).catch(reject);
      });
    } finally {
      off();
      await window.fc.call('terminal.close', { termId });
    }
  }, [rentalId, `umask 077; mkdir -p ~/.ssh && echo '${key}' >> ~/.ssh/authorized_keys`]);
}

// Read Mutter's active mode (not the first supported mode) and the actual X11 window over SSH.
// The host runs in this process, so the rented PC's SSH port is on 127.0.0.1.
async function observeGuest(port, privateKey) {
  const ssh = new Client();
  const state = { modes: {}, ssh };
  let partial = '';
  await new Promise((resolve, reject) => {
    ssh.on('error', (e) => { state.error = e; reject(e); });
    ssh.once('ready', () => ssh.exec('export XDG_RUNTIME_DIR=/run/user/$(id -u); export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus; python3 -u -', (err, ch) => {
      if (err) return reject(err);
      ch.on('error', (e) => { state.error = e; });
      ch.on('close', () => { state.error = new Error('Guest display probe stopped'); });
      ch.stderr.on('data', (d) => { state.error = new Error(`Guest display probe: ${d}`); });
      ch.on('data', (d) => {
        const rows = (partial + d).split('\n');
        partial = rows.pop();
        for (const row of rows) {
          state.modes = JSON.parse(row);
          log(`Guest ${row}`);
        }
      });
      ch.end(String.raw`
import json, os, re, subprocess, time
from gi.repository import Gio, GLib
prev = None
while True:
    info = {}
    if os.path.exists('/tmp/.X11-unix/X59'):
        out = subprocess.run(['xrandr', '--display', ':59', '--current'], capture_output=True, text=True)
        size = re.search(r'current (\d+) x (\d+)', out.stdout)
        if size: info['xvnc'] = list(map(int, size.groups()))
        tree = subprocess.run(['xwininfo', '-display', ':59', '-root', '-tree'], capture_output=True, text=True)
        window = re.search(r'(?im)^.*freerdp.*?\s+(\d+)x(\d+)([+-]\d+)([+-]\d+)', tree.stdout)
        if window:
            info['rdp'] = list(map(int, window.groups()[:2]))
            info['origin'] = list(map(int, window.groups()[2:]))
    if os.path.exists(os.environ['XDG_RUNTIME_DIR'] + '/bus'):
        try:
            bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
            name = 'org.gnome.Mutter.DisplayConfig'
            state = bus.call_sync(name, '/' + name.replace('.', '/'), name, 'GetCurrentState', None, None,
                                  Gio.DBusCallFlags.NO_AUTO_START, 1000, None).unpack()
            for monitor in state[1]:
                for mode in monitor[1]:
                    if mode[-1].get('is-current'): info['gnome'] = list(mode[1:3])
        except GLib.Error as e:
            info['waiting'] = e.code
    if info != prev:
        print(json.dumps(info))
        prev = info
    time.sleep(0.45)
`);
      resolve();
    }));
    ssh.connect({ host: '127.0.0.1', port, username: 'fc', privateKey, readyTimeout: 15000 });
  });
  return state;
}

function desktop() {
  const frame = document.getElementById('desktop-frame');
  const c = frame?.contentDocument?.querySelector('#screen canvas');
  const status = document.getElementById('desktop-status')?.textContent;
  if (!c?.width || !c.height) return { status };
  const stage = document.getElementById('desktop-stage').getBoundingClientRect();
  const rect = c.getBoundingClientRect();
  return { status, full: !!document.fullscreenElement, viewport: [innerWidth, innerHeight], dpr: devicePixelRatio,
    origin: [stage.left, stage.top], stage: [stage.width, stage.height], canvas: [c.width, c.height], displayed: [rect.width, rect.height] };
}

// The last drag position must reach a Wayland app *before* the next mouse
// event. Checking a VNC cursor or releasing first would hide a one-event lag.
async function checkDrag(page, guest, { viewport: [width, height] }) {
  await page.mouse.move(150, 150);
  const probe = `
import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, Gdk, GLib
win = Gtk.Window()
box = Gtk.EventBox()
win.add(box)
box.add_events(Gdk.EventMask.POINTER_MOTION_MASK | Gdk.EventMask.ENTER_NOTIFY_MASK |
               Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.BUTTON_RELEASE_MASK)
box.connect('enter-notify-event', lambda *_: print('ready'))
box.connect('button-press-event', lambda _, e: print('down', e.button))
box.connect('button-release-event', lambda _, e: print('up', e.button))
def moved(_, e):
    held = bool(e.state & Gdk.ModifierType.BUTTON1_MASK)
    print('drag' if held else 'move', int(e.x), int(e.y))
box.connect('motion-notify-event', moved)
win.fullscreen()
win.show_all()
win.present()
GLib.io_add_watch(0, GLib.IO_IN | GLib.IO_HUP, lambda *_: Gtk.main_quit() or False)
GLib.timeout_add_seconds(25, Gtk.main_quit)
Gtk.main()
`;
  const ch = await new Promise((resolve, reject) => guest.ssh.exec(`
    export XDG_RUNTIME_DIR=/run/user/$(id -u)
    export WAYLAND_DISPLAY=$(systemctl --user show-environment | sed -n 's/^WAYLAND_DISPLAY=//p')
    exec env GDK_BACKEND=wayland python3 -I -u -c "${probe}"`, (err, stream) => err ? reject(err) : resolve(stream)));
  let events = '', error = '';
  ch.on('data', (s) => { events += s; });
  ch.stderr.on('data', (s) => { error += s; });
  ch.on('error', (e) => { error += e.message; });
  const expect = async (kind, x, y) => {
    await waitFor(() => {
      if (error) throw Error(`Guest drag probe: ${error}`);
      return events.split('\n').some((line) => {
        if (x == null) return line === kind;
        const [type, a, b] = line.split(' ');
        return type === kind && Math.abs(Number(a) - x) <= 2 && Math.abs(Number(b) - y) <= 2;
      });
    }, 4000, `guest ${kind} ${x ?? ''} ${y ?? ''}`);
    events = '';
  };
  try {
    await expect('ready');
    const y = Math.floor(height / 2);
    const move = async (fraction, kind) => {
      const x = Math.floor(width * fraction);
      await page.mouse.move(x, y);
      await expect(kind, x, y);
    };
    await move(0.3, 'move');
    await page.mouse.down();
    try {
      await expect('down 1');
      await move(0.4, 'drag');
      await move(0.7, 'drag');
      await move(0.5, 'drag');
    } finally { await page.mouse.up(); }
    await expect('up 1');
    await move(0.6, 'move');
    log('GNOME received fullscreen motion, held-button drag, release and final motion');
  } finally { ch.end(); }
}

// The iframe canvas can lead the visible window by several frames. Sample the compositor instead.
async function picture(w, { info, save }) {
  const image = await w.webContents.capturePage();
  const { width, height } = image.getSize();
  const buf = image.toBitmap();
  const offset = (x, y) => 4 * (Math.floor((info.origin[1] + y) * height / info.viewport[1]) * width
    + Math.floor((info.origin[0] + x) * width / info.viewport[0]));
  const [sw, sh] = info.stage;
  let clock = 0, painted = 0;
  for (let y = 6; y < 32; y++) for (let x = Math.floor(sw * 0.4); x < sw * 0.6; x++) {
    const i = offset(x, y);
    if (buf[i] + buf[i + 1] + buf[i + 2] > 510) clock++;
  }
  // The fresh wallpaper has colour. Black borders, a grey login and scrollbars must not pass.
  for (const x of [0.08, 0.32, 0.52, 0.82, 0.99]) for (const y of [0.1, 0.3, 0.5, 0.8, 0.99]) {
    const i = offset(x * sw, y * sh);
    const hi = Math.max(buf[i], buf[i + 1], buf[i + 2]);
    if (hi > 48 && hi - Math.min(buf[i], buf[i + 1], buf[i + 2]) > 24 && buf[i + 3] === 255) painted++;
  }
  const b = w.getContentBounds();
  return { visible: w.isVisible() && !w.isMinimized(), full: w.isFullScreen(), bounds: [b.x, b.y, b.width, b.height],
    pixels: [width, height], clock: clock > 16, painted, png: save ? image.toPNG().toString('base64') : undefined };
}

async function run(root) {
  const data = path.join(root, 'FastCompute');
  fs.mkdirSync(data);
  fs.mkdirSync(values.out, { recursive: true });
  for (const name of ['NODE_OPTIONS', 'FASTCOMPUTE_HUB', 'FASTCOMPUTE_DEPS', 'FASTCOMPUTE_ROOT', 'ELECTRON_RUN_AS_NODE']) delete process.env[name];
  const vendorDir = process.env.FASTCOMPUTE_VENDOR || path.join(local, 'vendor');
  Object.assign(process.env, { LOCALAPPDATA: root, FASTCOMPUTE_VENDOR: vendorDir, FASTCOMPUTE_PREPARE_IMAGES: '0', FASTCOMPUTE_TRANSPORT: 'tcp' });
  const hub = await startHub({ port: 0, host: '127.0.0.1', dataDir: null });
  const config = { transport: 'tcp', vendorDir, updates: false, hotfix: false, hub: { mode: 'local', url: hub.url, autoStart: false } };
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify(config));
  const host = new Engine({ profileName: 'screenhost', config: { ...config, root: data }, bridge: createStandaloneBridge({}) });
  const agree = { version: termsVersion, ageGroup: 'adult' };
  let app, page, rentalId, guest;
  const call = (name, params = {}) => page.evaluate(([n, p]) => window.fc.call(n, p), [name, params]);
  const problems = [];
  try {
    await host.start();
    assert.equal(host.hub.mode, 'local');
    await host.signInDev('screenhost', agree);
    await host.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: hostVersion, cores: 4, ramGb: 4, diskGb: 4 });
    await waitFor(() => host.hostRole.ready('minipc') && host.hostRole.desktops[image.id]?.state === 'ready', 90000, 'verified images');
    log('Local host and verified images ready');
    const env = { ...process.env };
    if (values.app) delete env.NODE_PATH; // Installed files must resolve their own dependencies.
    app = await electron.launch({
      executablePath: path.join(local, 'dev', 'node_modules', 'electron', 'dist', 'electron.exe'),
      args: [appDir, '--profile=screenrenter', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion',
        ...(values.scale ? [`--force-device-scale-factor=${values.scale}`] : [])],
      env, timeout: 60000,
    });
    page = await app.firstWindow({ timeout: 60000 });
    page.on('pageerror', (e) => { log(`Page error: ${e.message}`); problems.push(e.message); });
    page.setDefaultTimeout(12000);
    await page.locator('body[data-ready="1"]').waitFor({ timeout: 60000 });
    assert.equal(page.url(), 'fc://app/index.html');
    assert.equal(await page.evaluate(() => !!window.fcMock), false);
    await waitFor(async () => {
      const { hub } = await call('app.getState');
      return hub?.mode === 'local' && hub.connected;
    }, 15000, 'local hub');
    await call('auth.signInDev', { name: 'screenrenter', acceptTerms: agree });
    const offer = await waitFor(async () => (await call('market.list', { kind: 'minipc' }))
      .find((o) => o.desktops?.[system]?.state === 'ready' && o.realDesktops?.[system]?.state === 'ready'), 30000, 'GNOME offer');
    if (await page.locator('#btn-whats-new-ok').isVisible()) await page.locator('#btn-whats-new-ok').click();
    await page.locator('#tab-mystuff').click();
    assert(os.freemem() >= 7 * 2 ** 30, 'Not enough memory to run a separate 4 GiB desktop safely');
    log(`Renting ${image.id}, 4 cores, 4 GB`);
    const rentAt = Date.now();
    ({ rentalId } = await call('rent.minipc', { offerId: offer.offerId, os: system, edition: 'desktop',
      cores: 4, ramGb: 4, diskGb: 2, agreeRules: rulesVersion, backup: false }));
    let last, step, offline = false;
    await waitFor(async () => {
      const r = (await call('app.getState')).rentals.find((x) => x.id === rentalId);
      if (!r) return false;
      if (last !== r.state) log(`Rental ${last = r.state}`);
      if (step !== r.start?.step) log(`Boot step: ${(step = r.start?.step) || 'done'}`);
      if (['error', 'denied', 'ended'].includes(r.state)) throw Error(r.message);
      if (!offline) {
        try {
          offline = (await call('rental.internet', { rentalId, on: false })).on === false;
        } catch (e) {
          if (!e.message.includes('not running here')) throw e;
        }
      }
      return offline && r.state === 'active' && !r.start;
    }, 160000, 'active rental');
    const entry = host.hostRole.vms.get(rentalId);
    assert.equal(entry.image, image.id);
    log(`Rental ready in ${seconds(rentAt)}s; VM boot ${entry.vm.bootMs}ms (${entry.vm.accelUsed})`);
    const sshKey = newSshKey('screen-test');
    await addKey(page, rentalId, sshKey.public);
    const win = await app.browserWindow(page);
    // Both VM boot and GNOME shutdown can leave the test window minimized.
    // Restore only this disposable renter, before timing the next open.
    const visibleBounds = async () => {
      await win.evaluate((w) => {
        if (w.isMinimized()) w.restore();
      });
      return waitFor(() => win.evaluate((w) => {
        const b = w.getContentBounds();
        return w.isVisible() && !w.isMinimized() && b.width && b.height ? b : null;
      }), 5000, 'visible renter window (leave the test window open)');
    };
    const monitor = await app.evaluate(({ screen }, rect) => {
      const { bounds: b, scaleFactor } = screen.getDisplayMatching(rect);
      return { bounds: [b.x, b.y, b.width, b.height], scaleFactor };
    }, await visibleBounds());
    log(`Display ${JSON.stringify(monitor)}${values.scale ? ' (forced scale: viewport test only)' : ''}`);
    const open = page.locator('#mystuff-rentals [data-state="active"] [data-act="desktop"]:visible').first();
    const full = page.locator('#desktop-fullscreen');
    const same = (a, b) => a && b && a.length === b.length && a.every((n, i) => Math.abs(n - b[i]) <= 1);
    const controls = async () => {
      await page.mouse.move(100, 200);
      await page.waitForFunction(() => document.querySelector('#desktop-layer .term-bar').getBoundingClientRect().bottom <= 1);
      await page.mouse.move(await page.evaluate(() => innerWidth / 2), 2);
      await page.waitForFunction(() => document.getElementById('desktop-fullscreen').getBoundingClientRect().top >= 0);
    };
    const screenProcesses = async (running) => {
      const output = await guestCommand(guest, String.raw`
        uid=$(id -u)
        pgrep -u "$uid" -fc 'fc-desktop bridge$'
        pgrep -u "$uid" -xc xfreerdp
        pgrep -u "$uid" -fc '^perl - .*/fc-desktop/fit\.lock$' || test $? = 1`);
      const counts = output.split('\n').map(Number);
      log(`Bridge, FreeRDP, resize listener: ${counts.join(', ')}`);
      assert.deepEqual(counts, running ? [1, 1, 1] : [0, 0, 0]);
    };
    const check = async (label, fullscreen, action) => {
      const t = Date.now();
      log(label);
      await action();
      if (fullscreen) await page.mouse.move(100, 200);
      if (!guest) guest = await observeGuest(entry.vm.sshPort, sshKey.private);
      let lastInfo, lastShot, count = 0, first, info, png;
      do {
        if (guest.error) throw guest.error;
        info = await page.evaluate(desktop);
        if (lastInfo !== JSON.stringify(info)) log(`${label} ${lastInfo = JSON.stringify(info)}`);
        if (info.full === fullscreen && info.status === 'Connected' && same(info.displayed, info.stage)
            && same(guest.modes.gnome, info.canvas) && same(guest.modes.xvnc, info.canvas) && same(info.canvas, info.stage)
            && same(guest.modes.rdp, info.canvas) && guest.modes.origin?.every((n) => n === 0)
            && (!fullscreen || (same(info.stage, info.viewport) && same(info.origin, [0, 0])))) {
          const { png: captured, ...shot } = await win.evaluate(picture, { info, save: count === 2 });
          if (lastShot !== JSON.stringify(shot)) log(`${label} composite ${lastShot = JSON.stringify(shot)}`);
          if (!shot.visible) throw Error(`${label}: test window hidden or minimized; cannot verify the visible desktop`);
          if (shot.full === fullscreen && shot.clock && shot.painted === 25
              && same(shot.bounds.slice(2), info.viewport) && same(shot.pixels, info.viewport.map((n) => Math.round(n * info.dpr)))
              && (!fullscreen || values.scale || (same(shot.bounds, monitor.bounds) && info.dpr === monitor.scaleFactor))) {
            if (!count) first = seconds(t);
            if (++count === 3) { png = captured; break; }
          } else count = 0;
        } else count = 0;
        await sleep(300);
      } while (Date.now() - t < (['open', 'restart'].includes(label) ? 160000 : 30000));
      if (!png) png = await win.evaluate(async (w) => (await w.webContents.capturePage()).toPNG().toString('base64'));
      fs.writeFileSync(path.join(values.out, `${label}.png`), Buffer.from(png, 'base64'));
      assert.equal(count, 3, `${label}: guest or visible picture did not settle: ${JSON.stringify([guest.modes, info, monitor])}; composite: ${lastShot}`);
      log(`${label} settled: ${first}s; monitor ${guest.modes.gnome.join('x')}`);
      if (label === 'open') log(`Rental request to usable picture: ${seconds(rentAt)}s including verification`);
      return info;
    };
    const initial = await check('open', false, () => open.click());
    const entered = await check('fullscreen', true, () => full.click());
    if (same(initial.canvas, entered.canvas)) problems.push('No change to the framebuffer');
    await controls();
    await check('exit', false, () => full.click());
    const reentered = await check('reentry', true, () => full.click());
    await checkDrag(page, guest, reentered);
    await controls();
    await page.locator('#desktop-close').click();
    await page.locator('#desktop-layer').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => !document.fullscreenElement);
    assert.equal(await page.locator('#desktop-frame').count(), 0);
    await check('reopen', false, () => open.click());
    await page.locator('#desktop-close').click();
    await screenProcesses(true);
    if (values.restart) {
      log('Stopping only the disposable GNOME session');
      assert.equal(await guestCommand(guest, '"$HOME/.cache/fastcompute/fc-desktop" stop'), 'stopped');
      await screenProcesses(false);
      guest.ssh.end();
      guest = null;
      await visibleBounds();
      await check('restart', false, () => open.click());
      await check('restart-fullscreen', true, () => full.click());
      await screenProcesses(true);
      await controls();
      await page.locator('#desktop-close').click();
    }
    assert.deepEqual(problems, []);
    log('PASS: GNOME, Xvnc, FreeRDP and the visible desktop matched through fullscreen, exit, re-entry and reopen');
  } finally {
    guest?.ssh.end();
    try {
      if (rentalId) {
        await call('rental.end', { rentalId });
        await host.freshSync();
        await waitFor(() => !host.hostRole.vms.size && !host.hostRole.finishing.size, 95000, 'test VM stopped');
        log('Stopped test rental');
      }
    } finally {
      try { await app?.close(); }
      finally { try { await host.stop(); } finally { await hub.close(); } }
    }
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-screen-'));
run(root).finally(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }))
  .catch((err) => { console.error(err.stack); process.exitCode = 1; });
