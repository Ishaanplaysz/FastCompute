'use strict';
// A renter's private Linux "mini-PC": an Alpine VM under QEMU, isolated from
// the host (restricted user networking, no shared folders) with an encrypted
// data disk and encrypted swap. Internet access is only through the host's
// filtering proxy, reverse-forwarded into the guest over SSH by user fcnet.

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const paths = require('./paths');
const qemu = require('./qemu');
const { Qmp } = require('./qmp');
const { buildFatImage } = require('./fat');
const { ensureBaseImage } = require('./base-image');
const { procStats, processInfo, pidAlive } = require('./proc-stats');
const lowrights = require('./lowrights');
const jail = require('./jail');

const fsp = fs.promises;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ssh2;
const loadSsh2 = () => (ssh2 = ssh2 || require('ssh2'));

const FILES = {
  meta: 'minipc.json',
  root: 'root.qcow2',
  data: 'data.qcow2',
  swap: 'swap.qcow2',
  seed: 'seed.img',
  pid: 'qemu.pid',
  serial: 'serial.log',
  serialPrev: 'serial.prev.log',
  hostKey: 'hostkey.pin',
};

const KEY_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) ([A-Za-z0-9+/]+={0,3})(?: [^\r\n]*)?$/;

// The renter is root inside the mini-PC (sudo, with their own password), so it could write without end to its screen
// (serial.log, a file on the HOST's disk). Past this size the screen goes nowhere until the mini-PC restarts. A normal
// start writes well under 1 MB.
const SERIAL_MAX_BYTES = 32 * 1024 * 1024;
const SERIAL_WATCH_MS = 5000;

/** Validates an OpenSSH public key line and returns "type base64" (comment dropped). */
function normalizePublicKey(key, what) {
  const line = String(key || '').trim();
  const m = KEY_RE.exec(line);
  if (!m) throw new Error(`${what} is not a single-line OpenSSH public key`);
  const parsed = loadSsh2().utils.parseKey(`${m[1]} ${m[2]}`);
  if (!parsed || parsed instanceof Error) throw new Error(`${what} could not be parsed`);
  return `${m[1]} ${m[2]}`;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** fs.rename, retried while Windows reports the destination as in use (e.g. being streamed). */
async function renameWithRetry(src, dest) {
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(src, dest);
      return;
    } catch (err) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code) || i >= 20) {
        throw new Error(`cannot move the backup into place at ${dest} (${err.code}); is it open in another program?`);
      }
      await sleep(500);
    }
  }
}

/** Resolves true once an SSH server banner arrives on 127.0.0.1:port. */
function probeSshBanner(port, timeoutMs) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let data = '';
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    sock.on('data', (d) => {
      data += d.toString('latin1');
      if (data.startsWith('SSH-')) done(true);
      else if (data.length > 256) done(false);
    });
    sock.on('error', () => done(false));
    sock.on('close', () => done(false));
  });
}

class MiniPC extends EventEmitter {
  /**
   * @param {{ id: string, dir: string, cores?: number, ramGb?: number, diskGb?: number,
   *   renterKey?: string, fcnetKey?: string, accel?: 'auto'|'whpx'|'tcg',
   *   log?: (line: string) => void, bootTimeoutMs?: number, checkGraphicsLease?: () => boolean,
   *   baseImage?: () => Promise<string>, serialMaxBytes?: number, extraDisk?: string }} opts   (baseImage: another OS
   *   image, e.g. the Ubuntu desktop; default Alpine. serialMaxBytes: the screen log's limit, SERIAL_MAX_BYTES.
   *   extraDisk: one more disk, made by engine/vm/extra-disk.js. It is not in the backup or the stats and stays when
   *   this mini-PC is destroyed)
   */
  constructor(opts = {}) {
    super();
    const { id, dir, cores = 2, ramGb = 2, diskGb = 10, renterKey, fcnetKey, accel = 'auto', log, bootTimeoutMs, restoreDataDisk, baseImage, serialMaxBytes } = opts;
    if (typeof id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(id)) throw new Error('MiniPC: id must match [A-Za-z0-9._-]{1,128}');
    if (!dir) throw new Error('MiniPC: dir is required');
    if (!['auto', 'whpx', 'tcg'].includes(accel)) throw new Error(`MiniPC: unknown accel ${accel}`);
    this.id = id;
    this.dir = path.resolve(dir);
    this.cores = Math.max(1, Math.min(64, Math.floor(Number(cores) || 1)));
    this.ramGb = Math.max(0.25, Number(ramGb) || 1);
    this.diskGb = Math.max(1, Math.floor(Number(diskGb) || 1));
    this.renterKey = renterKey ? normalizePublicKey(renterKey, 'renterKey') : null;
    this.fcnetKey = fcnetKey ? normalizePublicKey(fcnetKey, 'fcnetKey') : null;
    this.accel = accel;
    this.checkGraphicsLease = opts.checkGraphicsLease;
    this.bootTimeoutMs = bootTimeoutMs || 240_000;
    this.baseImage = typeof baseImage === 'function' ? baseImage : null;
    this.serialMaxBytes = Number(serialMaxBytes) > 0 ? Number(serialMaxBytes) : SERIAL_MAX_BYTES;
    this._serialWatch = null;
    this.extraDisk = opts.extraDisk ? path.resolve(opts.extraDisk) : null;
    this._extra = null; // the extra disk this start really has
    this._rootBase = null; // the base image its root disk is made on
    this._lock = null; // how QEMU starts in its second lock (engine/vm/jail.js), null: without it
    // Encrypted data-disk backup to start from (failover); used only when the
    // VM folder has no data disk yet.
    this.restoreDataDisk = restoreDataDisk ? path.resolve(restoreDataDisk) : null;
    this._backup = null;
    this._log = typeof log === 'function' ? log : () => {};
    this._state = 'stopped';
    this._proc = null;
    this._qmp = null;
    this._sshPort = null;
    this._starting = null;
    this._stopping = null;
    this._stopRequested = false;
    this._inet = null;
    this._lastCpuSeconds = 0;
    this.bootMs = null;
    this.accelUsed = null;
    this.lastStopGraceful = null;
  }

