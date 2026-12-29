'use strict';
// Builds the real Ubuntu Desktop 26.04 image (from the official ISO) and the Ubuntu Server 26.04 image
// (engine/vm/ubuntu-desktop-iso.js) into a TEST folder, then starts each the way a rental does (engine/vm/minipc.js:
// an overlay root disk, the renter's encrypted data disk, encrypted swap, SSH on 127.0.0.1, restrict=on networking) and
// checks it: SSH as fc, fc-unlock, no direct internet (only the renter's proxy), sudo with the fc-setpass password,
// and for the desktop: the GNOME session, the private VNC screen (screenshots), typing into it, resizing it, idle RAM.
//   node scripts/dev.mjs node scripts/build-ubuntu-desktop-image.js [--os ubuntu2604-desktop|ubuntu2610-desktop|
//     ubuntu2604-server|ubuntu2610-server] [--only desktop|server] [--dir <test folder>]
//     [--shots <folder for screenshots and report.json>] [--ram <GB for the desktop>] [--no-build] [--keep]
// The test folder (default %LOCALAPPDATA%\FastCompute\test\desktop-iso) holds images\, downloads\ (the ISO is kept
// there) and vms\; the app's own images and downloads are never used.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const TEST = path.resolve(opt('--dir', path.join(process.env.LOCALAPPDATA || '.', 'FastCompute', 'test', 'desktop-iso')));
const SHOTS = path.resolve(opt('--shots', path.join(TEST, 'shots')));
const ONLY = opt('--only', null);
const ONLY_OS = opt('--os', null);
const DESKTOP_RAM = Number(opt('--ram', 4));
const BUILD = !argv.includes('--no-build');
const KEEP = argv.includes('--keep');
// Before the engine modules read them: images and downloads go to the test folder.
process.env.FASTCOMPUTE_IMAGES = path.join(TEST, 'images');
process.env.FASTCOMPUTE_DOWNLOADS = path.join(TEST, 'downloads');

const { Client } = require('ssh2');
const paths = require('../engine/vm/paths');
const img = require('../engine/vm/ubuntu-desktop-iso');
const { MiniPC } = require('../engine/vm/minipc');
const { NetProxy } = require('../engine/vm/netproxy');
const { newSshKey } = require('../engine/identity');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(0)}s`;
const results = [];
const report = { started: new Date().toISOString(), testDir: TEST, images: {} };
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  (${detail})` : ''}`);
  return !!ok;
}

// ------------------------------------------------------------------------------------------------ SSH helpers

function connect(port, username, privateKey) {
  return new Promise((resolve, reject) => {
    const c = new Client();
    c.on('ready', () => resolve(c));
    c.on('error', reject);
    c.connect({ host: '127.0.0.1', port, username, privateKey, readyTimeout: 30_000, hostVerifier: () => true });
  });
}

function exec(client, command, { stdin, timeoutMs = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out: ${command}`)), timeoutMs);
    client.exec(command, (err, stream) => {
      if (err) {
        clearTimeout(timer);
        reject(err);
        return;
      }
      let stdout = '';
      let stderr = '';
      let code = null;
      stream.on('data', (d) => { stdout += d; });
      stream.stderr.on('data', (d) => { stderr += d; });
      stream.on('exit', (c) => { code = c; });
      stream.on('close', () => {
        clearTimeout(timer);
        resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
      });
      if (stdin !== undefined) stream.end(stdin);
      else stream.end();
    });
  });
}

// ------------------------------------------------------------------------------------------------ the private screen

