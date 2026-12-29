'use strict';
// A rented Ubuntu PC with this PC's real graphics card in it. Windows runs it itself (the Host Compute System, the way
// WSL 2 starts its Linux), through fc-gpu-vm.exe (scripts/gpu-vm-helper.cs): a small helper that runs as administrator
// and listens on a named pipe. From outside it works like a MiniPC (engine/vm/minipc.js): same kinds of disks, the same
// keys, internet, events and restarts.

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildFatImage } = require('./fat');
const gpuService = require('./gpu-service');
const { MiniPC } = require('./minipc');
const { run } = require('./qemu');
const { oneLine, readJson, sleep, writeJson } = require('../util');

const fsp = fs.promises;

const HELPER_VERSION = 2;
const SSH_PORT = 50022; // the PC has no network card: SSH comes in over a Hyper-V socket
const MIN_BUILD = 19044; // Windows 10 21H2: the first Windows that shares its graphics card with Linux
const MAX_LINE = 1 << 20;
const HELLO_MS = 10_000;
const HELLO_TRIES = 3; // it can drop a new connection right after it lost another one
const HELLO_WAIT_MS = 250;
const CREATE_MS = 120_000;
const RELAY_START_MS = 20_000;
const RELAY_TRIES = 5;
const GONE_MS = 45_000; // the helper gives Windows up to 30 s to end a PC, and 15 s to say so

// What a stranger's PC gets less than a friend's: 'serial' (the text of its start) or 'vendor' (commands that only the
// card's maker knows). Tried on a real Intel Arc (scripts/gpu-card-smoke.js): the card is as fast without 'serial', but
// Windows can't lend it at all without 'vendor' (see DEVELOPERS.md).
const STRANGER_WITHOUT = ['serial'];

const PIPE_RE = /^[A-Za-z0-9._-]{1,128}$/;
const GUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SHA_RE = /^[0-9a-f]{64}$/i;

const FILES = {
  meta: 'minipc.json',
  root: 'root.vhdx',
  data: 'data.vhdx',
  swap: 'swap.vhdx',
  seed: 'seed.vhd',
  serial: 'serial.log', // the helper writes it, up to 32 MiB
  serialPrev: 'serial.prev.log',
  hostKey: 'hostkey.pin',
  pid: 'qemu.pid', // MiniPC looks for it when a PC ends; there never is one here
};
// Everything this class ever makes in a PC's folder ("new": not finished yet).
const OWN_FILE = /^(?:minipc\.json(?:\.\d+\.tmp)?|(?:root|data|swap)(?:\.new)?\.vhdx|seed(?:\.new)?\.vhd|seed\.new\.img|serial(?:\.prev)?\.log|hostkey\.pin)$/;
const WSL_LIBS = ['libd3d12.so', 'libd3d12core.so', 'libdxcore.so'];

const NO_COPIES = 'A PC with a graphics card has no backup copies yet.';

// In words for people. The helper's own `detail` goes to this PC's log only.
const ERRORS = {
  'bad-request': 'The GPU helper did not understand FastCompute. Both must be from the same version.',
  'bad-file': 'The GPU helper did not accept a file of this PC.',
  'hcs-missing': 'Windows can not run this kind of PC yet. Turn on Virtual Machine Platform in Windows features, then restart.',
  'hcs-denied': 'Windows did not allow it. The GPU helper must run as administrator.',
  'no-gpu': 'This PC has no graphics card with Linux drivers that a rented PC can use.',
  'gpu-refused': 'Windows could not attach the graphics card.',
  'gpu-hang': 'The graphics card stopped answering several times, so FastCompute turned the PC off.',
  'create-failed': 'Windows could not make the PC.',
  'start-failed': 'Windows could not start the PC.',
  'share-failed': "The graphics card's drivers could not be handed to the PC.",
  'already-exists': 'That file or PC is already there.',
  'not-found': 'That PC is not running any more.',
  timeout: 'The GPU helper took too long to answer.',
  failed: 'The GPU helper could not do that.',
  // not from the helper
  'helper-missing': 'The GPU helper is not running on this PC.',
  'helper-busy': 'The GPU helper is busy with another PC.',
  'helper-file': 'The GPU helper is not on this PC.',
  'helper-denied': 'The GPU helper runs for another Windows user.',
  'helper-closed': 'The GPU helper stopped.',
  'helper-version': 'This GPU helper is from another version of FastCompute.',
  'gpu-missing': 'The PC started without the graphics card, so it was stopped again.',
  'vm-ended': 'The PC stopped by itself.',
  'old-windows': 'Sharing the graphics card with a rented PC needs Windows 10 21H2 or newer.',
  'no-image': 'The Ubuntu for PCs with a graphics card is not ready on this PC.',
  'bad-image': 'The Ubuntu for PCs with a graphics card is damaged. Make it again.',
  lease: 'This rental may not use the graphics card any more.',
};
// These mean: nothing is wrong with the rented PC, but this computer can't put its graphics card into it (right now).
const NO_CARD = new Set(['no-gpu', 'gpu-refused', 'share-failed', 'gpu-missing', 'hcs-missing', 'hcs-denied', 'old-windows',
  'helper-missing', 'helper-busy', 'helper-file', 'helper-denied', 'helper-version']);

