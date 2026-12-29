'use strict';
// Builds and verifies the mini-PC base image (fc-base-v1.qcow2).
// The build boots the upstream Alpine "tiny" cloud image once under QEMU with
// normal user networking, provisions it through tiny-cloud NoCloud user-data
// (guest/provision.sh), lets it power off, then compresses the result.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const paths = require('./paths');
const qemu = require('./qemu');
const { buildFatImage } = require('./fat');
const { BuildMeter } = require('./build-meter');
const lowrights = require('./lowrights');

const fsp = fs.promises;
// Bump the version whenever the guest changes: existing VMs' root disks are
// overlays on the old file, so an image is never replaced in place.
// (v4, 9 Dec 2026: the renter's password for sudo, fc-setpass.)
const VERSION = 'fc-base-v4';
const GUEST_DIR = path.join(__dirname, 'guest');
const GUEST_FILES = [
  'fc-unlock', 'fc-lock', 'fc-setpass', 'fc-seed-apply', 'fc-init.openrc', 'fc-swap.openrc',
  'sshd_config', 'proxy.sh', 'sudoers-fc',
];
const BUILD_TIMEOUT_MS = 30 * 60_000;

const imagePath = () => path.join(paths.alpineImagesDir(), `${VERSION}.qcow2`);
const metaPath = () => path.join(paths.alpineImagesDir(), `${VERSION}.json`);
const verifiedPath = () => path.join(paths.alpineImagesDir(), `${VERSION}.verified.json`);
const lockPath = () => path.join(paths.alpineImagesDir(), `${VERSION}.lock`);
const workDir = () => path.join(paths.alpineImagesDir(), `${VERSION}.build`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hashFile(file, algo, onFraction = null) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(algo);
    let total = 0;
    let got = 0;
    let last = 0;
    if (onFraction) {
      try { total = fs.statSync(file).size; } catch { /* reported by the stream */ }
    }
    fs.createReadStream(file)
      .on('data', (d) => {
        h.update(d);
        got += d.length;
        if (onFraction && total && Date.now() - last >= 1000) {
          last = Date.now();
          onFraction(got / total);
        }
      })
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** True if a verified image exists. Throws if an image exists but fails verification. */
async function verifyExisting(log) {
  const img = imagePath();
  const meta = readJson(metaPath());
  if (!fs.existsSync(img) || !meta || !meta.sha256) return false;
  const st = fs.statSync(img);
  const cached = readJson(verifiedPath());
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.sha256 === meta.sha256) {
    return true;
  }
  log(`verifying ${path.basename(img)}`);
  const sha256 = await hashFile(img, 'sha256');
  if (sha256 !== meta.sha256) {
    throw new Error(`base image ${img} failed verification (sha256 mismatch); delete it and ${path.basename(metaPath())} to rebuild`);
  }
  fs.writeFileSync(verifiedPath(), JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, sha256 }));
  return true;
}

/** Cross-process lock so only one build runs at a time. */
async function withLock(log, fn) {
  const lock = lockPath();
  const deadline = Date.now() + BUILD_TIMEOUT_MS + 5 * 60_000;
  let announced = false;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const owner = parseInt(fs.readFileSync(lock, 'utf8'), 10);
      if (!owner || (owner !== process.pid && !pidAlive(owner))) {
        try { fs.unlinkSync(lock); } catch { /* raced */ }
        continue;
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for another base-image build');
      if (!announced) log(`waiting for the base-image build in process ${owner}`);
      announced = true;
      await sleep(2000);
    }
  }
  try {
    return await fn();
  } finally {
    try { fs.unlinkSync(lock); } catch { /* already gone */ }
  }
}

function guestFile(name) {
  // Shell scripts must have LF line endings even if git checked them out with CRLF.
  return fs.readFileSync(path.join(GUEST_DIR, name), 'utf8').replace(/\r\n/g, '\n');
}

async function verifySource(log) {
  const src = paths.alpineImage();
  if (!fs.existsSync(src)) throw new Error(`Alpine image not found: ${src}`);
  const sumFile = `${src}.sha512`;
  if (!fs.existsSync(sumFile)) {
    log(`warning: ${path.basename(sumFile)} missing; source image not verified`);
    return src;
  }
  const expected = (fs.readFileSync(sumFile, 'utf8').match(/[0-9a-f]{128}/i) || [''])[0].toLowerCase();
  const actual = await hashFile(src, 'sha512');
  if (!expected || actual !== expected) throw new Error(`Alpine image checksum mismatch: ${src}`);
  return src;
}