// A tiny VNC (RFB 3.8) client over SSH (as the app's desktop window reaches it: renter.js pipeDesktop).
function rfb(conn, port = 5901, { encodings = [0] } = {}) {
  return new Promise((resolve, reject) => {
    conn.forwardOut('127.0.0.1', 0, '127.0.0.1', port, async (err, ch) => {
      if (err) {
        reject(new Error(`no screen on ${port}: ${err.message}`));
        return;
      }
      let buf = Buffer.alloc(0);
      let need = null;
      const pump = () => {
        if (need && buf.length >= need.n) {
          const { n, res } = need;
          need = null;
          const out = buf.subarray(0, n);
          buf = buf.subarray(n);
          res(out);
        }
      };
      const read = (n) => new Promise((res, rej) => {
        need = { n, res, rej };
        pump();
      });
      ch.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        pump();
      });
      ch.on('close', () => need && need.rej(new Error('the screen closed')));
      try {
        const version = (await read(12)).toString('latin1');
        if (!/^RFB 003\.00[78]\n$/.test(version)) throw new Error(`not a VNC screen: ${JSON.stringify(version)}`);
        ch.write(Buffer.from('RFB 003.008\n', 'latin1'));
        const types = [...(await read((await read(1))[0]))];
        if (!types.includes(1)) throw new Error(`the screen wants a password (security types ${types.join(',')})`);
        ch.write(Buffer.from([1]));
        if ((await read(4)).readUInt32BE(0) !== 0) throw new Error('the screen said no');
        ch.write(Buffer.from([1])); // shared
        const init = await read(24);
        const s = { width: init.readUInt16BE(0), height: init.readUInt16BE(2), name: '', security: types };
        s.name = (await read(init.readUInt32BE(20))).toString('utf8');
        const pf = Buffer.alloc(20);
        Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]).copy(pf, 4);
        ch.write(pf);
        const enc = Buffer.alloc(4 + 4 * encodings.length);
        enc[0] = 2;
        enc.writeUInt16BE(encodings.length, 2);
        encodings.forEach((e, i) => enc.writeInt32BE(e, 4 + 4 * i));
        ch.write(enc);
        s.close = () => ch.close();
        s.key = async (sym, down) => {
          const k = Buffer.alloc(8);
          k[0] = 4;
          k[1] = down ? 1 : 0;
          k.writeUInt32BE(sym, 4);
          ch.write(k);
          await sleep(30);
        };
        s.resize = (w, h) => {
          const m = Buffer.alloc(24);
          m[0] = 251;
          m.writeUInt16BE(w, 2);
          m.writeUInt16BE(h, 4);
          m[6] = 1;
          m.writeUInt16BE(w, 16);
          m.writeUInt16BE(h, 18);
          ch.write(m);
        };
        // One whole picture (raw pixels, BGRX).
        s.frame = async () => {
          const req = Buffer.alloc(10);
          req[0] = 3;
          req.writeUInt16BE(s.width, 6);
          req.writeUInt16BE(s.height, 8);
          ch.write(req);
          const pixels = Buffer.alloc(s.width * s.height * 4);
          let covered = 0;
          while (covered < s.width * s.height) {
            const type = (await read(1))[0];
            if (type === 2) continue;
            if (type === 3) {
              await read((await read(7)).readUInt32BE(3));
              continue;
            }
            if (type !== 0) throw new Error(`unexpected screen message ${type}`);
            const rects = (await read(3)).readUInt16BE(1);
            for (let i = 0; i < rects; i++) {
              const r = await read(12);
              const [x, y, w, h, e] = [r.readUInt16BE(0), r.readUInt16BE(2), r.readUInt16BE(4), r.readUInt16BE(6), r.readInt32BE(8)];
              if (e !== 0) throw new Error(`unexpected encoding ${e}`);
              const data = await read(w * h * 4);
              for (let row = 0; row < h; row++) data.copy(pixels, ((y + row) * s.width + x) * 4, row * w * 4, (row + 1) * w * 4);
              covered += w * h;
            }
          }
          return pixels;
        };
        resolve(s);
      } catch (e) {
        ch.close();
        reject(e);
      }
    });
  });
}

function png(width, height, bgrx) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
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