  get state() { return this._state; }
  get sshPort() { return this._sshPort; }
  get pid() { return this._proc ? this._proc.pid : null; }
  get running() { return this._state === 'running'; }
  /** "SHA256:..." fingerprint of the guest's SSH host key once pinned by enableInternet(). */
  get hostKeyFingerprint() {
    try {
      return fs.readFileSync(this._file('hostKey'), 'utf8').trim() || null;
    } catch {
      return null;
    }
  }

  log(line) {
    try { this._log(`[minipc ${this.id}] ${line}`); } catch { /* ignore logger errors */ }
  }

  _file(name) {
    return path.join(this.dir, FILES[name]);
  }

  _setState(state) {
    if (state === this._state) return;
    this._state = state;
    this.emit('state', state);
  }

  // -------------------------------------------------------------------------
  // start

  start() {
    if (this._starting) return this._starting;
    if (this._state === 'running') return Promise.resolve();
    this._starting = (async () => {
      if (this._stopping) await this._stopping;
      await this._start();
    })().finally(() => { this._starting = null; });
    return this._starting;
  }

  async _start() {
    this._stopRequested = false;
    this._setState('booting');
    const t0 = Date.now();
    try {
      const base = this.baseImage ? await this.baseImage() : await ensureBaseImage({ log: (l) => this.log(`base image: ${l}`) });
      await fsp.mkdir(this.dir, { recursive: true });
      // Low rights (engine/vm/lowrights.js): QEMU may only write in this folder. A new folder gets its label before
      // anything is made in it, so all files made in it later are QEMU's to write; it is never relabelled after that.
      await lowrights.prepareFolder(this.dir, (l) => this.log(l));
      // The second lock (engine/vm/jail.js). Its one check per run of FastCompute goes on while the disks are made.
      const lock = this.constructor === MiniPC && !this.checkGraphicsLease ? jail.forPc(this.id, { log: (l) => this.log(l) }) : null;
      await this._killStale();
      this._checkAborted();
      if (this.checkGraphicsLease) await require('./guest-graphics').preflight(this.dir, this.ramGb, base);
      await this._prepareDisks(base);
      const accel = await qemu.resolveAccel(this.accel);
      // No WHPX: software emulation isolates a renter's mini-PC less well (an explicit 'tcg' or the test switch only).
      if (accel === 'tcg' && this.accel === 'auto' && !qemu.tcgAllowed()) throw new Error(qemu.WHPX_NEEDED);
      this.accelUsed = accel;
      this._checkAborted();
      // Low rights: QEMU may only write in this mini-PC's own folder (its disks there), and QEMU's file must be the one
      // FastCompute shipped. If that can't be made sure, the mini-PC does not start (engine/vm/lowrights.js).
      this.lowRights = await lowrights.prepare({
        exe: paths.qemuSystemExe(), dirs: [this.dir], files: ['root', 'data', 'swap'].map((n) => this._file(n)), log: (l) => this.log(l),
      });
      this._lock = this.lowRights ? await lock : null;
      this._extra = await this._readyExtraDisk();
      const bootAt = Date.now(); // (the first start may have waited for the image and for the lock's own check)
      await this._launch(accel);
      await this._waitForSsh(bootAt + this.bootTimeoutMs);
      this.bootMs = Date.now() - t0;
      this._setState('running');
      this.log(`running: booted in ${(this.bootMs / 1000).toFixed(1)} s (${accel}), ssh on 127.0.0.1:${this._sshPort}`);
    } catch (err) {
      await this._killProcess();
      if (this._stopRequested) {
        this._setState('stopped');
        throw new Error('start aborted by stop()');
      }
      this.log(`start failed: ${err.message}`);
      this._setState('error');
      throw err;
    }
  }

  _checkAborted() {
    if (this._stopRequested) throw new Error('start aborted by stop()');
  }

  // The extra disk for this start. When something is wrong with it the mini-PC starts without it.
  async _readyExtraDisk() {
    if (!this.extraDisk) return null;
    try {
      await require('./extra-disk').checkExtraDisk(this.extraDisk, (l) => this.log(l));
      return this.extraDisk;
    } catch (err) {
      this.log(`starting without the extra disk: ${err.message}`);
      return null;
    }
  }

