'use strict';
// Builds and verifies the Ubuntu desktop image for "Build your PC" (fc-ubuntu-v2.qcow2): Ubuntu 24.04 LTS with a
// light desktop (XFCE), Firefox and a private screen (VNC inside the mini-PC only). Same mini-PC rules as the
// Alpine terminal image (engine/vm/base-image.js): the renter's encrypted data disk, encrypted swap, the SSH users
// fc and fcnet, and no network except the pipe to the renter's own internet.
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
const VERSION = 'fc-ubuntu-v2';
const UBUNTU = {
  release: 'noble',
  file: 'ubuntu-24.04-server-cloudimg-amd64.img',
  base: 'https://cloud-images.ubuntu.com/releases/noble/release',
};
const ROOT_SIZE = '16G'; // room for the desktop and for what the renter installs (an overlay: only used space counts)
const BUILD_TIMEOUT_MS = 90 * 60_000;
const GUEST_DIR = path.join(__dirname, 'guest-ubuntu');
const SHARED_DIR = path.join(__dirname, 'guest');
const UBUNTU_FILES = ['fc-swap', 'fc-swap.service', 'fc-init.service', 'fc-desktop'];
const SHARED_FILES = ['fc-unlock', 'fc-lock', 'fc-seed-apply', 'sshd_config', 'proxy.sh', 'sudoers-fc'];

const imagePath = () => path.join(paths.imagesDir(), `${VERSION}.qcow2`);
const metaPath = () => path.join(paths.imagesDir(), `${VERSION}.json`);
const verifiedPath = () => path.join(paths.imagesDir(), `${VERSION}.verified.json`);
const workDir = () => path.join(paths.imagesDir(), `${VERSION}.build`);
const sourcePath = () => path.join(paths.downloadsDir(), UBUNTU.file);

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
async function ensureSource(log, progress) {
  const file = sourcePath();
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const sumsFile = `${file}.sha256`;
  let expected = (readJson(`${sumsFile}.json`) || {}).sha256 || null;
  if (!expected) {
    const sums = await get(`${UBUNTU.base}/SHA256SUMS`);
    const line = sums.split('\n').find((l) => l.trim().endsWith(UBUNTU.file));
    expected = line && (line.match(/^[0-9a-f]{64}/) || [])[0];
    if (!expected) throw new Error(`${UBUNTU.file} is not listed in Ubuntu's SHA256SUMS`);
    fs.writeFileSync(`${sumsFile}.json`, JSON.stringify({ sha256: expected, from: `${UBUNTU.base}/SHA256SUMS` }, null, 2));
  }
  if (fs.existsSync(file) && (await hashFile(file, 'sha256')) === expected) return file;
  log(`downloading ${UBUNTU.file}`);
  await download(`${UBUNTU.base}/${UBUNTU.file}`, file, (f, got, total) => progress(1 + f * 29, 'downloading Ubuntu',
    { step: 'download', detail: `${mb(got)} of ${mb(total)} MB` }));
  progress(30, 'checking the download', { step: 'download' });
  const actual = await hashFile(file, 'sha256');
  if (actual !== expected) {
    await fsp.rm(file, { force: true });
    throw new Error(`the Ubuntu download failed its check (sha256 ${actual}); try again`);
  }
  return file;
}

async function verifyExisting(log) {
  const img = imagePath();
  const meta = readJson(metaPath());
  if (!fs.existsSync(img) || !meta || !meta.sha256) return false;
  const st = fs.statSync(img);
  const cached = readJson(verifiedPath());
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.sha256 === meta.sha256) return true;
  log(`verifying ${path.basename(img)}`);
  const sha256 = await hashFile(img, 'sha256');
  if (sha256 !== meta.sha256) throw new Error(`${img} failed verification (sha256 mismatch); delete it and ${path.basename(metaPath())} to rebuild`);
  fs.writeFileSync(verifiedPath(), JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, sha256 }));
  return true;
}

