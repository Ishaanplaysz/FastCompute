'use strict';
// Builds and verifies the Ubuntu desktop images for "Build your PC": Ubuntu 26.04 LTS (os 'ubuntu2604') and Ubuntu 26.10
// (os 'ubuntu2610'), both with Ubuntu's own look, each with
// a light desktop (XFCE), Firefox and a private screen (VNC inside the mini-PC only); and (V0.0.2.1) each as an Ubuntu
// Server without any desktop ('ubuntu2604-server', 'ubuntu2610-server'). systemFor() maps a renter's
// pick (os + edition) to one of them. Same mini-PC rules as the Alpine
// terminal image (engine/vm/base-image.js): the renter's encrypted data disk, encrypted swap, the SSH users fc and
// fcnet, and no network except the pipe to the renter's own internet.
//
// The official Ubuntu cloud image is downloaded once (checked against Ubuntu's SHA256SUMS over HTTPS), booted once
// with normal QEMU networking to install the packages (guest-ubuntu/provision.sh via cloud-init NoCloud), and
// compressed. Preparation starts after the first-launch storage choice, even before sharing.

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const paths = require('./paths');
const qemu = require('./qemu');
const { buildFatImage } = require('./fat');
const { runBuilder, hashFile } = require('./base-image');

const fsp = fs.promises;
// Bump a VERSION whenever its guest changes: existing mini-PCs' root disks are overlays on the old file, so an image is
// never replaced in place. (v1, 9 Dec 2026: the renter's password for sudo, fc-setpass. v2: Ubuntu's own look.
// v3: GDebi. v4: desktop audio.)
const VARIANTS = {
  ubuntu2604: {
    os: 'ubuntu2604', VERSION: 'fc-ubuntu2604-v4', name: 'Ubuntu 26.04', match: /^Ubuntu 26\.04/, newLook: true,
    file: 'ubuntu-26.04-server-cloudimg-amd64.img', base: 'https://cloud-images.ubuntu.com/releases/resolute/release',
  },
  ubuntu2610: {
    os: 'ubuntu2610', VERSION: 'fc-ubuntu2610-v4', name: 'Ubuntu 26.10', match: /^Ubuntu 26\.10/, newLook: true,
    file: 'ubuntu-26.10-server-cloudimg-amd64.img', base: 'https://cloud-images.ubuntu.com/releases/stonking/release',
  },
};
/** The desktop systems a renter can pick ('ubuntu2604' = Ubuntu 26.04 LTS, 'ubuntu2610' = 26.10). */
const DESKTOP_OSES = Object.keys(VARIANTS);
// V0.0.2.1 "Desktop or Server?": every Ubuntu also as a Server ('<os>-server'): the same official cloud image (one
// download for both) and the same mini-PC parts (users fc and fcnet, the encrypted data disk and swap, the renter's
// password, the pipe to the renter's own internet), but no desktop: no XFCE, Firefox or private screen. Light and
// quick to make. Bump these too when provision.sh changes for Servers. (Named -srv-: engine/vm/ubuntu-desktop-iso.js
// has its own fc-ubuntu2604-server-v1.)
const SERVER_VERSIONS = { ubuntu2604: 'fc-ubuntu2604-srv-v1', ubuntu2610: 'fc-ubuntu2610-srv-v1' };
for (const os of DESKTOP_OSES) {
  const v = VARIANTS[os];
  VARIANTS[`${os}-server`] = {
    ...v, os: `${os}-server`, desktopOs: os, server: true, newLook: false, VERSION: SERVER_VERSIONS[os], name: `${v.name} Server`,
  };
}
/** The Ubuntu Servers ('ubuntu2604-server', 'ubuntu2610-server'). */
const SERVER_OSES = DESKTOP_OSES.map((os) => `${os}-server`);
// Ubuntu 24.04 left the app in V0.0.3.0. A mini-PC rented before that still starts from its old image until that rental
// ends (then its files go: oldUbuntuFiles); nobody can pick it, and it is never made again.
const OLD = {
  ubuntu: { os: 'ubuntu', old: true, VERSION: 'fc-ubuntu-v6', name: 'Ubuntu 24.04' },
  'ubuntu-server': { os: 'ubuntu-server', desktopOs: 'ubuntu', server: true, old: true, VERSION: 'fc-ubuntu-srv-v1', name: 'Ubuntu 24.04 Server' },
};
const variantOf = (os = 'ubuntu2604') => {
  const v = VARIANTS[os || 'ubuntu2604'] || OLD[os];
  if (!v) throw new Error(`no Ubuntu image for "${os}"`);
  return v;
};
const ROOT_SIZE = '16G'; // room for the desktop and for what the renter installs (an overlay: only used space counts)
const BUILD_TIMEOUT_MS = 90 * 60_000;
const GUEST_DIR = path.join(__dirname, 'guest-ubuntu');
const SHARED_DIR = path.join(__dirname, 'guest');
const UBUNTU_FILES = ['fc-swap', 'fc-swap.service', 'fc-init.service', 'fc-desktop'];
const SHARED_FILES = ['fc-unlock', 'fc-lock', 'fc-setpass', 'fc-seed-apply', 'sshd_config', 'proxy.sh', 'sudoers-fc'];