  /** Kills a QEMU left behind by a crashed host app, if it really is ours. */
  async _killStale() {
    const info = readJson(this._file('pid'));
    if (!info || !Number.isInteger(info.pid)) return;
    if (pidAlive(info.pid)) {
      const p = await processInfo(info.pid);
      const isQemu = p && p.exe && path.resolve(p.exe).toLowerCase() === path.resolve(paths.qemuSystemExe()).toLowerCase();
      if (isQemu && p.commandLine.toLowerCase().includes(this._file('root').toLowerCase())) {
        this.log(`killing stale QEMU (pid ${info.pid}) left by a previous run`);
        try { process.kill(info.pid); } catch { /* already exiting */ }
        for (let i = 0; i < 50 && pidAlive(info.pid); i++) await sleep(200);
        if (pidAlive(info.pid)) throw new Error(`stale QEMU pid ${info.pid} did not exit`);
      }
    }
    await fsp.rm(this._file('pid'), { force: true });
  }

  async _prepareDisks(base) {
    const metaFile = this._file('meta');
    const meta = readJson(metaFile);
    if (meta && meta.id !== this.id) throw new Error(`${this.dir} belongs to another mini-PC (${meta.id})`);
    const renterKey = this.renterKey || (meta && meta.renterKey);
    const fcnetKey = this.fcnetKey || (meta && meta.fcnetKey);
    if (!renterKey) throw new Error('renterKey is required');
    if (!fcnetKey) throw new Error('fcnetKey is required');
    const newMeta = {
      id: this.id,
      createdAt: (meta && meta.createdAt) || new Date().toISOString(),
      cores: this.cores,
      ramGb: this.ramGb,
      diskGb: (meta && meta.diskGb) || this.diskGb,
      renterKey,
      fcnetKey,
      rootBase: (meta && meta.rootBase) || null,
    };
    fs.writeFileSync(metaFile, JSON.stringify(newMeta, null, 2));

    const root = this._file('root');
    // A root disk is an overlay on one exact base-image build. If that build
    // is gone or was replaced, the overlay would read as a corrupted mixture:
    // recreate it (the renter's encrypted data disk is separate and kept).
    const baseSha = (readJson(base.replace(/\.qcow2$/i, '.json')) || {}).sha256 || null;
    const rec = meta && meta.rootBase;
    if (fs.existsSync(root) && rec && rec.path && rec.sha256) {
      const now = fs.existsSync(rec.path) ? (readJson(rec.path.replace(/\.qcow2$/i, '.json')) || {}).sha256 : null;
      if (now !== rec.sha256) {
        this.log(`WARNING: the root disk's base image (${path.basename(rec.path)}) changed or is missing; recreating the root disk (encrypted data disk kept)`);
        await fsp.rm(root, { force: true });
        // The new root generates a new SSH host key; forget the old pin.
        await fsp.rm(this._file('hostKey'), { force: true });
      }
    }
    if (!fs.existsSync(root)) {
      this.log('creating the root disk');
      await qemu.qemuImg(['create', '-q', '-f', 'qcow2', '-b', base, '-F', 'qcow2', root]);
      newMeta.rootBase = { path: base, sha256: baseSha };
    } else {
      newMeta.rootBase = rec || null;
    }
    fs.writeFileSync(metaFile, JSON.stringify(newMeta, null, 2));
    // The locked QEMU gets to read this image. The record lies where QEMU writes, so only a real image folder counts.
    const recorded = newMeta.rootBase && path.resolve(String(newMeta.rootBase.path));
    const imageDirs = [path.dirname(base), paths.imagesDir(), paths.alpineImagesDir()].map((d) => path.resolve(d).toLowerCase());
    this._rootBase = recorded && /\.qcow2$/i.test(recorded) && imageDirs.includes(path.dirname(recorded).toLowerCase()) ? recorded : path.resolve(base);
    // Never recreate or replace an existing data disk: it holds the renter's encrypted files.
    const data = this._file('data');
    if (!fs.existsSync(data)) {
      if (this.restoreDataDisk) {
        newMeta.diskGb = await this._restoreDataDisk(this.restoreDataDisk, data, newMeta.diskGb);
        newMeta.restoredFrom = path.basename(this.restoreDataDisk);
        fs.writeFileSync(metaFile, JSON.stringify(newMeta, null, 2));
      } else {
        this.log(`creating the ${newMeta.diskGb} GB data disk`);
        await qemu.qemuImg(['create', '-q', '-f', 'qcow2', `${data}.tmp`, `${newMeta.diskGb}G`]);
        await fsp.rename(`${data}.tmp`, data);
      }
    } else if (this.restoreDataDisk) {
      this.log('a data disk already exists; restoreDataDisk ignored');
    } else if (meta && this.diskGb !== meta.diskGb) {
      this.log(`keeping the existing ${meta.diskGb} GB data disk (requested ${this.diskGb} GB)`);
    }
    // Swap content is useless after a reboot (random key), so start fresh.
    const swap = this._file('swap');
    await fsp.rm(swap, { force: true });
    const swapMb = Math.min(4096, Math.max(256, Math.round(this.ramGb * 1024)));
    await qemu.qemuImg(['create', '-q', '-f', 'qcow2', swap, `${swapMb}M`]);
    // Same inputs give a byte-identical seed, so restarts never re-seed differently.
    fs.writeFileSync(this._file('seed'), buildFatImage({
      label: 'FCSEED',
      files: [
        { name: 'renter.pub', data: `${renterKey}\n` },
        { name: 'fcnet.pub', data: `${fcnetKey}\n` },
        { name: 'hostname', data: 'minipc\n' },
        { name: 'instance-id', data: `${this.id}\n` },
      ],
    }));
  }

