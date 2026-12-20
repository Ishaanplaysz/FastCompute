'use strict';
// Host side: runs other people's mini-PCs, keeps their locked file chunks and runs their GPU jobs on
// THIS computer. Every incoming tunnel is checked against the rentals the hub says we host; measured
// usage is reported every minute (the hub moves the credits); everything is cleaned up when a rental ends.
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { secureAccept, sendStatus, readStatus } = require('../net/secure-channel');
const { every, readJson, writeJson, toCredits, sleep } = require('../util');
const { ENDED, PART_KINDS, shareOfRental, round2, uiSpec, openTunnel } = require('./common');
const { SSH_ED25519_PUBLIC: SSH_KEY_RE } = require('../identity');

const REPORT_MS = 60 * 1000;
const BACKUP_EVERY_MS = 10 * 60 * 1000;
const MOVE_BACKUP_EVERY_MS = 4 * 60 * 1000;
const KIND_FOR = { ssh: 'minipc', console: 'minipc', system: 'minipc', storage: 'storage', gpu: 'gpu' };
const KINDS = ['minipc', 'storage', 'gpu'];
// 'terminal' = the small Linux (Alpine); 'ubuntu' = the Ubuntu 24.04 desktop; 'ubuntu2604' = Ubuntu 26.04 LTS;
// 'ubuntu2610' = Ubuntu 26.10 (hosts from V0.0.1.9; older hosts know only terminal and ubuntu).
const DESKTOPS = { ubuntu: 'Ubuntu 24.04', ubuntu2604: 'Ubuntu 26.04', ubuntu2610: 'Ubuntu 26.10' };
const OS_CHOICES = ['terminal', ...Object.keys(DESKTOPS)];
const isDesktop = (os) => Object.prototype.hasOwnProperty.call(DESKTOPS, os);
// V0.0.2.1 "Desktop or Server?": every Ubuntu also comes as a Server (edition 'server': no desktop, just the
// terminal). The Ubuntu systems this PC makes (this.desktops) are keyed by the os for the desktops and '<os>-server'
// for the Servers (UBUNTUS: key -> name). engine/vm/ubuntu-image.js systemFor() says which image each one is.
const EDITIONS = ['desktop', 'server'];
const serverKey = (os) => `${os}-server`;
const keyOf = (os, edition) => (edition === 'server' ? serverKey(os) : os);
// The REAL Ubuntu Desktop (from Ubuntu's own ISO; 26.04 and 26.10 only) is '<os>-desktop' (engine/vm/ubuntu-image.js
// systemById). Until it is ready on this PC, a renter's "Desktop" here is the light desktop.
const realKey = (os) => `${os}-desktop`;
const REAL = { [realKey('ubuntu2604')]: 'Ubuntu 26.04 Desktop', [realKey('ubuntu2610')]: 'Ubuntu 26.10 Desktop' };
const partsOf = (key) => (String(key).endsWith('-server') ? { os: String(key).slice(0, -7), edition: 'server' } : { os: key, edition: 'desktop' });
const UBUNTUS = { ...DESKTOPS, ...Object.fromEntries(Object.entries(DESKTOPS).map(([os, name]) => [serverKey(os), `${name} Server`])), ...REAL };
const isUbuntuKey = (key) => Object.prototype.hasOwnProperty.call(UBUNTUS, key);
// "the Ubuntu 26.04 desktop" / "Ubuntu 26.04 Server" (in "Getting ... ready").
const systemWords = (key) => (partsOf(key).edition === 'server' || REAL[key] ? UBUNTUS[key] : `the ${UBUNTUS[key]} desktop`);
// The user chose (9 Dec 2026): every Ubuntu gets ready on every PC, the newest first ("takes more time to load but
// worth it!"), one after the other. The Servers (V0.0.2.1) come after the desktops: they are quick to make (no
// desktop) and use the download the desktop of the same version already made.
const PREP_ORDER = ['ubuntu2604', 'ubuntu2610', 'ubuntu', 'ubuntu2604-server', 'ubuntu2610-server', 'ubuntu-server',
  // the real Ubuntu Desktops last: each is a 6.5 GB download and a long install (the owner's choice, 15 Dec 2026)
  'ubuntu2604-desktop', 'ubuntu2610-desktop'];
const UBUNTU_MIN_RAM_GB = 2;
// The user chose (9 Dec 2026): every PC gets Ubuntu ready as soon as the app opens, even if it does not share yet.
// A few seconds first, so the window is up before the download starts.
const PREP_DELAY_MS = 5 * 1000;
const PREP_MIN_FREE_BYTES = 6e9; // one Ubuntu download (0.6-0.9 GB), the setup (up to 3 GB) and the finished system (1.2 GB)
// The real Ubuntu Desktop installs in a 4 GB installer computer: it starts only with this much memory free (V0.0.2.1).
const REAL_MIN_FREE_MEM = 6 * 1024 ** 3;
// What the Ubuntu setup is doing (engine/vm/ubuntu-image.js steps), in words for the Share tab and the renter's window.
const PREP_VERB = { download: 'Downloading', setup: 'Setting up', pack: 'Packing', check: 'Checking' };
const UBUNTU_FAILED = 'This PC could not get Ubuntu ready. Use Alpine instead, or pick another PC.';
const CONSOLE_MAX_MS = 15 * 60_000;

const capitalize = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** The Ubuntu setup's progress in words: { label, detail } from its step, its text and its numbers. */
function prepWords(step, text, detail, name = DESKTOPS.ubuntu) {
  const label = `${PREP_VERB[step] || PREP_VERB.setup} ${name}`;
  const what = capitalize(String(text || '').replace(/\s*\((?:whpx|tcg)\)$/, ''));
  if (step === 'download' && /^checking/i.test(String(text || ''))) {
    return { label, detail: detail ? `Checking the download: ${detail}` : 'Checking the download' }; // "...: checked 400 of 846 MB"
  }
  if (step === 'download') return { label, detail: detail ? `Downloaded ${detail}` : what }; // "Downloaded 412 of 598 MB"
  if (step === 'setup') return { label, detail: detail ? `${what}: ${detail}` : what }; // "Installing the desktop: installed 120 of 153 parts"
  if (step === 'pack') return { label, detail: 'Packing it into one file' };
  return { label, detail: 'Checking that it is all there' };
}

/** Why this PC can't run mini-PCs (null if it can). The mini-PC program and system files are for 64-bit Intel/AMD. */
function imagesUnsupported() {
  const cpu = `${process.env.PROCESSOR_IDENTIFIER || ''} ${require('node:os').cpus()[0]?.model || ''}`;
  if (process.arch !== 'x64' || /\bARM|Snapdragon|Qualcomm|Microsoft SQ/i.test(cpu)) {
    return 'Mini-PCs need a 64-bit Intel or AMD processor. This PC can still rent computers and share storage.';
  }
  return null;
}

