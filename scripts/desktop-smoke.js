'use strict';
process.env.FASTCOMPUTE_PREPARE_IMAGES = '0'; // Only build the system this test actually rents.
// "Build your PC" check with a REAL mini-PC: a local hub plus two engines. alice shares her PC, bob rents the Ubuntu
// desktop, his app opens its screen through SSH inside the encrypted tunnel, and a screenshot is taken over the
// same private address the app's desktop window uses (VNC/RFB). Also checks the PC's internet goes through bob.
//   node scripts/dev.mjs node scripts/desktop-smoke.js [--os ubuntu2604|ubuntu2610] [--full] [--out <screenshot folder>] [--keep]
// --full needs the corresponding built ISO desktop in FASTCOMPUTE_IMAGES. Running this script with Electron
// also tests Fast view, reconnect and noVNC clipboard transfer without reading or writing the local clipboard.
// Also checks the rented PC's login: username fc, a new password, and sudo takes it (only it).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
if (process.versions.electron) {
  require('node:module')._initPaths();
  const { app, protocol } = require('electron');
  const { registerSchemes } = require('../app/main/protocol');
  app.setPath('userData', path.join(process.env.LOCALAPPDATA, 'FastCompute', 'test', 'desktop-viewer-profile'));
  app.on('window-all-closed', () => {});
  registerSchemes(protocol);
}
const WebSocket = require('ws');
const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { defaultRoot } = require('../engine/profile');
const { termsVersion: TERMS_VERSION, rulesVersion: RULES } = require('../engine/legal').load();
const AGREE = { version: TERMS_VERSION, ageGroup: 'adult' }; // the test person agrees to the Terms
const HOST = require('../engine/legal').load().hostVersion; // the host promise before sharing is turned on

const KEEP = process.argv.includes('--keep');
const outArg = process.argv.indexOf('--out');
const OUT = outArg > 0 ? path.resolve(process.argv[outArg + 1]) : process.cwd();
// --os ubuntu2604 (26.04, default) | ubuntu2610 (26.10)
const osArg = process.argv.indexOf('--os');
const OS = osArg > 0 ? process.argv[osArg + 1] : 'ubuntu2604';
const OS_NAME = { ubuntu2604: '26.04', ubuntu2610: '26.10' }[OS];
if (!OS_NAME) throw new Error(`unknown --os ${OS}`);
const FULL = process.argv.includes('--full');
const RAM = FULL ? 4 : 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const step = (msg) => console.log(`\n=== [${stamp()}] ${msg}`);

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

// ---- a tiny VNC (RFB 3.8) client: no password (the screen is private to the SSH user), raw pixels, one frame
function rfbScreenshot(url, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, ['binary']);
    let buf = Buffer.alloc(0);
    let need = null;
    const timer = setTimeout(() => fail(new Error('the screen did not answer in time')), timeoutMs);
    const fail = (e) => {
      clearTimeout(timer);
      ws.terminate();
      reject(e);
    };
    const read = (n) => new Promise((res) => {
      need = { n, res };
      pump();
    });
    function pump() {
      if (need && buf.length >= need.n) {
        const { n, res } = need;
        need = null;
        const out = buf.subarray(0, n);
        buf = buf.subarray(n);
        res(out);
      }
    }
    ws.on('message', (d) => {
      buf = Buffer.concat([buf, Buffer.from(d)]);
      pump();
    });
    ws.on('error', fail);
    ws.on('close', () => need && fail(new Error('the screen closed')));
    ws.on('open', async () => {
      try {
        const version = (await read(12)).toString('latin1');
        if (!/^RFB 003\.00[78]\n$/.test(version)) throw new Error(`not a VNC screen: ${JSON.stringify(version)}`);
        ws.send(Buffer.from('RFB 003.008\n', 'latin1'));
        const n = (await read(1))[0];
        if (!n) throw new Error('the screen refused the connection');
        const types = [...(await read(n))];
        if (!types.includes(1)) throw new Error(`the screen wants a password (types ${types.join(',')})`);
        ws.send(Buffer.from([1]));
        if ((await read(4)).readUInt32BE(0) !== 0) throw new Error('the screen said no');
        ws.send(Buffer.from([1])); // shared
        const init = await read(24);
        const width = init.readUInt16BE(0);
        const height = init.readUInt16BE(2);
        const name = (await read(init.readUInt32BE(20))).toString('utf8');
        // 32-bit little-endian BGRX pixels, raw encoding only
        const pf = Buffer.alloc(20);
        pf[0] = 0;
        Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]).copy(pf, 4);
        ws.send(pf);
        const enc = Buffer.alloc(8);
        enc[0] = 2;
        enc.writeUInt16BE(1, 2);
        enc.writeInt32BE(0, 4);
        ws.send(enc);
        const req = Buffer.alloc(10);
        req[0] = 3;
        req[1] = 0;
        req.writeUInt16BE(width, 6);
        req.writeUInt16BE(height, 8);
        ws.send(req);
        const pixels = Buffer.alloc(width * height * 4);
        let covered = 0;
        while (covered < width * height) {
          const type = (await read(1))[0];
          if (type === 2) continue; // bell
          if (type === 3) {
            const h = await read(7);
            await read(h.readUInt32BE(3));
            continue;
          }
          if (type !== 0) throw new Error(`unexpected screen message ${type}`);
          const rects = (await read(3)).readUInt16BE(1);
          for (let i = 0; i < rects; i++) {
            const r = await read(12);
            const [x, y, w, h, encoding] = [r.readUInt16BE(0), r.readUInt16BE(2), r.readUInt16BE(4), r.readUInt16BE(6), r.readInt32BE(8)];
            if (encoding !== 0) throw new Error(`unexpected encoding ${encoding}`);
            const data = await read(w * h * 4);
            for (let row = 0; row < h; row++) data.copy(pixels, ((y + row) * width + x) * 4, row * w * 4, (row + 1) * w * 4);
            covered += w * h;
          }
        }
        clearTimeout(timer);
        ws.close();
        resolve({ width, height, name, pixels });
      } catch (e) {
        fail(e);
      }
    });
  });
}