// Colours and brightness of a picture: the whole, the top bar (Ubuntu's black bar with the clock) and the left edge
// (Ubuntu's dock).
function looks(width, height, px) {
  const lum = (i) => (px[i + 2] * 299 + px[i + 1] * 587 + px[i] * 114) / 1000;
  const region = (x0, y0, x1, y1) => {
    let sum = 0;
    let n = 0;
    let bright = 0;
    for (let y = y0; y < y1; y += 2) {
      for (let x = x0; x < x1; x += 2) {
        const l = lum((y * width + x) * 4);
        sum += l;
        n += 1;
        if (l > 160) bright += 1;
      }
    }
    return { mean: Math.round(sum / n), bright: Math.round((bright / n) * 1000) / 10 };
  };
  const colors = new Set();
  for (let i = 0; i < px.length; i += 4 * 7) colors.add(px.readUInt32LE(i) & 0xffffff);
  return {
    colors: colors.size,
    topBar: region(0, 2, width, 26),
    clock: region(Math.round(width / 2) - 80, 4, Math.round(width / 2) + 80, 24),
    leftEdge: region(4, 60, 60, height - 60),
    middle: region(Math.round(width * 0.3), Math.round(height * 0.3), Math.round(width * 0.7), Math.round(height * 0.7)),
  };
}

async function screenshot(conn, file) {
  const s = await rfb(conn);
  try {
    const px = await s.frame();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, png(s.width, s.height, px));
    return { width: s.width, height: s.height, name: s.name, security: s.security, file, ...looks(s.width, s.height, px) };
  } finally {
    s.close();
  }
}