// A retry can poll before QEMU has opened (and truncated) the previous VM's log.
// Keep that attempt for diagnostics, but never read its completion or error markers.
async function rotateBuildLog(file) {
  try {
    await fsp.rename(file, `${file}.previous`);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

/**
 * Boots the builder VM and waits until it has provisioned itself and powered off.
 * steps: the "FCB:<percent>" values provision.sh prints, in order. With them, progress also moves INSIDE a step every
 * second (from what apt prints, see build-meter.js): progress(pct, text, { raw, detail }), raw = the FCB percent with
 * the part of the step that is done (0..100). Without them: only at each step, as before.
 * QEMU runs with low rights: it may only write in the build's own folder (engine/vm/lowrights.js).
 */
async function runBuilder(opts) {
  await lowrights.prepare({ exe: paths.qemuSystemExe(), dirs: [path.dirname(opts.root)], log: opts.log || (() => {}) });
  await rotateBuildLog(opts.serialLog);
  const netLog = opts.steps ? opts.serialLog.replace(/\.log$/i, '.net.log') : null;
  if (netLog) await rotateBuildLog(netLog);
  return runBuilderNow(opts, netLog);
}

function runBuilderNow({ accel, root, cidata, serialLog, log, progress, memMb = 1536, timeoutMs = BUILD_TIMEOUT_MS, what = 'base-image',
  stallMs = 12 * 60_000, steps = null }, netLog) {
  return new Promise((resolve, reject) => {
    // With steps (the Ubuntu build): a second serial port where the guest says how many bytes it has downloaded, once a
    // second ("FCNET:<bytes>", guest-ubuntu/provision.sh), so the bar moves during long downloads too.
    const args = [
      '-nodefaults', '-no-user-config', '-display', 'none', '-vga', 'none', '-monitor', 'none',
      '-L', paths.qemuDataDir(),
      '-machine', 'q35', ...qemu.accelArgs(accel), '-smp', '2', '-m', String(memMb), '-no-reboot',
      '-chardev', `file,id=ser0,path=${qemu.optValue(serialLog)}`, '-serial', 'chardev:ser0',
      ...(netLog ? ['-chardev', `file,id=ser1,path=${qemu.optValue(netLog)}`, '-serial', 'chardev:ser1'] : []),
      '-drive', `file=${qemu.optValue(root)},if=none,id=root,format=qcow2,discard=unmap`,
      '-device', 'virtio-blk-pci,drive=root,serial=fcroot,bootindex=0',
      '-drive', `file=${qemu.optValue(cidata)},if=none,id=cidata,format=raw,readonly=on`,
      '-device', 'virtio-blk-pci,drive=cidata,serial=fccidata',
      '-netdev', 'user,id=n0', '-device', 'virtio-net-pci,netdev=n0',
      '-device', 'virtio-rng-pci',
    ];
    const child = spawn(paths.qemuSystemExe(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    // A background job: the host's own programs come first.
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed: fine */ }
    let stderr = '';
    child.stdout.on('data', () => {});
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString('utf8')).slice(-4000); });

    const packages = [];
    let offset = 0;
    let pending = '';
    let done = false;
    let failed = null;
    let doneAt = 0;
    let settled = false;
    let grewAt = Date.now();
    let lastStep = 'starting';
    const meter = steps ? new BuildMeter() : null;
    let stepPct = 0;
    let stepText = 'starting the setup computer';
    let shown = '';
    let shownAt = Date.now();
    // A step can sit on one part for a while (a big package unpacking, e.g. an icon theme: 57 s on 9 Dec 2026). Then
    // the words count the seconds, so both bars still change every second.
    const STILL_AFTER_S = 3;

    // Every second: how far the current step is (only with steps).
    const tick = () => {
      if (!meter || done || failed) return;
      const r = meter.read() || (meter.started ? { fraction: 0, detail: '' } : null);
      if (!r) return;
      const next = meter.started ? steps.find((s) => s > stepPct) ?? 100 : steps[0];
      const raw = Math.round((stepPct + r.fraction * (next - stepPct)) * 10) / 10;
      const key = `${raw}|${r.detail}`;
      if (key === shown) {
        const still = Math.floor((Date.now() - shownAt) / 1000);
        if (still < STILL_AFTER_S) return;
        const words = `still working: ${still} s`;
        progress(10 + Math.round(raw * 0.7), stepText, { raw, detail: r.detail ? `${r.detail} (${words})` : words });
        return;
      }
      shown = key;
      shownAt = Date.now();
      progress(10 + Math.round(raw * 0.7), stepText, { raw, detail: r.detail });
    };

    const readSerial = () => {
      let fd;
      try {
        fd = fs.openSync(serialLog, 'r');
        const st = fs.fstatSync(fd);
        if (st.size > offset) {
          grewAt = Date.now();
          const buf = Buffer.alloc(st.size - offset);
          fs.readSync(fd, buf, 0, buf.length, offset);
          offset = st.size;
          pending += buf.toString('utf8');
          const lines = pending.split(/\r?\n/);
          pending = lines.pop();
          for (const raw of lines) {
            const line = raw.trim();
            let m;
            if ((m = /^FCB:(\d+):(.*)$/.exec(line))) {
              const pct = Number(m[1]);
              if (pct >= 100) { done = true; doneAt = Date.now(); }
              else if (meter?.started && pct === stepPct) {
                // The same step again (the guest tries a download again, or still waits): new words and the count
                // starts again, but the bar stays where it is.
                lastStep = m[2];
                stepText = m[2];
                meter.again();
                shown = '';
                tick();
              } else {
                lastStep = m[2];
                stepPct = pct;
                stepText = m[2];
                meter?.step();
                shown = `${pct}|`;
                shownAt = Date.now();
                progress(10 + Math.round(pct * 0.7), m[2], { raw: pct, detail: '' });
              }
            } else if ((m = /^FCB-ERROR:(.*)$/.exec(line))) {
              failed = m[1];
            } else if ((m = /^FCPKG:(\S+)$/.exec(line))) {
              packages.push(m[1]);
            } else {
              meter?.line(line);
            }
          }
        }
      } catch { /* not created yet */ } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    };

    const tail = () => {
      try {
        return fs.readFileSync(serialLog, 'utf8').split(/\r?\n/).slice(-25).join('\n');
      } catch {
        return '';
      }
    };

    // The guest's "FCNET:<bytes>" lines (only the last whole one counts).
    let netOffset = 0;
    let netPending = '';
    const readNet = () => {
      if (!netLog || !meter) return;
      let fd;
      try {
        fd = fs.openSync(netLog, 'r');
        const st = fs.fstatSync(fd);
        if (st.size > netOffset) {
          const buf = Buffer.alloc(Math.min(st.size - netOffset, 64 * 1024));
          fs.readSync(fd, buf, 0, buf.length, netOffset);
          netOffset += buf.length;
          const lines = (netPending + buf.toString('latin1')).split(/\r?\n/);
          netPending = lines.pop().slice(-200);
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            const m = /^FCNET:(\d{1,15})$/.exec(lines[i].trim());
            if (m) {
              // Bytes still coming in: not stuck, even when the console is quiet (one slow, big download).
              if (meter.net(Number(m[1]))) grewAt = Date.now();
              break;
            }
          }
        }
      } catch { /* not there yet */ } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    };

    const started = Date.now();
    const timer = setInterval(() => {
      readSerial();
      readNet();
      tick();
      // The guest powers itself off after "done"; kill it if that never happens.
      if ((done || failed) && Date.now() - (doneAt || started) > 120_000) child.kill();
      if (Date.now() - started > timeoutMs) {
        failed = failed || `build timed out after ${timeoutMs / 60_000} min`;
        child.kill();
      }
      // Installing packages prints a line every few seconds; nothing for a long time means it is stuck.
      if (!done && !failed && Date.now() - grewAt > stallMs) {
        failed = `nothing happened for ${Math.round(stallMs / 60_000)} minutes (stuck at: ${lastStep})`;
        child.kill();
      }
    }, 1000);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      readSerial();
      if (done && !failed) {
        resolve({ packages, code });
      } else {
        const why = failed || `QEMU exited (${code}) before provisioning finished`;
        const e = new Error(`${what} build failed: ${why}\n${stderr.trim()}\n--- serial log tail ---\n${tail()}`);
        e.quickExit = Date.now() - started < 30_000;
        reject(e);
      }
    });
    log(`builder VM started (pid ${child.pid}, ${accel})`);
  });
}