function png(width, height, bgrx) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    rows[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const d = y * (width * 3 + 1) + 1 + x * 3;
      rows[d] = bgrx[s + 2];
      rows[d + 1] = bgrx[s + 1];
      rows[d + 2] = bgrx[s];
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(rows, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

async function checkViewer(engine, rentalId, screen) {
  const { app, BrowserWindow, protocol, net } = require('electron');
  const { handleProtocol, setUiPermissions } = require('../app/main/protocol');
  await app.whenReady();
  handleProtocol(protocol, net);
  const viewer = new BrowserWindow({
    show: false, useContentSize: true, width: 1280, height: 800,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  setUiPermissions(viewer.webContents.session, () => null);
  const js = (code) => viewer.webContents.executeJavaScript(code);
  try {
    await viewer.loadURL('fc://app/desktop.html');
    await waitFor(() => js('!!window.fcDesktop?.connect'), 15000, 'the viewer module');
    async function connect(address, fast) {
      await js(`window.connection = null;
        window.fcDesktop.connect(${JSON.stringify(address.url)}, e => {
          if (e.type === 'clipboard') window.received = e.text;
          else window.connection = e.type;
          if (e.type === 'connected' && ${fast}) window.fcDesktop.setFastView(true);
        }, ${address.fastInput})`);
      await waitFor(() => js(`window.connection === 'connected'`), 15000, 'the private viewer');
    }
    async function size(w, h) {
      await waitFor(() => js(`(() => {
        const canvas = document.querySelector('#screen canvas');
        return canvas?.width === ${w} && canvas.height === ${h} &&
          canvas.clientWidth === innerWidth && canvas.clientHeight === innerHeight;
      })()`), 15000, `the remote ${w}x${h} screen filling the local window`);
    }
    await connect(screen, false);
    await size(1280, 800);
    await js('window.fcDesktop.setFastView(true)');
    await size(1152, 720);
    await js('window.fcDesktop.setFastView(false)');
    await size(1280, 800);
    await js('window.fcDesktop.disconnect()');
    await engine.call('desktop.close', { rentalId });
    const reopened = await engine.call('desktop.open', { rentalId, width: 1280, height: 800 });
    if (reopened.desktopId === screen.desktopId || reopened.url === screen.url) throw new Error('screen address reused');
    await connect(reopened, true);
    await size(1152, 720);
    await js('window.fcDesktop.setFastView(false)');
    await size(1280, 800);
    // Test the clipboard an actual app sees, including the GNOME bridge, not just the outer Xvnc screen.
    const display = FULL ? `export XDG_RUNTIME_DIR=/run/user/$(id -u)
export DISPLAY=$(systemctl --user show-environment | sed -n 's/^DISPLAY=//p')
export XAUTHORITY=$(systemctl --user show-environment | sed -n 's/^XAUTHORITY=//p')` : 'export DISPLAY=:1';
    const gtk = `${display}
GDK_BACKEND=x11 timeout 15 python3 - <<'PY'
import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk, Gdk, GLib
clip = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
`;
    await sleep(1000);
    if (!await js(`window.fcDesktop.sendClipboard('From the viewer')`)) throw new Error('viewer refused plain text');
    const answer = await execIn(engine, rentalId, `${gtk}
def exchange():
    if clip.wait_for_text() != 'From the viewer':
        return True
    print('received')
    clip.set_text('From Ubuntu', -1)
    GLib.timeout_add_seconds(4, Gtk.main_quit)
    return False
GLib.timeout_add(300, exchange)
Gtk.main()
PY`);
    if (!answer.includes('received')) throw new Error(`Ubuntu did not receive the text. ${answer.slice(-300)}`);
    await waitFor(() => js(`window.received === 'From Ubuntu'`), 10000, 'text from Ubuntu');
    await js('window.fcDesktop.disconnect()');
  } finally {
    viewer.destroy();
  }
}

async function main() {
  if (FULL) {
    const image = require('../engine/vm/ubuntu-image').systemFor(OS, 'desktop', { ramGb: RAM });
    if (!image?.real || !image.ready()) throw new Error(`Build the full Ubuntu ${OS_NAME} test image first.`);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-desktop-'));
  const hub = await startHub({ port: 0, dataDir: null });
  const engines = [];
  const mk = (name) => {
    const e = new Engine({
      profileName: name,
      config: { root, vendorDir: path.join(defaultRoot(), 'vendor'), hub: { mode: 'local', url: hub.url }, transport: 'tcp' },
      bridge: createStandaloneBridge({}),
      log: (l) => {
        if (!/^sync:/.test(l)) console.log(`  [${stamp()} ${name}] ${l}`);
      },
    });
    e.on('toast', (t) => console.log(`  [${stamp()} ${name}] toast ${t.kind}: ${t.text}`));
    engines.push(e);
    return e;
  };
  const cleanup = async () => {
    for (const e of engines) await e.stop().catch(() => {});
    await hub.close().catch(() => {});
    if (!KEEP) fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
  };
  try {
    step(`start hub (${hub.url}) and two engines (REAL mini-PC)`);
    const alice = mk('alice');
    const bob = mk('bob');
    await alice.start();
    await bob.start();
    await alice.signInDev('alice', AGREE);
    await bob.signInDev('bob', AGREE);

    step('alice shares her PC (the Ubuntu desktop gets ready in the background)');
    await alice.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: RAM, diskGb: 4 });
    await waitFor(() => alice.hostRole.ready('minipc'), 20 * 60000, 'alice ready to host');
    const offer = await waitFor(async () => {
      bob.syncNow();
      const pc = (await bob.call('market.list', { kind: 'minipc' }))[0];
      return !FULL || pc?.realDesktops?.[OS]?.state === 'ready' ? pc : null;
    }, 30000, 'an offer');
    await assertRejects(bob.call('rent.minipc', { agreeRules: RULES, offerId: offer.offerId, cores: 1, ramGb: 1, diskGb: 2, os: OS }), /at least 2 GB/, 'Ubuntu with 1 GB');

    step(`bob rents the Ubuntu ${OS_NAME} desktop (${OS})`);
    const { rentalId } = await bob.call('rent.minipc', { agreeRules: RULES, offerId: offer.offerId, cores: 2, ramGb: RAM, diskGb: 2, backup: false, os: OS, edition: 'desktop' });
    let last = '';
    await waitFor(() => {
      const r = bob.state().rentals.find((x) => x.id === rentalId);
      const now = r ? `${r.state}: ${r.message}` : 'not visible yet';
      if (now !== last) {
        console.log(`  bob sees: ${now}`);
        last = now;
      }
      if (r?.state === 'error') throw new Error(r.message);
      return r?.state === 'active';
    }, 45 * 60000, 'the Ubuntu PC to be ready');
    if (bob.state().rentals.find((x) => x.id === rentalId).os !== OS) throw new Error(`the rental should say os ${OS}`);
    if (alice.hostRole.vms.get(rentalId)?.image !== (FULL ? `${OS}-desktop` : OS)) throw new Error('wrong desktop image');

    step('the login: username fc and a new password; sudo takes it (and only it)');
    const login = await bob.call('rental.login', { rentalId });
    console.log(`  login: ${login.username} / ${login.password.replace(/[a-z0-9]/g, '*')} (${login.status})`);
    if (login.username !== 'fc' || login.status !== 'ready' || !/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/.test(login.password)) {
      throw new Error(`bad login ${JSON.stringify({ ...login, password: '(hidden)' })}`);
    }
    if (JSON.stringify(bob.state()).includes(login.password)) throw new Error('the password must not be in the app state');
    const sudoOk = await execIn(bob, rentalId, `printf '%s\\n' '${login.password}' | sudo -S -k -p '' id -u; echo rc=$?`);
    const sudoBad = await execIn(bob, rentalId, "printf '%s\\n' 'wrong-pass-2345' | sudo -S -k -p '' id -u; echo rc=$?");
    const sudoNone = await execIn(bob, rentalId, 'sudo -n -k id -u; echo rc=$?');
    console.log(`  sudo with the password: ${sudoOk.trim().replace(/\s+/g, ' ')} | wrong: ${sudoBad.trim().split('\n').pop()} | none: ${sudoNone.trim().split('\n').pop()}`);
    if (!/^0\s*$/m.test(sudoOk) || !/rc=0/.test(sudoOk)) throw new Error('sudo did not take the password');
    if (/rc=0/.test(sudoBad)) throw new Error('sudo took a wrong password');
    if (/rc=0/.test(sudoNone)) throw new Error('sudo worked without a password');

    step('GDebi is ready to open local packages on the desktop');
    const gdebi = await execIn(bob, rentalId, "command -v gdebi-gtk && dpkg-query -W -f='${Status}' gdebi");
    if (!gdebi.trim().endsWith('install ok installed')) throw new Error(`GDebi missing: ${gdebi}`);

    step('inside the Ubuntu PC: what it is, and its internet comes from bob');
    let out = '';
    bob.on('terminal.data', (d) => { out += d.data; });
    const { termId } = await bob.call('terminal.open', { rentalId });
    await sleep(1500);
    await bob.call('terminal.write', { termId, data: '. /etc/os-release; echo "os=$PRETTY_NAME"; firefox --version 2>/dev/null | head -1; df -h /home/fc/data | tail -1; curl -s -o /dev/null -w "web=%{http_code}\\n" https://example.com\r' });
    await waitFor(() => /web=\d+/.test(out), 120000, 'the checks inside the PC');
    console.log(out.split(/\r?\n/).filter((l) => /os=|Mozilla|fcdata|web=/.test(l)).map((l) => `    | ${l}`).join('\n'));
    await bob.call('terminal.close', { termId });
    if (!new RegExp(`os=Ubuntu ${OS_NAME.replace('.', '\\.')}`).test(out)) throw new Error(`not Ubuntu ${OS_NAME}`);
    if (/web=000/.test(out) || !(bob.renterRole.proxy?.bytes > 0)) throw new Error("the PC's internet did not come through bob");

    step('bob opens the desktop screen');
    const screen = await bob.call('desktop.open', { rentalId, width: 1280, height: 800 });
    if (screen.fastInput !== true) throw new Error('the local TCP desktop did not enable fast pointer input');
    console.log(`  screen address: ${screen.url.replace(/[^/]+$/, '<secret>')} (${screen.width}x${screen.height})`);
    await assertRejects(rfbScreenshot(screen.url.replace(/[^/]+$/, 'wrong-secret'), 10000), /./, 'the screen without its secret');
    // The desktop is ready when the panel (top bar) is drawn: wait up to a minute for it.
    const colorsOf = (s, rows = s.height) => {
      const set = new Set();
      for (let i = 0; i < s.width * rows * 4; i += 4 * 7) set.add(s.pixels.readUInt32LE(i) & 0xffffff);
      return set;
    };
    let shot;
    let colors;
    let panel;
    const until = Date.now() + 60000;
    do {
      await sleep(5000);
      shot = await rfbScreenshot(screen.url);
      colors = colorsOf(shot);
      panel = colorsOf(shot, 26);
    } while ((colors.size < 20 || panel.size < 4) && Date.now() < until);
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, `ubuntu-desktop-${OS}.png`);
    fs.writeFileSync(file, png(shot.width, shot.height, shot.pixels));
    console.log(`  screenshot ${shot.width}x${shot.height} "${shot.name}", ${colors.size} colours (top bar ${panel.size}) -> ${file}`);
    if (colors.size < 20 || panel.size < 4) {
      const why = await execIn(bob, rentalId, 'tail -n 40 ~/.cache/fc-desktop.log; echo ---; ps -u fc -o pid,args | head -40');
      console.log(why.split(/\r?\n/).map((l) => `    | ${l}`).join('\n'));
      throw new Error(colors.size < 20 ? 'the desktop looks empty' : 'the desktop has no top bar');
    }
    step('cancel and retry a multi-chunk file above the old 16 MiB limit, then copy it back');
    const files = (action, params) => bob.call('desktop.files', { rentalId, desktopId: screen.desktopId, action, ...params });
    const name = 'Test picture.bin';
    const chunk = 1024 * 1024;
    const data = require('node:crypto').randomBytes(17 * chunk + 37);
    const params = { name, size: data.length };
    const bytes = (offset, length) => Uint8Array.from(data.subarray(offset, offset + length)).buffer;
    const send = () => files('send', { ...params, data: bytes(0, chunk) });
    const cancelled = await send();
    if (!cancelled.transferId || cancelled.offset !== chunk) throw new Error('expected a partial upload');
    await files('cancel', { transferId: cancelled.transferId });
    await assertRejects(files('next', cancelled), /stopped/, 'continuing a cancelled transfer');
    if ((await files('list')).files.some((f) => f.name === name)) throw new Error('cancel published a partial file');
    async function finish(result, upload) {
      // Both Send and Save finish their first chunk before asking for the next one.
      let offset = chunk;
      if (!result.transferId || result.offset !== offset) throw new Error('wrong initial transfer step');
      while (result.transferId) {
        const { transferId, length } = result;
        if (result.offset !== offset || length !== Math.min(chunk, data.length - offset) || length <= 0) {
          throw new Error(`wrong transfer step at ${offset}`);
        }
        result = await files('next', { transferId, offset, data: upload ? bytes(offset, length) : undefined });
        offset += length;
      }
      if (offset !== data.length) throw new Error('transfer stopped early');
      return result;
    }
    if (!(await finish(await send(), true)).sent) throw new Error('upload did not finish');
    await assertRejects(send(), /already in Ubuntu/, 'overwriting a guest file');
    const listing = await files('list');
    if (!listing.files.some((f) => f.name === name && f.size === data.length)) throw new Error('file not listed in Ubuntu');
    const dest = path.join(root, name);
    bob.bridge.pickSaveFile = async (opts) => {
      if (opts.defaultPath !== name) throw new Error('wrong suggested name');
      return dest;
    };
    const result = await finish(await files('save', params), false);
    if (!result.saved || !data.equals(fs.readFileSync(dest))) throw new Error('the saved file is different');
    await assertRejects(files('save', params), /already exists/, 'overwriting a local file');
    if (process.versions.electron) {
      step('resize, restore, reconnect, and exchange text with an Ubuntu app through noVNC');
      await checkViewer(bob, rentalId, screen);
    }
    await bob.call('desktop.close', { rentalId });
    await assertRejects(files('list'), /Open the desktop again/, 'using a closed desktop');

    step('bob stops renting; alice deletes the PC');
    await bob.call('rental.end', { rentalId });
    alice.syncNow();
    await waitFor(() => !alice.hostRole.vms.has(rentalId), 120000, 'alice to delete the PC');
    step(`ALL GOOD in ${stamp()}`);
  } finally {
    await cleanup();
  }
}

async function execIn(engine, rentalId, command) {
  const conn = engine.renterRole.sessions.get(rentalId)?.conn;
  if (!conn) return '(not connected)';
  return new Promise((resolve) => {
    conn.exec(command, (err, ch) => {
      if (err) {
        resolve(`(exec failed: ${err.message})`);
        return;
      }
      let out = '';
      ch.on('data', (d) => { out += d; });
      ch.stderr.on('data', (d) => { out += d; });
      ch.on('close', () => resolve(out));
    });
  });
}

async function assertRejects(promise, pattern, what) {
  try {
    await promise;
  } catch (e) {
    if (!pattern.test(e.message)) throw new Error(`${what} failed in an unexpected way: ${e.message}`);
    return;
  }
  throw new Error(`${what} should not work`);
}

const exit = (code) => process.versions.electron ? require('electron').app.exit(code) : process.exit(code);
main().then(() => exit(0), (e) => {
  console.error(`FAILED at ${stamp()}: ${e.stack || e.message}`);
  exit(1);
});