const KEYSYM = { Escape: 0xff1b, Return: 0xff0d, ctrl: 0xffe3, alt: 0xffe9, shift: 0xffe1 };
async function typeKeys(s, steps, pause) {
  for (const step of steps) {
    if (typeof step === 'number') {
      await pause(step);
    } else if (step.startsWith('type:')) {
      for (const chr of step.slice(5)) {
        const shifted = /[A-Z~!@#$%^&*()_+{}|:"<>?]/.test(chr);
        if (shifted) await s.key(KEYSYM.shift, true);
        await s.key(chr.codePointAt(0), true);
        await s.key(chr.codePointAt(0), false);
        if (shifted) await s.key(KEYSYM.shift, false);
      }
    } else {
      const keys = step.split('+').map((k) => KEYSYM[k] || k.codePointAt(0));
      for (const k of keys) await s.key(k, true);
      for (const k of keys.reverse()) await s.key(k, false);
    }
    await pause(150);
  }
}

async function keyboardSmoke(s, desktop, inspect, pause = sleep) {
  // Ptyxis can run for tens of seconds before it draws a window. Wait for a new foreground (+)
  // shell on a real PTY and a change in the middle of the screen, not just a new dock icon.
  const processes = () => inspect('ps -u fc -o pid=,tty=,stat=,comm=');
  const shells = (ps) => Array.from(ps.stdout.matchAll(/^\s*(\d+)\s+pts\/\d+\s+\S*\+\s+bash$/gm), (m) => m[1]);
  const existing = new Set(shells(await processes()));
  await typeKeys(s, ['ctrl+alt+t'], pause);
  let waitingFor = 'Ptyxis';
  for (let i = 0; i < 90; i += 1) {
    await pause(1000);
    const ps = await processes();
    if (!/\sptyxis$/m.test(ps.stdout)) continue;
    waitingFor = 'a new foreground shell';
    if (!shells(ps).some((pid) => !existing.has(pid))) continue;
    waitingFor = 'the terminal window to appear on the screen';
    const middle = looks(s.width, s.height, await s.frame()).middle;
    if (middle.mean === desktop.mean && middle.bright === desktop.bright) continue;

    // Only the keys sent over RFB can create this run's marker. SSH merely checks and removes it.
    const marker = `/home/fc/.fc-vnc-typed-${crypto.randomBytes(4).toString('hex')}`;
    await typeKeys(s, [`type:touch ${marker}`, 'Return'], pause);
    for (let poll = 0; poll < 20; poll += 1) {
      if ((await inspect(`test -f ${marker} && rm ${marker}`)).code === 0) return { ok: true, detail: 'typed' };
      await pause(500);
    }
    return { ok: false, detail: 'terminal visible but no marker after Return' };
  }
  return { ok: false, detail: `timed out waiting for ${waitingFor}` };
}

async function resizeScreen(conn, w, h) {
  const s = await rfb(conn, 5901, { encodings: [0, -308] });
  try {
    s.resize(w, h);
    await sleep(3000);
  } finally {
    s.close();
  }
}

// ------------------------------------------------------------------------------------------------ build

async function build(os) {
  const v = img.variantOf(os);
  const samples = [];
  const at = Date.now();
  const file = await img.ensureUbuntuImage({
    os,
    keepSource: true,
    log: (l) => console.log(`  [${stamp()} ${os}] ${l}`),
    onProgress: (pct, text, extra) => samples.push({ t: Date.now(), v: `${pct}|${text}|${extra.detail}`, step: extra.step }),
  });
  const meta = JSON.parse(fs.readFileSync(img.metaPath(os), 'utf8'));
  // The longest time the progress (bar, words or numbers) did not change, per step.
  const still = {};
  for (let i = 1; i < samples.length; i += 1) {
    const s = samples[i - 1];
    const gap = (samples[i].t - s.t) / 1000;
    if (gap > (still[s.step] || 0)) still[s.step] = Math.round(gap);
  }
  report.images[os] = {
    file, version: v.VERSION, size: meta.size, sha256: meta.sha256, source: meta.source, times: meta.times,
    buildMs: Date.now() - at, progressSamples: samples.length, longestStillSeconds: still, packages: (meta.packages || []).length,
  };
  check(`${v.name}: image built and recorded`, fs.existsSync(file) && meta.sha256,
    `${(meta.size / 2 ** 30).toFixed(2)} GiB, ${((Date.now() - at) / 60_000).toFixed(1)} min, ${(meta.packages || []).length} packages`);
  return file;
}

// ------------------------------------------------------------------------------------------------ as a rental

async function rental(os, file) {
  const v = img.variantOf(os);
  const desktop = v.kind === 'desktop';
  const R = report.images[os] = report.images[os] || {};
  const renter = newSshKey('test-renter');
  const fcnet = newSshKey('test-fcnet');
  const id = `${os}-${Date.now()}`;
  const dir = path.join(TEST, 'vms', id);
  const ramGb = desktop ? DESKTOP_RAM : 2;
  const vm = new MiniPC({
    id, dir, cores: 4, ramGb, diskGb: 4, renterKey: renter.public, fcnetKey: fcnet.public, accel: 'auto',
    bootTimeoutMs: 420_000, baseImage: async () => file, log: (l) => { if (/start|running|stopped|QEMU|failed/i.test(l)) console.log(`  [${stamp()}] ${l}`); },
  });
  const proxy = new NetProxy({ allow: () => true, upstream: () => ({ type: 'direct' }) });
  let fc = null;
  const PASS = 'correct horse battery staple';
  try {
    console.log(`\n=== [${stamp()}] ${v.name} as a rental (4 cores, ${ramGb} GB, restrict=on)`);
    const bootAt = Date.now();
    await vm.start();
    R.bootMs = vm.bootMs;
    check(`${v.name}: boots to SSH`, vm.state === 'running', `${(vm.bootMs / 1000).toFixed(1)} s, ${vm.accelUsed}`);
    fc = await connect(vm.sshPort, 'fc', renter.private);
    let r = await exec(fc, 'systemctl is-system-running --wait; systemctl --failed --no-legend --plain | head -n 8', { timeoutMs: 300_000 });
    R.systemState = r.stdout;
    R.systemReadyMs = Date.now() - bootAt;
    check(`${v.name}: system started`, /^(running|degraded)/.test(r.stdout), `${(R.systemReadyMs / 1000).toFixed(1)} s: ${r.stdout.replace(/\n/g, ' | ')}`);
    r = await exec(fc, '. /etc/os-release; echo "$PRETTY_NAME"; uname -r; id -un; hostname; nproc; cat /proc/cmdline; cat /proc/swaps | tail -n +2; cat /sys/block/dm-*/dm/uuid 2>/dev/null; df -h / | tail -1');
    const [osName, kernel, user, host] = r.stdout.split('\n');
    R.os = osName;
    R.kernel = kernel;
    check(`${v.name}: the right Ubuntu, user fc, host minipc`, v.match.test(osName) && user === 'fc' && host === 'minipc', `${osName}, ${kernel}`);
    check(`${v.name}: encrypted swap`, /CRYPT-PLAIN-fcswap/.test(r.stdout), (r.stdout.split('\n').find((l) => /^\/dev\//.test(l)) || 'no swap').replace(/\s+/g, ' '));
    check(`${v.name}: no crash-kernel memory`, !/crashkernel/.test(r.stdout), (r.stdout.split('\n')[5] || '').slice(0, 90));
    r = await exec(fc, 'sudo -n /usr/local/sbin/fc-unlock', { stdin: `${PASS}\n` });
    check(`${v.name}: fc-unlock (encrypted data disk)`, r.code === 0 && r.stdout === 'formatted', r.stdout || r.stderr);
    r = await exec(fc, 'echo test-data > ~/data/hello.txt && sync && stat -c %U ~/data && df -h ~/data | tail -1');
    check(`${v.name}: write to the data disk`, r.code === 0 && r.stdout.startsWith('fc'), r.stdout.replace(/\s+/g, ' '));
    r = await exec(fc, "curl --noproxy '*' -s -m 8 -o /dev/null http://1.1.1.1/; echo $?; curl --noproxy '*' -s -m 8 -o /dev/null http://10.0.2.2/; echo $?; getent hosts ubuntu.com >/dev/null; echo $?");
    const [d1, d2, dns] = r.stdout.split('\n');
    check(`${v.name}: no direct internet (1.1.1.1, host 10.0.2.2, DNS)`, d1 !== '0' && d2 !== '0' && dns !== '0', `curl ${d1}, ${d2}, dns ${dns}`);
    const proxyPort = await proxy.listen();
    await vm.enableInternet({ proxyPort, fcnetPrivateKey: fcnet.private });
    r = await exec(fc, "curl -s -m 30 -o /dev/null -w '%{http_code}' https://example.com/");
    check(`${v.name}: internet through the renter's proxy`, r.stdout === '200', `HTTP ${r.stdout}, proxy ${proxy.bytes} bytes`);
    r = await exec(fc, "curl -s -m 15 -o /dev/null -w '%{http_connect}' https://10.0.0.1/");
    check(`${v.name}: the proxy refuses private addresses`, r.stdout === '403', `CONNECT ${r.stdout}`);
    const pw = `${crypto.randomBytes(4).toString('hex')}-${crypto.randomBytes(4).toString('hex')}`;
    r = await exec(fc, 'sudo -n /usr/local/sbin/fc-setpass', { stdin: `${pw}\n` });
    const ok = await exec(fc, "sudo -S -k -p '' id -u", { stdin: `${pw}\n` });
    const bad = await exec(fc, "sudo -S -k -p '' id -u", { stdin: 'wrong-pass-2345\n' });
    const none = await exec(fc, 'sudo -n -k id -u');
    check(`${v.name}: sudo with the fc-setpass password (only)`, r.stdout === 'set' && ok.stdout === '0' && bad.code !== 0 && none.code !== 0,
      `setpass ${r.stdout}, right ${ok.stdout}, wrong exit ${bad.code}, none exit ${none.code}`);
    r = await exec(fc, 'sudo -S -k -p "" apt-get update -q 2>&1 | tail -n 2', { stdin: `${pw}\n`, timeoutMs: 300_000 });
    check(`${v.name}: apt through the proxy`, /Reading package lists|Fetched/.test(r.stdout), r.stdout.split('\n').pop());

    if (desktop) await desktopChecks(v, R, fc, vm);
    else {
      r = await exec(fc, 'command -v gnome-shell Xvnc gdebi-gtk snap; dpkg -l | grep -c ^ii; df -BM --output=used / | tail -1; free -m | awk "/Mem:/ {print \\$3}"');
      R.serverInfo = r.stdout;
      check(`${v.name}: terminal only (no desktop, no snaps)`, !/gnome-shell|Xvnc|gdebi-gtk|\/snap/.test(r.stdout), r.stdout.replace(/\n/g, ' | '));
    }

    fc.end();
    fc = null;
    const st = Date.now();
    await vm.stop();
    R.stopMs = Date.now() - st;
    check(`${v.name}: graceful stop (ACPI power button)`, vm.lastStopGraceful === true, `${(R.stopMs / 1000).toFixed(1)} s`);
    await vm.start();
    fc = await connect(vm.sshPort, 'fc', renter.private);
    r = await exec(fc, 'sudo -n /usr/local/sbin/fc-unlock', { stdin: 'wrong passphrase\n' });
    const wrong = r.code;
    r = await exec(fc, 'sudo -n /usr/local/sbin/fc-unlock && cat ~/data/hello.txt', { stdin: `${PASS}\n` });
    check(`${v.name}: restart: data disk kept (wrong passphrase refused)`, wrong === 2 && /unlocked\ntest-data/.test(r.stdout), `wrong exit ${wrong}, ${r.stdout.replace(/\n/g, ' ')}`);
    R.secondBootMs = vm.bootMs;
  } finally {
    if (fc) fc.end();
    await proxy.close().catch(() => {});
    if (KEEP) await vm.stop().catch(() => {});
    else await vm.destroy().catch((e) => console.log(`cleanup: ${e.message}`));
  }
}

async function desktopChecks(v, R, fc, vm) {
  const name = v.name;
  const gdebi = await exec(fc, "command -v gdebi-gtk && dpkg-query -W -f='${Status}' gdebi");
  check(`${name}: GDebi Package Installer`, gdebi.code === 0 && gdebi.stdout.endsWith('install ok installed'), gdebi.stdout || gdebi.stderr);
  let t = Date.now();
  let r = await exec(fc, '/usr/local/bin/fc-desktop start 1280x800', { timeoutMs: 120_000 });
  R.desktopStartMs = Date.now() - t;
  check(`${name}: fc-desktop start -> ready 5901`, /ready 5901/.test(r.stdout), `${(R.desktopStartMs / 1000).toFixed(1)} s ${r.stderr.slice(-120)}`);
  // The desktop is there once the top bar (black, with the clock) and more than a plain background are drawn.
  let shot;
  const until = Date.now() + 120_000;
  for (;;) {
    shot = await screenshot(fc, path.join(SHOTS, `${v.os}-1-desktop.png`));
    if ((shot.colors > 200 && shot.topBar.mean < 60 && shot.clock.bright > 0.5) || Date.now() > until) break;
    await sleep(3000);
  }
  R.desktopVisibleMs = Date.now() - t;
  R.bootToDesktopMs = (R.systemReadyMs || 0) + R.desktopVisibleMs;
  R.firstShot = shot;
  check(`${name}: private screen: VNC, no password, 1280x800`, shot.security.includes(1) && shot.width === 1280 && shot.height === 800, `"${shot.name}", security ${shot.security}`);
  check(`${name}: GNOME desktop on the screen (top bar, clock, picture)`, shot.colors > 200 && shot.topBar.mean < 60 && shot.clock.bright > 0.5,
    `${shot.colors} colours, top bar ${JSON.stringify(shot.topBar)}, clock ${JSON.stringify(shot.clock)}, left ${JSON.stringify(shot.leftEdge)}, ${((Date.now() - t) / 1000).toFixed(1)} s`);
  r = await exec(fc, 'loginctl list-sessions --no-legend; for s in $(loginctl list-sessions --no-legend | awk \'$3=="fc"{print $1}\'); do echo "$s $(loginctl show-session $s -p Type --value) $(loginctl show-session $s -p Class --value)"; done; pgrep -u fc -x gnome-shell >/dev/null && echo shell-up; pgrep -af "^/usr/libexec/gnome-initial-setup" | head -1');
  R.sessions = r.stdout;
  check(`${name}: GNOME session (Wayland, headless) for fc`, /wayland user/.test(r.stdout) && /shell-up/.test(r.stdout), r.stdout.split('\n').filter((l) => /wayland|shell/.test(l)).join(' | '));
  check(`${name}: no first-run wizard`, !/gnome-initial-setup/.test(r.stdout), r.stdout.split('\n').find((l) => /initial/.test(l)) || 'none');
  const screen = await rfb(fc);
  try {
    const keyboard = await keyboardSmoke(screen, shot.middle, (command) => exec(fc, command));
    check(`${name}: keyboard through the screen (terminal opened, command typed)`, keyboard.ok, keyboard.detail);
  } finally {
    screen.close();
  }
  shot = await screenshot(fc, path.join(SHOTS, `${v.os}-2-terminal.png`));
  R.terminalShot = shot;
  // Resizing the window: the screen and GNOME's monitor follow.
  await resizeScreen(fc, 1600, 900);
  await sleep(3000);
  shot = await screenshot(fc, path.join(SHOTS, `${v.os}-3-resized-1600x900.png`));
  r = await exec(fc, "export XDG_RUNTIME_DIR=/run/user/$(id -u); gdbus call --session --dest org.gnome.Mutter.DisplayConfig --object-path /org/gnome/Mutter/DisplayConfig --method org.gnome.Mutter.DisplayConfig.GetCurrentState 2>&1 | grep -oE \"'[0-9]+x[0-9]+@[0-9.]+'\" | head -1");
  check(`${name}: resize to 1600x900 reaches GNOME`, shot.width === 1600 && shot.height === 900 && /1600x900/.test(r.stdout), `screen ${shot.width}x${shot.height}, GNOME ${r.stdout}`);
  // Idle: a minute later.
  await sleep(60_000);
  r = await exec(fc, "free -m | awk '/Mem:/ {print $2, $3, $7}'; ps -eo rss,comm --sort=-rss | head -8 | awk 'NR>1 {printf \"%s:%dMB \", $2, $1/1024}'; echo; top -b -n 2 -d 5 | awk '/^%Cpu/ {c=$0} END {print c}'");
  const [total, used, avail] = r.stdout.split('\n')[0].split(' ').map(Number);
  const st = await vm.stats();
  R.idle = { guestTotalMb: total, guestUsedMb: used, guestAvailableMb: avail, qemuWorkingSetGb: st.ramGb, top: r.stdout.split('\n')[1], cpu: r.stdout.split('\n')[2] };
  check(`${name}: idle with the desktop open`, used > 0, `guest used ${used} of ${total} MB (available ${avail}), QEMU working set ${st.ramGb} GiB, ${R.idle.cpu}`);
  shot = await screenshot(fc, path.join(SHOTS, `${v.os}-4-idle.png`));
  check(`${name}: still unlocked after a minute idle`, shot.topBar.mean < 60 && shot.colors > 200, `${shot.colors} colours`);
  r = await exec(fc, 'snap refresh --time 2>/dev/null | grep -i hold; gsettings get org.gnome.system.proxy mode; gsettings get org.gnome.desktop.screensaver lock-enabled');
  R.settings = r.stdout;
  check(`${name}: proxy on, screen lock off, snap updates held`, /manual/.test(r.stdout) && /false/.test(r.stdout) && /hold/i.test(r.stdout), r.stdout.replace(/\n/g, ' | '));
  t = Date.now();
  r = await exec(fc, '/usr/local/bin/fc-desktop stop; /usr/local/bin/fc-desktop status; for i in $(seq 1 30); do pgrep -u fc -x gnome-shell >/dev/null || break; sleep 1; done; pgrep -u fc -x gnome-shell || echo no-shell');
  check(`${name}: fc-desktop stop`, /stopped\nstopped/.test(r.stdout) && /no-shell/.test(r.stdout), r.stdout.replace(/\n/g, ' '));
  r = await exec(fc, '/usr/local/bin/fc-desktop start 1280x800', { timeoutMs: 120_000 });
  R.desktopRestartMs = Date.now() - t;
  check(`${name}: desktop opens again`, /ready 5901/.test(r.stdout), `${(R.desktopRestartMs / 1000).toFixed(1)} s`);
}

async function main() {
  for (const p of [paths.imagesDir(), process.env.FASTCOMPUTE_DOWNLOADS]) {
    const low = p.toLowerCase();
    if (low.includes(`${path.sep}programs${path.sep}fastcompute`) || low === path.join(paths.appDataDir(), 'images').toLowerCase() ||
      low === path.join(paths.appDataDir(), 'vendor', 'downloads').toLowerCase()) {
      throw new Error(`refusing to use the app's own folder ${p}; pick a test folder with --dir`);
    }
  }
  fs.mkdirSync(SHOTS, { recursive: true });
  console.log(`test folder ${TEST}; images ${paths.imagesDir()}; downloads ${process.env.FASTCOMPUTE_DOWNLOADS}; shots ${SHOTS}`);
  const oses = img.ISO_OSES.filter((os) => (!ONLY_OS || os === ONLY_OS) && (!ONLY || os.endsWith(`-${ONLY}`)));
  if (!oses.length) throw new Error(`nothing to build: pick --os from ${img.ISO_OSES.join(', ')}`);
  // One run per image at a time: two runs would build in the same work folder.
  const locks = [];
  for (const os of oses) {
    const lock = path.join(TEST, `build-${os}.lock`);
    const pid = Number((() => { try { return fs.readFileSync(lock, 'utf8'); } catch { return 0; } })());
    if (pid && pid !== process.pid) {
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
      if (alive) throw new Error(`another run is building or checking ${os} (pid ${pid}); not starting a second one`);
    }
    fs.writeFileSync(lock, String(process.pid));
    locks.push(lock);
  }
  process.on('exit', () => {
    for (const l of locks) {
      try { if (Number(fs.readFileSync(l, 'utf8')) === process.pid) fs.rmSync(l); } catch { /* gone */ }
    }
  });
  for (const os of oses) {
    let file = img.imagePath(os);
    if (BUILD) file = await build(os);
    else if (!img.ubuntuImageReady(os)) throw new Error(`${os} is not built yet (run without --no-build)`);
    await rental(os, file);
  }
  const bad = results.filter((c) => !c.ok);
  report.finished = new Date().toISOString();
  report.checks = results;
  fs.writeFileSync(path.join(SHOTS, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n${results.length - bad.length}/${results.length} checks passed in ${stamp()}${bad.length ? `; FAILED: ${bad.map((c) => c.name).join('; ')}` : ''}`);
  console.log(`report: ${path.join(SHOTS, 'report.json')}`);
  process.exitCode = bad.length ? 1 : 0;
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`FAILED at ${stamp()}: ${e.stack || e.message}`);
    report.error = e.message;
    try {
      fs.mkdirSync(SHOTS, { recursive: true });
      fs.writeFileSync(path.join(SHOTS, 'report.json'), JSON.stringify({ ...report, checks: results }, null, 2));
    } catch { /* best effort */ }
    process.exitCode = 1;
  });
}

// (for quick checks of a changed guest file on an image that is already built)
module.exports = { connect, exec, rfb, screenshot, keyboardSmoke, desktopChecks, check, results, report };