class GpuVmError extends Error {
  constructor(code, detail) {
    const known = Object.hasOwn(ERRORS, code) ? code : 'failed';
    super(ERRORS[known]);
    this.name = 'GpuVmError';
    this.code = known;
    this.noCard = NO_CARD.has(known);
    this.detail = oneLine(known === code ? detail ?? '' : `${code}: ${detail ?? ''}`);
  }
}

const describe = (err) => (err.detail ? `${err.message} (${err.code}: ${err.detail})` : err.message);

/** The promise, or `late` when it takes longer than ms. */
function within(promise, ms, late) {
  let timer;
  return Promise.race([promise, new Promise((r) => { timer = setTimeout(r, ms, late); })]).finally(() => clearTimeout(timer));
}

function jsonObject(line) {
  try {
    const v = JSON.parse(line);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** Only "no such file" counts as missing. Any other error must never lead to a new disk over an old one. */
async function exists(file) {
  try {
    await fsp.lstat(file);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

/** Windows can keep a disk in use for a moment after its PC ended: tries again for up to 10 s. */
async function whenFree(work) {
  for (let i = 0; ; i++) {
    try {
      return await work();
    } catch (err) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code) || i >= 20) throw err;
      await sleep(500);
    }
  }
}

const removeFile = (file) => whenFree(() => fsp.rm(file, { force: true }));

// ---------------------------------------------------------------------------
// the helper

/**
 * One connection to the running helper. Every line is one JSON object: numbered requests, answers in any order, and an
 * 'exit' event ({ vm, kind, detail }) once for every PC this connection started. The helper also ends those PCs when the
 * connection closes, but that takes a moment and can't be heard here any more (whenGone). Events: 'exit', 'close' (with why).
 */
class GpuVmHelper extends EventEmitter {
  /** @param {{ pipe: string, log?: (line: string) => void }} opts   pipe: the name without \\.\pipe\ */
  constructor({ pipe, log } = {}) {
    super();
    if (typeof pipe !== 'string' || !PIPE_RE.test(pipe)) throw new Error('GpuVmHelper: pipe must be a plain pipe name');
    this.pipe = pipe;
    this.closed = false;
    this._greeted = false;
    this._log = typeof log === 'function' ? log : () => {};
    this._sock = null;
    this._waiting = new Map();
    this._vms = new Set();
    this._lastId = 0;
    this._part = [];
    this._partBytes = 0;
  }

  /** Connects and checks that the helper speaks our version. Resolves to its answer to "hello". */
  async connect(helloMs = HELLO_MS) {
    for (let left = HELLO_TRIES - 1; ; left--) {
      try {
        const hello = await this._hello(helloMs);
        if (hello.version !== HELPER_VERSION) throw new GpuVmError('helper-version', `it has version ${hello.version}, not ${HELPER_VERSION}`);
        this._greeted = true;
        return hello;
      } catch (err) {
        if (err.code === 'helper-closed' && left > 0 && !this.closed) {
          await sleep(HELLO_WAIT_MS);
          if (!this.closed) continue;
        }
        // The helper serves one connection at a time: while it is taken, Windows lets the next one wait.
        const why = err.code === 'timeout' && this._sock.connecting ? new GpuVmError('helper-busy') : err;
        this.close(why);
        throw why;
      }
    }
  }

  _hello(timeoutMs) {
    const sock = net.connect(`\\\\.\\pipe\\${this.pipe}`);
    this._sock = sock;
    this._part = [];
    this._partBytes = 0;
    const gone = (err) => {
      if (this._sock !== sock) return;
      if (this._greeted) this.close(err);
      else this._fail(err);
    };
    sock.on('data', (d) => {
      if (this._sock === sock) this._onData(d);
    });
    sock.on('error', (err) => {
      gone(new GpuVmError({ ENOENT: 'helper-missing', EPERM: 'helper-denied', EACCES: 'helper-denied' }[err.code] || 'helper-closed', err.message));
    });
    sock.on('close', () => gone(new GpuVmError('helper-closed')));
    return this.request('hello', {}, timeoutMs);
  }

  // Every waiting request ends with this error.
  _fail(err) {
    for (const waiting of this._waiting.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(err);
    }
    this._waiting.clear();
  }

  request(op, fields = {}, timeoutMs = 10_000) {
    if (this.closed || !this._sock) return Promise.reject(new GpuVmError('helper-closed', op));
    const id = ++this._lastId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._waiting.delete(id);
        reject(new GpuVmError('timeout', `${op}: no answer in ${timeoutMs} ms`));
      }, timeoutMs);
      this._waiting.set(id, { resolve, reject, timer });
      this._sock.write(`${JSON.stringify({ ...fields, id, op })}\n`);
    });
  }

  /** Starts a PC. Its 'exit' can come before this resolves. */
  async create(spec) {
    this._vms.add(spec.vm);
    try {
      return await this.request('create', spec, CREATE_MS);
    } catch (err) {
      this._vms.delete(spec.vm);
      throw err;
    }
  }

  _onData(chunk) {
    for (let from = 0; from < chunk.length && !this.closed;) {
      const end = chunk.indexOf(10, from);
      const piece = chunk.subarray(from, end < 0 ? chunk.length : end);
      this._partBytes += piece.length;
      if (this._partBytes > MAX_LINE) {
        this.close(new GpuVmError('helper-closed', 'it sent a line over 1 MiB'));
        return;
      }
      this._part.push(piece);
      if (end < 0) return;
      const line = Buffer.concat(this._part).toString('utf8').trim();
      this._part = [];
      this._partBytes = 0;
      from = end + 1;
      if (line) this._onLine(line);
    }
  }

  _onLine(line) {
    const msg = jsonObject(line);
    if (!msg) {
      this._log(`GPU helper: skipped a broken line (${line.length} characters)`);
      return;
    }
    if (msg.event === 'exit') {
      this._vmEnded(String(msg.vm).toLowerCase(), msg.kind, msg.detail, msg.reason);
      return;
    }
    const waiting = this._waiting.get(msg.id);
    if (!waiting) return; // too late, or something we didn't ask for
    this._waiting.delete(msg.id);
    clearTimeout(waiting.timer);
    if (msg.ok === true) waiting.resolve(msg);
    else waiting.reject(Object.assign(new GpuVmError(msg.error, msg.detail), { answered: true }));
  }

  _vmEnded(vm, kind, detail, reason) {
    if (this._vms.delete(vm)) this.emit('exit', { vm, kind, detail, reason });
  }

  /** The helper then ends every PC this connection started. */
  close(why) {
    if (this.closed) return;
    this.closed = true;
    const err = why instanceof GpuVmError ? why : new GpuVmError('helper-closed', why?.message);
    this._sock?.destroy();
    this._fail(err);
    this.emit('close', err);
  }
}

