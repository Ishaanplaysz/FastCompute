'use strict';
// Builds and verifies the Ubuntu desktop images for "Build your PC": Ubuntu 24.04 LTS (os 'ubuntu', fc-ubuntu-v4.qcow2),
// Ubuntu 26.04 LTS (os 'ubuntu2604') and Ubuntu 26.10 (os 'ubuntu2610'), all with Ubuntu's own look, each with
// a light desktop (XFCE), Firefox and a private screen (VNC inside the mini-PC only). Same mini-PC rules as the Alpine
// terminal image (engine/vm/base-image.js): the renter's encrypted data disk, encrypted swap, the SSH users fc and
// fcnet, and no network except the pipe to the renter's own internet.
//
// The official Ubuntu cloud image is downloaded once (checked against Ubuntu's SHA256SUMS over HTTPS), booted once
// with normal QEMU networking to install the packages (guest-ubuntu/provision.sh via cloud-init NoCloud), and
// compressed. Only hosts build it; renters never download it.

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const paths = require('./paths');
const qemu = require('./qemu');
const { buildFatImage } = require('./fat');
const { runBuilder, hashFile } = require('./base-image');

const fsp = fs.promises;
// Bump a VERSION whenever its guest changes: existing mini-PCs' root disks are overlays on the old file, so an image is
// never replaced in place. (v3 / 2604-v1 / 2610-v1, 9 Dec 2026: the renter's password for sudo, fc-setpass.
// v4 / 2604-v2 / 2610-v2, 10 Dec 2026: Ubuntu's own look on every version, no compositing.)
const VARIANTS = {
  ubuntu: {
    os: 'ubuntu', VERSION: 'fc-ubuntu-v4', name: 'Ubuntu 24.04', match: /^Ubuntu 24\.04/,
    file: 'ubuntu-24.04-server-cloudimg-amd64.img', base: 'https://cloud-images.ubuntu.com/releases/noble/release',
  },
  ubuntu2604: {
    os: 'ubuntu2604', VERSION: 'fc-ubuntu2604-v2', name: 'Ubuntu 26.04', match: /^Ubuntu 26\.04/, newLook: true,
    file: 'ubuntu-26.04-server-cloudimg-amd64.img', base: 'https://cloud-images.ubuntu.com/releases/resolute/release',
  },
  ubuntu2610: {
    os: 'ubuntu2610', VERSION: 'fc-ubuntu2610-v2', name: 'Ubuntu 26.10', match: /^Ubuntu 26\.10/, newLook: true,
    file: 'ubuntu-26.10-server-cloudimg-amd64.img', base: 'https://cloud-images.ubuntu.com/releases/stonking/release',
  },
};
/** The desktop systems a renter can pick ('ubuntu' = Ubuntu 24.04, 'ubuntu2604' = 26.04 LTS, 'ubuntu2610' = 26.10). */
const DESKTOP_OSES = Object.keys(VARIANTS);
const VERSION = VARIANTS.ubuntu.VERSION;
const variantOf = (os = 'ubuntu') => {
  const v = VARIANTS[os || 'ubuntu'];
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

// The official cloud image, checked against Ubuntu's published SHA256SUMS. Kept in vendor\downloads.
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
      { name: 'fc-variant', data: `${v.os}${v.newLook ? ' newlook' : ''}\n` },
      ...UBUNTU_FILES.map((name) => ({ name, data: lf(GUEST_DIR, name) })),
      ...SHARED_FILES.map((name) => ({ name, data: lf(SHARED_DIR, name) })),
    ],
  }));

  const accel = await qemu.resolveAccel('auto');
  progress(30, `starting the setup computer (${accel})`);
  const result = await runBuilder({
    accel, root, cidata, serialLog, log, memMb: 3072, timeoutMs: BUILD_TIMEOUT_MS, what: `${v.name} image`, steps: BUILD_STEPS,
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
  progress(100, `${v.name} desktop ready (${(size / 2 ** 20).toFixed(0)} MiB)`, { step: 'check' });
}

const inflight = new Map(); // os -> promise

/**
 * Path of a verified Ubuntu desktop image (os 'ubuntu' = 24.04, 'ubuntu26' = 26.04), building it first if needed (one
 * build per image at a time in this process; engine/roles/host.js makes sure only one is built at a time).
 */
function ensureUbuntuImage({ log = () => {}, onProgress = () => {}, os = 'ubuntu' } = {}) {
  const v = variantOf(os);
  if (!inflight.has(v.os)) {
    inflight.set(v.os, (async () => {
      if (await verifyExisting(v, log)) return imagePath(v.os);
      await build(v, log, onProgress);
      return imagePath(v.os);
    })().finally(() => { inflight.delete(v.os); }));
  }
  return inflight.get(v.os);
}

function ubuntuImageReady(os = 'ubuntu') {
  return fs.existsSync(imagePath(os)) && !!(readJson(metaPath(os)) || {}).sha256;
}

module.exports = {
  ensureUbuntuImage, ubuntuImageReady, imagePath, workDir, VERSION, VARIANTS, DESKTOP_OSES, variantOf, BUILD_STEPS, mapSetup,
};