  _qemuArgs(accel, sshPort, qmpPort) {
    const graphics = !!this.checkGraphicsLease;
    if (graphics && (accel !== 'whpx' || !this.lowRights || !this.checkGraphicsLease())) {
      throw new Error('The graphics lease or its isolated runtime is unavailable.');
    }
    const v = qemu.optValue;
    const ramMb = Math.round(this.ramGb * 1024);
    // num-queues=1: by default QEMU gives every virtio disk one queue per core, and on Windows each queue is a handle
    // its main loop waits on, at most 64 in all. 4 disks x 18 cores went over that and QEMU stopped ~2 s into
    // booting ("aio_poll: assertion failed: (count < 64)", 8 Dec 2026). One queue per disk works for any number of cores.
    const disk = (drive, extra = '') => `virtio-blk-pci,drive=${drive},serial=fc${drive},num-queues=1${extra}`;
    return [
      '-name', `fc-${this.id}`,
      '-nodefaults', '-no-user-config', '-display', graphics ? 'egl-headless' : 'none', '-vga', 'none', '-monitor', 'none',
      '-L', paths.qemuDataDir(),
      '-machine', 'q35', ...qemu.accelArgs(accel),
      '-smp', String(this.cores), '-m', String(ramMb),
      '-chardev', `file,id=ser0,path=${v(this._file('serial'))}`, '-serial', 'chardev:ser0',
      '-drive', `file=${v(this._file('root'))},if=none,id=root,format=qcow2,discard=unmap`,
      '-device', disk('root', ',bootindex=0'),
      '-drive', `file=${v(this._file('data'))},if=none,id=data,format=qcow2`,
      '-device', disk('data'),
      '-drive', `file=${v(this._file('swap'))},if=none,id=swap,format=qcow2`,
      '-device', disk('swap'),
      '-drive', `file=${v(this._file('seed'))},if=none,id=seed,format=raw,readonly=on`,
      '-device', disk('seed'),
      // werror=report: when its drive is full the extra space says so; the mini-PC itself goes on.
      ...(this._extra ? ['-drive', `file=${v(this._extra)},if=none,id=extra,format=qcow2,werror=report`, '-device', disk('extra')] : []),
      // restrict=on: the guest cannot open connections to the host, LAN or internet. ipv6=off: no IPv6 in that network
      // either (SSH comes in over IPv4).
      '-netdev', `user,id=n0,restrict=on,ipv6=off,hostfwd=tcp:127.0.0.1:${sshPort}-:22`,
      '-device', 'virtio-net-pci,netdev=n0',
      '-device', 'virtio-rng-pci',
      ...(graphics ? ['-device', require('./guest-graphics').device] : []),
      '-qmp', `tcp:127.0.0.1:${qmpPort},server=on,wait=off`,
    ];
  }