/**
 * Waits until the PCs of a lost connection have really ended. The helper serves one connection at a time and ends all PCs
 * of a lost one before it takes the next, so its answer to a new one is the proof. When the helper itself is gone, Windows
 * ends them (in about 5 s) and a new helper knows nothing of them: its answer counts only a third of the time later.
 * @returns {Promise<boolean>}   false: no proof within maxMs, or stopped by `signal`
 */
async function whenGone({ pipe, log, maxMs = GONE_MS, retryMs = 500, signal } = {}) {
  const start = Date.now();
  let from = start; // an answer counts from then on
  let conn = null;
  let over = false;
  const stop = () => {
    over = true;
    conn?.close();
  };
  const timer = setTimeout(stop, maxMs);
  signal?.addEventListener('abort', stop);
  try {
    while (!over) {
      try {
        conn = new GpuVmHelper({ pipe, log });
        const { started } = await conn.connect(maxMs); // (one long wait: every connection given up on keeps the helper busy for a moment)
        if (started > 0) from = Math.max(from, started + maxMs / 3);
        const { vms } = await conn.request('list', {}, maxMs);
        if (vms?.length === 0 && Date.now() >= from) return !over;
      } catch (err) {
        if (err.code === 'helper-missing') from = start + maxMs / 3;
      }
      conn?.close();
      if (!over) await sleep(retryMs);
    }
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    conn?.close();
  }
}

/** One short command of the helper's program (no administrator needed), e.g. mkdisk. */
async function runHelper({ exe, args = [] }, command) {
  let r;
  try {
    r = await run(exe, [...args, ...command], { timeoutMs: 120_000 });
  } catch (err) {
    throw new GpuVmError(err.code === 'ENOENT' ? 'helper-file' : 'failed', `${command[0]}: ${err.message}`);
  }
  const msg = jsonObject(r.stdout.trim().split('\n').pop());
  if (r.code === 0 && msg?.ok === true) return msg;
  throw new GpuVmError(msg?.error || 'failed', `${command.slice(0, 2).join(' ')}: ${msg?.detail || r.stderr.trim() || `code ${r.code}`}`);
}

// ---------------------------------------------------------------------------
// is everything there?