const imagePath = (os) => path.join(paths.imagesDir(), `${variantOf(os).VERSION}.qcow2`);
const metaPath = (os) => path.join(paths.imagesDir(), `${variantOf(os).VERSION}.json`);
const verifiedPath = (os) => path.join(paths.imagesDir(), `${variantOf(os).VERSION}.verified.json`);
/** The folder a build works in (its serial.log is the setup's screen while it builds). */
const workDir = (os) => path.join(paths.imagesDir(), `${variantOf(os).VERSION}.build`);
const sourcePath = (os) => path.join(paths.downloadsDir(), variantOf(os).file);

// The "FCB:<percent>" steps guest-ubuntu/provision.sh prints, in order (the bar moves inside each one too).
const BUILD_STEPS = [12, 14, 15, 20, 35, 50, 58, 60, 65, 70, 80, 85];
// The whole bar (0..100) is shared out by how long each part usually takes (8 Dec 2026 on a Core Ultra 7, about
// 10 minutes): download 1-30, setup 30-77 (FCB percent -> bar, in between straight lines), packing 77-94, checking
// 94-99. So it moves at about the same speed all the way, every second.
const SETUP_MAP = [[0, 30], [12, 34], [15, 35], [20, 39], [35, 45], [50, 62], [58, 71], [60, 73], [85, 75], [100, 77]];
const mapSetup = (raw) => {
  const r = Math.max(0, Math.min(100, Number(raw) || 0));
  for (let i = 1; i < SETUP_MAP.length; i++) {
    const [a, pa] = SETUP_MAP[i - 1];
    const [b, pb] = SETUP_MAP[i];
    if (r <= b) return pa + ((r - a) / (b - a)) * (pb - pa);
  }
  return 77;
};
const mb = (bytes) => Math.round(bytes / 1e6);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function lf(dir, name) {
  // Scripts must have LF line endings even if git checked them out with CRLF.
  return fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n');
}