function freeDiskBytes(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const st = fs.statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

function addUsage(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = (out[k] || 0) + v;
  return out;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

// Sends a file into a stream without ending the stream (we still need the answer).
function pipeFile(file, stream) {
  return new Promise((resolve, reject) => {
    const rs = fs.createReadStream(file, { highWaterMark: 256 * 1024 });
    const onClose = () => {
      rs.destroy();
      reject(new Error('connection closed'));
    };
    rs.on('error', reject);
    rs.on('end', () => {
      stream.off('close', onClose);
      resolve();
    });
    stream.once('close', onClose);
    rs.pipe(stream, { end: false });
  });
}

class HostRole extends EventEmitter {
  constructor(engine) {
    super();
    this.engine = engine;
    this.hosting = [];
    this.vms = new Map(); // rentalId -> mini-PC entry
    this.address = null;
    this.listening = null;
    this.listenState = { state: 'off', message: '' };
    this.baseImage = { state: 'idle', progress: 0, text: '' };
    this.baseImagePromise = null;
    // The Ubuntu systems on this PC (UBUNTUS: the desktops, and the Servers as '<os>-server'):
    // key -> { state, progress, text, step, label, detail }.
    this.desktops = Object.fromEntries(Object.keys(UBUNTUS).map((key) => [key, { state: 'idle', progress: 0, text: '' }]));
    this.desktopPromises = new Map(); // key -> promise of its image (while it gets ready)
    this.desktopTurn = Promise.resolve(); // one Ubuntu setup at a time on this PC (each needs 3 GB of RAM)
    this.freeMem = () => require('node:os').freemem(); // (buildTurn; tests replace these two)
    this.memRetryMs = 60_000;
    this.store = null;
    this.gpu = null;
    this.marks = new Map(); // rentalId -> time of the last storage report
    this.gpuMarks = new Map(); // rentalId -> gpu seconds already reported
    this.unsent = new Map(); // rentalId -> usage that could not be reported yet
    this.finishing = new Set();
    this.receiving = new Set(); // rental ids whose backup copy is arriving right now
    this.started = false;
  }

  log(msg) {
    this.engine.log(`host: ${msg}`);
  }

  // The Ubuntu 24.04 desktop ('ubuntu'), by its older name.
  get ubuntuImage() {
    return this.desktops.ubuntu;
  }

  set ubuntuImage(v) {
    this.desktops.ubuntu = v;
  }

  get sharing() {
    return this.engine.profile.settings.sharing;
  }

  // One kind (mini-PCs, storage, GPU) runs while its whole-PC share or one of its part shares is on.
  kindOn(kind) {
    if (this.sharing[kind]?.enabled) return true;
    return Object.entries(PART_KINDS).some(([part, k]) => k === kind && this.sharing.parts?.[part]?.enabled);
  }

  shareOn(kind, shareAs) {
    return shareAs === 'pc' ? !!this.sharing[kind]?.enabled : PART_KINDS[shareAs] === kind && !!this.sharing.parts?.[shareAs]?.enabled;
  }

  // 'pc' or the part share a hosted rental was rented from.
  shareOf(h) {
    return shareOfRental(h, this.engine.sync?.offers || []);
  }

  anySharing() {
    return KINDS.some((k) => this.kindOn(k));
  }

  // ------------------------------------------------------------------ lifecycle

  start() {
    if (this.started) return;
    this.started = true;
    this.cleanedOrphans = false;
    for (const kind of KINDS) if (this.kindOn(kind)) this.ensureRunning(kind);
    this.stopReports = every(REPORT_MS, () => this.reportAll());
    this.stopBackups = every(60 * 1000, () => this.backupTick());
    // Right after the app starts, get the mini-PC systems ready in the background (Alpine, then the Ubuntu desktop).
    this.prepTimer = setTimeout(() => this.prepareImages(), PREP_DELAY_MS);
    this.prepTimer.unref?.();
  }

  /**
   * The user asked: "make it mandatory to download the full ubuntu linux", so a renter never waits long for a
   * download or setup. On every PC that opens the app (sharing or not), the small Linux (Alpine), the Ubuntu
   * desktops (the newest first, then 24.04) and then (V0.0.2.1) the Ubuntu Servers (PREP_ORDER) are made ready once, in
   * the background, one after the other:
   * only on PCs that can run them (64-bit Intel or AMD; that is what the mini-PC program and the system files are made
   * for) with enough free disk space. A failed try is repeated (up to 3 times per app start).
   */
  prepareImages(attempt = 1) {
    this.prepTimer = null;
    if (!this.started || this.engine.config.fakeVm || process.env.FASTCOMPUTE_PREPARE_IMAGES === '0') return;
    const why = imagesUnsupported();
    if (why) {
      for (const key of Object.keys(UBUNTUS)) this.desktops[key] = { state: 'unsupported', progress: 0, text: why };
      this.log(`not preparing mini-PC systems: ${why}`);
      this.emit('changed');
      return;
    }
    this.ensureBaseImage()
      .then(async () => {
        // All of them join the queue now (so renters can pick any of them and watch it get ready); ensureUbuntu builds
        // them one at a time, in this order. The real Ubuntu Desktops only on a PC that shares a whole PC (hosts make
        // them ready, not renters; ensureRunning('minipc') queues them when that share turns on).
        const keys = PREP_ORDER.filter((key) => !REAL[key] || this.shareOn('minipc', 'pc'));
        const all = keys.filter((key) => this.roomFor(key)).map((key) => this.ensureUbuntu(key));
        const failed = (await Promise.allSettled(all)).find((r) => r.status === 'rejected');
        if (failed && this.started) throw failed.reason;
      })
      .then(() => this.engine.syncNow?.(), (e) => {
        if (!this.started || attempt >= 3) return;
        this.log(`mini-PC systems not ready (try ${attempt} of 3): ${e.message.split('\n')[0]}; trying again in ${attempt * 3} min`);
        this.prepTimer = setTimeout(() => this.prepareImages(attempt + 1), attempt * 3 * 60_000);
        this.prepTimer.unref?.();
      });
  }

  // Enough free disk space to get this Ubuntu ready (or it is ready already)? If not, it says so (Share tab, hub).
  roomFor(key) {
    const sys = require('../vm/ubuntu-image').systemById(key);
    if (!sys || sys.ready()) return true; // (an unknown one fails in ensureUbuntu)
    const need = sys.minFreeBytes || PREP_MIN_FREE_BYTES;
    const free = freeDiskBytes(require('../vm/paths').imagesDir());
    if (free === null || free >= need) return true;
    this.desktops[key] = { state: 'error', progress: 0, text: `Not enough free disk space for ${UBUNTUS[key]} (needs ${need / 1e9} GB).` };
    this.log(`not preparing ${UBUNTUS[key]}: only ${(free / 1e9).toFixed(1)} GB free`);
    this.emit('changed');
    return false;
  }

  // App quit or sign-out: stop mini-PCs but keep their disks (rentals continue after a restart). No new tunnels first:
  // a renter whose mini-PC stops reconnects at once, and that must not start the mini-PC again (it then ran on after
  // FastCompute closed, and the closing listener waited for that renter's tunnel for good).
  async stop() {
    this.started = false;
    if (this.prepTimer) clearTimeout(this.prepTimer);
    this.prepTimer = null;
    this.emit('changed'); // Release image setups waiting for a rental or free memory.
    if (this.stopReports) this.stopReports();
    if (this.stopBackups) this.stopBackups();
    this.stopReports = null;
    this.stopBackups = null;
    await this.closeListener();
    const entries = [...this.vms.values()];
    this.vms.clear();
    await Promise.all(entries.map((e) => (e.retired ? e.retiring : this.stopVm(e))));
    try {
      this.store?.close?.();
    } catch {
      // already closed
    }
    this.store = null;
  }

  ensureRunning(kind) {
    if (!this.started) return;
    this.ensureListener();
    if (kind === 'minipc') {
      this.ensureBaseImage().then(() => {
        // Get the Ubuntu desktops ready in the background too (whole-PC shares only), so a renter who picks one
        // doesn't wait for the one-time download and setup (one at a time, newest first).
        if (!this.shareOn('minipc', 'pc')) return;
        for (const key of PREP_ORDER) if (this.roomFor(key)) this.ensureUbuntu(key).catch(() => {});
      }, () => {});
    }
    if (kind === 'storage') this.ensureStore();
    if (kind === 'gpu') this.ensureGpu();
    this.emit('changed');
  }

  ready(kind) {
    if (!this.address || !this.kindOn(kind)) return false;
    if (kind === 'minipc') return this.baseImage.state === 'ready';
    if (kind === 'storage') return !!this.store;
    if (kind === 'gpu') return !!this.gpu && !!this.engine.machine?.gpuSupported;
    return false;
  }

  // ------------------------------------------------------------------ listener (Tor onion or TCP)

  ensureListener() {
    if (this.address) return Promise.resolve(this.address);
    if (this.listening) return this.listening;
    this.listenState = { state: 'starting', message: '' };
    this.listening = (async () => {
      const engine = this.engine;
      try {
        if (engine.transportMode === 'tor') await engine.torForConnecting();
        const address = await engine.transport.listen((socket) => this.accept(socket));
        if (!address) throw new Error('no address yet');
        this.address = address;
        this.listenState = { state: 'ready', message: '' };
        this.log(`listening at ${JSON.stringify(this.address)}`);
        engine.syncNow();
        this.emit('ready-changed');
        if (engine.transportMode !== 'tor' && engine.torBackup()) this.addBackupOnion();
      } catch (e) {
        this.listenState = { state: 'error', message: e.message };
        this.log(`cannot listen: ${e.message}`);
        setTimeout(() => {
          if (this.started && this.anySharing() && !this.address) this.ensureListener();
        }, 30000);
      } finally {
        this.listening = null;
        this.emit('changed');
      }
      return this.address;
    })();
    return this.listening;
  }

  // Direct mode: this PC is shared at once on the direct line; when Tor is ready the same listener also gets an onion
  // address. Renters use it when a router blocks the direct line, and renters with Private mode on always use it.
  addBackupOnion() {
    const engine = this.engine;
    engine.torForConnecting()
      .then(() => engine.transport.addOnion())
      .then((address) => {
        if (!address || !this.address || this.address.onion || engine.transportMode === 'tor') return;
        this.address = address;
        this.log(`also reachable through Tor (the backup when a router blocks the direct line): ${address.onion}`);
        engine.syncNow();
        this.emit('ready-changed');
      })
      .catch((e) => {
        this.log(`backup Tor address: ${e.message}`);
        // try again later while this PC still shares on the direct line only
        setTimeout(() => {
          if (this.started && this.address && !this.address.onion && engine.transportMode !== 'tor') this.addBackupOnion();
        }, 60000);
      });
  }

  async closeListener() {
    const had = !!this.address;
    this.address = null;
    try {
      await this.engine.transport?.close();
    } catch (e) {
      this.log(`close listener: ${e.message}`);
    }
    if (had) this.emit('ready-changed');
  }

  reopenListener() {
    if (this.started && this.anySharing()) this.ensureListener();
  }

  accept(socket) {
    socket.on('error', () => {});
    const identity = this.engine.identity;
    if (!identity || !this.started) {
      socket.destroy(); // (signed out, or FastCompute is closing: no new tunnels)
      return;
    }
    let rental = null;
    secureAccept(socket, {
      identity: { publicKey: identity.device.public, privateKey: identity.devicePrivateKey },
      authorize: async (peer, purpose) => {
        const verdict = await this.authorize(peer, purpose);
        if (typeof verdict === 'string') return verdict;
        rental = verdict;
        return true;
      },
    }).then((stream) => {
      stream.on('error', (e) => this.log(`tunnel: ${e.message}`));
      return this.serve(stream, rental, stream.purpose).catch((e) => {
        this.log(`serve ${stream.purpose?.kind}: ${e.message}`);
        stream.destroy();
      });
    }).catch((e) => {
      this.log(`tunnel refused: ${e.message}`);
      socket.destroy();
    });
  }

  findRental(id) {
    return this.hosting.find((h) => h.rental_id === id) || null;
  }

  async authorize(peer, purpose) {
    const kind = purpose?.kind;
    if (kind === 'ping') return { ping: true };
    if (kind === 'backup') return this.authorizeBackup(peer, purpose);
    if (!KIND_FOR[kind]) return 'unknown request';
    if (typeof purpose.rental !== 'string') return 'unknown rental';
    let r = this.findRental(purpose.rental);
    if (!r || r.renter_pubkey !== peer || r.epoch !== purpose.epoch || r.state === 'requested') {
      await this.engine.freshSync(); // maybe a brand-new rental, or a Cash-hours request this PC just said yes to
      r = this.findRental(purpose.rental);
    }
    if (!r) return 'unknown rental';
    if (r.renter_pubkey !== peer) return 'not your rental';
    if (r.role !== 'main') return 'this computer is only the backup for that rental';
    if (r.state === 'requested') return 'the host has not said yes yet';
    if (ENDED.has(r.state)) return 'this rental has ended';
    if (r.kind !== KIND_FOR[kind]) return 'wrong kind of rental';
    if (purpose.epoch !== undefined && Number(purpose.epoch) !== Number(r.epoch)) return 'this rental moved to another host';
    return r;
  }

  async serve(stream, rental, purpose) {
    const refuse = (message, retry = false) => {
      sendStatus(stream, { ok: false, retry, message });
      stream.end();
    };
    if (!this.started) {
      // FastCompute closed (or signed out) while this tunnel was being set up: start nothing.
      refuse('This PC is closing FastCompute. Try again in a moment.', true);
      return;
    }
    if (purpose.kind === 'ping') {
      sendStatus(stream, { ok: true });
      stream.end();
      return;
    }
    if (purpose.kind === 'backup') {
      sendStatus(stream, { ok: true });
      await this.receiveBackup(stream, rental);
      return;
    }
    if (purpose.kind === 'ssh') {
      let e;
      try {
        e = this.vmEntry(rental, purpose.sshKey, purpose.os, purpose.edition);
      } catch (err) {
        refuse(err.message);
        return;
      }
      if (!e) {
        refuse('The mini-PC needs your key first.', true);
        return;
      }
      if (e.retired) {
        refuse('This mini-PC is being removed.');
        return;
      }
      if (e.state === 'error' && !e.booting) {
        e.restarts = 0;
        e.booting = this.bootVm(e);
      }
      // progress: newer renters show a start progress bar, so they get an answer every few seconds while it starts
      if (!(await this.waitRunning(e, purpose.progress ? 12000 : 100000))) {
        refuse(e.text || 'Your mini-PC is still starting…', e.state !== 'error');
        return;
      }
      sendStatus(stream, { ok: true });
      const sock = net.connect(e.vm.sshPort, '127.0.0.1');
      sock.setNoDelay(true);
      const close = () => {
        sock.destroy();
        stream.destroy();
      };
      sock.on('error', close);
      sock.on('close', close);
      stream.on('error', close);
      stream.on('close', close);
      stream.pipe(sock);
      sock.pipe(stream);
      return;
    }
    if (purpose.kind === 'console') {
      // The renter's "Starting your computer" window: the mini-PC's screen while it starts. framed (renters from
      // V0.0.1.9): the screen comes in JSON lines with the start progress every second (see streamConsole).
      const e = this.vms.get(rental.rental_id);
      if (!e || e.retired) {
        refuse('Your mini-PC is not started yet.', true);
        return;
      }
      const framed = purpose.framed === 1;
      sendStatus(stream, framed ? { ok: true, framed: 1 } : { ok: true });
      await this.streamConsole(stream, e, { framed });
      return;
    }
    if (purpose.kind === 'system') {
      // "Use Alpine instead": a renter waiting for this PC to get Ubuntu ready starts the small Linux right away.
      this.switchToSmallLinux(stream, rental, purpose, refuse);
      return;
    }
    if (purpose.kind === 'storage') {
      const store = this.ensureStore();
      if (!store) {
        refuse('Storage is not available on this host right now.');
        return;
      }
      sendStatus(stream, { ok: true });
      await store.handle(stream, { rentalId: rental.rental_id, quotaBytes: Number(rental.spec?.gb || 0) * 1e9 });
      return;
    }
    if (purpose.kind === 'gpu') {
      const gpu = this.ensureGpu();
      if (!gpu) {
        refuse('The GPU is not available on this host right now.');
        return;
      }
      sendStatus(stream, { ok: true });
      // Counted per renter: the renter's key (checked by the tunnel; hosts never see renters' account ids).
      await gpu.handle(stream, { rentalId: rental.rental_id, renterId: rental.renter_pubkey });
    }
  }

  // ------------------------------------------------------------------ mini-PCs

  /**
   * Sends a starting mini-PC's screen (its serial console: what it prints while it boots) to the renter: the last
   * 64 KB first, then new text as it comes, until it runs (plus 3 s), fails, stops, or 15 minutes pass. While this
   * PC is still getting a system ready (one time), it sends that instead: a line with the numbers (updated every
   * second) while it downloads, then the Ubuntu setup's own screen.
   * framed (renters from V0.0.1.9): JSON lines instead of plain text: {"t": "<base64 screen bytes>"}, and every second
   * when it changed (at least every 5 s) {"p": { state, os, text, prep }} with prep = prepOf(e).
   */
  async streamConsole(stream, e, { framed = false } = {}) {
    let closed = false;
    stream.on('close', () => { closed = true; });
    stream.on('error', () => { closed = true; });
    const write = (data) => {
      if (closed) return;
      if (framed) stream.write(`${JSON.stringify({ t: Buffer.from(data).toString('base64') })}\n`);
      else stream.write(data);
    };
    const vmLog = path.join(this.engine.profile.path('vms', e.id), 'serial.log');
    const setupLog = () => path.join(require('../vm/ubuntu-image').systemById(e.image).workDir(), 'serial.log');
    const started = Date.now();
    let file = null;
    let offset = 0;
    let runningSince = 0;
    let statusShown = '';
    let progressSent = '';
    let progressAt = 0;
    while (!closed && !e.retired && Date.now() - started < CONSOLE_MAX_MS) {
      const prep = this.prepOf(e);
      const setup = prep && prep.what === 'ubuntu' && prep.step !== 'download' ? setupLog() : null;
      const now = prep ? (setup && fs.existsSync(setup) ? setup : 'status') : vmLog;
      if (now !== file) {
        if (file) write('\n');
        file = now;
        offset = -1;
        statusShown = '';
        if (now === 'status') {
          write(`FastCompute: this PC is getting ${prep.what === 'ubuntu' ? prep.name || 'Ubuntu' : 'the mini-PC system'} ready (one time). Your computer starts right after.\n`);
        }
      }
      if (file === 'status') {
        const line = `${prep.label}${prep.detail ? `: ${prep.detail}` : ''} (${Math.floor(prep.pct)}%)`;
        if (line !== statusShown) {
          statusShown = line;
          write(`\r${line}`); // the same line again, with the new numbers
        }
      } else {
        let size = -1;
        try { size = fs.statSync(file).size; } catch { /* not there yet */ }
        if (size >= 0) {
          // First look (or the file started again after a restart): begin with its last 64 KB.
          if (offset < 0 || size < offset) offset = Math.max(0, size - 64 * 1024);
          if (size > offset) {
            const len = Math.min(size - offset, 256 * 1024);
            const buf = Buffer.alloc(len);
            const fd = fs.openSync(file, 'r');
            try {
              fs.readSync(fd, buf, 0, len, offset);
            } finally {
              fs.closeSync(fd);
            }
            offset += len;
            write(buf);
          }
        }
      }
      if (framed && !closed) {
        const p = { state: e.state, os: e.os, text: e.text || '', prep };
        const key = JSON.stringify(p);
        if (key !== progressSent || Date.now() - progressAt >= 5000) {
          progressSent = key;
          progressAt = Date.now();
          stream.write(`${JSON.stringify({ p })}\n`);
        }
      }
      if (e.state === 'running') {
        runningSince = runningSince || Date.now();
        if (Date.now() - runningSince > 3000) break;
      }
      if ((e.state === 'error' && !e.booting) || e.stopping) break;
      await sleep(400);
    }
    if (!closed) stream.end();
  }

  /**
   * What a starting mini-PC waits for on this PC: the small Linux or its Ubuntu desktop being made (one time), with
   * its progress: { what: 'small'|'ubuntu', name (the Ubuntu's name), pct (0..100), step, label, detail }. null: it
   * waits for nothing (now).
   */
  prepOf(e) {
    if (e.state !== 'preparing') return null;
    if (this.baseImage?.state === 'building') {
      return { what: 'small', pct: Number(this.baseImage.progress) || 0, step: 'setup', label: 'Getting the mini-PC ready', detail: '' };
    }
    const key = isDesktop(e.os) ? e.image || keyOf(e.os, e.edition) : null;
    const u = key ? this.desktops[key] : null;
    if (u?.state === 'building') {
      const name = UBUNTUS[key]; // "Ubuntu 26.04", or "Ubuntu 26.04 Server"
      return {
        what: 'ubuntu', name, pct: Number(u.progress) || 0, step: u.step || 'setup', label: u.label || `${PREP_VERB.setup} ${name}`,
        detail: u.detail || '',
      };
    }
    return null;
  }

  /**
   * "Use Alpine instead" (renters from V0.0.1.9): a mini-PC that still waits for this PC to get Ubuntu ready (or whose
   * Ubuntu could not get ready) starts the small Linux right away. Too late once Ubuntu itself is starting.
   */
  switchToSmallLinux(stream, rental, purpose, refuse) {
    if (purpose.os !== 'terminal') {
      refuse('This host can only switch to the small Linux.');
      return;
    }
    const e = this.vms.get(rental.rental_id);
    if (!e || e.retired) {
      refuse('Your mini-PC is not made yet. Try again in a moment.', true);
      return;
    }
    if (e.os !== 'terminal') {
      if (e.vm) {
        refuse('Ubuntu is already starting, so it can not switch now.');
        return;
      }
      e.os = 'terminal';
      e.edition = null;
      e.image = null;
      const meta = readJson(this.metaFile(e.id), null);
      if (meta) writeJson(this.metaFile(e.id), { ...meta, os: 'terminal', edition: null });
      this.log(`vm ${e.id.slice(0, 8)}: the renter switched to the small Linux`);
      if (e.onSwitch) {
        e.onSwitch(); // stops waiting for Ubuntu (bootVm)
      } else if (e.state === 'error' && !e.booting) {
        e.restarts = 0;
        e.booting = this.bootVm(e);
      }
      this.emit('changed');
    }
    sendStatus(stream, { ok: true, os: 'terminal' });
    stream.end();
  }

  ensureBaseImage() {
    if (this.engine.config.fakeVm) {
      this.baseImage = { state: 'ready', progress: 100, text: '' };
      return Promise.resolve(null);
    }
    if (this.baseImagePromise) return this.baseImagePromise;
    this.baseImage = { state: 'building', progress: 0, text: 'Preparing mini-PCs (one time, a few minutes)…' };
    this.emit('changed');
    this.baseImagePromise = (async () => {
      const { ensureBaseImage } = require('../vm/base-image');
      return ensureBaseImage({
        log: (l) => this.log(`image: ${l}`),
        onProgress: (pct, text) => {
          this.baseImage = { state: 'building', progress: Math.round(Number(pct) || 0), text: text || this.baseImage.text };
          this.emit('changed');
        },
      });
    })().then((p) => {
      this.baseImage = { state: 'ready', progress: 100, text: '' };
      this.emit('ready-changed');
      this.emit('changed');
      return p;
    }, (e) => {
      this.log(`base image: ${e.message}`);
      this.baseImage = { state: 'error', progress: 0, text: e.message };
      this.baseImagePromise = null;
      this.emit('changed');
      throw e;
    });
    return this.baseImagePromise;
  }

  // An Ubuntu image ("Build your PC"): a desktop (key = its os: 'ubuntu' = 24.04, 'ubuntu2604' = 26.04, 'ubuntu2610' =
  // 26.10) or, V0.0.2.1, a Server (key '<os>-server'). Built once on this PC (download + setup, several minutes), one
  // at a time: the next one waits for its turn (it says so).
  ensureUbuntu(key = 'ubuntu') {
    if (!isUbuntuKey(key)) return Promise.reject(new Error(`no Ubuntu called ${key}`));
    if (this.engine.config.fakeVm) {
      this.desktops[key] = { state: 'ready', progress: 100, text: '' };
      return Promise.resolve(null);
    }
    if (this.desktopPromises.has(key)) return this.desktopPromises.get(key);
    const name = UBUNTUS[key];
    const what = systemWords(key);
    const sys = require('../vm/ubuntu-image').systemById(key);
    if (!sys) return Promise.reject(new Error(`no Ubuntu called ${key}`));
    const ready = sys.ready();
    if (!ready) {
      this.desktops[key] = {
        state: 'building', progress: 0, text: `Getting ${what} ready (one time)…`, step: 'download',
        label: `${PREP_VERB.download} ${name}`, detail: 'Waiting for its turn',
      };
      this.emit('changed');
    }
    const build = () => {
      // The app stopped (or signed out) while this one waited for its turn: it starts again next time.
      if (!ready && !this.started) throw new Error('The app stopped before this Ubuntu could get ready. It tries again next time.');
      return sys.ensure({
        log: (l) => this.log(`${key} image: ${l}`),
        // About every second while it works: the Share tab and starting renters show it live.
        onProgress: (pct, text, extra = {}) => {
          const v = Math.max(0, Math.min(100, Math.round((Number(pct) || 0) * 10) / 10));
          const step = extra.step || 'setup';
          this.desktops[key] = {
            state: 'building', progress: v, text: `Getting ${what} ready (one time, ${Math.floor(v)}%)…`,
            step, ...prepWords(step, text, extra.detail, name),
          };
          this.emit('changed');
        },
      });
    };
    // Every setup takes its turn, one at a time (buildTurn): it waits while someone rents a mini-PC on this PC, and a
    // real Ubuntu Desktop also waits for enough free memory. A ready image only gets checked: that does not need to
    // wait for (or hold up) another setup.
    const p = (ready ? Promise.resolve().then(build) : this.buildTurn(key, build, { needMem: !!REAL[key] })).then((file) => {
      this.desktops[key] = { state: 'ready', progress: 100, text: '' };
      this.emit('changed');
      return file;
    }, (e) => {
      this.desktopPromises.delete(key);
      this.log(`${key} image: ${e.message}`);
      // The whole story (with the setup computer's last screen) is in the log; the app shows one short line.
      const why = String(e.message || e).split('\n')[0].replace(/^.*? build failed: /, '');
      this.desktops[key] = { state: 'error', progress: 0, text: `Could not get ready: ${why}. FastCompute tries again by itself later.` };
      this.emit('changed');
      throw e;
    });
    this.desktopPromises.set(key, p);
    return p;
  }

  // A renter's mini-PC comes first (16 Dec 2026: the 26.10 setup started next to a rented 26.04 desktop on the same PC
  // and froze it within minutes: its setup computer, download and disk work took what the renter's mini-PC needed).
  // True while a rented mini-PC starts or runs here, unless one of them waits for exactly this Ubuntu.
  rentedBusy(key) {
    let busy = false;
    for (const e of this.vms.values()) {
      if (e.retired || e.stopping) continue;
      if (e.state === 'preparing' && e.image === key) return false;
      if (e.state === 'preparing' || e.state === 'booting' || e.state === 'running') busy = true;
    }
    return busy;
  }

  // An Ubuntu setup's turn. While a rented mini-PC runs here (rentedBusy), and (V0.0.2.1, needMem: the real Ubuntu
  // Desktop) with less than REAL_MIN_FREE_MEM free, it does not fail and does not hold up the others: it gives its
  // turn away and queues again when a renter needs this image, the PC is free or the retry timer fires.
  async buildTurn(key, build, { needMem = false } = {}) {
    let said = '';
    for (;;) {
      let release;
      const mine = new Promise((r) => { release = r; });
      const before = this.desktopTurn.catch(() => {});
      this.desktopTurn = before.then(() => mine);
      await before;
      const busy = this.started && this.rentedBusy(key);
      const free = needMem ? this.freeMem() : Infinity;
      try {
        if (!this.started || (!busy && free >= REAL_MIN_FREE_MEM)) return await build(); // (build says when the app stopped)
      } finally {
        release();
      }
      const gb = (n) => (n / 1024 ** 3).toFixed(1);
      const detail = busy ? 'Waiting while someone rents this PC, so their mini-PC stays fast'
        : `Waiting for free memory (${gb(free)} GB free, needs ${gb(REAL_MIN_FREE_MEM)} GB)`;
      this.desktops[key] = { ...this.desktops[key], state: 'building', progress: 0, detail };
      const line = busy ? 'waiting while a rented mini-PC runs on this PC' : `waiting for free memory (${gb(free)} GB free)`;
      if (line !== said) this.log(`${key} image: ${line}`);
      said = line;
      await new Promise((resolve) => {
        const resume = () => {
          clearTimeout(timer);
          this.off('changed', check);
          resolve();
        };
        const check = () => {
          if (!this.started || (busy && !this.rentedBusy(key))) resume();
        };
        const timer = setTimeout(resume, this.memRetryMs);
        timer.unref?.();
        this.on('changed', check);
        this.emit('changed');
      });
    }
  }

  metaFile(id) {
    return this.engine.profile.path('vms', `${id}.json`);
  }

  // Returns the entry for a rental's mini-PC, creating (and booting) it when we know the renter's key.
  // os: what the renter picked when renting ('terminal' = the small Linux, 'ubuntu' = the Ubuntu 24.04 desktop,
  // 'ubuntu2604' / 'ubuntu2610' = the Ubuntu 26.04 / 26.10 desktop); edition (V0.0.2.1, Ubuntu only): 'server' = that
  // Ubuntu without a desktop, else the desktop. The hub's word (rental.edition, hub v15) wins over the renter's; older
  // renters and hubs say nothing: the desktop. Both are fixed when the mini-PC is first made.
  vmEntry(rental, sshKey, os, edition) {
    const id = rental.rental_id;
    let e = this.vms.get(id);
    if (e) return e;
    const meta = readJson(this.metaFile(id), null);
    let renterKey = meta && meta.epoch === rental.epoch ? meta.renterKey : null;
    let system = meta && meta.epoch === rental.epoch ? meta.os || 'terminal' : null;
    let ed = meta && meta.epoch === rental.epoch && meta.edition === 'server' ? 'server' : null;
    // The Ubuntu image it is made from (engine/vm/ubuntu-image.js systemById id), fixed when it is first made.
    let image = meta && meta.epoch === rental.epoch && typeof meta.image === 'string' ? meta.image : null;
    if (!renterKey && sshKey !== undefined && sshKey !== null) {
      if (!SSH_KEY_RE.test(String(sshKey))) throw new Error('That is not a valid key.');
      system = os === undefined || os === null ? 'terminal' : String(os);
      if (!OS_CHOICES.includes(system)) throw new Error('This host does not know that kind of PC.');
      const said = rental.edition !== undefined && rental.edition !== null ? rental.edition : edition;
      if (said !== undefined && said !== null && !EDITIONS.includes(said)) throw new Error('This host does not know that kind of PC.');
      ed = isDesktop(system) && said === 'server' ? 'server' : null;
      if (isDesktop(system) && !ed && (Number(rental.spec?.ram_gb) || 0) < UBUNTU_MIN_RAM_GB) {
        throw new Error(`The Ubuntu desktop needs at least ${UBUNTU_MIN_RAM_GB} GB of RAM.`);
      }
      // A Desktop is the real Ubuntu Desktop when this PC has it ready (and it fits), else the light desktop.
      image = isDesktop(system) ? require('../vm/ubuntu-image').systemFor(system, ed || 'desktop', { ramGb: rental.spec?.ram_gb }).id : null;
      renterKey = String(sshKey);
      writeJson(this.metaFile(id), { renterKey, os: system, edition: ed, image, epoch: rental.epoch, createdAt: new Date().toISOString() });
    }
    if (!renterKey) return null;
    e = {
      id, epoch: rental.epoch, spec: rental.spec || {}, renterKey, os: system || 'terminal', edition: ed,
      image: isDesktop(system) ? image || keyOf(system, ed) : null,
      state: 'preparing', text: 'Getting the mini-PC ready…', vm: null, restarts: 0,
    };
    this.vms.set(id, e);
    e.booting = this.bootVm(e);
    return e;
  }

  setVm(e, state, text) {
    e.state = state;
    e.text = text;
    this.emit('changed');
  }

  async bootVm(e) {
    try {
      this.setVm(e, 'preparing', 'Getting the mini-PC ready…');
      await this.ensureBaseImage();
      if (isDesktop(e.os)) {
        const key = e.image || keyOf(e.os, e.edition); // the light or real desktop, or (V0.0.2.1) that Ubuntu's Server
        const desk = () => this.desktops[key];
        if (desk()?.state !== 'ready') this.setVm(e, 'preparing', desk()?.text || `Getting ${systemWords(key)} ready (one time)…`);
        const watch = () => {
          const text = desk()?.text;
          if (e.state === 'preparing' && desk()?.state === 'building' && text && e.text !== text) this.setVm(e, 'preparing', text);
        };
        this.on('changed', watch);
        // "Use Alpine instead" (switchToSmallLinux) stops the wait.
        const switched = new Promise((resolve) => { e.onSwitch = resolve; });
        try {
          await Promise.race([this.ensureUbuntu(key), switched]);
        } catch (err) {
          if (isDesktop(e.os)) {
            this.log(`vm ${e.id.slice(0, 8)}: ${UBUNTUS[key]} could not get ready: ${err.message.split('\n')[0]}`);
            throw new Error(UBUNTU_FAILED);
          }
        } finally {
          e.onSwitch = null;
          this.off('changed', watch);
        }
      }
      if (e.retired) return;
      const MiniPC = this.engine.config.fakeVm ? require('./fake-minipc').FakeMiniPC : require('../vm/minipc').MiniPC;
      const s = e.spec;
      const restore = this.backupFile(e.id);
      e.restored = fs.existsSync(restore);
      e.vm = new MiniPC({
        id: e.id,
        dir: this.engine.profile.path('vms', e.id),
        cores: Number(s.cores) || 1,
        ramGb: Number(s.ram_gb) || 1,
        diskGb: Number(s.disk_gb) || 1,
        renterKey: e.renterKey,
        // The guest's one-way internet pipe (user fcnet: one reverse forward, nothing else) belongs to the RENTER:
        // the mini-PC uses the renter's own internet, never this PC's, and this PC can't see where it goes.
        fcnetKey: e.renterKey,
        restoreDataDisk: e.restored ? restore : undefined,
        accel: 'auto',
        ...(isDesktop(e.os) && !this.engine.config.fakeVm ? {
          baseImage: () => require('../vm/ubuntu-image').systemById(e.image || keyOf(e.os, e.edition))
            .ensure({ log: (l) => this.log(`${e.image || keyOf(e.os, e.edition)} image: ${l}`) }),
          bootTimeoutMs: 420_000, // a desktop boots slower than the small terminal PC
        } : {}),
        log: (l) => this.log(`vm ${e.id.slice(0, 8)}: ${l}`),
      });
      e.vm.on('exit', (code) => this.vmExited(e, code));
      this.setVm(e, 'booting', e.restored ? 'Starting the mini-PC from its backup…' : 'Starting the mini-PC…');
      await e.vm.start();
      if (e.retired) {
        await e.vm.destroy().catch(() => {});
        return;
      }
      if (e.restored) {
        this.log(`vm ${e.id.slice(0, 8)} took over from the backup copy`);
        fs.rmSync(path.dirname(restore), { recursive: true, force: true });
      }
      const st = await e.vm.stats().catch(() => null);
      e.cpuMark = st ? st.cpuSeconds : 0;
      e.markAt = Date.now();
      this.setVm(e, 'running', 'Running');
      this.log(`vm ${e.id.slice(0, 8)} running (ssh port ${e.vm.sshPort})`);
    } catch (err) {
      this.log(`vm ${e.id.slice(0, 8)} failed: ${err.message}`);
      // The renter sees this: no QEMU words or console dump (they are in this PC's log).
      const text = /^QEMU (exited|failed to start)/.test(err.message)
        ? 'The mini-PC program on this PC stopped while starting. It tries again by itself, or pick another PC.'
        : err.message.split('\n')[0];
      this.setVm(e, 'error', text);
    } finally {
      e.booting = null;
    }
  }

  vmExited(e, code) {
    if (e.retired || e.stopping) return;
    this.log(`vm ${e.id.slice(0, 8)} exited (${code})`);
    if (e.restarts < 3) {
      e.restarts += 1;
      this.setVm(e, 'booting', 'Restarting the mini-PC…');
      setTimeout(() => {
        if (!e.retired && !e.stopping && !e.booting) e.booting = this.bootVm(e);
      }, 5000);
    } else {
      this.setVm(e, 'error', 'The mini-PC keeps stopping.');
    }
  }

  async waitRunning(e, ms) {
    const until = Date.now() + ms;
    while (Date.now() < until && !e.retired) {
      if (e.state === 'running') return true;
      if (e.state === 'error' && !e.booting) return false;
      await sleep(500);
    }
    return e.state === 'running';
  }

  async stopVm(e) {
    e.stopping = true;
    try {
      await e.vm?.stop();
    } catch (err) {
      this.log(`stop vm: ${err.message}`);
    }
  }

  // The rental is over (or moved to another host): delete the mini-PC and its disks.
  async retireVm(id) {
    const e = this.vms.get(id);
    if (!e || e.retired) return e?.retiring;
    e.retired = true;
    e.stopping = true;
    e.retiring = (async () => {
      try {
        await e.vm?.destroy();
      } catch (err) {
        this.log(`destroy vm: ${err.message}`);
      }
      fs.rmSync(this.metaFile(id), { force: true });
      if (this.vms.get(id) === e) this.vms.delete(id);
      this.emit('changed');
    })();
    return e.retiring;
  }

  // Deletes leftovers of rentals that ended while the app was closed.
  cleanupOrphans(byId) {
    const dir = this.engine.profile.path('vms');
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    const tooOld = Date.now() - 10 * 60 * 1000;
    for (const name of names) {
      const id = name.replace(/\.json$/, '');
      if (!/^[0-9a-f-]{36}$/.test(id) || this.vms.has(id)) continue;
      const r = byId.get(id);
      if (r && r.role === 'main' && !ENDED.has(r.state)) continue;
      const full = path.join(dir, name);
      try {
        if (fs.statSync(full).mtimeMs > tooOld) continue;
        fs.rmSync(full, { recursive: true, force: true });
        this.log(`removed leftover ${name}`);
      } catch {
        // in use; try again next start
      }
    }
  }

  // ------------------------------------------------------------------ backups to the standby host
  // The main host copies the renter's data disk (still locked: the renter's key never leaves the renter's PC)
  // to the standby host every 10 minutes. If the main host disappears, the standby boots the mini-PC with it.

  backupFile(id) {
    return this.engine.profile.path('vm-backups', id, 'data.qcow2');
  }

  async authorizeBackup(peer, purpose) {
    if (typeof purpose.rental !== 'string') return 'unknown rental';
    let r = this.findRental(purpose.rental);
    if (!r || r.role !== 'standby' || r.main?.pubkey !== peer || r.epoch !== purpose.epoch) {
      await this.engine.freshSync();
      r = this.findRental(purpose.rental);
    }
    if (!r) return 'unknown rental';
    if (r.role !== 'standby') return 'this computer is not the backup host for that rental';
    if (r.main?.pubkey !== peer) return 'only the main host can send backups';
    if (ENDED.has(r.state)) return 'this rental has ended';
    if (Number(purpose.epoch) !== Number(r.epoch)) return 'this backup is out of date';
    return r;
  }

  async receiveBackup(stream, r) {
    const id = r.rental_id;
    const header = await readStatus(stream, 120000);
    const size = Number(header.size);
    const limit = (Number(r.spec?.disk_gb) || 1) * 1.1e9 + 256e6;
    if (!Number.isSafeInteger(size) || size <= 0 || size > limit || !/^[0-9a-f]{64}$/.test(String(header.sha256))) {
      sendStatus(stream, { ok: false, message: 'bad backup' });
      stream.end();
      return;
    }
    const file = this.backupFile(id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const part = `${file}.part`;
    const out = fs.createWriteStream(part);
    out.on('error', () => {});
    const hash = crypto.createHash('sha256');
    let got = 0;
    this.receiving.add(id); // (cleanupBackups leaves it alone meanwhile)
    try {
      await new Promise((resolve, reject) => {
        let idle = null;
        const done = (err) => {
          clearTimeout(idle);
          stream.off('data', onData);
          stream.off('end', onEnd);
          stream.off('close', onEnd);
          stream.off('error', done);
          out.off('error', done);
          if (err) reject(err);
          else resolve();
        };
        const arm = () => {
          clearTimeout(idle);
          idle = setTimeout(() => done(new Error('backup stalled')), 10 * 60 * 1000);
        };
        const onEnd = () => done(new Error('connection closed'));
        const onData = (chunk) => {
          arm();
          if (got + chunk.length > size) {
            done(new Error('too much data'));
            return;
          }
          got += chunk.length;
          hash.update(chunk);
          if (!out.write(chunk)) {
            stream.pause();
            out.once('drain', () => stream.resume());
          }
          if (got === size) done();
        };
        stream.on('data', onData);
        stream.on('end', onEnd);
        stream.on('close', onEnd);
        stream.on('error', done);
        out.on('error', done);
        arm();
      });
      await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
      if (hash.digest('hex') !== header.sha256) throw new Error('the backup arrived damaged');
      fs.renameSync(part, file);
      writeJson(path.join(path.dirname(file), 'backup.json'), { epoch: r.epoch, size, at: new Date().toISOString() });
      sendStatus(stream, { ok: true });
      stream.end();
      this.log(`stored backup of ${id.slice(0, 8)} (${(size / 1e6).toFixed(1)} MB)`);
      this.emit('changed');
    } catch (e) {
      out.destroy();
      fs.rmSync(part, { force: true });
      try {
        sendStatus(stream, { ok: false, message: e.message });
        stream.end();
      } catch {
        // already closed
      }
      throw e;
    } finally {
      this.receiving.delete(id);
    }
  }

  // Copies each mini-PC's disk to its backup host: paid backups every 10 minutes, and a mini-PC whose host gave
  // notice (it moves to that PC when the time is up) right away and then every 4 minutes.
  backupTick() {
    for (const r of this.hosting) {
      if (r.kind !== 'minipc' || r.role !== 'main' || ENDED.has(r.state) || !(r.backup || r.quit_at)) continue;
      // Running only means SSH is up. Wait for the encrypted disk to finish formatting (older hubs omit this).
      if (r.renter_ready === false) continue;
      const e = this.vms.get(r.rental_id);
      if (!e || e.epoch !== r.epoch || e.state !== 'running' || e.retired || e.backingUp || typeof e.vm?.backupDataDisk !== 'function') continue;
      const sb = r.standby;
      if (!sb?.pubkey || !sb.address || sb.online === false) continue;
      const every = r.quit_at ? MOVE_BACKUP_EVERY_MS : BACKUP_EVERY_MS;
      const due = e.backupWanted || e.backupTo !== sb.pubkey || Date.now() - (e.backupAt || 0) > every;
      if (!due || Date.now() < (e.backupRetryAt || 0)) continue;
      e.backingUp = true;
      e.backupWanted = false;
      this.shipBackup(e, r, sb).catch((err) => {
        e.backupRetryAt = Date.now() + (r.quit_at ? 60 * 1000 : 5 * 60 * 1000);
        this.log(`backup of ${e.id.slice(0, 8)} failed: ${err.message}`);
      }).finally(() => {
        e.backingUp = false;
        if (e.backupWanted) this.backupTick(); // a fresh copy was asked for while this one was on its way
      });
    }
  }

  // A fresh copy right away (the host just gave notice), even if one was sent a moment ago.
  backupNow(ids) {
    for (const id of ids) {
      const e = this.vms.get(id);
      if (e) {
        e.backupWanted = true;
        e.backupRetryAt = 0;
      }
    }
    this.backupTick();
  }

  async shipBackup(e, r, sb) {
    const file = path.join(this.engine.profile.folder('vm-backups-out'), `${e.id}.qcow2`);
    const t0 = Date.now();
    try {
      await e.vm.backupDataDisk(file);
      const size = fs.statSync(file).size;
      const sha256 = await sha256File(file);
      const stream = await openTunnel(this.engine, sb, { kind: 'backup', rental: e.id, epoch: r.epoch }, 120000);
      try {
        sendStatus(stream, { size, sha256 });
        await pipeFile(file, stream);
        const ack = await readStatus(stream, 10 * 60 * 1000);
        if (!ack.ok) throw new Error(ack.message || 'the backup host said no');
      } finally {
        stream.destroy();
      }
      // Hub v15: the backup host earns its share only after we said it got its copy (older hubs don't know this).
      this.engine.hub.rpc('backup_received', { p_rental: e.id, p_standby_key: sb.pubkey }).catch((err) => {
        if (!err.hubOld) this.log(`backup note for ${e.id.slice(0, 8)}: ${err.message}`);
      });
      e.backupAt = Date.now();
      e.backupTo = sb.pubkey;
      e.backupBytes = size;
      this.log(`backup of ${e.id.slice(0, 8)} sent to Host #${sb.alias}: ${(size / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
      this.emit('changed');
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  // Deletes backups we no longer need to keep.
  cleanupBackups(byId) {
    const dir = this.engine.profile.path('vm-backups');
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const id of names) {
      if (this.receiving.has(id)) continue;
      const r = byId.get(id);
      const keep = r && !ENDED.has(r.state)
        && (r.role === 'standby' || (r.role === 'main' && this.vms.get(id)?.state !== 'running'));
      if (!keep) fs.rmSync(path.join(dir, id), { recursive: true, force: true });
    }
  }

  // ------------------------------------------------------------------ storage and GPU

  ensureStore() {
    if (this.store) return this.store;
    try {
      const { HostStore } = require('../storage/host-store');
      this.store = new HostStore({
        indexFile: this.engine.profile.path('storage-index.json'),
        folder: this.sharing.storage.folder,
        log: (l) => this.log(`storage: ${l}`),
      });
      this.storeError = null;
      this.emit('ready-changed');
    } catch (e) {
      this.storeError = e.message;
      this.log(`storage unavailable: ${e.message}`);
    }
    return this.store;
  }

  storageFolderChanged() {
    this.store?.setFolder(this.sharing.storage.folder);
  }

  ensureGpu() {
    if (this.gpu) return this.gpu;
    try {
      const { GpuHost } = require('../gpu/host-gpu');
      this.gpu = new GpuHost({
        bridge: this.engine.bridge,
        log: (l) => this.log(`gpu: ${l}`),
        stateFile: this.engine.profile?.path ? this.engine.profile.path('gpu-stops.json') : null,
      });
      this.gpu.on?.('busy', () => this.emit('changed'));
      this.gpuError = null;
      this.emit('ready-changed');
    } catch (e) {
      this.gpuError = e.message;
      this.log(`gpu unavailable: ${e.message}`);
    }
    return this.gpu;
  }

  // ------------------------------------------------------------------ hub sync and billing

  onSync(s) {
    const list = s.hosting || [];
    this.hosting = list;
    const byId = new Map(list.map((h) => [h.rental_id, h]));
    for (const [id, e] of this.vms) {
      const r = byId.get(id);
      if (!r || r.role !== 'main' || r.epoch !== e.epoch || ENDED.has(r.state)) {
        this.finish(id, r).catch((err) => this.log(`finish: ${err.message}`));
      }
    }
    for (const r of list) {
      if (r.role !== 'main' || ENDED.has(r.state)) continue;
      // after an app restart, bring back mini-PCs whose renter key we saved
      if (r.kind === 'minipc' && !this.vms.has(r.rental_id) && this.started) {
        try {
          this.vmEntry(r, null);
        } catch (err) {
          this.log(`restart vm: ${err.message}`);
        }
      }
    }
    if (this.store) {
      for (const id of this.store.rentals()) {
        const r = byId.get(id);
        if (!r || ENDED.has(r.state) || r.role !== 'main') this.finish(id, r).catch((err) => this.log(`finish: ${err.message}`));
      }
    }
    if (!this.cleanedOrphans && this.started) {
      this.cleanedOrphans = true;
      this.cleanupOrphans(byId);
    }
    this.cleanupBackups(byId);
    this.emit('changed');
  }

  // A rental ended or moved away: send the final bill, then delete what we kept for it.
  async finish(id, r) {
    if (this.finishing.has(id)) return;
    this.finishing.add(id);
    try {
      if (r && r.role === 'main') await this.reportOne(r).catch((e) => this.log(`final report: ${e.message}`));
      if (this.vms.has(id)) await this.retireVm(id);
      fs.rmSync(this.engine.profile.path('vm-backups', id), { recursive: true, force: true });
      if (this.store && this.store.rentals().includes(id)) await this.store.deleteRental(id);
      this.gpu?.forget?.(id);
      this.marks.delete(id);
      this.gpuMarks.delete(id);
      this.unsent.delete(id);
    } finally {
      this.finishing.delete(id);
    }
  }

  async reportAll() {
    const engine = this.engine;
    if (!engine.user || !engine.identity?.deviceId) return;
    for (const r of this.hosting) {
      if (r.role !== 'main' || ENDED.has(r.state)) continue;
      try {
        await this.reportOne(r);
      } catch (e) {
        this.log(`report ${r.rental_id.slice(0, 8)}: ${e.message}`);
      }
    }
  }

  // Measures what a rental actually used since the last report.
  async measure(r) {
    const now = Date.now();
    if (r.kind === 'minipc') {
      const e = this.vms.get(r.rental_id);
      if (!e || !e.vm || e.state !== 'running') return null;
      const st = await e.vm.stats();
      const period = Math.max(0, (now - (e.markAt || now)) / 1000);
      const cpu = Math.max(0, st.cpuSeconds - (e.cpuMark ?? st.cpuSeconds));
      e.cpuMark = st.cpuSeconds;
      e.markAt = now;
      const cores = Number(r.spec?.cores) || 1;
      e.lastUsage = {
        cpuPct: period ? Math.min(100, Math.round((cpu / period / cores) * 100)) : 0,
        ramGb: round2(st.ramGb),
        diskGb: round2(st.diskGb),
      };
      // (no internet use: the mini-PC uses the renter's own internet, so the host never pays for or sees it)
      // run_s: how long it really ran since the last report (Cash hours pay only for that).
      return { cpu_core_s: cpu, ram_gb_s: st.ramGb * period, disk_gb_s: st.diskGb * period, net_gb: 0, run_s: period };
    }
    if (r.kind === 'storage') {
      if (!this.store) return null;
      const since = this.marks.get(r.rental_id) || Date.parse(r.created_at) || now;
      const period = Math.max(0, (now - since) / 1000);
      this.marks.set(r.rental_id, now);
      return { stored_gb_s: (this.store.usedBytes(r.rental_id) / 1e9) * period };
    }
    if (r.kind === 'gpu') {
      if (!this.gpu) return null;
      const total = this.gpu.secondsFor(r.rental_id);
      const prev = this.gpuMarks.get(r.rental_id) || 0;
      this.gpuMarks.set(r.rental_id, total);
      return { gpu_s: Math.max(0, total - prev) };
    }
    return null;
  }

  async reportOne(r) {
    const id = r.rental_id;
    let usage = await this.measure(r);
    const pending = this.unsent.get(id);
    if (pending) usage = addUsage(pending, usage);
    if (!usage) return null;
    try {
      const res = await this.engine.hub.rpc('report_usage', { p_rental: id, p_device: this.engine.identity.deviceId, p_usage: usage });
      this.unsent.delete(id);
      return res;
    } catch (e) {
      if (!/not the host|unknown rental/.test(e.message)) this.unsent.set(id, usage);
      throw e;
    }
  }

  // Stop sharing one kind (or one share of it): hand every rental to its backup host (or end it).
  async releaseAll(kind, shareAs = null) {
    // (Cash-hours requests still waiting for my yes or no are answered "no": this share is going away.)
    const mine = this.hosting.filter((h) => h.kind === kind && (!ENDED.has(h.state) || h.state === 'requested')
      && (!shareAs || this.shareOf(h) === shareAs));
    for (const h of mine) {
      try {
        if (h.role === 'main' && h.state !== 'requested') await this.reportOne(h).catch(() => {});
        await this.engine.hub.rpc('end_rental', { p_rental: h.rental_id });
      } catch (e) {
        this.log(`release ${h.rental_id.slice(0, 8)}: ${e.message}`);
      }
    }
    if (kind === 'minipc') {
      // Other mini-PC shares stay on: only retire the mini-PCs of this share.
      const othersOn = shareAs && ['pc', 'ram', 'cpu'].some((s) => s !== shareAs && this.shareOn('minipc', s));
      const ids = othersOn ? mine.map((h) => h.rental_id).filter((id) => this.vms.has(id)) : [...this.vms.keys()];
      for (const id of ids) await this.retireVm(id);
    }
    this.engine.syncNow();
  }

  // ------------------------------------------------------------------ UI state

  summary() {
    const storageBytes = (shareAs) => (this.store ? this.hosting
      .filter((h) => h.kind === 'storage' && this.shareOf(h) === shareAs)
      .reduce((sum, h) => sum + this.store.usedBytes(h.rental_id), 0) : 0);
    const partBytes = storageBytes('storage');
    const totalBytes = this.store ? this.store.totalUsedBytes() : 0;
    return {
      minipc: { status: this.statusFor('minipc', 'pc') },
      storage: { usedGb: round2(Math.max(0, totalBytes - partBytes) / 1e9), status: this.statusFor('storage', 'pc') },
      gpu: { busy: !!this.gpu?.busy, status: this.statusFor('gpu', 'pc') },
      parts: {
        ram: { status: this.statusFor('minipc', 'ram') },
        cpu: { status: this.statusFor('minipc', 'cpu') },
        gpu: { status: this.statusFor('gpu', 'gpu') },
        storage: { usedGb: round2(partBytes / 1e9), status: this.statusFor('storage', 'storage') },
      },
    };
  }

  statusFor(kind, shareAs = 'pc') {
    if (!this.shareOn(kind, shareAs)) return null;
    const engine = this.engine;
    if (kind === 'minipc') {
      if (this.baseImage.state === 'building') return { kind: 'busy', text: this.baseImage.text, progress: this.baseImage.progress };
      if (this.baseImage.state === 'error') return { kind: 'error', text: `Could not prepare mini-PCs: ${this.baseImage.text}` };
    }
    if (kind === 'storage' && !this.store) return { kind: 'error', text: `Storage can't start: ${this.storeError || 'unknown problem'}` };
    if (kind === 'gpu') {
      if (!engine.machine?.gpuSupported) return { kind: 'warn', text: 'This PC has no GPU that FastCompute can share.' };
      if (!this.gpu) return { kind: 'error', text: `GPU sharing can't start: ${this.gpuError || 'unknown problem'}` };
    }
    if (!this.address) {
      if (this.listenState.state === 'error') return { kind: 'error', text: `Can't go online: ${this.listenState.message}` };
      if (engine.transportMode === 'tor') {
        const p = engine.torStatus?.progress || 0;
        if (p >= 100) return { kind: 'busy', text: 'Making your secret address (about a minute)…', progress: 100 };
        return { kind: 'busy', text: `Connecting privately (hiding your IP)… ${p}%`, progress: p };
      }
      return { kind: 'busy', text: 'Going online…' };
    }
    const ofShare = (h) => h.kind === kind && this.shareOf(h) === shareAs && !ENDED.has(h.state);
    const mine = this.hosting.filter((h) => ofShare(h) && h.role === 'main');
    const backups = this.hosting.filter((h) => ofShare(h) && h.role === 'standby');
    const tail = backups.length ? ` Backup for ${backups.length}.` : '';
    const waiting = shareAs === 'pc' ? 'Ready! Waiting for someone to rent.' : 'Ready! Waiting for someone to add it to their PC.';
    if (kind === 'minipc') {
      const ids = new Set(this.hosting.filter(ofShare).map((h) => h.rental_id));
      const vms = [...this.vms.entries()].filter(([id, e]) => !e.retired && ids.has(id)).map(([, e]) => e);
      const broken = vms.find((e) => e.state === 'error');
      if (broken) return { kind: 'warn', text: `A mini-PC has a problem: ${broken.text}` };
      if (vms.some((e) => e.state !== 'running')) return { kind: 'busy', text: 'Starting a mini-PC for someone…' };
      if (!mine.length) return { kind: 'info', text: `${waiting}${tail}` };
      if (shareAs !== 'pc') return { kind: 'info', text: `In use by ${mine.length} ${mine.length > 1 ? 'people' : 'person'}.` };
      return { kind: 'info', text: `Sharing! ${mine.length} mini-PC${mine.length > 1 ? 's' : ''} running on your PC.${tail}` };
    }
    if (kind === 'storage') {
      if (!mine.length) return { kind: 'info', text: waiting };
      return { kind: 'info', text: `Keeping locked files for ${mine.length} renter${mine.length > 1 ? 's' : ''}.` };
    }
    if (this.gpu.busy) return { kind: 'busy', text: 'Running a GPU job for someone…' };
    if (!mine.length) return { kind: 'info', text: waiting };
    return { kind: 'info', text: `${mine.length} renter${mine.length > 1 ? 's' : ''} can use your GPU.` };
  }

  hostingState(list) {
    return list.map((h) => {
      const e = this.vms.get(h.rental_id);
      let state = h.state;
      if (h.kind === 'minipc' && h.role === 'main' && !ENDED.has(h.state)) state = e ? e.state : 'waiting';
      return {
        id: h.rental_id,
        kind: h.kind,
        state,
        role: h.role,
        renter: `Renter #${h.renter_alias}`,
        renterName: h.renter_name || null, // the renter's username (hub v10+), else null
        spec: uiSpec(h.spec),
        usage: (e && e.lastUsage) || {},
        earnedCredits: toCredits(h.earned_micro),
        payWith: h.pay_with === 'cash_hours' ? 'cash_hours' : 'platform',
        purpose: h.purpose || h.kind,
        shareAs: this.shareOf(h),
        renterTrust: Number(h.renter_trust) || 0,
        requestExpiresAt: h.state === 'requested' ? h.request_expires_at || null : null,
        // I said I'm leaving: the rental moves (whole mini-PCs) or ends at this time
        quitAt: h.role === 'main' && !ENDED.has(h.state) ? h.quit_at || null : null,
      };
    });
  }
}

module.exports = { HostRole, DESKTOPS, isDesktop, UBUNTUS, EDITIONS, serverKey };