/** The card a rented PC would get: one with Linux drivers, its own or those Windows keeps for Linux ("lxss"). */
function linuxCard({ gpus, lxss }) {
  const cards = (Array.isArray(gpus) ? gpus : []).filter((g) => typeof g?.name === 'string' && g.name.trim());
  const card = cards.find((g) => g.linuxLibs > 0) || (lxss > 0 ? cards[0] : null);
  if (!card) throw new GpuVmError('no-gpu', `${cards.length} graphics cards, none with Linux drivers`);
  return { name: oneLine(card.name, 80), vendor: card.vendor, device: card.device, driver: card.driver };
}

async function sha256(file, aborted) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 4 << 20 })) {
    if (aborted()) throw new Error('start aborted by stop()');
    hash.update(chunk);
  }
  return hash.digest('hex');
}

const rootSums = new Map(); // root.vhdx -> { size, mtimeMs, sha256 }

// The root disk is several GB, so it is read once and not again until its size or time changes.
async function rootSum(file, st, aborted) {
  const key = file.toLowerCase();
  const cacheFile = `${path.dirname(file)}.checked.json`; // next to the image folder
  const seen = rootSums.get(key) || readJson(cacheFile, null)?.[key];
  if (seen?.size === st.size && seen.mtimeMs === st.mtimeMs && SHA_RE.test(seen.sha256)) {
    rootSums.set(key, seen);
    return seen.sha256;
  }
  const sum = { size: st.size, mtimeMs: st.mtimeMs, sha256: await sha256(file, aborted) };
  rootSums.set(key, sum);
  try {
    writeJson(cacheFile, { [key]: sum });
  } catch { /* the disk is read again after a restart of the app */ }
  return sum.sha256;
}

/** Checks the image folder (engine/vm/gpu-image.js). Resolves to the root disk's SHA-256. */
async function checkImage(dir, aborted = () => false) {
  const want = readJson(path.join(dir, 'image.json'), null)?.sha256;
  const files = { vmlinuz: 'vmlinuz', initrd: 'initrd.img', root: 'root.vhdx' };
  for (const lib of WSL_LIBS) {
    if (!(await fsp.lstat(path.join(dir, 'wsl-lib', lib)).catch(() => null))?.isFile()) throw new GpuVmError('no-image', `wsl-lib\\${lib} is missing`);
  }
  for (const [key, name] of Object.entries(files)) {
    const sha = want?.[key] ?? want?.[name];
    if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw new GpuVmError('no-image', `image.json has no sha256 for ${name}`);
    const file = path.join(dir, name);
    const st = await fsp.lstat(file).catch(() => null);
    if (!st?.isFile() || !st.size) throw new GpuVmError('no-image', `${name} is missing`);
    const sum = key === 'root' ? await rootSum(file, st, aborted) : await sha256(file, aborted);
    if (sum !== sha.toLowerCase()) throw new GpuVmError('bad-image', `${name} is not the file image.json names`);
    if (key === 'root') return sum;
  }
}

async function checkAll({ helper, image, release = os.release(), log, aborted }) {
  const [major, , build] = String(release).split('.').map(Number);
  if (process.platform !== 'win32' || !(major >= 10 && build >= MIN_BUILD)) throw new GpuVmError('old-windows', release);
  if (!(await fsp.stat(helper.exe).catch(() => null))?.isFile()) throw new GpuVmError('helper-file', helper.exe);
  const conn = new GpuVmHelper({ pipe: helper.pipe, log });
  let hello;
  try {
    hello = await conn.connect();
  } finally {
    conn.close();
  }
  if (hello.elevated === false) throw new GpuVmError('hcs-denied', 'the helper does not run as administrator');
  const gpu = linuxCard(hello);
  return { gpu, rootSha: await checkImage(path.resolve(image), aborted) };
}

/**
 * Can this PC start a rented PC with its graphics card in it? Starts nothing.
 * @returns {Promise<{ ok: boolean, gpu: { name: string }|null, reason: string }>}   reason: why not, in simple words
 */
async function preflight(opts) {
  try {
    return { ok: true, gpu: (await checkAll(opts)).gpu, reason: '' };
  } catch (err) {
    opts.log?.(`GPU PC check: ${describe(err)}`);
    return { ok: false, gpu: null, reason: err instanceof GpuVmError ? err.message : ERRORS.failed };
  }
}

// ---------------------------------------------------------------------------
// one running PC

/**
 * A running GPU PC in the shape of a child process (pid, exitCode, kill(), 'exit'), so MiniPC's own code handles it. It
 * holds its own connection to the helper (closing it ends the PC, whatever it is doing) and the relay for SSH, a
 * process of ours that listens on 127.0.0.1. 'exit' comes when both are really gone (or after goneMs without a proof),
 * because the graphics card is free from then on. 'lost': the connection broke, so the PC is ending; 'exit' follows.
 * 'port': SSH is on this port from now on (the relay had to start again).
 */