function get(url, { maxBytes = 64 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    https.get(url, { timeout: 30_000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`${url}: HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      let n = 0;
      res.on('data', (d) => {
        n += d.length;
        if (n > maxBytes) res.destroy(new Error(`${url}: too big`));
        else chunks.push(d);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    }).on('error', reject).on('timeout', function onTimeout() { this.destroy(new Error(`${url}: timed out`)); });
  });
}

function download(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const tmp = `${file}.part`;
    const out = fs.createWriteStream(tmp);
    https.get(url, { timeout: 60_000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        out.destroy();
        reject(new Error(`${url}: HTTP ${res.statusCode}`));
        return;
      }
      const total = Number(res.headers['content-length']) || 0;
      let got = 0;
      let last = 0;
      res.on('data', (d) => {
        got += d.length;
        if (total && Date.now() - last > 1000) {
          last = Date.now();
          onProgress(got / total, got, total);
        }
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => fsp.rename(tmp, file).then(resolve, reject)));
      res.on('error', (e) => { out.destroy(); reject(e); });
    }).on('error', (e) => { out.destroy(); reject(e); })
      .on('timeout', function onTimeout() { this.destroy(new Error(`${url}: timed out`)); });
  });
}

// The official cloud image, checked against Ubuntu's published SHA256SUMS.
async function ensureSource(v, log, progress) {
  const file = sourcePath(v.os);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const sumsFile = `${file}.sha256`;
  let expected = (readJson(`${sumsFile}.json`) || {}).sha256 || null;
  if (!expected) {
    const sums = await get(`${v.base}/SHA256SUMS`);
    const line = sums.split('\n').find((l) => l.trim().endsWith(v.file));
    expected = line && (line.match(/^[0-9a-f]{64}/) || [])[0];
    if (!expected) throw new Error(`${v.file} is not listed in Ubuntu's SHA256SUMS`);
    fs.writeFileSync(`${sumsFile}.json`, JSON.stringify({ sha256: expected, from: `${v.base}/SHA256SUMS` }, null, 2));
  }
  // The check of a big download takes several seconds: it moves the bar too (29 -> 30), every second.
  const checking = (from, text) => (f) => progress(from + f * (30 - from), text, { step: 'download', detail: `checked ${mb(f * fs.statSync(file).size)} of ${mb(fs.statSync(file).size)} MB` });
  if (fs.existsSync(file) && (await hashFile(file, 'sha256', checking(1, 'checking the download'))) === expected) return file;
  log(`downloading ${v.file}`);
  await download(`${v.base}/${v.file}`, file, (f, got, total) => progress(1 + f * 28, 'downloading Ubuntu',
    { step: 'download', detail: `${mb(got)} of ${mb(total)} MB` }));
  progress(29, 'checking the download', { step: 'download' });
  const actual = await hashFile(file, 'sha256', checking(29, 'checking the download'));
  if (actual !== expected) {
    await fsp.rm(file, { force: true });
    // A new Ubuntu point release changes the file: ask for the new list next time.
    await fsp.rm(`${sumsFile}.json`, { force: true });
    throw new Error(`the Ubuntu download failed its check (sha256 ${actual}); try again`);
  }
  return file;
}

async function verifyExisting(v, log) {
  const img = imagePath(v.os);
  const meta = readJson(metaPath(v.os));
  if (!fs.existsSync(img) || !meta || !meta.sha256) return false;
  const st = fs.statSync(img);
  const cached = readJson(verifiedPath(v.os));
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.sha256 === meta.sha256) return true;
  log(`verifying ${path.basename(img)}`);
  const sha256 = await hashFile(img, 'sha256');
  if (sha256 !== meta.sha256) throw new Error(`${img} failed verification (sha256 mismatch); delete it and ${path.basename(metaPath(v.os))} to rebuild`);
  fs.writeFileSync(verifiedPath(v.os), JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, sha256 }));
  return true;
}

