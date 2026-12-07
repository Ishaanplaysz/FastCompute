'use strict';
// "Add to My Computer": rented parts (RAM, CPU, GPU, storage) that this PC sends work packages to.
//
// A part is a rental with a purpose: 'ram' and 'cpu' parts are small mini-PCs (a RAM part is the memory plus one free
// CPU core and the smallest disk), 'gpu' parts run the built-in GPU jobs and the 'storage' part is the encrypted
// 2-copy storage.
//
// A package is ONE compressed file each way. For a RAM/CPU part (./remote.js): this PC packs the job into package 1
// (one .tar.gz), sends that one file over SFTP, the mini-PC checks it, opens it, runs the job and packs only the
// new/changed files into package 2, which comes back as one file, is checked and opened safely (./pack.js) into
// Documents\FastCompute\Results\<package>. "Store files" sends one package to storage and "Get files back" brings
// it back and opens it. GPU jobs are one small request and one answer. Packages travel P2P inside SSH inside the
// encrypted tunnel; the hub only hears sizes and times for monitoring (log_package), never the files.
//
// Windows never sees a part as hardware and nothing on this PC depends on one, so a host going offline can only make
// a package fail (the person's files stay on their PC and they can retry). This page is the task manager for parts.
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { METHODS } = require('../../app/shared/contract-computer');
const { newId, readJson, writeJson, every, sleep, toCredits } = require('../util');
const C = require('./catalog');
const legal = require('../legal');
const { SAMPLE_SECONDS, POINTS, Series, streamSamples } = require('./stats');
const { createPackage, openPackage, sha256File, unpackLimit, packageError } = require('./pack');
const { runPackage, dropRemote } = require('./remote');

const ENDED = new Set(['ended', 'out_of_credit', 'denied']);
const NOTE = "These parts live on other computers, so Windows Task Manager can't list them. This page is your task manager for them.";
const WATCH_LEASE_MS = 2 * 60 * 1000; // the page renews this while it is open
const LIVE_STALE_MS = 10 * 1000;
const SHOW_ENDED_MS = 10 * 60 * 1000;
const HUB_OFFLINE_GRACE_MS = 20 * 1000;
const CHECK_TIMEOUT_MS = 60 * 1000;
const MAX_PACKAGES = 30;
const OUTPUT_TAIL = 4096;
const LOG_TAIL = 64 * 1024;
const KIND_ORDER = { cpu: 0, ram: 1, gpu: 2, storage: 3 };
const END_TEXT = {
  renter_stopped: 'You stopped it.',
  renter_canceled: 'You canceled the request.',
  host_lost: 'The host went offline for too long.',
  host_stopped: 'The host stopped sharing.',
  host_left: 'The host stopped sharing (they told you before).',
  out_of_credit: 'Stopped: out of credits.',
  host_denied: 'The host said no.',
  request_expired: 'The host did not answer in time.',
  cash_removed: 'Stopped: it was paid with Cash credits, and Cash credits were removed.',
};
const FLOWS = {
  mini: ['packing', 'sending', 'opening', 'computing', 'packing-results', 'receiving', 'unpacking', 'saved'],
  gpu: ['packing', 'sending', 'computing', 'receiving', 'saved'],
  store: ['packing', 'sending', 'stored'],
  fetch: ['packing', 'sending', 'stored', 'receiving', 'unpacking', 'saved'],
};

const TOOLS_UI = C.TOOLS.map((t) => ({ ...t, parts: [...t.parts] }));
const KINDS_UI = C.KIND_IDS.map((id) => ({ id, label: C.KINDS[id].label, title: C.KINDS[id].title, unit: C.KINDS[id].unit, amounts: [...C.KINDS[id].amounts], start: C.KINDS[id].start }));

const num = (v, d = 0) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);
const round2 = (n) => Math.round(num(n) * 100) / 100;
const isMini = (kind) => kind === 'ram' || kind === 'cpu';
const hostName = (r) => `Host #${r?.host?.alias || '…'}`;
const joinHosts = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list[0] || '');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pct = (a, b) => (b > 0 ? Math.max(0, Math.min(100, (a / b) * 100)) : null);
const flowOf = (p) => (p.partKind === 'gpu' ? 'gpu' : p.partKind === 'storage' ? (p.fetch ? 'fetch' : 'store') : 'mini');