async function build(log, onProgress) {
  const progress = (pct, text) => {
    log(`[${pct}%] ${text}`);
    try { onProgress(pct, text); } catch { /* caller's problem */ }
  };
  const dir = paths.alpineImagesDir();
  const work = workDir();
  await fsp.mkdir(dir, { recursive: true });
  await fsp.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await fsp.mkdir(work, { recursive: true });

  progress(1, 'verifying the Alpine image');
  const src = await verifySource(log);

  const root = path.join(work, 'root.qcow2');
  const cidata = path.join(work, 'cidata.img');
  const serialLog = path.join(work, 'serial.log');
  await qemu.qemuImg(['create', '-q', '-f', 'qcow2', '-b', src, '-F', 'qcow2', root, '4G']);
  fs.writeFileSync(cidata, buildFatImage({
    label: 'cidata',
    files: [
      { name: 'meta-data', data: 'instance-id: fc-base-build\nlocal-hostname: minipc\n' },
      { name: 'user-data', data: guestFile('provision.sh') },
      ...GUEST_FILES.map((name) => ({ name, data: guestFile(name) })),
    ],
  }));

  let accel = await qemu.resolveAccel('auto');
  progress(5, `booting the builder VM (${accel})`);
  let result;
  try {
    result = await runBuilder({ accel, root, cidata, serialLog, log, progress });
  } catch (err) {
    if (accel !== 'whpx' || !err.quickExit) throw err;
    log(`WHPX build failed early, retrying with TCG: ${err.message.split('\n')[0]}`);
    accel = 'tcg';
    await qemu.qemuImg(['create', '-q', '-f', 'qcow2', '-b', src, '-F', 'qcow2', root, '4G']);
    result = await runBuilder({ accel, root, cidata, serialLog, log, progress });
  }

  progress(85, 'compressing the image');
  // Packed straight into the images folder (normal rights): a file moved out of the low-rights build folder would keep
  // its low label, and then a low-rights QEMU could change the base image every mini-PC starts from.
  const out = path.join(dir, `${VERSION}.qcow2.tmp`);
  await fsp.rm(out, { force: true });
  try {
    await qemu.qemuImg(['convert', '-c', '-m', '8', '-W', '-O', 'qcow2', root, out], { timeoutMs: 30 * 60_000 });
  } catch (err) {
    log(`parallel compression failed (${err.message.split('\n')[0]}); retrying sequentially`);
    await fsp.rm(out, { force: true });
    await qemu.qemuImg(['convert', '-c', '-O', 'qcow2', root, out], { timeoutMs: 30 * 60_000 });
  }

  progress(95, 'hashing the image');
  const sha256 = await hashFile(out, 'sha256');
  const size = fs.statSync(out).size;
  const meta = {
    version: VERSION,
    sha256,
    size,
    built: new Date().toISOString(),
    builtWith: accel,
    source: path.basename(src),
    packages: result.packages,
  };
  const metaTmp = `${metaPath()}.tmp`;
  fs.writeFileSync(metaTmp, JSON.stringify(meta, null, 2));
  await fsp.rename(out, imagePath());
  await fsp.rename(metaTmp, metaPath());
  const st = fs.statSync(imagePath());
  fs.writeFileSync(verifiedPath(), JSON.stringify({ size: st.size, mtimeMs: st.mtimeMs, sha256 }));
  try {
    fs.copyFileSync(serialLog, path.join(dir, `${VERSION}.build.log`));
  } catch { /* log is optional */ }
  await fsp.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  progress(100, `base image ready (${(size / 2 ** 20).toFixed(0)} MiB)`);
}

let inflight = null;

/**
 * Returns the path of the verified base image, building it first if needed.
 * Idempotent and safe to call concurrently (in-process and across processes).
 * @param {{ log?: (line: string) => void, onProgress?: (pct: number, text: string) => void }} [opts]
 * @returns {Promise<string>}
 */
function ensureBaseImage({ log = () => {}, onProgress = () => {} } = {}) {
  if (!inflight) {
    inflight = (async () => {
      if (await verifyExisting(log)) return imagePath();
      await fsp.mkdir(paths.alpineImagesDir(), { recursive: true });
      await withLock(log, async () => {
        if (await verifyExisting(log)) return;
        await build(log, onProgress);
      });
      return imagePath();
    })().finally(() => { inflight = null; });
  }
  return inflight;
}

function baseImageInfo() {
  return readJson(metaPath());
}

module.exports = { ensureBaseImage, baseImageInfo, imagePath, VERSION, runBuilder, rotateBuildLog, hashFile };