async function build(v, log, onProgress) {
  let loggedText = '';
  let loggedAt = 0;
  // pct: the whole bar (0..100, one decimal). text: what it does now. extra.step: download | setup | pack | check;
  // extra.detail: the numbers (e.g. "412 of 598 MB", "installed 120 of 153 parts"). Logged when the text changes.
  const progress = (pct, text, extra = {}) => {
    const p = Math.max(0, Math.min(100, Math.round(Number(pct) * 10) / 10));
    if (text !== loggedText || Date.now() - loggedAt >= 15000) {
      loggedText = text;
      loggedAt = Date.now();
      log(`[${Math.floor(p)}%] ${text}${extra.detail ? ` (${extra.detail})` : ''}`);
    }
    try { onProgress(p, text, { step: extra.step || 'setup', detail: extra.detail || '' }); } catch { /* caller's problem */ }
  };
  const dir = paths.imagesDir();
  const work = workDir(v.os);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await fsp.mkdir(work, { recursive: true });

  progress(1, `getting ${v.name}`, { step: 'download' });
  const src = await ensureSource(v, log, progress);

  const root = path.join(work, 'root.qcow2');
  const cidata = path.join(work, 'cidata.img');
  const serialLog = path.join(work, 'serial.log');
  await qemu.qemuImg(['create', '-q', '-f', 'qcow2', '-b', src, '-F', 'qcow2', root, ROOT_SIZE]);
  fs.writeFileSync(cidata, buildFatImage({
    label: 'cidata',
    files: [
      { name: 'meta-data', data: `instance-id: ${v.VERSION}-build\nlocal-hostname: minipc\n` },
      { name: 'user-data', data: lf(GUEST_DIR, 'provision.sh') },
      { name: 'fc-variant', data: `${v.desktopOs || v.os}${v.newLook ? ' newlook' : ''}${v.server ? ' server' : ''}\n` },
      ...UBUNTU_FILES.map((name) => ({ name, data: lf(GUEST_DIR, name) })),
      ...SHARED_FILES.map((name) => ({ name, data: lf(SHARED_DIR, name) })),
    ],
  }));

  const accel = await qemu.resolveAccel('auto');
  progress(30, `starting the setup computer (${accel})`);
  const result = await runBuilder({
    // A Server installs much less (no desktop): 2 GB of memory is plenty for its setup.
    accel, root, cidata, serialLog, log, memMb: v.server ? 2048 : 3072, timeoutMs: BUILD_TIMEOUT_MS, what: `${v.name} image`, steps: BUILD_STEPS,
    progress: (pct, text, info) => progress(mapSetup(info ? info.raw : (pct - 10) / 0.7), text, { detail: info?.detail }),
  });

  progress(77, `packing ${v.name}`, { step: 'pack' });
  // Packed straight into the images folder (normal rights): a file moved out of the low-rights build folder would keep
  // its low label, and then a low-rights QEMU could change the image every Ubuntu mini-PC starts from.
  const out = path.join(dir, `${v.VERSION}.qcow2.tmp`);
  await fsp.rm(out, { force: true });
  let packedAt = 0;
  // qemu-img -p prints "(45.67/100%)" while it works.
  const onPack = (s) => {
    const all = [...String(s).matchAll(/\(\s*([\d.]+)\/100%\)/g)];
    if (!all.length || Date.now() - packedAt < 1000) return;
    packedAt = Date.now();
    progress(77 + (Math.min(100, Number(all[all.length - 1][1])) / 100) * 17, `packing ${v.name}`, { step: 'pack' });
  };
  try {
    await qemu.qemuImg(['convert', '-p', '-c', '-m', '8', '-W', '-O', 'qcow2', root, out], { timeoutMs: 60 * 60_000, onStdout: onPack });
  } catch (err) {
    log(`parallel compression failed (${err.message.split('\n')[0]}); retrying sequentially`);
    await fsp.rm(out, { force: true });
    await qemu.qemuImg(['convert', '-p', '-c', '-O', 'qcow2', root, out], { timeoutMs: 60 * 60_000, onStdout: onPack });
  }

  progress(94, `checking ${v.name}`, { step: 'check' });
  const sha256 = await hashFile(out, 'sha256', (f) => progress(94 + f * 5, `checking ${v.name}`, { step: 'check' }));
  const size = fs.statSync(out).size;
  const meta = {
    version: v.VERSION, os: v.os, name: v.name, sha256, size, built: new Date().toISOString(), builtWith: accel,
    source: v.file, packages: result.packages,
  };
  fs.writeFileSync(`${metaPath(v.os)}.tmp`, JSON.stringify(meta, null, 2));
  await fsp.rename(out, imagePath(v.os));
  await fsp.rename(`${metaPath(v.os)}.tmp`, metaPath(v.os));
  const st = fs.statSync(imagePath(v.os));
  fs.writeFileSync(verifiedPath(v.os), JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, sha256 }));
  try {
    fs.copyFileSync(serialLog, path.join(dir, `${v.VERSION}.build.log`));
  } catch { /* the log is optional */ }
  await fsp.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  progress(100, `${v.name}${v.server ? '' : ' desktop'} ready (${(size / 2 ** 20).toFixed(0)} MiB)`, { step: 'check' });
}

const inflight = new Map(); // os -> promise

/**
 * Path of a verified Ubuntu image (os 'ubuntu2604' = 26.04, 'ubuntu2610' = 26.10, '<os>-server' = its Server),
 * building it first if needed (one build per image at a time in this process; engine/roles/host.js makes sure only
 * one is built at a time).
 */
function ensureUbuntuImage({ log = () => {}, onProgress = () => {}, os = 'ubuntu2604' } = {}) {
  const v = variantOf(os);
  if (!inflight.has(v.os)) {
    inflight.set(v.os, (async () => {
      if (await verifyExisting(v, log)) return imagePath(v.os);
      // The old image is gone, or only an older one is here: a disk that still has its own image goes on with that
      // (minipc.js), else the mini-PC gets Ubuntu 26.04 and keeps its files.
      if (v.old) return ensureUbuntuImage({ os: v.server ? 'ubuntu2604-server' : 'ubuntu2604', log, onProgress });
      await build(v, log, onProgress);
      return imagePath(v.os);
    })().finally(() => { inflight.delete(v.os); }));
  }
  return inflight.get(v.os);
}

function ubuntuImageReady(os = 'ubuntu2604') {
  return fs.existsSync(imagePath(os)) && !!(readJson(metaPath(os)) || {}).sha256;
}

// Every Ubuntu 24.04 file FastCompute ever made (all its versions) and its download.
const OLD_IMAGE_FILES = /^fc-ubuntu-(?:srv-)?v\d+\.(?:qcow2|json|verified\.json|build\.log|qcow2\.tmp|json\.tmp|build)$/;
const OLD_DOWNLOADS = /^ubuntu-24\.04-server-cloudimg-amd64\.img(?:\.part|\.sha256\.json)?$/;

const isOldUbuntu = (file) => OLD_IMAGE_FILES.test(path.basename(String(file || '')));