  async _launch(accel) {
    for (let attempt = 1; ; attempt++) {
      const sshPort = await qemu.freePort();
      const qmpPort = await qemu.freePort();
      try {
        if (fs.existsSync(this._file('serial'))) await fsp.rename(this._file('serial'), this._file('serialPrev'));
      } catch { /* keep going with the old log */ }

      this._checkAborted();
      const args = this._qemuArgs(accel, sshPort, qmpPort);
      const locked = this._lock;
      if (locked) fs.writeFileSync(this._file('serial'), ''); // in the lock QEMU can open this file, not make it
      const child = locked ? locked.spawn(args, {
        dir: this.dir,
        write: [...['root', 'data', 'swap', 'serial'].map((n) => this._file(n)), ...(this._extra ? [this._extra] : [])],
        read: [this._file('seed')],
        shared: [this._rootBase],
        memoryMb: Math.round(this.ramGb * 1024) + 2048,
      }) : spawn(paths.qemuSystemExe(), args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(this.checkGraphicsLease ? {
          env: { ...process.env, TMP: this.dir, TEMP: this.dir, LOCALAPPDATA: this.dir, ANGLE_DEFAULT_PLATFORM: 'd3d11' },
        } : {}),
      });
      let stderr = '';
      const onOutput = (d) => {
        const text = d.toString('utf8');
        stderr = (stderr + text).slice(-4000);
        for (const line of text.split(/\r?\n/)) if (line.trim()) this.log(`qemu: ${line.trim()}`);
      };
      if (!locked) child.stdout.on('data', onOutput); // the lock's own line; there QEMU's output comes on stderr
      child.stderr.on('data', onOutput);
      child.on('error', (err) => this.log(`qemu spawn error: ${err.message}`));
      child.on('exit', (code) => this._onExit(child, code));
      this._proc = child;
      this._sshPort = sshPort;
      const notePid = () => fs.writeFileSync(this._file('pid'), JSON.stringify({ pid: child.pid, exe: paths.qemuSystemExe(), startedAt: new Date().toISOString() }));
      if (child.pid && !locked) notePid();

      try {
        if (locked) {
          await child.inside;
          notePid();
        }
        // Windows lets nobody rewrite QEMU's file while it runs: checked again now, so the program that started is the
        // one that was checked (not one swapped in just before the start).
        await lowrights.checkQemu(paths.qemuSystemExe(), (l) => this.log(l), { quiet: true });
        this._qmp = await this._connectQmp(child, qmpPort);
        if (this.checkGraphicsLease) await require('./guest-graphics').verifyRunning(child.pid);
        this._watchSerial(child);
        return;
      } catch (err) {
        await this._killProcess();
        if (err.code === lowrights.QEMU_CHANGED_CODE) throw err;
        const portClash = /host forwarding|address already in use|could not set up|bind/i.test(stderr);
        if (attempt < 3 && portClash) {
          this.log(`port clash, retrying (${stderr.trim().split('\n').pop()})`);
          continue;
        }
        if (this._extra && !this._stopRequested) {
          this.log(`QEMU did not start with the extra disk, trying without it (${stderr.trim().split('\n').pop() || err.message})`);
          this._extra = null;
          continue;
        }
        throw new Error(`QEMU failed to start: ${stderr.trim() || err.message}`);
      }
    }
  }

  async _connectQmp(child, port) {
    const deadline = Date.now() + 90_000; // (1 to 3 seconds, much more on a very busy PC)
    for (;;) {
      if (child.exitCode !== null || this._proc !== child) throw new Error('QEMU exited');
      try {
        const qmp = await Qmp.connect(port, { timeoutMs: 30_000 });
        qmp.on('event', (e) => {
          if (['SHUTDOWN', 'POWERDOWN', 'RESET', 'GUEST_PANICKED'].includes(e.event)) this.log(`guest event: ${e.event}`);
        });
        return qmp;
      } catch (err) {
        if (Date.now() > deadline) throw err;
        await sleep(200);
      }
    }
  }

  async _waitForSsh(deadline) {
    while (Date.now() < deadline) {
      this._checkAborted();
      if (!this._proc) throw new Error(`QEMU exited during boot${this._serialTail()}`);
      if (await probeSshBanner(this._sshPort, 5000)) return;
      await sleep(1000);
    }
    throw new Error(`the guest's SSH server did not answer within ${Math.round(this.bootTimeoutMs / 1000)} s${this._serialTail()}`);
  }

  _serialTail() {
    try {
      const lines = fs.readFileSync(this._file('serial'), 'utf8').split(/\r?\n/).filter(Boolean).slice(-15);
      return lines.length ? `\n--- serial console ---\n${lines.join('\n')}` : '';
    } catch {
      return '';
    }
  }

  // Every few seconds while QEMU runs: a screen log past serialMaxBytes is switched off (QMP chardev-change to "null")
  // until the mini-PC restarts. The mini-PC keeps running.
  _watchSerial(child) {
    this._stopSerialWatch();
    const timer = setInterval(() => {
      if (this._proc !== child || !this._qmp) {
        this._stopSerialWatch();
        return;
      }
      const size = fileSize(this._file('serial'));
      if (!(size > this.serialMaxBytes)) return;
      this._stopSerialWatch();
      this._qmp.execute('chardev-change', { id: 'ser0', backend: { type: 'null', data: {} } }).then(
        () => this.log(`the screen log reached ${Math.round(size / 2 ** 20)} MiB: switched it off until the mini-PC restarts`),
        (err) => this.log(`could not switch the screen log off: ${err.message}`),
      );
    }, SERIAL_WATCH_MS);
    timer.unref?.();
    this._serialWatch = timer;
  }

  _stopSerialWatch() {
    if (this._serialWatch) clearInterval(this._serialWatch);
    this._serialWatch = null;
  }

  _onExit(child, code) {
    if (child !== this._proc) return;
    this._proc = null;
    this._stopSerialWatch();
    if (this._qmp) this._qmp.close();
    this._qmp = null;
    this._stopInternetNow();
    try {
      const info = readJson(this._file('pid'));
      if (info && info.pid === child.pid) fs.rmSync(this._file('pid'), { force: true });
    } catch { /* ignore */ }
    const expected = this._state === 'stopping' || this._stopRequested;
    this.log(`QEMU exited (code ${code})${expected ? '' : ' unexpectedly'}`);
    this.emit('exit', code);
    if (this._state !== 'booting') this._setState(expected || code === 0 ? 'stopped' : 'error');
  }

  async _killProcess() {
    const child = this._proc;
    if (!child) return;
    const exited = new Promise((r) => child.once('exit', r));
    try { child.kill(); } catch { /* already gone */ }
    await this._untilExit(exited);
  }

  // How long to wait for a PC that was killed.
  _untilExit(exited) {
    return Promise.race([exited, sleep(10_000)]);
  }

  // -------------------------------------------------------------------------
  // stop / destroy

  /** Graceful ACPI power-off via QMP; the QEMU process is killed after timeoutMs. */
  stop({ timeoutMs = 90_000 } = {}) {
    if (this._stopping) return this._stopping;
    this._stopping = this._stop(timeoutMs).finally(() => { this._stopping = null; });
    return this._stopping;
  }

  async _stop(timeoutMs) {
    this._stopRequested = true;
    await this.disableInternet();
    const child = this._proc;
    if (!child) {
      if (this._starting) await this._starting.catch(() => {});
      this._setState('stopped');
      return;
    }
    const booting = this._state === 'booting';
    this._setState('stopping');
    const t0 = Date.now();
    const exited = new Promise((r) => child.once('exit', r));
    let graceful = false;
    if (!booting && this._qmp) {
      try {
        await this._qmp.execute('system_powerdown');
        graceful = await Promise.race([exited.then(() => true), sleep(timeoutMs).then(() => false)]);
      } catch (err) {
        this.log(`powerdown request failed: ${err.message}`);
      }
    }
    if (!graceful && child.exitCode === null) {
      if (!booting) this.log(`guest did not power off within ${Math.round(timeoutMs / 1000)} s; killing QEMU`);
      try { child.kill(); } catch { /* exited */ }
      await this._untilExit(exited);
    }
    this.lastStopGraceful = graceful;
    this.log(`stopped in ${((Date.now() - t0) / 1000).toFixed(1)} s (${graceful ? 'graceful' : 'killed'})`);
    if (this._starting) await this._starting.catch(() => {});
    this._setState('stopped');
  }

  /** Stops the VM and deletes its folder (disks, logs, keys). */
  async destroy() {
    await this.stop({ timeoutMs: 20_000 }); // (its disks go anyway)
    const meta = readJson(this._file('meta'));
    if (meta && meta.id === this.id) {
      await fsp.rm(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } else {
      // Not provably ours: remove only the files this class creates.
      for (const name of Object.values(FILES)) await fsp.rm(path.join(this.dir, name), { force: true, maxRetries: 5, retryDelay: 200 });
      try { await fsp.rmdir(this.dir); } catch { /* not empty or missing */ }
    }
    this.log('destroyed');
    this._setState('stopped');
  }

  // -------------------------------------------------------------------------
  // stats

  /**
   * @returns {Promise<{ cpuSeconds: number, ramGb: number, diskGb: number }>}
   *   cpuSeconds: cumulative CPU time of the current QEMU process (restarts at 0 with each start);
   *   ramGb: QEMU working set in GiB; diskGb: host bytes of root + data disks / 1e9.
   */
  async stats() {
    const diskBytes = fileSize(this._file('root')) + fileSize(this._file('data'));
    let ramBytes = 0;
    if (this._proc && this._proc.pid) {
      const s = await procStats(this._proc.pid);
      if (s) {
        this._lastCpuSeconds = s.cpuSeconds;
        ramBytes = s.workingSetBytes;
      }
    }
    return {
      cpuSeconds: Math.round(this._lastCpuSeconds * 100) / 100,
      ramGb: Math.round((ramBytes / 2 ** 30) * 1000) / 1000,
      diskGb: Math.round((diskBytes / 1e9) * 1000) / 1000,
    };
  }

  // -------------------------------------------------------------------------
  // data disk backup / restore (the disk holds only LUKS ciphertext)

  /**
   * Copies the encrypted data disk to destFile as a standalone qcow2.
   * Running VM: a point-in-time (crash-consistent) QMP blockdev-backup while
   * the guest keeps running. Otherwise: qemu-img convert. Writes destFile.part
   * first, then renames it. One backup at a time per VM.
   * @returns {Promise<{ bytes: number }>}
   */
  backupDataDisk(destFile, { onProgress, timeoutMs = 60 * 60_000 } = {}) {
    if (!destFile) return Promise.reject(new Error('backupDataDisk: destFile is required'));
    if (this._backup) return Promise.reject(new Error('backupDataDisk: a backup of this mini-PC is already running'));
    this._backup = this._backupDataDisk(path.resolve(destFile), onProgress, timeoutMs).finally(() => { this._backup = null; });
    return this._backup;
  }

  async _backupDataDisk(dest, onProgress, timeoutMs) {
    const data = this._file('data');
    if (!fs.existsSync(data)) throw new Error('backupDataDisk: this mini-PC has no data disk yet');
    if (path.resolve(dest).toLowerCase() === data.toLowerCase()) throw new Error('backupDataDisk: destFile is the data disk itself');
    const report = (pct) => {
      try { if (onProgress) onProgress(pct); } catch { /* caller's problem */ }
    };
    const part = `${dest}.part`;
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.rm(part, { force: true });
    const t0 = Date.now();
    const live = !!(this._proc && this._qmp && !this._qmp.closed);
    try {
      report(0);
      if (live) {
        await this._liveBackup(data, part, report, timeoutMs);
      } else {
        await qemu.qemuImg(['convert', '-f', 'qcow2', '-O', 'qcow2', data, part], { timeoutMs });
      }
      await renameWithRetry(part, dest);
    } catch (err) {
      await fsp.rm(part, { force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
      throw err;
    }
    report(100);
    const bytes = fs.statSync(dest).size;
    this.log(`data disk backed up (${live ? 'live' : 'offline'}): ${(bytes / 2 ** 20).toFixed(1)} MiB in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    return { bytes };
  }

  async _liveBackup(data, part, report, timeoutMs) {
    const qmp = this._qmp;
    const info = await qemu.imageInfo(data, { shared: true, format: 'qcow2' });
    await qemu.qemuImg(['create', '-q', '-f', 'qcow2', part, String(info['virtual-size'])]);
    // A low-rights QEMU may only write its own folder: the backup file (made elsewhere) is opened up for it while it
    // writes, and set back to normal before anyone uses it (engine/vm/lowrights.js).
    const lowTarget = !!this.lowRights;
    if (lowTarget) await lowrights.labelFile(part, 'Low');
    if (this._lock) await this._lock.mayWrite(part);
    const node = `fcbk${Date.now().toString(36)}`;
    const jobId = `${node}job`;
    let jobError = null;
    let unlisten = () => {};
    const done = new Promise((resolve, reject) => {
      const onEvent = (e) => {
        const d = e.data || {};
        if (d.device !== jobId && d.id !== jobId) return;
        if (e.event === 'BLOCK_JOB_ERROR') {
          jobError = `${d.operation || 'I/O'} error (${d.action || 'report'})`;
        } else if (e.event === 'BLOCK_JOB_COMPLETED') {
          unlisten();
          if (d.error || jobError) reject(new Error(`backup failed: ${d.error || jobError}`));
          else resolve();
        } else if (e.event === 'BLOCK_JOB_CANCELLED') {
          unlisten();
          reject(new Error('backup job was cancelled'));
        }
      };
      const onClose = () => {
        unlisten();
        reject(new Error('the mini-PC stopped during the backup'));
      };
      unlisten = () => {
        qmp.removeListener('event', onEvent);
        qmp.removeListener('close', onClose);
      };
      qmp.on('event', onEvent);
      qmp.once('close', onClose);
    });
    done.catch(() => {}); // handled below; avoids an unhandled rejection if we bail out early

    let poll = null;
    let timer = null;
    let added = false;
    try {
      await qmp.execute('blockdev-add', { 'node-name': node, driver: 'qcow2', file: { driver: 'file', filename: part } });
      added = true;
      // sync=full from a copy-before-write filter: a point-in-time image of the disk at job start.
      await qmp.execute('blockdev-backup', { 'job-id': jobId, device: 'data', target: node, sync: 'full' });
      poll = setInterval(() => {
        qmp.execute('query-block-jobs').then((jobs) => {
          const j = (jobs || []).find((x) => x.device === jobId);
          if (j && j.len > 0) report(Math.min(99, Math.floor((j.offset / j.len) * 100)));
        }, () => {});
      }, 500);
      await Promise.race([
        done,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            qmp.execute('block-job-cancel', { device: jobId, force: true }).catch(() => {});
            reject(new Error(`backup timed out after ${Math.round(timeoutMs / 1000)} s`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearInterval(poll);
      clearTimeout(timer);
      unlisten();
      // Close the target so it can be renamed (QEMU holds it open while it is a node).
      if (added) {
        for (let i = 0; i < 20; i++) {
          try {
            await qmp.execute('blockdev-del', { 'node-name': node });
            break;
          } catch (err) {
            if (qmp.closed || !/busy|in use|job/i.test(err.message)) break;
            await sleep(250);
          }
        }
      }
    }
    // Only after a good backup (a failed one is deleted): back to normal rights, or the backup does not count.
    if (lowTarget) await lowrights.labelFile(part, 'Medium');
  }

  /** Brings an encrypted data-disk backup into place (first start on a standby host). */
  async _restoreDataDisk(src, data, diskGb) {
    if (!fs.existsSync(src)) throw new Error(`restoreDataDisk: ${src} not found`);
    // The file comes from another host. It is checked before qemu-img reads it, and qemu-img is always told it is a
    // qcow2: left to guess, qemu-img also reads formats that name other files (even \\server\share paths, which this
    // PC would then connect to). A backing file or external data file would let the guest read host files, so accept
    // only a standalone qcow2.
    try {
      qemu.checkStandaloneQcow2(src);
    } catch (err) {
      throw new Error(`restoreDataDisk: ${err.message}`);
    }
    const info = await qemu.imageInfo(src, { format: 'qcow2' });
    const specific = (info['format-specific'] && info['format-specific'].data) || {};
    if (info.format !== 'qcow2') throw new Error(`restoreDataDisk: ${path.basename(src)} is ${info.format}, not qcow2`);
    if (info['backing-filename'] || info['full-backing-filename'] || specific['data-file']) {
      throw new Error(`restoreDataDisk: ${path.basename(src)} must be a standalone qcow2 (it references another file)`);
    }
    const tmp = `${data}.tmp`;
    await fsp.rm(tmp, { force: true });
    this.log(`restoring the data disk from ${path.basename(src)} (${(fs.statSync(src).size / 2 ** 20).toFixed(1)} MiB)`);
    // Rewriting the image (rather than copying it) also drops any unusual qcow2 metadata.
    await qemu.qemuImg(['convert', '-q', '-f', 'qcow2', '-O', 'qcow2', src, tmp], { timeoutMs: 60 * 60_000 });
    const size = info['virtual-size'];
    let gb = Math.ceil(size / 2 ** 30);
    if (size < diskGb * 2 ** 30) {
      // fc-unlock grows the ext4 filesystem inside the LUKS volume when it next mounts it.
      await qemu.qemuImg(['resize', '-q', '-f', 'qcow2', tmp, `${diskGb}G`]);
      this.log(`restored data disk grown from ${(size / 2 ** 30).toFixed(1)} GiB to ${diskGb} GiB`);
      gb = diskGb;
    } else if (size > diskGb * 2 ** 30) {
      this.log(`restored data disk is ${(size / 2 ** 30).toFixed(1)} GiB (larger than the requested ${diskGb} GB); kept as is`);
    }
    await fsp.rename(tmp, data);
    return gb;
  }

  // -------------------------------------------------------------------------
  // internet (reverse forward guest 127.0.0.1:3128 -> host proxy)

  /**
   * Connects as fcnet and reverse-forwards the guest's 127.0.0.1:3128 to the
   * host proxy on 127.0.0.1:proxyPort. Reconnects while the VM runs. The guest
   * host key is pinned on first use (trust on first use) in the VM folder.
   */
  async enableInternet({ proxyPort, fcnetPrivateKey } = {}) {
    if (this.checkGraphicsLease) throw new Error('The local graphics preview must stay offline.');
    if (this._state !== 'running') throw new Error('enableInternet: the mini-PC is not running');
    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new Error('enableInternet: invalid proxyPort');
    if (!fcnetPrivateKey) throw new Error('enableInternet: fcnetPrivateKey is required');
    await this.disableInternet();
    let resolveFirst;
    let rejectFirst;
    const first = new Promise((res, rej) => { resolveFirst = res; rejectFirst = rej; });
    const inet = {
      proxyPort,
      privateKey: fcnetPrivateKey,
      enabled: true,
      client: null,
      timer: null,
      attempt: 0,
      sockets: new Set(),
      resolveFirst,
      rejectFirst,
      established: false,
    };
    this._inet = inet;
    this._inetConnect(inet);
    let timer;
    try {
      await Promise.race([
        first,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('enableInternet: tunnel not established within 30 s')), 30_000); }),
      ]);
    } catch (err) {
      if (this._inet === inet) await this.disableInternet();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  _inetConnect(inet) {
    if (!inet.enabled || this._inet !== inet || !this._proc) return;
    const { Client } = loadSsh2();
    const client = new Client();
    inet.client = client;
    let hostKeyRejected = false;

    client.on('ready', () => {
      client.forwardIn('127.0.0.1', 3128, (err) => {
        if (err) {
          this.log(`internet: reverse forward refused (${err.message}); retrying`);
          client.end();
          return;
        }
        inet.attempt = 0;
        if (!inet.established) {
          inet.established = true;
          inet.resolveFirst();
        }
        this.log('internet: tunnel up');
      });
    });
    client.on('tcp connection', (info, accept, reject) => {
      if (!inet.enabled) {
        reject();
        return;
      }
      const stream = accept();
      const sock = net.connect({ host: '127.0.0.1', port: inet.proxyPort });
      inet.sockets.add(sock);
      // Graceful on normal close (pipe() propagates EOF in both directions);
      // channel destroy() would drop data still queued behind the SSH window.
      sock.on('error', () => stream.destroy());
      stream.on('error', () => sock.destroy());
      sock.on('close', () => { inet.sockets.delete(sock); stream.end(); });
      stream.on('close', () => sock.destroy());
      stream.pipe(sock);
      sock.pipe(stream);
    });
    client.on('error', (err) => {
      if (!hostKeyRejected) this.log(`internet: ${err.message}`);
    });
    client.on('close', () => {
      if (inet.client === client) inet.client = null;
      if (hostKeyRejected) {
        inet.enabled = false;
        inet.rejectFirst(new Error('enableInternet: guest SSH host key does not match the pinned key'));
        return;
      }
      if (!inet.enabled || this._inet !== inet || !this._proc) return;
      const delay = Math.min(15_000, 1000 * 2 ** Math.min(inet.attempt++, 4));
      inet.timer = setTimeout(() => this._inetConnect(inet), delay);
    });
    client.connect({
      host: '127.0.0.1',
      port: this._sshPort,
      username: 'fcnet',
      privateKey: inet.privateKey,
      readyTimeout: 20_000,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      hostVerifier: (key) => {
        const ok = this._checkHostKey(key);
        if (!ok) hostKeyRejected = true;
        return ok;
      },
    });
  }

  /** Trust-on-first-use pin of the guest host key, stored in the VM folder. */
  _checkHostKey(keyBlob) {
    const fp = `SHA256:${crypto.createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '')}`;
    const pinned = this.hostKeyFingerprint;
    if (!pinned) {
      fs.writeFileSync(this._file('hostKey'), `${fp}\n`);
      this.log(`pinned guest host key ${fp}`);
      return true;
    }
    if (pinned === fp) return true;
    this.log(`SECURITY: guest host key changed (pinned ${pinned}, got ${fp}); refusing to connect`);
    return false;
  }

  async disableInternet() {
    const inet = this._inet;
    if (!inet) return;
    this._inet = null;
    inet.enabled = false;
    clearTimeout(inet.timer);
    for (const s of inet.sockets) s.destroy();
    inet.sockets.clear();
    if (inet.client) {
      try { inet.client.end(); } catch { /* closed */ }
    }
    if (!inet.established) inet.rejectFirst(new Error('internet disabled'));
    this.log('internet: disabled');
  }

  _stopInternetNow() {
    if (this._inet) this.disableInternet().catch(() => {});
  }
}

module.exports = { MiniPC, resolveAccel: qemu.resolveAccel, normalizePublicKey };