function fmtBytes(b) {
  const n = Math.max(0, num(b));
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`;
}

const packDetail = (files, bytes) => `${plural(files, 'file')} \u2192 1 package, ${fmtBytes(bytes)}`;
const seconds = (s) => (s < 60 ? `${Math.max(0, Math.round(s * 10) / 10)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`);

function friendly(err) {
  if (err && err.user) return err.message;
  const { friendly: f } = require('../roles/common');
  return f(err);
}

function offlineError(host) {
  const e = new Error(`${host} went offline. Your files are safe on your PC.`);
  e.offline = true;
  return e;
}

// ssh2 exec that collects the output, with a time limit.
function execText(conn, command, timeoutMs) {
  return new Promise((resolve, reject) => {
    let timer = null;
    try {
      conn.exec(command, (err, ch) => {
        if (err) {
          reject(err);
          return;
        }
        let out = '';
        let code = null;
        timer = setTimeout(() => {
          try {
            ch.close();
          } catch {
            // already closed
          }
          reject(new Error('The part took too long to answer.'));
        }, timeoutMs);
        ch.on('data', (d) => {
          if (out.length < 65536) out += d;
        });
        ch.stderr.on('data', () => {});
        ch.on('exit', (c) => {
          code = c;
        });
        ch.on('close', () => {
          clearTimeout(timer);
          resolve({ code, out });
        });
      });
    } catch (e) {
      clearTimeout(timer);
      reject(e);
    }
  });
}

// What the host last reported for a mini-PC (hub field names may vary while the hub grows): { cpuPct, ramGb } | null
function hostUsage(r) {
  const u = r && r.usage && typeof r.usage === 'object' ? r.usage : null;
  if (u && (u.cpuPct !== undefined || u.ramGb !== undefined)) return { cpuPct: num(u.cpuPct, null), ramGb: num(u.ramGb, null) };
  const lu = r && r.last_usage && typeof r.last_usage === 'object' ? r.last_usage : null;
  const period = num(lu && lu.period_s);
  if (lu && lu.usage && period > 0) {
    const cores = Math.max(1, num(r.spec && r.spec.cores, 1));
    return {
      cpuPct: Math.max(0, Math.min(100, (num(lu.usage.cpu_core_s) / period / cores) * 100)),
      ramGb: num(lu.usage.ram_gb_s) / period,
    };
  }
  return null;
}

class PackagesRole extends EventEmitter {
  constructor(engine) {
    super();
    this.engine = engine;
    this.started = false;
    this.userId = null;
    this.packages = []; // newest first
    this.live = new Map(); // partId -> { cpu, mem, local: Series, at, ... }
    this.programs = new Map(); // `${rentalId}:${epoch}` -> Set of programs the mini-PC has
    this.registry = {}; // rentalId -> { kind, amount, gpuName, at }: parts added on this PC
    this.hidden = new Set(); // rental ids removed from the list
    this.stale = {}; // partId -> package ids whose work folders on the mini-PC should be stopped and removed
    this.settings = {};
    this.watchUntil = 0;
    this.changeTimer = null;
    this.changePending = false;
    this.saveTimer = null;
    this.logged = new Set();
    this.dropping = new Set();
  }

  log(msg) {
    this.engine.log(`computer: ${msg}`);
  }

  // At most 4 updates a second (packing and transfer progress can fire much more often than that).
  changed() {
    if (this.changeTimer) {
      this.changePending = true;
      return;
    }
    this.emit('changed');
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      if (this.changePending) {
        this.changePending = false;
        this.changed();
      }
    }, 250);
    this.changeTimer.unref?.();
  }

  // ------------------------------------------------------------------ lifecycle

  start() {
    if (this.started) return;
    this.started = true;
    this.userId = this.engine.user?.id || null;
    this.load();
    fsp.rm(this.tempRoot(), { recursive: true, force: true }).catch(() => {}); // packages left by a crash
    this.stopTick = every(SAMPLE_SECONDS * 1000, () => this.tick());
    this.changed();
  }

  async stop() {
    if (!this.started) return;
    this.started = false;
    this.stopTick?.();
    this.stopTick = null;
    this.watchUntil = 0;
    for (const id of [...this.live.keys()]) this.stopStream(id);
    for (const p of this.packages) {
      if (p.state === 'running') this.finish(p, 'failed', 'FastCompute stopped before this package finished. Your files are safe on your PC.');
    }
    clearTimeout(this.saveTimer);
    this.saveNow();
    this.packages = [];
    this.live.clear();
    this.programs.clear();
    this.registry = {};
    this.hidden = new Set();
    this.stale = {};
    this.settings = {};
    this.userId = null;
    this.emit('changed');
  }

  file() {
    return this.userId ? this.engine.profile.path(`computer-${this.userId}.json`) : null;
  }

  tempRoot() {
    return this.engine.profile.path('package-temp');
  }

  load() {
    const file = this.file();
    const data = file ? readJson(file, {}) : {};
    this.registry = data.registry && typeof data.registry === 'object' ? data.registry : {};
    this.hidden = new Set(Array.isArray(data.hidden) ? data.hidden : []);
    this.stale = data.stale && typeof data.stale === 'object' ? data.stale : {};
    this.settings = data.settings && typeof data.settings === 'object' ? data.settings : {};
    this.packages = (Array.isArray(data.packages) ? data.packages : []).filter((p) => p && p.id && C.toolById(p.tool)).map((p) => {
      const pkg = { ...p, inputs: p.inputs || { files: [], folder: null, command: '' }, details: p.details || {}, log: p.output || '' };
      if (pkg.state === 'running') {
        pkg.state = 'failed';
        pkg.message = 'FastCompute closed before this package finished. Your files are safe on your PC.';
        pkg.endedAt = pkg.endedAt || new Date().toISOString();
      }
      return pkg;
    });
  }

  saveSoon() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), 500);
    this.saveTimer.unref?.();
  }

  saveNow() {
    const file = this.file();
    if (!file) return;
    const rows = this.rawRentals();
    const known = new Set(rows.map((r) => r.rental_id));
    const now = Date.now();
    for (const [id, rec] of Object.entries(this.registry)) if (!known.has(id) && now - num(rec.at) > 2 * 86400000) delete this.registry[id];
    if (rows.length) {
      for (const id of [...this.hidden]) if (!known.has(id)) this.hidden.delete(id);
      for (const id of Object.keys(this.stale)) if (!known.has(id) || !this.stale[id].length) delete this.stale[id];
    }
    const packages = this.packages.map((p) => ({
      id: p.id, name: p.name, tool: p.tool, partId: p.partId, partKind: p.partKind, host: p.host, rentalId: p.rentalId,
      inputs: p.inputs, command: p.command, bytes: p.bytes, fileCount: p.fileCount, state: p.state, step: p.step,
      failedStep: p.failedStep || null, details: p.details, message: p.message, resultPath: p.resultPath,
      startedAt: p.startedAt, endedAt: p.endedAt, exitCode: p.exitCode, gpuSeconds: p.gpuSeconds, copies: p.copies,
      packageBytes: p.packageBytes, stored: p.stored || null, fetch: !!p.fetch, output: String(p.log || '').slice(-OUTPUT_TAIL),
    }));
    try {
      writeJson(file, { v: 2, packages, registry: this.registry, hidden: [...this.hidden], stale: this.stale, settings: this.settings });
    } catch (e) {
      this.log(`save: ${e.message}`);
    }
  }

  requireUser() {
    if (!this.engine.user || !this.engine.identity?.deviceId) throw C.userError('Please sign in first (it is free and gives you 200 credits).');
    if (!this.started) this.start();
  }

  // ------------------------------------------------------------------ parts (built from the hub's renting rows)

  rawRentals() {
    const list = this.engine.renterRole?.renting || this.engine.sync?.renting || [];
    return Array.isArray(list) ? list.filter((r) => r && r.rental_id) : [];
  }

  row(id) {
    return this.rawRentals().find((r) => r.rental_id === id) || null;
  }

  session(id) {
    return this.engine.renterRole?.sessions?.get(id) || null;
  }

  kindOf(r) {
    if (r.kind === 'gpu' || r.kind === 'storage') return r.kind;
    if (r.purpose === 'ram' || r.purpose === 'cpu') return r.purpose;
    const reg = this.registry[r.rental_id];
    return reg && isMini(reg.kind) ? reg.kind : null; // other mini-PCs belong to the Rent page
  }

  visibleRow(r, now) {
    if (this.hidden.has(r.rental_id)) return false;
    if (!ENDED.has(r.state) || r.state === 'requested') return true;
    return now - (Date.parse(r.ended_at || r.created_at) || 0) < SHOW_ENDED_MS;
  }

  rowsForPart(partId) {
    if (partId === 'storage') return this.rawRentals().filter((r) => r.kind === 'storage' && !this.hidden.has(r.rental_id));
    const r = this.row(partId);
    return r ? [r] : [];
  }

  parts() {
    const now = Date.now();
    const out = [];
    const storageRows = [];
    for (const r of this.rawRentals()) {
      const kind = this.kindOf(r);
      if (!kind || !this.visibleRow(r, now)) continue;
      if (kind === 'storage') storageRows.push(r);
      else out.push(kind === 'gpu' ? this.gpuPart(r) : this.miniPart(r, kind));
    }
    if (storageRows.length) out.push(this.storagePart(storageRows));
    return out.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  // States every kind shares: [state, message] or null
  commonState(r) {
    if (r.state === 'requested') return ['requested', 'Waiting for the host to say yes.'];
    if (r.state === 'denied') return ['declined', END_TEXT[r.end_reason] || END_TEXT.host_denied];
    if (r.state === 'out_of_credit') return ['ended', r.pay_with === 'cash_hours' ? 'Stopped: out of Bonus hours.' : END_TEXT.out_of_credit];
    if (r.state === 'ended') return ['ended', END_TEXT[r.end_reason] || 'Stopped.'];
    if (r.state === 'failover' || r.host?.online === false) return ['offline', 'Host went offline. Nothing on your PC depends on it, so your PC is fine.'];
    return null;
  }

  base(r, kind) {
    // Cash hours pay for time: 1 Cash hour per hour of each host. Credits: the most it can cost per hour.
    const hours = r.pay_with === 'cash_hours';
    let rate = hours ? 1 : C.toCredits4(C.perHourMicro(kind, r.spec || {}, r.prices || {}));
    if (!hours && r.has_standby) rate = Math.round(rate * 1.25 * 10000) / 10000;
    const mine = this.packages.filter((p) => p.partId === r.rental_id);
    return {
      id: r.rental_id,
      kind,
      name: C.KINDS[kind].title,
      host: hostName(r),
      hosts: [hostName(r)],
      trust: r.host_trust === undefined || r.host_trust === null ? null : num(r.host_trust),
      expiresAt: r.state === 'requested' ? r.request_expires_at || null : null,
      spec: C.uiSpec(r.spec || {}),
      payWith: hours ? 'cash_hours' : 'platform',
      rate,
      spent: hours ? round2(r.hours_used) : toCredits(r.charged_micro),
      startedAt: r.started_at || (r.state === 'requested' ? null : r.created_at) || null,
      createdAt: r.created_at || '',
      packagesDone: mine.filter((p) => p.state === 'done').length,
      packagesRunning: mine.filter((p) => p.state === 'running').length,
      tools: C.TOOLS.filter((t) => t.parts.includes(kind)).map((t) => t.id),
      rentalIds: [r.rental_id],
    };
  }

  miniPart(r, kind) {
    const part = this.base(r, kind);
    const spec = part.spec;
    let [state, message] = this.commonState(r) || [];
    if (!state) {
      const s = this.session(r.rental_id);
      if (!s) [state, message] = ['starting', 'Starting…'];
      else if (s.state === 'ready' && s.conn) [state, message] = ['ready', 'Ready for packages'];
      else if (s.state === 'error') [state, message] = ['error', s.message || 'This part has a problem.'];
      else [state, message] = ['starting', s.message || 'Starting…'];
    }
    const L = this.live.get(r.rental_id);
    const fresh = !!(L && L.at && Date.now() - L.at < LIVE_STALE_MS);
    const fb = fresh ? null : hostUsage(r);
    const memTotal = (L && L.memTotalGb) || num(spec.ramGb);
    let live = 'off';
    let liveText = '';
    if (state === 'ready') {
      if (fresh) [live, liveText] = ['live', `Live, every ${SAMPLE_SECONDS} seconds`];
      else if (fb) [live, liveText] = ['host', 'Reported by the host every minute'];
      else if (this.watching() && L && L.unsupported) [live, liveText] = ['none', 'Live numbers are not available for this part.'];
      else if (this.watching()) [live, liveText] = ['waiting', 'Getting live numbers…'];
      else live = 'none';
    }
    const numbers = {
      cpuPct: fresh ? L.cpuPct ?? null : fb ? fb.cpuPct : null,
      memUsedGb: fresh ? L.memUsedGb ?? null : fb ? fb.ramGb : null,
      memTotalGb: round2(memTotal),
      cores: num(spec.cores, 1),
    };
    const graph = kind === 'ram'
      ? { label: 'Memory in use', unit: 'GB', max: Math.max(0.25, round2(memTotal)), points: L ? L.mem.points.slice() : [] }
      : { label: 'CPU use', unit: '%', max: 100, points: L ? L.cpu.points.slice() : [] };
    const size = kind === 'ram' ? `${num(spec.ramGb)} GB` : `${num(spec.cores)} ${num(spec.cores) === 1 ? 'core' : 'cores'}`;
    return { ...part, size, state, message, live, liveText, numbers, graph, maxPackageBytes: C.maxPackageBytes(spec) };
  }

  gpuPart(r) {
    const part = this.base(r, 'gpu');
    const [state, message] = this.commonState(r) || ['ready', 'Ready for GPU packages'];
    const L = this.live.get(r.rental_id);
    const gpuSeconds = this.packages.filter((p) => p.partId === r.rental_id).reduce((a, p) => a + num(p.gpuSeconds), 0);
    return {
      ...part,
      size: this.registry[r.rental_id]?.gpuName || '',
      state,
      message,
      live: state === 'ready' && this.watching() ? 'live' : 'off',
      liveText: state === 'ready' ? 'Shows when your packages use the GPU.' : '',
      numbers: { busyPct: part.packagesRunning > 0 ? 100 : 0, gpuSeconds: round2(gpuSeconds) },
      graph: { label: 'Busy with your packages', unit: '%', max: 100, points: L ? L.local.points.slice() : [] },
      maxPackageBytes: 0,
    };
  }

  storagePart(rows) {
    const active = rows.filter((r) => !ENDED.has(r.state));
    const use = active.length ? active : rows;
    const part = this.base(use[0], 'storage');
    const each = use.map((r) => this.base(r, 'storage'));
    part.id = 'storage';
    part.rentalIds = rows.map((r) => r.rental_id);
    part.hosts = use.map(hostName);
    part.host = joinHosts(part.hosts);
    const trusts = use.map((r) => r.host_trust).filter((t) => t !== undefined && t !== null);
    part.trust = trusts.length ? Math.min(...trusts.map(Number)) : null;
    part.rate = Math.round(each.reduce((a, b) => a + b.rate, 0) * 10000) / 10000;
    part.spent = round2(each.reduce((a, b) => a + b.spent, 0));
    part.startedAt = use.map((r) => r.started_at).filter(Boolean).sort()[0] || null;
    part.packagesDone = this.packages.filter((p) => p.partId === 'storage' && p.state === 'done').length;
    part.packagesRunning = this.packages.filter((p) => p.partId === 'storage' && p.state === 'running').length;
    const renter = this.engine.renterRole;
    const st = (renter && renter.storageState && renter.storageState()) || { files: [], usedGb: 0, quotaGb: 0 };
    const quota = num(st.quotaGb) || Math.min(...use.map((r) => num(r.spec && r.spec.gb)));
    let state;
    let message;
    if (!active.length) [state, message] = this.commonState(rows[rows.length - 1]) || ['ended', 'Stopped.'];
    else if (active.every((r) => r.state === 'requested')) [state, message] = ['requested', 'Waiting for the hosts to say yes.'];
    else if (active.every((r) => r.host?.online === false)) [state, message] = ['offline', 'The hosts went offline. Your files come back when one of them returns.'];
    else if (renter && !renter.storage) [state, message] = ['error', `Storage is not ready yet${renter.storageError ? `: ${renter.storageError}` : '.'}`];
    else if (active.some((r) => r.host?.online === false)) [state, message] = ['ready', 'One host is offline. Your other copy is safe.'];
    else [state, message] = ['ready', `Every file is kept on ${plural(active.length, 'host')}.`];
    const L = this.live.get('storage');
    const free = Math.max(0, quota - num(st.usedGb));
    return {
      ...part,
      size: `${round2(quota)} GB`,
      state,
      message,
      live: state === 'ready' && this.watching() ? 'live' : 'off',
      liveText: state === 'ready' ? `Kept on ${part.host}` : '',
      numbers: { usedGb: Math.round(num(st.usedGb) * 1e6) / 1e6, quotaGb: round2(quota), freeGb: Math.round(free * 1e6) / 1e6, files: (st.files || []).length },
      graph: { label: 'Space used', unit: 'GB', max: Math.max(1, round2(quota)), points: L ? L.local.points.slice() : [] },
      maxPackageBytes: Math.floor(free * 1e9),
    };
  }

  // ------------------------------------------------------------------ live graphs

  watching() {
    return this.started && Date.now() < this.watchUntil;
  }

  liveFor(id) {
    let L = this.live.get(id);
    if (!L) {
      L = { cpu: new Series(POINTS), mem: new Series(POINTS), local: new Series(POINTS), at: 0, stream: null, conn: null, retryAt: 0, unsupported: false };
      this.live.set(id, L);
    }
    return L;
  }

  ensureStream(id, session) {
    const L = this.liveFor(id);
    if (L.stream && L.conn === session.conn) return;
    if (L.stream) this.stopStream(id, true);
    if (Date.now() < L.retryAt) return;
    const conn = session.conn;
    L.conn = conn;
    L.stream = streamSamples(conn, {
      onSample: (s) => {
        if (L.conn !== conn) return;
        L.unsupported = false;
        L.at = s.at;
        if (s.cpuPct !== null) {
          L.cpuPct = s.cpuPct;
          L.cpu.push(s.cpuPct);
        }
        if (s.memUsedGb !== null) {
          L.memUsedGb = s.memUsedGb;
          L.memTotalGb = s.memTotalGb;
          L.mem.push(s.memUsedGb);
        }
        this.changed();
      },
      onClose: ({ samples, stopped }) => {
        if (L.conn !== conn) return;
        L.stream = null;
        L.conn = null;
        if (!stopped) {
          // no samples at all: this mini-PC can't stream them, so don't ask again every 3 seconds
          L.unsupported = !samples;
          L.retryAt = Date.now() + (samples ? 5000 : 60000);
          this.changed();
        }
      },
    });
  }

  stopStream(id, keepRetry) {
    const L = this.live.get(id);
    if (!L || !L.stream) return;
    const s = L.stream;
    L.stream = null;
    L.conn = null;
    s.stop();
    if (!keepRetry) L.retryAt = 0;
  }

  watch({ on } = {}) {
    if (on) {
      this.watchUntil = Date.now() + WATCH_LEASE_MS;
      setImmediate(() => this.tick());
    } else {
      this.watchUntil = 0;
      for (const id of [...this.live.keys()]) this.stopStream(id);
    }
    this.changed();
    return { watching: this.watching(), seconds: SAMPLE_SECONDS };
  }

  tick() {
    if (!this.started || !this.engine.user) return;
    const watching = this.watching();
    const parts = this.parts();
    let dirty = false;
    for (const part of parts) {
      if (isMini(part.kind)) {
        const s = this.session(part.id);
        if (watching && part.state === 'ready' && s && s.conn) this.ensureStream(part.id, s);
        else this.stopStream(part.id);
        if (part.state === 'ready' && s && s.conn) this.dropStale(part.id, s.conn);
      } else if (watching && part.state === 'ready') {
        const L = this.liveFor(part.id);
        L.local.push(part.kind === 'storage' ? num(part.numbers.usedGb) : num(part.numbers.busyPct));
        L.at = Date.now();
        dirty = true;
      }
    }
    for (const id of [...this.live.keys()]) {
      if (!parts.some((p) => p.id === id)) {
        this.stopStream(id);
        this.live.delete(id);
      }
    }
    this.checkRunning();
    if (dirty) this.changed();
  }

  // Packages this PC gave up on may still be running on the part (e.g. after a disconnect): stop them and free the
  // part's disk as soon as the part is reachable again.
  dropStale(partId, conn) {
    const ids = (this.stale[partId] || []).slice();
    if (!ids.length || this.dropping.has(partId)) return;
    this.dropping.add(partId);
    dropRemote(conn, ids).then((ok) => {
      if (ok) {
        this.stale[partId] = (this.stale[partId] || []).filter((x) => !ids.includes(x));
        this.saveSoon();
      }
    }).finally(() => this.dropping.delete(partId));
  }

  addStale(pkg) {
    if (!isMini(pkg.partKind) || !pkg.remoteTouched) return;
    const list = this.stale[pkg.partId] || (this.stale[pkg.partId] = []);
    if (!list.includes(pkg.id)) list.push(pkg.id);
    if (list.length > 50) list.splice(0, list.length - 50);
  }

  // ------------------------------------------------------------------ adding and removing parts

  balance() {
    return toCredits((this.engine.user || {}).credits_micro);
  }

  cashHours() {
    return round2((this.engine.user || {}).cash_hours);
  }

  async listOffers(kind, amount) {
    // Only "Share a part" offers (share_as = ram | cpu | gpu | storage); whole-PC shares stay on the Rent page.
    const rows = await this.engine.hub.rpc('list_offers', {
      p_kind: C.KINDS[kind].hubKind, p_need: C.needFor(kind, amount), p_limit: 50, p_share_as: kind,
    });
    return Array.isArray(rows) ? rows : [];
  }

  async offers(p = {}) {
    this.requireUser();
    const amount = C.checkAmount(p.kind, p.amount);
    const rows = await this.listOffers(p.kind, amount);
    const choices = C.buildChoices(p.kind, amount, rows);
    return {
      kind: p.kind, amount, ...choices, hostsFound: rows.filter((o) => o && o.prices).length,
      balance: this.balance(), cashHours: this.cashHours(),
    };
  }

  async addPart(p = {}) {
    this.requireUser();
    const kind = p.kind;
    const amount = C.checkAmount(kind, p.amount);
    const pay = p.payWith === undefined || p.payWith === null || p.payWith === '' ? 'platform' : p.payWith;
    if (pay !== 'platform' && pay !== 'cash_hours') throw C.userError('Pick credits or Bonus hours.');
    if (pay === 'cash_hours' && kind === 'storage') throw C.userError('Storage is paid with credits only.');
    const want = (Array.isArray(p.offerIds) ? p.offerIds : [p.offerId])
      .filter((x) => typeof x === 'string' && x).slice(0, kind === 'storage' ? 2 : 1);
    if (!want.length) throw C.userError('Pick a host first.');
    // RAM/CPU parts are mini-PCs and storage keeps files: the renter promises to follow the rules first (GPU parts
    // only run built-in jobs).
    let rules = null;
    if (kind !== 'gpu') {
      try {
        rules = legal.checkRules(p.agreeRules);
      } catch (e) {
        throw C.userError(e.message);
      }
    }
    const rows = await this.listOffers(kind, amount);
    const chosen = want.map((id) => rows.find((o) => o.offer_id === id && o.prices));
    if (chosen.some((o) => !o)) throw C.userError('That host is not free any more. Pick another one.');
    if (pay === 'cash_hours') {
      const no = chosen.find((o) => !o.accept_cash_hours);
      if (no) throw C.userError(`Host #${no.host} does not take Bonus hours. Pay with credits or pick another host.`);
    }
    const rentalIds = [];
    for (const o of chosen) {
      try {
        const r = await this.engine.hub.rpc('create_rental', {
          p_offer: o.offer_id,
          p_renter_device: this.engine.identity.deviceId,
          p_spec: C.specFor(kind, amount, o.available || {}),
          p_backup: false,
          p_pay_with: pay,
          p_purpose: kind,
          p_agreed_rules: rules,
        });
        rentalIds.push(r.rental_id);
        this.registry[r.rental_id] = { kind, amount, gpuName: o.gpu_name || null, at: Date.now() };
      } catch (e) {
        if (!rentalIds.length) throw e;
        this.engine.toast('warn', 'Only one host could keep a copy right now, so your files have 1 copy for now.');
      }
    }
    this.saveSoon();
    this.engine.syncNow();
    const waiting = pay === 'cash_hours';
    if (waiting) this.engine.toast('info', `Asked ${joinHosts(chosen.slice(0, rentalIds.length).map((o) => `Host #${o.host}`))}. They have 10 minutes to say yes.`);
    else if (isMini(kind)) this.engine.toast('success', `Adding your ${C.KINDS[kind].label} part. It will be ready in a minute or two.`);
    else this.engine.toast('success', `Your ${C.KINDS[kind].label} part is ready.`);
    this.changed();
    return { partId: kind === 'storage' ? 'storage' : rentalIds[0], rentalIds, state: waiting ? 'requested' : 'starting' };
  }

  async removePart({ partId } = {}) {
    this.requireUser();
    const part = this.parts().find((x) => x.id === partId);
    if (!part) throw C.userError('That part is already gone.');
    for (const id of part.rentalIds) {
      const r = this.row(id);
      // (a Cash-hours request that is still waiting is cancelled)
      if (r && (!ENDED.has(r.state) || r.state === 'requested')) await this.engine.endRental({ rentalId: id });
    }
    this.stopStream(partId);
    this.changed();
    return {};
  }

  dismissPart({ partId } = {}) {
    this.requireUser();
    const part = this.parts().find((x) => x.id === partId);
    if (!part) return {};
    if (part.state !== 'ended' && part.state !== 'declined') throw C.userError('Stop this part first.');
    for (const id of part.rentalIds) this.hidden.add(id);
    this.live.delete(partId);
    this.saveSoon();
    this.changed();
    return {};
  }

  // ------------------------------------------------------------------ picking what goes into a package

  describe(tool, files, folder) {
    let list = files;
    let bytes = 0;
    if (folder) ({ files: list, bytes } = C.walkFolder(folder));
    else for (const f of files) bytes += fs.statSync(f).size;
    const rel = folder ? list.map((f) => path.relative(folder, f)) : list.map((f) => path.basename(f));
    return {
      files: folder ? [] : list,
      folder: folder || null,
      count: list.length,
      bytes,
      names: rel.slice(0, 6),
      command: tool === 'program' ? C.suggestCommand(rel) : '',
    };
  }

  async pickFiles({ tool } = {}) {
    this.requireUser();
    const title = { video: 'Pick videos to convert', store: 'Pick files to store', zip: 'Pick files to compress' }[tool] || 'Pick files for the package';
    const files = ((await this.engine.bridge.pickFiles({ title })) || []).filter((f) => typeof f === 'string' && f);
    return this.describe(tool, files, null);
  }

  async pickFolder({ tool } = {}) {
    this.requireUser();
    const folder = await this.engine.bridge.pickFolder({ title: 'Pick a folder for the package' });
    if (!folder) return { files: [], folder: null, count: 0, bytes: 0, names: [], command: '' };
    return this.describe(tool, [], folder);
  }

  // Checks what the person picked and turns it into what goes into package 1 (throws friendly errors).
  inputsFor(tool, part, p) {
    let files = [];
    let folder = null;
    let list = [];
    let dirs = [];
    let bytes = 0;
    if (tool.input !== 'none') {
      if (tool.input === 'files-or-folder' && typeof p.folder === 'string' && p.folder) {
        folder = path.resolve(p.folder);
        let st = null;
        try {
          st = fs.statSync(folder);
        } catch {
          // reported below
        }
        if (!st || !st.isDirectory()) throw C.userError('That folder is gone. Pick it again.');
        const w = C.walkFolder(folder);
        list = w.files.map((f) => ({ local: f, rel: path.relative(folder, f).split(path.sep).join('/') }));
        dirs = w.dirs;
        bytes = w.bytes;
      } else {
        files = [...new Set((Array.isArray(p.files) ? p.files : []).filter((f) => typeof f === 'string' && f).map((f) => path.resolve(f)))];
        if (files.length > C.MAX_FILES) throw C.userError(`That is too many files (more than ${C.MAX_FILES}).`);
        for (const f of files) {
          let st;
          try {
            st = fs.statSync(f);
          } catch {
            throw C.userError(`Can't find "${path.basename(f)}". Pick it again.`);
          }
          if (!st.isFile()) throw C.userError(`"${path.basename(f)}" is a folder. Use "Pick a folder" for folders.`);
          bytes += st.size;
        }
        list = files.map((f) => ({ local: f, rel: path.basename(f) }));
      }
      if (!list.length && tool.id !== 'program') throw C.userError('Pick the files to send first.');
    }
    if (tool.id === 'video') {
      const bad = files.find((f) => !C.VIDEO_EXT.test(f));
      if (bad) throw C.userError(`"${path.basename(bad)}" is not a video. Pick video files (MP4, MOV, MKV…).`);
    }
    if (isMini(part.kind) && bytes > part.maxPackageBytes) {
      throw C.userError(`This package is ${fmtBytes(bytes)}, but this part can take up to ${fmtBytes(part.maxPackageBytes)}. Pick fewer files.`);
    }
    if (part.kind === 'storage' && bytes > part.maxPackageBytes) {
      throw C.userError(`This package is ${fmtBytes(bytes)}, but your storage has ${fmtBytes(part.maxPackageBytes)} free.`);
    }
    const rels = list.map((f) => f.rel);
    let userCommand = '';
    if (tool.id === 'program') {
      userCommand = String(p.command || '').trim() || C.suggestCommand(rels);
      if (!userCommand) throw C.userError('Type the command to run, for example: python3 main.py');
      if (userCommand.length > 2000 || userCommand.includes('\0')) throw C.userError('That command is too long.');
    }
    const name = this.packageName(tool, files, folder, userCommand, rels);
    let command = '';
    if (tool.id === 'program') command = `export PYTHONUNBUFFERED=1; ${userCommand}`;
    else if (tool.id === 'video' || tool.id === 'zip') {
      const stem = name.replace(/ \+ \d+ more$/, '').replace(/\.[A-Za-z0-9]{1,5}$/, '');
      command = C.commandFor(tool.id, { zipName: `${C.safeName(stem)}.zip` });
    }
    return { files, folder, list, dirs, count: list.length, bytes, userCommand, command, name };
  }

  packageName(tool, files, folder, command, rels) {
    const more = (list) => (list.length > 1 ? `${path.basename(list[0])} + ${list.length - 1} more` : path.basename(list[0] || ''));
    if (tool.input === 'none') return tool.label;
    if (tool.id === 'program') {
      const m = /(?:^|\s)'?([^\s']+\.(?:py|sh|js|R|rb|pl))'?/.exec(command);
      if (m && rels.includes(m[1])) return path.posix.basename(m[1]);
      if (folder) return path.basename(folder);
      if (files.length) return more(files);
      return command.split(/\s+/)[0] || tool.label;
    }
    if (folder) return path.basename(folder);
    return more(files) || tool.label;
  }

  // ------------------------------------------------------------------ packages

  async send(p = {}) {
    this.requireUser();
    const tool = C.toolById(p.tool);
    if (!tool) throw C.userError('Pick what the package should do.');
    const part = this.parts().find((x) => x.id === p.partId);
    if (!part) throw C.userError('Pick a part to send the package to.');
    if (!tool.parts.includes(part.kind)) {
      const need = tool.parts.map((k) => C.KINDS[k].label).join(' or ');
      throw C.userError(`${tool.label} needs a ${need} part.`);
    }
    if (part.state !== 'ready') {
      if (part.state === 'offline') throw C.userError(`${part.host} is offline right now. Try again when it is back.`);
      if (part.state === 'requested') throw C.userError('The host has not said yes yet.');
      if (part.state === 'ended' || part.state === 'declined') throw C.userError('That part is stopped. Add a new part first.');
      throw C.userError('This part is not ready yet. Wait until it says Ready.');
    }
    const inputs = this.inputsFor(tool, part, p);
    const pkg = this.newPackage(tool, part, inputs);
    this.runOne(pkg, inputs);
    return { packageId: pkg.id };
  }

  resultsRoot() {
    return this.settings.resultsFolder || this.engine.config?.resultsDir || path.join(os.homedir(), 'Documents', 'FastCompute', 'Results');
  }

  newResultFolder(name) {
    const root = this.resultsRoot();
    fs.mkdirSync(root, { recursive: true });
    const dir = C.resultFolder(root, name);
    fs.mkdirSync(dir, { recursive: true }); // reserves the name; removed again if nothing comes back
    return dir;
  }

  newPackage(tool, part, inputs) {
    const pkg = {
      id: newId(6),
      name: inputs.name,
      tool: tool.id,
      partId: part.id,
      partKind: part.kind,
      host: part.host,
      rentalId: part.rentalIds[0],
      inputs: { files: inputs.files, folder: inputs.folder, command: inputs.userCommand },
      command: inputs.command,
      bytes: inputs.bytes,
      fileCount: inputs.count,
      state: 'running',
      step: 'packing',
      failedStep: null,
      details: {},
      progress: null,
      message: 'Packing…',
      resultPath: tool.id === 'store' ? null : this.newResultFolder(inputs.name),
      startedAt: new Date().toISOString(),
      endedAt: null,
      exitCode: null,
      gpuSeconds: 0,
      copies: 0,
      packageBytes: { in: 0, out: 0 },
      stored: null,
      fetch: false,
      log: '',
      lastActivity: Date.now(),
    };
    this.packages.unshift(pkg);
    // keep the list short: drop the oldest finished packages (never a running one)
    for (let i = this.packages.length - 1; this.packages.length > MAX_PACKAGES && i >= 0; i -= 1) {
      if (this.packages[i].state !== 'running') this.packages.splice(i, 1);
    }
    this.saveSoon();
    this.changed();
    return pkg;
  }

  async runOne(pkg, inputs) {
    try {
      if (pkg.partKind === 'gpu') await this.runGpu(pkg);
      else if (pkg.partKind === 'storage') await this.runStore(pkg, inputs);
      else await this.runMini(pkg, inputs);
    } catch (e) {
      if (pkg.state === 'running') this.log(`package ${pkg.id}: ${e.message}`);
      this.failOrOffline(pkg, e);
    }
  }

  setStep(pkg, step, message, progress = null) {
    if (pkg.state !== 'running') return;
    pkg.step = step;
    if (message !== undefined) pkg.message = message;
    pkg.progress = progress === null || progress === undefined ? null : Math.max(0, Math.min(100, Math.round(progress)));
    pkg.lastActivity = Date.now();
    this.changed();
  }

  output(pkg, text) {
    if (pkg.state !== 'running') return;
    pkg.lastActivity = Date.now();
    pkg.log = (pkg.log + text).slice(-LOG_TAIL);
    this.engine.emit('computer.output', { packageId: pkg.id, data: text });
    this.changed();
  }

  finish(pkg, state, message, failedStep) {
    if (pkg.state !== 'running') return false;
    pkg.state = state;
    pkg.message = message;
    pkg.endedAt = new Date().toISOString();
    pkg.progress = null;
    if (failedStep) pkg.failedStep = failedStep;
    if (state === 'done') {
      pkg.step = pkg.partKind === 'storage' && !pkg.fetch ? 'stored' : 'saved';
    } else {
      this.tidyResultFolder(pkg);
      if (!pkg.remoteCleaned) this.addStale(pkg);
    }
    pkg.conn = null;
    this.logPackage(pkg, pkg.fetch && state === 'done' ? 'fetched' : state, state === 'done' ? pkg.packageBytes.out || pkg.packageBytes.in : pkg.packageBytes.out);
    this.saveSoon();
    this.changed();
    return true;
  }

  // Why a package's part can't finish it right now: 'ended' | 'offline' | null
  partTrouble(pkg) {
    const rows = this.rowsForPart(pkg.partId);
    if (!rows.length || rows.every((r) => ENDED.has(r.state))) return 'ended';
    if (rows.filter((r) => !ENDED.has(r.state)).every((r) => r.host?.online === false)) return 'offline';
    if (isMini(pkg.partKind)) {
      const s = this.session(pkg.partId);
      if (!s || s.closed || !s.conn || (pkg.conn && s.conn !== pkg.conn)) return 'offline';
    }
    return null;
  }

  failOrOffline(pkg, err) {
    if (pkg.state !== 'running') return;
    const why = err && err.user ? null : this.partTrouble(pkg);
    if (why === 'ended') this.finish(pkg, 'failed', 'This part was stopped, so the package could not finish. Your files are safe on your PC.');
    else if (why === 'offline' || (err && err.offline)) this.finish(pkg, 'offline', `${pkg.host} went offline. Your files are safe on your PC.`);
    else this.finish(pkg, 'failed', friendly(err));
  }

  // Runs every 3 s: a package whose part went away stops waiting. Mini-PC packages watch their SSH connection
  // (it ends at once when the host shuts down, and ssh keepalives end a dead one within about 2 minutes), so the
  // hub's "offline" alone does not stop a job that is still computing.
  checkRunning() {
    const now = Date.now();
    for (const pkg of this.packages) {
      if (pkg.state !== 'running' || pkg.partKind === 'storage') continue;
      const why = this.partTrouble(pkg);
      if (why === 'ended') {
        this.finish(pkg, 'failed', 'This part was stopped, so the package could not finish. Your files are safe on your PC.');
      } else if (why === 'offline') {
        if (isMini(pkg.partKind)) {
          const s = this.session(pkg.partId);
          const connGone = !!pkg.conn && (!s || s.closed || s.conn !== pkg.conn);
          if (connGone) this.finish(pkg, 'offline', `${pkg.host} went offline. Your files are safe on your PC.`);
        } else if (now - pkg.lastActivity > HUB_OFFLINE_GRACE_MS) {
          this.finish(pkg, 'offline', `${pkg.host} went offline. Your files are safe on your PC.`);
        }
      }
    }
  }

  tidyResultFolder(pkg) {
    if (!pkg.resultPath) return;
    try {
      if (fs.existsSync(pkg.resultPath) && fs.readdirSync(pkg.resultPath).length === 0) {
        fs.rmdirSync(pkg.resultPath);
        pkg.resultPath = null;
      }
    } catch {
      // leave it
    }
  }

  // Which programs a part's mini-PC has (asked once per mini-PC). null = could not tell (the run itself will say).
  async programsOn(partId, session) {
    const r = this.row(partId);
    const key = `${partId}:${r ? r.epoch : 0}`;
    if (this.programs.has(key)) return this.programs.get(key);
    const { out } = await execText(session.conn, C.CHECK_COMMAND, CHECK_TIMEOUT_MS);
    const have = C.parseCheck(out);
    if (have) this.programs.set(key, have);
    return have;
  }

  // RAM / CPU part: one package there, one package back (./remote.js).
  async runMini(pkg, inputs) {
    const session = this.session(pkg.partId);
    if (!session || session.state !== 'ready' || !session.conn) throw offlineError(pkg.host);
    const conn = session.conn;
    pkg.conn = conn;
    this.setStep(pkg, 'packing', 'Checking that the part can do this…');
    const have = await this.programsOn(pkg.partId, session);
    const missing = C.missingProgram(C.requiredPrograms(pkg.tool), have);
    if (missing) throw C.userError(missing);
    if (pkg.state !== 'running') return;
    if (session.conn !== conn) throw offlineError(pkg.host);
    const staleIds = (this.stale[pkg.partId] || []).slice();
    const res = await runPackage({
      conn,
      id: pkg.id,
      tool: pkg.tool,
      command: pkg.command,
      files: inputs.list,
      dirs: inputs.dirs,
      dest: pkg.resultPath,
      tempDir: path.join(this.tempRoot(), pkg.id),
      staleIds,
      onStep: (step, info) => this.onMiniStep(pkg, step, info),
      onOutput: (text) => this.output(pkg, text),
      shouldStop: () => pkg.state !== 'running',
    });
    if (staleIds.length) {
      this.stale[pkg.partId] = (this.stale[pkg.partId] || []).filter((x) => !staleIds.includes(x));
    }
    pkg.remoteCleaned = true;
    if (pkg.state !== 'running') return;
    pkg.exitCode = res.exitCode;
    pkg.packageBytes.out = res.out.bytes;
    pkg.details.computing = seconds(res.seconds);
    pkg.details['packing-results'] = packDetail(res.out.files, res.out.bytes);
    pkg.details.receiving = fmtBytes(res.out.bytes);
    pkg.details.unpacking = plural(res.files.length, 'file');
    this.writeOutput(pkg, res);
    const skipped = res.skipped.length ? ` ${plural(res.skipped.length, 'file')} could not come back (see output.txt).` : '';
    if (res.exitCode === 0) {
      const n = res.files.length;
      this.finish(pkg, 'done', `${n ? `Done! ${plural(n, 'file')} came back.` : 'Done!'}${skipped}`);
    } else {
      const what = pkg.tool === 'program' ? 'Your program stopped with an error' : 'It stopped with an error';
      pkg.step = 'saved';
      this.finish(pkg, 'failed', `${what} (code ${res.exitCode}). See output.txt in the result folder.${skipped}`, 'computing');
    }
  }

  onMiniStep(pkg, step, info) {
    if (pkg.state !== 'running') return;
    if (step === 'packing') {
      const p = pct(info.done, info.total);
      this.setStep(pkg, 'packing', `Packing ${plural(info.files, 'file')} into 1 package…${p === null ? '' : ` ${Math.round(p)}%`}`, p);
    } else if (step === 'sending') {
      const pk = info.package;
      pkg.remoteTouched = true;
      pkg.packageBytes.in = pk.bytes;
      pkg.details.packing = packDetail(pk.files, pk.bytes);
      pkg.details.sending = fmtBytes(pk.bytes);
      this.setStep(pkg, 'sending', `Sending the package (encrypted)… ${fmtBytes(info.sent)} of ${fmtBytes(info.total)}`, pct(info.sent, info.total));
    } else if (step === 'opening') {
      this.logPackage(pkg, 'sent', pkg.packageBytes.in);
      this.setStep(pkg, 'opening', `Checking and opening the package on ${pkg.host}…`);
    } else if (step === 'computing') {
      pkg.computeStart = Date.now();
      this.setStep(pkg, 'computing', `Computing on ${pkg.host}…`);
    } else if (step === 'packing-results') {
      if (pkg.computeStart) pkg.details.computing = seconds((Date.now() - pkg.computeStart) / 1000);
      this.setStep(pkg, 'packing-results', 'Packing the results into 1 package…');
    } else if (step === 'receiving') {
      pkg.details['packing-results'] = `1 package, ${fmtBytes(info.total)}`;
      this.setStep(pkg, 'receiving', `Bringing the results back… ${fmtBytes(info.got)} of ${fmtBytes(info.total)}`, pct(info.got, info.total));
    } else if (step === 'unpacking') {
      const p = pct(info.done, info.total);
      this.setStep(pkg, 'unpacking', 'Checking and unpacking the results…', p);
    }
  }

  // output.txt next to the results: everything the job printed (last 64 KB) and files that could not come back.
  writeOutput(pkg, res) {
    if (!pkg.resultPath) return;
    let text = String(pkg.log || res.outputTail || '');
    if (res.skipped && res.skipped.length) {
      text += `\n\n--- ${plural(res.skipped.length, 'file')} could not come back ---\n${res.skipped.map((s) => `${s.path}: ${s.why}`).join('\n')}\n`;
    }
    if (!text) return;
    const taken = new Set((res.files || []).map((f) => f.path.toLowerCase()));
    const name = taken.has('output.txt') ? 'output (FastCompute).txt' : 'output.txt';
    try {
      fs.mkdirSync(pkg.resultPath, { recursive: true });
      fs.writeFileSync(path.join(pkg.resultPath, name), text);
    } catch (e) {
      this.log(`output.txt: ${e.message}`);
    }
  }

  // GPU part: the job is one small request and the answer comes back as one message.
  async runGpu(pkg) {
    const r = this.row(pkg.partId);
    if (!r || ENDED.has(r.state)) throw C.userError('This part was stopped. Add a new GPU part first.');
    if (r.host?.online === false) throw offlineError(pkg.host);
    const demo = pkg.tool === 'gpu-render' ? 'fractal' : 'speedtest';
    pkg.details.packing = '1 GPU job \u2192 1 package';
    this.setStep(pkg, 'sending', 'Sending the package (encrypted)…');
    const { GpuClient } = require('../gpu/client');
    const client = new GpuClient({
      openTunnel: async (rental, purpose) => {
        const stream = await this.engine.renterRole.openTunnel(rental, purpose);
        this.logPackage(pkg, 'sent', 0);
        this.setStep(pkg, 'computing', `Computing on ${pkg.host}…`);
        return stream;
      },
      log: (l) => this.log(`${pkg.id}: ${l}`),
    });
    const started = Date.now();
    const res = await client.run(r, demo);
    if (pkg.state !== 'running') return;
    const imageBytes = res.image ? Buffer.byteLength(res.image) : 0;
    pkg.packageBytes.out = imageBytes + Buffer.byteLength(String(res.text || ''));
    pkg.details.computing = seconds((Date.now() - started) / 1000);
    pkg.details.receiving = fmtBytes(pkg.packageBytes.out);
    this.setStep(pkg, 'receiving', 'Bringing the results back…');
    fs.mkdirSync(pkg.resultPath, { recursive: true });
    if (res.image) fs.writeFileSync(path.join(pkg.resultPath, 'render.png'), Buffer.from(res.image.slice(res.image.indexOf(',') + 1), 'base64'));
    const gs = num(res.gpuSeconds);
    fs.writeFileSync(path.join(pkg.resultPath, 'result.txt'), [
      res.text, '', `GPU time: ${gs.toFixed(2)} seconds`, `Host: ${pkg.host}`, `Finished: ${new Date().toISOString()}`, '',
    ].join('\r\n'));
    pkg.gpuSeconds = gs;
    this.finish(pkg, 'done', res.text);
  }

  // Storage part: the files go to storage as ONE package (locked and kept on 2 hosts); "Get files back" opens it.
  async runStore(pkg, inputs) {
    const renter = this.engine.renterRole;
    if (!renter || !renter.storage) throw C.userError('Storage is not ready yet.');
    const temp = path.join(this.tempRoot(), pkg.id);
    const stem = C.safeName(pkg.name.replace(/\.[A-Za-z0-9]{1,5}( \+ \d+ more)?$/, '$1'));
    const file = path.join(temp, `${stem}.tar.gz`);
    try {
      const made = await createPackage({
        out: file,
        files: inputs.list.map((f) => ({ local: f.local, rel: `files/${f.rel}` })),
        after: (done) => [{
          name: 'job.json',
          data: JSON.stringify({
            v: 1, tool: 'store', created: new Date().toISOString(),
            files: done.map((f) => ({ path: f.path.replace(/^files\//, ''), size: f.size, sha256: f.sha256 })),
          }, null, 1),
        }],
        onProgress: (done, total) => {
          const p = pct(done, total);
          this.setStep(pkg, 'packing', `Packing ${plural(inputs.count, 'file')} into 1 package…${p === null ? '' : ` ${Math.round(p)}%`}`, p);
        },
      });
      pkg.packageBytes.in = made.bytes;
      pkg.details.packing = packDetail(inputs.count, made.bytes);
      pkg.details.sending = fmtBytes(made.bytes);
      if (pkg.state !== 'running') return;
      const before = new Set(renter.storageState().files.map((f) => f.id));
      this.setStep(pkg, 'sending', 'Locking and sending the package…', 0);
      await renter.uploadFiles([file]);
      this.logPackage(pkg, 'sent', made.bytes);
      const entry = renter.storageState().files.find((f) => !before.has(f.id) && f.name === path.basename(file));
      if (!entry) throw C.userError('The package did not reach your storage. Try again.');
      for (;;) {
        if (pkg.state !== 'running') return;
        const f = renter.storageState().files.find((x) => x.id === entry.id);
        if (!f) throw C.userError('The package was removed while it was being stored.');
        if (f.error) throw C.userError(f.error);
        if (f.progress === undefined) {
          pkg.copies = num(f.copies);
          pkg.stored = { fileId: f.id, name: f.name, sha256: made.sha256, bytes: made.bytes, files: inputs.count };
          pkg.details.stored = `${f.name} in your storage`;
          const n = pkg.copies;
          this.finish(pkg, 'done', `${n ? `Kept safe on ${plural(n, 'host')}.` : 'Stored.'} Get the files back any time.`);
          return;
        }
        this.setStep(pkg, 'sending', `Locking and sending the package… ${Math.round(num(f.progress))}%`, f.progress);
        await sleep(500);
      }
    } finally {
      await fsp.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  }

  // Brings a stored package back as one file, checks it and opens it into a new result folder.
  async fetch({ packageId } = {}) {
    this.requireUser();
    const pkg = this.packages.find((x) => x.id === packageId);
    if (!pkg || pkg.partKind !== 'storage' || !pkg.stored) throw C.userError('That package is not in your storage.');
    if (pkg.state === 'running') throw C.userError('That package is busy right now.');
    const storage = this.engine.renterRole?.storage;
    if (!storage) throw C.userError('Storage is not ready yet.');
    const entry = storage.state().files.find((f) => f.id === pkg.stored.fileId);
    if (!entry) throw C.userError('That package is not in your storage any more.');
    Object.assign(pkg, {
      state: 'running', fetch: true, step: 'receiving', failedStep: null, progress: 0, endedAt: null,
      message: 'Bringing the package back…', resultPath: this.newResultFolder(pkg.name), lastActivity: Date.now(),
    });
    delete pkg.details.receiving;
    delete pkg.details.unpacking;
    this.changed();
    this.runFetch(pkg).catch((e) => {
      if (pkg.state === 'running') this.log(`fetch ${pkg.id}: ${e.message}`);
      this.finish(pkg, 'failed', friendly(e));
    });
    return { packageId: pkg.id };
  }

  async runFetch(pkg) {
    const storage = this.engine.renterRole.storage;
    const temp = path.join(this.tempRoot(), `${pkg.id}-back`);
    const file = path.join(temp, 'package.tar.gz');
    await fsp.mkdir(temp, { recursive: true });
    const timer = setInterval(() => {
      const f = storage.state().files.find((x) => x.id === pkg.stored.fileId);
      if (f && f.progress !== undefined) this.setStep(pkg, 'receiving', `Bringing the package back… ${Math.round(num(f.progress))}%`, f.progress);
    }, 500);
    try {
      await storage.download(pkg.stored.fileId, file);
      clearInterval(timer);
      if (pkg.state !== 'running') return;
      pkg.details.receiving = fmtBytes(pkg.stored.bytes);
      if ((await sha256File(file)) !== pkg.stored.sha256) throw packageError('The package came back damaged. Try again.', 'damaged');
      this.setStep(pkg, 'unpacking', 'Checking and unpacking your files…');
      const opened = await openPackage(file, pkg.resultPath, {
        strip: 'files/',
        keep: { 'job.json': 8 * 1024 * 1024 },
        maxBytes: unpackLimit(pkg.stored.bytes),
        onProgress: (done, total) => this.setStep(pkg, 'unpacking', 'Checking and unpacking your files…', pct(done, total)),
        verify: ({ meta, files }) => {
          let list = [];
          try {
            list = JSON.parse(meta['job.json'].toString('utf8')).files || [];
          } catch {
            throw packageError('The package has no readable list of its files.', 'damaged');
          }
          const want = new Map(list.map((f) => [String(f.path), f]));
          const ok = files.length === want.size && files.every((f) => want.get(f.path)?.sha256 === f.sha256);
          if (!ok) throw packageError('The package does not match its own list. It may be damaged.', 'damaged');
        },
      });
      pkg.packageBytes.out = pkg.stored.bytes;
      pkg.details.unpacking = plural(opened.files.length, 'file');
      this.finish(pkg, 'done', `Your files are back: ${plural(opened.files.length, 'file')}.`);
    } finally {
      clearInterval(timer);
      await fsp.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  }

  async retry({ packageId } = {}) {
    this.requireUser();
    const old = this.packages.find((x) => x.id === packageId);
    if (!old) throw C.userError('That package is gone.');
    if (old.state === 'running') throw C.userError('That package is still running.');
    if (old.partKind === 'storage' && old.stored) return this.fetch({ packageId });
    const res = await this.send({ tool: old.tool, partId: old.partId, files: old.inputs.files, folder: old.inputs.folder, command: old.inputs.command });
    this.packages = this.packages.filter((x) => x !== old);
    this.saveSoon();
    this.changed();
    return res;
  }

  removePackage({ packageId } = {}) {
    const pkg = this.packages.find((x) => x.id === packageId);
    if (!pkg) return {};
    if (pkg.state === 'running') throw C.userError('Wait until the package is finished.');
    this.packages = this.packages.filter((x) => x !== pkg);
    this.saveSoon();
    this.changed();
    return {};
  }

  async openResult({ packageId } = {}) {
    const pkg = this.packages.find((x) => x.id === packageId);
    if (!pkg || !pkg.resultPath || !fs.existsSync(pkg.resultPath)) throw C.userError('This package has no result folder.');
    await this.engine.bridge.openPath(pkg.resultPath);
    return {};
  }

  async openResultsFolder() {
    const dir = this.resultsRoot();
    fs.mkdirSync(dir, { recursive: true });
    await this.engine.bridge.openPath(dir);
    return {};
  }

  async chooseResultsFolder() {
    this.requireUser();
    const folder = await this.engine.bridge.pickFolder({ title: 'Where should result packages go?' });
    if (!folder) return { folder: null };
    this.settings.resultsFolder = path.resolve(folder);
    this.saveSoon();
    this.changed();
    return { folder: this.settings.resultsFolder };
  }

  // Sizes and times only (never file contents or names), best effort: lets the hub monitor packages.
  logPackage(pkg, state, bytes = 0) {
    const hub = this.engine.hub;
    if (!hub || !this.engine.user || !pkg.rentalId) return;
    const key = `${pkg.id}:${state}:${pkg.fetch ? 1 : 0}`;
    if (this.logged.has(key)) return;
    this.logged.add(key);
    const end = pkg.endedAt ? Date.parse(pkg.endedAt) : Date.now();
    const secs = Math.max(0, Math.round((end - Date.parse(pkg.startedAt)) / 100) / 10);
    Promise.resolve()
      .then(() => hub.rpc('log_package', {
        p_rental: pkg.rentalId,
        p_package_id: pkg.id,
        p_tool: pkg.tool,
        p_state: state,
        p_bytes: Math.round(num(bytes)),
        p_seconds: state === 'sent' ? 0 : secs,
      }))
      .catch((e) => {
        const msg = String(e && e.message).slice(0, 80);
        if (!this.logged.has(`err:${msg}`)) {
          this.logged.add(`err:${msg}`);
          this.log(`log_package: ${msg}`);
        }
      });
  }

  // ------------------------------------------------------------------ UI

  uiPackage(p) {
    const flow = FLOWS[flowOf(p)];
    const at = Math.max(0, flow.indexOf(p.step));
    const failedAt = p.failedStep && flow.includes(p.failedStep) ? flow.indexOf(p.failedStep) : at;
    const details = p.details || {};
    const label = (id) => ({
      packing: 'Packing',
      sending: 'Sending package (encrypted)',
      opening: `Opening on ${p.host}`,
      computing: p.partKind === 'gpu' ? `Computing on ${p.host}` : 'Computing',
      'packing-results': 'Packing results',
      receiving: p.partKind === 'storage' ? 'Bringing the package back' : 'Bringing results back',
      unpacking: 'Unpacking',
      saved: p.resultPath ? `Saved to ${path.basename(p.resultPath)}` : 'Saved on your PC',
      stored: p.copies ? `Kept on ${plural(p.copies, 'host')}` : 'Kept safe',
    })[id];
    const steps = flow.map((id, i) => {
      let state = 'waiting';
      if (p.state === 'done') state = i <= at ? 'done' : 'waiting';
      else if (p.state === 'running') state = i < at ? 'done' : i === at ? 'active' : 'waiting';
      else if (i === failedAt) state = 'failed';
      else if (i <= at) state = 'done';
      return { id, label: label(id), detail: String(details[id] || ''), state };
    });
    const tool = C.toolById(p.tool);
    const inputs = p.inputs || {};
    return {
      id: p.id,
      name: p.name,
      tool: p.tool,
      toolLabel: tool ? tool.label : p.tool,
      partId: p.partId,
      partKind: p.partKind,
      host: p.host,
      state: p.state,
      steps,
      progress: p.state === 'running' ? p.progress ?? null : null,
      message: p.message,
      bytes: num(p.bytes),
      files: num(p.fileCount),
      packageBytes: { in: num(p.packageBytes?.in), out: num(p.packageBytes?.out) },
      resultPath: p.resultPath || null,
      startedAt: p.startedAt,
      endedAt: p.endedAt || null,
      exitCode: p.exitCode ?? null,
      output: String(p.log || '').slice(-2000),
      canRetry: p.state === 'failed' || p.state === 'offline',
      canFetch: p.partKind === 'storage' && !!p.stored && p.state === 'done',
      inputs: { files: [...(inputs.files || [])], folder: inputs.folder || null, command: inputs.command || '' },
    };
  }

  state() {
    const base = { note: NOTE, resultsFolder: this.resultsRoot(), tools: TOOLS_UI, kinds: KINDS_UI, sampleSeconds: SAMPLE_SECONDS };
    if (!this.started || !this.engine.user) return { ...base, ready: false, watching: false, parts: [], packages: [] };
    const parts = this.parts().map(({ createdAt, ...rest }) => rest);
    return { ...base, ready: true, watching: this.watching(), parts, packages: this.packages.map((p) => this.uiPackage(p)) };
  }

  handles(method) {
    return Object.prototype.hasOwnProperty.call(METHODS, method);
  }

  async call(method, params = {}) {
    const p = params && typeof params === 'object' ? params : {};
    switch (method) {
      case 'computer.offers': return this.offers(p);
      case 'computer.addPart': return this.addPart(p);
      case 'computer.removePart': return this.removePart(p);
      case 'computer.dismissPart': return this.dismissPart(p);
      case 'computer.watch': return this.watch(p);
      case 'computer.pickFiles': return this.pickFiles(p);
      case 'computer.pickFolder': return this.pickFolder(p);
      case 'computer.send': return this.send(p);
      case 'computer.retry': return this.retry(p);
      case 'computer.fetch': return this.fetch(p);
      case 'computer.removePackage': return this.removePackage(p);
      case 'computer.openResult': return this.openResult(p);
      case 'computer.openResultsFolder': return this.openResultsFolder();
      case 'computer.chooseResultsFolder': return this.chooseResultsFolder();
      default: throw new Error(`unknown method ${method}`);
    }
  }
}

module.exports = { PackagesRole, hostUsage, execText };