/** The full paths of those on this PC (engine/roles/host.js dropOldUbuntu deletes them once no mini-PC needs them). */
function oldUbuntuFiles() {
  const found = (dir, ours) => {
    try {
      return fs.readdirSync(dir).filter((name) => ours.test(name)).map((name) => path.join(dir, name));
    } catch {
      return []; // no such folder
    }
  };
  return [...found(paths.imagesDir(), OLD_IMAGE_FILES), ...found(paths.downloadsDir(), OLD_DOWNLOADS)];
}

/**
 * THE one place that maps Ubuntu systems to images and builders. Every Ubuntu a host can make, by id (the key in
 * engine/roles/host.js desktops and in the device info):
 *   'ubuntu2604', 'ubuntu2610'                         the light desktops (XFCE, this file)
 *   'ubuntu2604-server', 'ubuntu2610-server'           the Ubuntu Servers, no desktop (this file, V0.0.2.1)
 *   'ubuntu2604-desktop', 'ubuntu2610-desktop'         the REAL Ubuntu Desktop (GNOME), installed from the
 *       official ISO by engine/vm/ubuntu-desktop-iso.js. The owner chose (15 Dec 2026): 26.04 and 26.10 only, every
 *       host makes both ready in the background; until a host has one ready, "Desktop" there is the light desktop.
 *   'ubuntu', 'ubuntu-server'                          Ubuntu 24.04, only for mini-PCs that were rented with it (OLD)
 * Returns { id, os, edition, real, name, minRamGb, minFreeBytes, ensure({ log, onProgress }) -> image path,
 * ready() -> boolean, workDir() } or null (unknown id, or the ISO builder does not make it).
 */
const REAL_DESKTOPS = { ubuntu2604: 'ubuntu2604-desktop', ubuntu2610: 'ubuntu2610-desktop' };
function systemById(id) {
  const realOs = Object.keys(REAL_DESKTOPS).find((os) => REAL_DESKTOPS[os] === id);
  if (realOs) {
    const iso = require('./ubuntu-desktop-iso');
    if (!iso.VARIANTS || !iso.VARIANTS[id]) return null;
    const v = iso.variantOf(id);
    return {
      id, os: realOs, edition: 'desktop', real: true, name: v.name, minRamGb: v.minRamGb || 4, minFreeBytes: iso.buildSpaceBytes(id),
      ensure: ({ log, onProgress } = {}) => iso.ensureUbuntuImage({ os: id, log, onProgress }),
      ready: () => iso.ubuntuImageReady(id),
      workDir: () => iso.workDir(id),
    };
  }
  const v = VARIANTS[id] || OLD[id];
  if (!v) return null;
  return {
    id: v.os, os: v.desktopOs || v.os, edition: v.server ? 'server' : 'desktop', real: false, name: v.name,
    minRamGb: v.server ? 1 : 2,
    // one Ubuntu download (0.6-0.9 GB, shared by a desktop and its Server), the setup and the finished system
    minFreeBytes: v.server ? 4e9 : 6e9,
    ensure: ({ log, onProgress } = {}) => ensureUbuntuImage({ os: v.os, log, onProgress }),
    ready: () => ubuntuImageReady(v.os),
    workDir: () => workDir(v.os),
  };
}

/**
 * The system a NEW mini-PC gets from what the renter picked: os 'ubuntu2604' or 'ubuntu2610' with
 * edition 'desktop' (default) or 'server' ("Desktop or Server?", V0.0.2.1), and its memory. A Desktop is the real Ubuntu
 * Desktop when this PC has it ready and the mini-PC has the memory it needs, else the light desktop ("Light desktop for
 * now"). A mini-PC keeps that system for good (its root disk is an overlay on that image): engine/roles/host.js stores
 * its id. To change which image a pick gets, change only REAL_DESKTOPS / systemById / this function.
 */
function systemFor(os, edition = 'desktop', { ramGb = Infinity } = {}) {
  if (edition === 'server') return systemById(`${os}-server`);
  const real = REAL_DESKTOPS[os] ? systemById(REAL_DESKTOPS[os]) : null;
  if (real && Number(ramGb) >= real.minRamGb && real.ready()) return real;
  return systemById(os);
}

module.exports = {
  ensureUbuntuImage, ubuntuImageReady, oldUbuntuFiles, isOldUbuntu, imagePath, workDir, VARIANTS, DESKTOP_OSES, SERVER_OSES,
  variantOf, BUILD_STEPS, mapSetup, systemFor, systemById, REAL_DESKTOPS,
};