class GpuVm extends EventEmitter {
  constructor({ pipe, exe, args = [], retryMs = 500, goneMs = GONE_MS }, log) {
    super();
    this.id = crypto.randomUUID();
    this.runtimeId = null;
    this.exitCode = null;
    this.exitKind = null; // set as soon as the PC ended
    this.hung = false; // the helper ended it, because the graphics card stopped answering again and again
    this.helper = new GpuVmHelper({ pipe, log });
    this.helper.on('exit', ({ kind, detail, reason }) => this._ended(kind, detail, reason));
    this.helper.on('close', (why) => this._lost(why));
    this._exe = exe;
    this._args = args;
    this._retryMs = retryMs;
    this._goneMs = goneMs;
    this._goneBy = null; // it counts as gone then, with or without a proof
    this._log = log;
    this._made = false; // the helper was asked to make it, so there may be a PC
    this._killing = false;
    this._broken = false; // the connection broke: waiting for the proof that the PC is gone
    this._relay = null;
    this._relayTimer = null;
    this._relayFails = 0;
  }

  /** Never empty while the PC may still run (Windows runs it, so it has no process of its own). */
  get pid() { return this._relay?.pid || process.pid; }

  async create(spec) {
    this._made = true;
    const made = await this.helper.create({ ...spec, vm: this.id }).catch((err) => {
      if (err.answered) this._made = false; // (the helper says no only when nothing is left of the PC)
      this.hung = err.code === 'gpu-hang';
      throw err;
    });
    if (!GUID_RE.test(made.runtimeId)) throw new GpuVmError('failed', 'create: the answer has no runtimeId');
    this.runtimeId = made.runtimeId;
    return made;
  }

  /** @returns {Promise<{ cpuSeconds: number|null, ramGb: number|null }|null>} */
  stats() {
    if (!this.runtimeId) return Promise.resolve(null);
    return this.helper.request('stats', { vm: this.id }, 5000).catch(() => null);
  }

  /** Presses the PC's power button. Resolves once the helper is on it; 'exit' comes when the PC is off. */
  powerOff(graceMs) {
    return within(this.helper.request('stop', { vm: this.id, graceMs }, graceMs + 15_000).catch((err) => {
      if (!this.exitKind) throw err; // (else it was off before the answer came)
    }), 1000);
  }

  kill() {
    if (this.exitKind || this._killing || this._broken) return;
    this._killing = true;
    this._goneBy = Date.now() + this._goneMs;
    if (!this.runtimeId) {
      this.helper.close();
      return;
    }
    // The helper answers once the PC is gone.
    this.helper.request('kill', { vm: this.id }, this._goneMs).then(() => this._ended('ForcedExit'), (err) => {
      if (err.answered && err.code === 'not-found') this._ended('ForcedExit');
      else this.helper.close(err);
    });
  }

  async _lost(why) {
    if (this.exitKind || this._broken) return;
    this._broken = true;
    this._stopRelay();
    if (this._made) {
      this._log(`lost the GPU helper: ${describe(why)}; waiting until the PC is gone`);
      this.emit('lost');
      this._goneBy ??= Date.now() + this._goneMs;
      const sure = await whenGone({ pipe: this.helper.pipe, log: this._log, maxMs: this._goneBy - Date.now(), retryMs: this._retryMs });
      if (!sure) this._log('WARNING: the GPU helper did not say that the PC is gone');
    }
    this._ended('UnexpectedExit', describe(why));
  }

  _ended(kind, detail, reason) {
    if (this.exitKind) return;
    this.exitKind = oneLine(kind || 'UnexpectedExit', 40);
    this.hung ||= reason === 'gpu-hang';
    this._log(`ended: ${[this.exitKind, reason, detail].filter(Boolean).map((s) => oneLine(s)).join(' ')}`);
    this.helper.close(new GpuVmError('vm-ended', detail));
    this._stopRelay().then(() => {
      this.exitCode = this.exitKind === 'GracefulExit' ? 0 : 1;
      this.emit('exit', this.exitCode);
    });
  }

