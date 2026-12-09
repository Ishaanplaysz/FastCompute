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

/** qemu-img info as JSON. `shared` allows reading an image that a running VM holds open. */
async function imageInfo(file, { shared = false } = {}) {
  const args = ['info', '--output=json'];
  if (shared) args.push('-U');
  args.push(file);
  return JSON.parse(await qemuImg(args, { timeoutMs: 30_000 }));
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

function bootTimeKey() {
  return Math.round((Date.now() - os.uptime() * 1000) / 60_000); // minutes; reboot changes it
}

function accelCacheFile() {
  return path.join(paths.appDataDir(), 'accel-probe.json');
}

function probeKey() {
  const st = fs.statSync(paths.qemuSystemExe());
  return `${bootTimeKey()}:${st.size}:${Math.round(st.mtimeMs)}`;
}

/** Starts QEMU paused with the given accelerator; true if it initialised. */
function tryAccel(accel, timeoutMs = 30_000) {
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
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) {
        // QEMU is up and paused: ask it to quit, then make sure it is gone.
        child.stdin.write('{"execute":"qmp_capabilities"}\n{"execute":"quit"}\n');
        setTimeout(() => { try { child.kill(); } catch { /* exited */ } }, 3000).unref();
      } else {
        try { child.kill(); } catch { /* exited */ }
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.stdin.on('error', () => {});
    child.stderr.on('data', () => {});
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
      if (out.includes('"QMP"')) finish(true);
    });
    child.on('error', () => finish(false));
    child.on('exit', () => finish(false));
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
  let key = null;
  try {
    key = probeKey();
    const cached = JSON.parse(fs.readFileSync(accelCacheFile(), 'utf8'));
    if (cached.key === key && (cached.accel === 'whpx' || cached.accel === 'tcg')) {
      accelMemo = cached.accel;
      return accelMemo;
    }
  } catch { /* no usable cache */ }
  accelMemo = (await tryAccel('whpx')) ? 'whpx' : 'tcg';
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

module.exports = { run, qemuImg, imageInfo, optValue, freePort, resolveAccel, accelArgs, tryAccel };
