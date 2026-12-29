'use strict';
// Small helpers around the QEMU binaries: bounded process execution,
// qemu-img wrappers, free-port selection and accelerator probing.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const paths = require('./paths');

/**
 * Runs a short-lived command and captures its output. The process is killed
 * (by PID) if it does not finish within timeoutMs: a QEMU error dialog would
 * otherwise block forever.
 */
function run(exe, args, { timeoutMs = 60_000, input = null, maxOutput = 4 << 20, onStdout = null } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    const out = [];
    const err = [];
    let outLen = 0;
    let timedOut = false;
    const collect = (arr) => (chunk) => {
      if (outLen < maxOutput) arr.push(chunk);
      outLen += chunk.length;
    };
    child.stdout.on('data', collect(out));
    if (onStdout) {
      child.stdout.on('data', (d) => {
        try { onStdout(d.toString('utf8')); } catch { /* the caller's problem */ }
      });
    }
    child.stderr.on('data', collect(err));
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* already gone */ }
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const result = {
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      };
      if (timedOut) {
        const e = new Error(`${path.basename(exe)} timed out after ${timeoutMs} ms`);
        e.result = result;
        reject(e);
      } else {
        resolve(result);
      }
    });
    child.stdin.on('error', () => {});
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function qemuImg(args, opts = {}) {
  const r = await run(paths.qemuImgExe(), args, { timeoutMs: 10 * 60_000, ...opts });
  if (r.code !== 0) {
    throw new Error(`qemu-img ${args[0]} failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout;
}

/**
 * qemu-img info as JSON. `shared` allows reading an image that a running VM holds open. `format` (e.g. 'qcow2') tells
 * qemu-img the format instead of letting it guess: always for a file from another PC (after checkStandaloneQcow2) and
 * for a disk a mini-PC writes (with low rights, someone who broke into QEMU could rewrite it).
 */
async function imageInfo(file, { shared = false, format = null } = {}) {
  const args = ['info', '--output=json'];
  if (format) args.push('-f', format);
  if (shared) args.push('-U');
  args.push(file);
  return JSON.parse(await qemuImg(args, { timeoutMs: 30_000 }));
}

const QCOW2_MAGIC = 0x514649fb; // "QFI\xfb"; the header layout is QEMU's docs/interop/qcow2.txt (big-endian)

/**
 * For a disk file from ANOTHER PC (a backup): checks here, before qemu-img reads it, that it is a plain qcow2 (version
 * 2 or 3) that names no other file and is not encrypted. Left to guess the format, qemu-img reads every format it
 * knows, and some name other files: a VMDK text file naming \\server\share\x.vmdk makes it connect to that server. A
 * qcow2 can name a backing file or an external data file. Throws an Error that says what is wrong. Then give qemu-img
 * the format too (-f qcow2, imageInfo's `format`).
 */
function checkStandaloneQcow2(file) {
  const head = Buffer.alloc(112);
  const fd = fs.openSync(file, 'r');
  let n;
  try {
    n = fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const bad = (why) => new Error(`${path.basename(file)} ${why}`);
  if (n < 72 || head.readUInt32BE(0) !== QCOW2_MAGIC) throw bad('is not a qcow2 image');
  const version = head.readUInt32BE(4);
  if (version !== 2 && version !== 3) throw bad(`is a qcow2 version ${version} image (only 2 and 3 are accepted)`);
  const clusterBits = head.readUInt32BE(20);
  if (clusterBits < 9 || clusterBits > 21) throw bad('has a damaged qcow2 header');
  if (head.readBigUInt64BE(8) !== 0n || head.readUInt32BE(16) !== 0) throw bad('must be a standalone qcow2 (it names a backing file)');
  if (head.readUInt32BE(32) !== 0) throw bad('is an encrypted qcow2 (not accepted)');
  if (version === 3) {
    const headerLength = n >= 104 ? head.readUInt32BE(100) : 0;
    if (headerLength < 104 || headerLength % 8 !== 0 || headerLength > 2 ** clusterBits) throw bad('has a damaged qcow2 header');
    // incompatible feature bit 2: the disk's data is in another file, named in the header
    if (head.readBigUInt64BE(72) & 4n) throw bad('must be a standalone qcow2 (it names an external data file)');
  }
}

/** QEMU option values are comma-separated; a literal comma is written as ",,". */
function optValue(value) {
  return String(value).replace(/,/g, ',,');
}

function freePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen({ host, port: 0, exclusive: true }, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// Accelerator detection. WHPX needs the Windows Hypervisor Platform feature,
// which can only change across a reboot, so a probe result is cached on disk
// keyed by boot time and the QEMU binary.

let accelMemo = null;
let accelCheck = null; // the probe that is running now

function bootTimeKey() {
  return Math.round((Date.now() - os.uptime() * 1000) / 60_000); // minutes; reboot changes it
}

function accelCacheFile() {
  return path.join(paths.appDataDir(), 'accel-probe.json');
}

function probeKey() {
  const st = fs.statSync(paths.qemuSystemExe());
  // "2": before V0.0.3.0, a PC that was only too slow to answer was saved as "tcg" too.
  return `2:${bootTimeKey()}:${st.size}:${Math.round(st.mtimeMs)}`;
}

/**
 * Starts QEMU paused with the given accelerator: true if it initialised, false if it can't, null if there was no answer
 * in time. The first start after an install can take minutes: the virus scanner reads all of QEMU's files first.
 */
function tryAccel(accel, timeoutMs = 300_000) {
  return new Promise((resolve) => {
    const args = [
      '-nodefaults', '-no-user-config', '-display', 'none', '-vga', 'none', '-monitor', 'none',
      '-L', paths.qemuDataDir(), '-machine', 'q35', '-accel', accel, '-m', '64', '-S', '-qmp', 'stdio',
    ];
    let child;
    try {
      child = spawn(paths.qemuSystemExe(), args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    let out = '';
    const kill = () => { try { child.kill(); } catch { /* exited */ } };
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) {
        // QEMU is up and paused: ask it to quit, then make sure it is gone.
        child.stdin.write('{"execute":"qmp_capabilities"}\n{"execute":"quit"}\n');
        setTimeout(kill, 3000).unref();
      } else {
        kill();
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    process.once('exit', kill); // FastCompute closes during the check
    const gone = () => {
      process.off('exit', kill);
      finish(false);
    };
    child.stdin.on('error', () => {});
    child.stderr.on('data', () => {});
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
      if (out.includes('"QMP"')) finish(true);
    });
    child.on('error', gone);
    child.on('exit', gone);
  });
}

/**
 * Resolves the accelerator to use: 'whpx' when the Windows Hypervisor Platform
 * works, otherwise 'tcg'. The probe runs at most once per boot.
 */
async function resolveAccel(requested = 'auto') {
  if (requested === 'tcg' || requested === 'whpx') return requested;
  if (requested !== 'auto') throw new Error(`unknown accelerator: ${requested}`);
  if (accelMemo) return accelMemo;
  accelCheck ??= checkAccel().finally(() => { accelCheck = null; });
  return accelCheck;
}

async function checkAccel() {
  let key = null;
  try {
    key = probeKey();
    const cached = JSON.parse(fs.readFileSync(accelCacheFile(), 'utf8'));
    if (cached.key === key && (cached.accel === 'whpx' || cached.accel === 'tcg')) {
      accelMemo = cached.accel;
      return accelMemo;
    }
  } catch { /* no usable cache */ }
  const works = await tryAccel('whpx');
  if (works === null) return 'tcg'; // no answer is not a "no": nothing is remembered, the next one who asks tries again
  accelMemo = works ? 'whpx' : 'tcg';
  if (key) {
    try {
      fs.mkdirSync(paths.appDataDir(), { recursive: true });
      fs.writeFileSync(accelCacheFile(), JSON.stringify({ key, accel: accelMemo, probedAt: new Date().toISOString() }));
    } catch { /* cache is optional */ }
  }
  return accelMemo;
}

/** -accel/-cpu arguments for an accelerator. */
function accelArgs(accel) {
  if (accel === 'whpx') return ['-accel', 'whpx', '-cpu', 'max'];
  return ['-accel', 'tcg,thread=multi', '-cpu', 'max'];
}

// Renters' mini-PCs need WHPX: QEMU's software emulation (tcg) keeps a mini-PC apart from the host PC less well. Only
// tests on PCs without the Windows Hypervisor Platform may still use it, with FASTCOMPUTE_ALLOW_TCG=1.
const WHPX_NEEDED = 'To share mini-PCs, this PC needs Windows Hypervisor Platform. Use the button on the Share page to turn it on, then restart your PC.';
const tcgAllowed = () => process.env.FASTCOMPUTE_ALLOW_TCG === '1';

module.exports = { run, qemuImg, imageInfo, checkStandaloneQcow2, optValue, freePort, resolveAccel, accelArgs, tryAccel, tcgAllowed, WHPX_NEEDED };