  /** Resolves to the port on 127.0.0.1 that leads to the PC's SSH. */
  startRelay() {
    if (this.exitKind || this._broken) return Promise.reject(new GpuVmError('vm-ended'));
    return new Promise((resolve, reject) => {
      const child = spawn(this._exe, [...this._args, 'relay', '--vm', this.runtimeId, '--port', String(SSH_PORT)], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
      this._relay = child;
      const t0 = Date.now();
      const timer = setTimeout(() => child.kill(), RELAY_START_MS);
      let out = '';
      let port = null;
      let gone = false;
      const onGone = (err) => {
        if (gone) return;
        gone = true;
        clearTimeout(timer);
        if (port) {
          this._relayLost(Date.now() - t0);
          return;
        }
        const msg = jsonObject(out.split('\n')[0]);
        reject(new GpuVmError(msg?.error || 'failed', `relay: ${msg?.detail || err?.message || 'it stopped before it listened'}`));
      };
      child.on('error', onGone);
      child.on('close', () => onGone());
      child.stdin.on('error', () => {});
      child.stderr.on('data', (d) => this._log(`relay: ${oneLine(d)}`));
      child.stdout.on('data', (d) => {
        if (port || out.length > 65536) return;
        out += d.toString('utf8');
        if (!out.includes('\n')) return;
        const msg = jsonObject(out.split('\n')[0]);
        if (msg?.ok === true && Number.isInteger(msg.listen) && msg.listen > 0 && msg.listen < 65536) {
          port = msg.listen;
          clearTimeout(timer);
          resolve(port);
        } else {
          child.kill();
        }
      });
    });
  }

  // The relay stopped but the PC runs: for the renter that is a lost connection, and the next try finds the new relay.
  _relayLost(livedMs) {
    if (this.exitKind || this._broken) return;
    this._relayFails = livedMs > 60_000 ? 1 : this._relayFails + 1;
    if (this._relayFails > RELAY_TRIES) {
      this._log('the SSH relay keeps stopping; ending the PC');
      this.kill();
      return;
    }
    this._log('the SSH relay stopped; starting it again');
    this._relayTimer = setTimeout(() => {
      this.startRelay().then((port) => this.emit('port', port), (err) => {
        this._log(`the SSH relay did not start: ${describe(err)}`);
        this._relayLost(0);
      });
    }, this._retryMs * 2 ** (this._relayFails - 1));
  }

  async _stopRelay() {
    clearTimeout(this._relayTimer);
    const child = this._relay;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((r) => child.once('exit', r));
    child.stdin.end(); // its sign to stop
    if (await within(exited.then(() => true), 3000, false)) return;
    child.kill();
    await within(exited, 3000);
  }
}

class HcsPC extends MiniPC {
  /**
   * @param {{ id: string, dir: string, cores?: number, ramGb?: number, diskGb?: number, renterKey?: string,
   *   fcnetKey?: string, bootTimeoutMs?: number, log?: (line: string) => void, checkGpuLease?: () => boolean, runningFile?: string,
   *   without?: string[], image: string,
   *   helper: { pipe: string, exe: string, args?: string[], retryMs?: number, goneMs?: number } }} opts
   *   image: the folder engine/vm/gpu-image.js made. checkGpuLease: may this rental have the card (still)?
   *   runningFile: this file ({ pipe }) is there as long as the PC may run, even when the app is gone (then: whenGone).
   *   without: what it gets less than others (see STRANGER_WITHOUT).
   *   helper: the pipe the helper listens on, and its program. For tests only: args go before each command (so `exe`
   *   can be node with a script), retryMs is the first wait before the SSH relay starts again, goneMs the longest wait
   *   for the proof that the PC is gone. Event 'lost': the PC broke and is ending; 'exit' follows when it is gone.
   */
  constructor(opts = {}) {
    if (opts.restoreDataDisk) throw new Error(NO_COPIES);
    super(opts);
    if (!opts.helper?.pipe || !opts.helper.exe || !opts.image) throw new Error('HcsPC: helper.pipe, helper.exe and image are required');
    this.helper = opts.helper;
    this.image = path.resolve(opts.image);
    this.checkGpuLease = typeof opts.checkGpuLease === 'function' ? opts.checkGpuLease : () => true;
    this.runningFile = opts.runningFile;
    this.without = opts.without || [];
    this.gpu = null; // { name, names, mode }: the graphics card it got when it started last
    this.hung = false; // it ended because it made the graphics card stop answering: it should not start again by itself
    this._graceMs = 0;
  }

  _file(name) {
    return path.join(this.dir, FILES[name]);
  }

  // MiniPC's own lines speak of QEMU; there is none here.
  log(line) {
    super.log(String(line).replace(/\bQEMU\b/g, 'the GPU PC'));
  }

  // -------------------------------------------------------------------------
  // start