async function build(log, onProgress) {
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
  const work = workDir();
  await fsp.mkdir(dir, { recursive: true });
  await fsp.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await fsp.mkdir(work, { recursive: true });

  progress(1, 'getting Ubuntu 24.04', { step: 'download' });
  const src = await ensureSource(log, progress);

  const root = path.join(work, 'root.qcow2');
  const cidata = path.join(work, 'cidata.img');
  const serialLog = path.join(work, 'serial.log');
  await qemu.qemuImg(['create', '-q', '-f', 'qcow2', '-b', src, '-F', 'qcow2', root, ROOT_SIZE]);
  fs.writeFileSync(cidata, buildFatImage({
    label: 'cidata',
    files: [
      { name: 'meta-data', data: `instance-id: ${VERSION}-build\nlocal-hostname: minipc\n` },
      { name: 'user-data', data: lf(GUEST_DIR, 'provision.sh') },
      ...UBUNTU_FILES.map((name) => ({ name, data: lf(GUEST_DIR, name) })),
      ...SHARED_FILES.map((name) => ({ name, data: lf(SHARED_DIR, name) })),
    ],
  }));

  const accel = await qemu.resolveAccel('auto');
  progress(30, `starting the setup computer (${accel})`);
  const result = await runBuilder({
    accel, root, cidata, serialLog, log, memMb: 3072, timeoutMs: BUILD_TIMEOUT_MS, what: 'Ubuntu image', steps: BUILD_STEPS,
    progress: (pct, text, info) => progress(mapSetup(info ? info.raw : (pct - 10) / 0.7), text, { detail: info?.detail }),
  });

  progress(77, 'packing Ubuntu', { step: 'pack' });
  const out = path.join(work, `${VERSION}.qcow2`);
  let packedAt = 0;
  // qemu-img -p prints "(45.67/100%)" while it works.
  const onPack = (s) => {
    const all = [...String(s).matchAll(/\(\s*([\d.]+)\/100%\)/g)];
    if (!all.length || Date.now() - packedAt < 1000) return;
    packedAt = Date.now();
    progress(77 + (Math.min(100, Number(all[all.length - 1][1])) / 100) * 17, 'packing Ubuntu', { step: 'pack' });
  };
  try {
    await qemu.qemuImg(['convert', '-p', '-c', '-m', '8', '-W', '-O', 'qcow2', root, out], { timeoutMs: 60 * 60_000, onStdout: onPack });
  } catch (err) {
    log(`parallel compression failed (${err.message.split('\n')[0]}); retrying sequentially`);
    await fsp.rm(out, { force: true });
    await qemu.qemuImg(['convert', '-p', '-c', '-O', 'qcow2', root, out], { timeoutMs: 60 * 60_000, onStdout: onPack });
  }

  progress(94, 'checking Ubuntu', { step: 'check' });
  const sha256 = await hashFile(out, 'sha256', (f) => progress(94 + f * 5, 'checking Ubuntu', { step: 'check' }));
  const size = fs.statSync(out).size;
  const meta = {
    version: VERSION, sha256, size, built: new Date().toISOString(), builtWith: accel,
    source: UBUNTU.file, packages: result.packages,
  };
  fs.writeFileSync(`${metaPath()}.tmp`, JSON.stringify(meta, null, 2));
  await fsp.rename(out, imagePath());
  await fsp.rename(`${metaPath()}.tmp`, metaPath());
  const st = fs.statSync(imagePath());
  fs.writeFileSync(verifiedPath(), JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, sha256 }));
  try {
    fs.copyFileSync(serialLog, path.join(dir, `${VERSION}.build.log`));
  } catch { /* the log is optional */ }
  await fsp.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  progress(100, `Ubuntu desktop ready (${(size / 2 ** 20).toFixed(0)} MiB)`, { step: 'check' });
}

let inflight = null;

/** Path of the verified Ubuntu desktop image, building it first if needed (one build at a time in this process). */
function ensureUbuntuImage({ log = () => {}, onProgress = () => {} } = {}) {
  if (!inflight) {
    inflight = (async () => {
      if (await verifyExisting(log)) return imagePath();
      await build(log, onProgress);
      return imagePath();
    })().finally(() => { inflight = null; });
  }
  return inflight;
}

function ubuntuImageReady() {
  return fs.existsSync(imagePath()) && !!(readJson(metaPath()) || {}).sha256;
}

module.exports = { ensureUbuntuImage, ubuntuImageReady, imagePath, VERSION, BUILD_STEPS, mapSetup };