  async _start() {
    this._stopRequested = false;
    this._setState('booting');
    const t0 = Date.now();
    try {
      const { gpu, rootSha } = await checkAll({
        helper: this.helper,
        image: this.image,
        log: (l) => this.log(l),
        aborted: () => this._stopRequested,
      });
      this._checkAborted();
      await fsp.mkdir(this.dir, { recursive: true });
      await this._prepareDisks(rootSha);
      await this._launch(gpu.name);
      await this._waitForSsh(t0 + this.bootTimeoutMs);
      this.bootMs = Date.now() - t0;
      this._setState('running');
      this.log(`running: booted in ${(this.bootMs / 1000).toFixed(1)} s with ${this.gpu.name}, ssh on 127.0.0.1:${this._sshPort}`);
    } catch (err) {
      await this._killProcess();
      if (this._stopRequested) {
        this._setState('stopped');
        throw new Error('start aborted by stop()');
      }
      this.log(`start failed: ${describe(err)}`);
      this._setState('error');
      throw err;
    }
  }

  _checkAborted() {
    super._checkAborted();
    if (!this.checkGpuLease()) throw new GpuVmError('lease');
  }

  async _prepareDisks(rootSha) {
    const meta = readJson(this._file('meta'), null);
    if (meta && meta.id !== this.id) throw new Error(`${this.dir} belongs to another mini-PC (${meta.id})`);
    const renterKey = this.renterKey || meta?.renterKey;
    const fcnetKey = this.fcnetKey || meta?.fcnetKey;
    if (!renterKey) throw new Error('renterKey is required');
    if (!fcnetKey) throw new Error('fcnetKey is required');

    // The root disk only holds the changes to one exact image, named by its place: with any other it is useless.
    const base = { path: path.join(this.image, 'root.vhdx'), sha256: rootSha };
    const had = await exists(this._file('root'));
    const keep = had && meta?.rootBase?.sha256 === base.sha256 && meta.rootBase.path?.toLowerCase() === base.path.toLowerCase();
    const newMeta = {
      id: this.id,
      createdAt: meta?.createdAt || new Date().toISOString(),
      cores: this.cores,
      ramGb: this.ramGb,
      diskGb: meta?.diskGb || this.diskGb,
      renterKey,
      fcnetKey,
      rootBase: keep ? meta.rootBase : null,
    };
    writeJson(this._file('meta'), newMeta);
    if (!keep) {
      this.log(had ? 'WARNING: the root disk is not from this Ubuntu image; making a new one (encrypted data disk kept)' : 'creating the root disk');
      await removeFile(this._file('root'));
      // The new root generates a new SSH host key; forget the old pin.
      await removeFile(this._file('hostKey'));
      await this._makeDisk('root', 'child', base.path);
      newMeta.rootBase = base;
      writeJson(this._file('meta'), newMeta);
    }

    // Never recreate or replace an existing data disk: it holds the renter's encrypted files.
    if (!(await exists(this._file('data')))) {
      this.log(`creating the ${newMeta.diskGb} GB data disk`);
      await this._makeDisk('data', 'blank', newMeta.diskGb * 1024);
    } else if (meta && this.diskGb !== meta.diskGb) {
      this.log(`keeping the existing ${meta.diskGb} GB data disk (requested ${this.diskGb} GB)`);
    }

    // Swap content is useless after a reboot (random key), so start fresh.
    await removeFile(this._file('swap'));
    await this._makeDisk('swap', 'blank', Math.min(4096, Math.max(256, Math.round(this.ramGb * 1024))));

    const raw = path.join(this.dir, 'seed.new.img');
    fs.writeFileSync(raw, buildFatImage({
      label: 'FCSEED',
      files: [
        { name: 'renter.pub', data: `${renterKey}\n` },
        { name: 'fcnet.pub', data: `${fcnetKey}\n` },
        { name: 'hostname', data: 'minipc\n' },
        { name: 'instance-id', data: `${this.id}\n` },
      ],
    }));
    await removeFile(this._file('seed'));
    await this._makeDisk('seed', 'seed', raw);
    await removeFile(raw);
  }

  /** Makes a disk under another name first, so a crash never leaves half a disk that looks like a good one. */
  async _makeDisk(name, kind, source) {
    this._checkAborted();
    const file = this._file(name);
    const temp = file.replace(/(\.\w+)$/, '.new$1');
    await removeFile(temp);
    await runHelper(this.helper, ['mkdisk', kind, String(source), temp]);
    if (await exists(file)) throw new Error(`${path.basename(file)} is there already`);
    await whenFree(() => fsp.rename(temp, file));
  }

  async _launch(card) {
    try {
      if (fs.existsSync(this._file('serial'))) await fsp.rename(this._file('serial'), this._file('serialPrev'));
    } catch { /* keep going with the old log */ }
    this.gpu = null;
    this.hung = false;
    this._lastCpuSeconds = 0;
    this._checkAborted();
    const vm = new GpuVm(this.helper, (l) => this.log(l));
    vm.on('exit', (code) => {
      try {
        if (this.runningFile) fs.rmSync(this.runningFile, { force: true });
      } catch (err) {
        this.log(err.message);
      }
      this.hung = vm.hung;
      this._onExit(vm, code);
    });
    vm.on('lost', () => this.emit('lost'));
    vm.on('port', (port) => { this._sshPort = port; });
    this._proc = vm; // from here on stop() can end it at any moment
    if (this.runningFile) writeJson(this.runningFile, { pipe: this.helper.pipe });
    await this._checkService();
    this._checkAborted();
    await vm.helper.connect();
    await this._checkService();
    this._checkAborted();
    const made = await vm.create({
      dir: this.dir, image: this.image, cores: this.cores, ramMb: Math.round(this.ramGb * 512) * 2, gpu: true,
      ...(this.without.length ? { without: this.without } : {}),
    });
    this._checkAborted();
    const names = (Array.isArray(made.gpu?.names) ? made.gpu.names : []).map((n) => oneLine(n, 80)).filter(Boolean);
    if (!names.length) throw new GpuVmError('gpu-missing', 'create answered without a graphics card');
    this.gpu = { name: names.includes(card) ? card : names[0], names, mode: made.gpu.mode }; // (names: every card of this computer)
    this.log(`graphics card attached: ${names.join(', ')}${this.without.length ? `, without ${this.without.join(' and ')}` : ''}`);
    this._sshPort = await vm.startRelay();
    this._qmp = {
      execute: (command) => (command === 'system_powerdown' ? vm.powerOff(this._graceMs) : Promise.reject(new Error(`${command} is not for a GPU PC`))),
      close() {},
    };
  }

  // Any program could be waiting on our service's pipe, so a PC starts only while Windows says that the service itself
  // runs: it has the name of the pipe for itself then. (Any other pipe belongs to a test.)
  async _checkService() {
    if (!this.helper.pipe.startsWith(gpuService.pipeName(''))) return;
    const { running, current, version } = await gpuService.status();
    if (!running) throw new GpuVmError('helper-missing', 'Windows says that its service does not run');
    if (!current) throw new GpuVmError('helper-version', `the service has version ${version}`);
  }

  async _waitForSsh(deadline) {
    try {
      await super._waitForSsh(deadline);
    } catch (err) {
      err.message = err.message.replace('QEMU exited during boot', 'the GPU PC stopped while it was starting');
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // stop / destroy

  // 'exit' always comes (see GpuVm), and only then the graphics card is free for something else.
  _untilExit(exited) {
    return exited;
  }

  async _stop(timeoutMs) {
    const vm = this._proc;
    this._graceMs = Math.min(600_000, Math.round(timeoutMs) + 2000); // MiniPC's own time limit comes first
    await super._stop(timeoutMs);
    if (vm && vm.exitKind !== 'GracefulExit') this.lastStopGraceful = false;
  }

  /** Stops the PC and deletes its own files, and its folder when nothing else is in it. */
  async destroy() {
    await this.stop({ timeoutMs: 20_000 }); // (its disks go anyway)
    const meta = readJson(this._file('meta'), null);
    if (meta && meta.id !== this.id) {
      this.log(`not deleted: ${this.dir} belongs to another mini-PC (${meta.id})`);
      return;
    }
    const names = (await fsp.readdir(this.dir).catch(() => [])).filter((n) => OWN_FILE.test(n));
    let failed = null;
    for (const name of names) {
      await removeFile(path.join(this.dir, name)).catch((err) => { failed = failed || err; });
    }
    if (failed) throw failed;
    await fsp.rmdir(this.dir).catch(() => {}); // something else is in it, or it is gone
    this.log('destroyed');
  }

  // -------------------------------------------------------------------------
  // stats / backups

  /**
   * @returns {Promise<{ cpuSeconds: number, ramGb: number, diskGb: number }>}
   *   Same meaning as MiniPC's, but Windows counts the CPU time and RAM of the PC itself.
   */
  async stats() {
    const bytes = (name) => fs.statSync(this._file(name), { throwIfNoEntry: false })?.size || 0;
    const vm = this._proc;
    const now = vm ? await vm.stats() : null;
    if (vm === this._proc && now?.cpuSeconds >= 0 && Number.isFinite(now.cpuSeconds)) this._lastCpuSeconds = now.cpuSeconds;
    return {
      cpuSeconds: Math.round(this._lastCpuSeconds * 100) / 100,
      ramGb: now?.ramGb > 0 && Number.isFinite(now.ramGb) ? Math.round(now.ramGb * 1000) / 1000 : 0,
      diskGb: Math.round(((bytes('root') + bytes('data')) / 1e9) * 1000) / 1000,
    };
  }

  backupDataDisk() {
    return Promise.reject(new Error(NO_COPIES));
  }
}

module.exports = { HcsPC, GpuVmHelper, GpuVmError, preflight, whenGone, STRANGER_WITHOUT };
