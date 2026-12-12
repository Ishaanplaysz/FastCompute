'use strict';
// Renter side: reaches the mini-PCs, storage and GPUs this user rents through encrypted tunnels (Tor or
// direct), unlocks the mini-PC's private disk with a key that only this PC knows, and runs terminals.
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { Client } = require('ssh2');
const { every, newId, sleep, toCredits, clamp } = require('../util');
const { ENDED, uiSpec, friendly, openTunnel } = require('./common');

// The Ubuntu desktops (engine/roles/host.js DESKTOPS): 'ubuntu' = 24.04, 'ubuntu2604' = 26.04, 'ubuntu2610' = 26.10.
const DESKTOP_OSES = ['ubuntu', 'ubuntu2604', 'ubuntu2610'];
const isDesktop = (os) => DESKTOP_OSES.includes(os);
const LOGIN_USER = 'fc';
// The rented PC's password (made on THIS PC for every rental): 3 groups of 4 letters and digits that are easy to read
// and type (no 0/o, 1/l/i), e.g. "k7pm-3xqd-9rtw". About 62 bits.
const PASS_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
function newPassword() {
  const groups = [];
  for (let g = 0; g < 3; g++) {
    let s = '';
    for (let i = 0; i < 4; i++) s += PASS_CHARS[crypto.randomInt(PASS_CHARS.length)];
    groups.push(s);
  }
  return groups.join('-');
}

// Hub v14 use check: how often the renter's app tells the hub how much CPU its own mini-PC used.
const USE_CHECK_MS = 5 * 60 * 1000;

// The busy CPU time in /proc/stat's first line, in seconds (USER_HZ = 100): user, nice, system, irq, softirq and steal
// (guest time is already inside user; idle and iowait are not busy). Null when it can't be read.
function busySeconds(procStat) {
  const m = /^cpu\s+(.+)$/m.exec(String(procStat || ''));
  if (!m) return null;
  const f = m[1].trim().split(/\s+/).map(Number);
  if (f.length < 4 || f.some((x) => !Number.isFinite(x))) return null;
  return ((f[0] || 0) + (f[1] || 0) + (f[2] || 0) + (f[5] || 0) + (f[6] || 0) + (f[7] || 0)) / 100;
}

const END_TEXT = {
  renter_stopped: 'You stopped it.',
  renter_canceled: 'You canceled the request.',
  host_lost: 'The host went offline for too long.',
  host_stopped: 'The host stopped sharing.',
  host_left: 'The host stopped sharing (they told you before).',
  out_of_credit: 'Stopped: out of credits.',
  host_denied: 'The host said no. Try another host.',
  request_expired: 'The host did not answer in time. Try another host.',
  cash_removed: 'Stopped: it was paid with Cash credits, and Cash credits were removed.',
};

// What a renter sees when their host gave notice.
function leavingText(r) {
  const at = new Date(r.quit_at);
  const time = Number.isNaN(at.getTime()) ? 'soon' : `at ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  if (r.has_standby) return `The host is leaving ${time}. Your mini-PC will move to another PC by itself. Save your work before then.`;
  if (r.kind === 'storage') return `The host is leaving ${time}. Download the files you want to keep before then.`;
  return `The host is leaving ${time}. This rental ends then.`;
}

// The start progress bar of a mini-PC (state.rentals[].start), from what its host last answered (engine/roles/host.js).
const START = {
  asking: { pct: 5, step: 'asking', text: 'Asking the host' },
  disk: { pct: 20, step: 'disk', text: 'Making your disk' },
  booting: { pct: 70, step: 'booting', text: 'Starting' },
  connecting: { pct: 95, step: 'connecting', text: 'Connecting' },
};
function startStep(hostText) {
  const t = String(hostText || '');
  if (/Ubuntu desktop ready/i.test(t)) {
    const m = /(\d{1,3})\s*%/.exec(t); // the host's real progress while it makes the Ubuntu desktop (one time)
    const p = Math.min(100, m ? Number(m[1]) : 0);
    return {
      pct: 20 + Math.round(p * 0.4), step: 'image', text: 'Getting Ubuntu ready',
      prep: { what: 'ubuntu', pct: p, label: 'Getting Ubuntu ready', detail: '' },
    };
  }
  if (/Getting the mini-PC ready|Preparing mini-PCs/i.test(t)) return { ...START.disk };
  if (/Starting the mini-PC|Restarting the mini-PC|still starting/i.test(t)) return { ...START.booting };
  return { ...START.asking };
}

// The live start progress a host sends every second on the boot screen tunnel (host.js streamConsole, framed). The
// host is not trusted: only known words and plain short text are kept.
const LIVE_STATES = ['preparing', 'booting', 'running', 'error'];
const PREP_STEPS = ['download', 'setup', 'pack', 'check'];
const LIVE_FRESH_MS = 8000;
const shortText = (v, max) => cleanConsoleLine(typeof v === 'string' ? v : '').slice(0, max);
function cleanLive(p) {
  if (!p || typeof p !== 'object') return null;
  const prep = p.prep && typeof p.prep === 'object' ? {
    what: p.prep.what === 'small' ? 'small' : 'ubuntu',
    // the Ubuntu's name ("Ubuntu 26.04", hosts from V0.0.1.9): only that kind of text
    ...(typeof p.prep.name === 'string' && /^Ubuntu \d{2}\.\d{2}$/.test(p.prep.name) ? { name: p.prep.name } : {}),
    pct: Math.max(0, Math.min(100, Math.round((Number(p.prep.pct) || 0) * 10) / 10)),
    step: PREP_STEPS.includes(p.prep.step) ? p.prep.step : 'setup',
    label: shortText(p.prep.label, 60),
    detail: shortText(p.prep.detail, 120),
  } : null;
  return {
    state: LIVE_STATES.includes(p.state) ? p.state : null,
    os: isDesktop(p.os) ? p.os : 'terminal',
    text: shortText(p.text, 300),
    prep,
  };
}

// The "Starting your computer" window shows a starting mini-PC's screen: the text it prints while it boots (its serial
// console, sent by the host). The host is not trusted: only plain text lines are kept (no colour codes or other control
// characters), at most CONSOLE_LINES lines of at most CONSOLE_LINE_CHARS characters.
const CONSOLE_LINES = 400;
const CONSOLE_LINE_CHARS = 500;
const CONSOLE_IDLE_MS = 30000; // no window asked for the screen this long: close its tunnel and forget the text
const CONSOLE_RETRY_MS = 3000;

function cleanConsoleLine(raw, partial = false) {
  let t = String(raw);
  // A sequence cut in half at the end of what came so far: the rest comes later.
  if (partial) t = t.replace(/\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*|[P^_X][^\x1b]*|[ -/]*)$/, '');
  t = t
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC (window titles, links)
    .replace(/\x1b[P^_X][^\x1b]*\x1b\\/g, '') // DCS, PM, APC, SOS strings
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '') // CSI (colours, cursor moves)
    .replace(/\x1b[ -/]*[0-~]/g, ''); // other escapes
  // A carriage return starts the line again (progress counters): keep what was written last.
  const parts = t.split('\r').filter((p) => p.length);
  t = parts.length ? parts[parts.length - 1] : '';
  // Other control characters (tab stays), C1 controls and direction overrides.
  t = t.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  return t.length > CONSOLE_LINE_CHARS ? t.slice(0, CONSOLE_LINE_CHARS) : t;
}

// Collects a console stream (bytes or text) into clean lines, keeping the last `max`.
class ConsoleText {
  constructor(max = CONSOLE_LINES) {
    this.max = max;
    this.lines = [];
    this.partial = '';
    this.decoder = new StringDecoder('utf8');
  }

  write(chunk) {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const parts = (this.partial + text).split('\n');
    this.partial = parts.pop();
    // A very long line without an end: show it as it is instead of growing forever.
    if (this.partial.length > CONSOLE_LINE_CHARS * 8) {
      parts.push(this.partial);
      this.partial = '';
    }
    for (const p of parts) this.lines.push(cleanConsoleLine(p));
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
  }

  snapshot() {
    const tail = cleanConsoleLine(this.partial, true);
    return (tail ? [...this.lines, tail] : this.lines.slice()).slice(-this.max);
  }
}

// Most a rental can cost per hour (if it used everything it reserved), in credits.
function maxRatePerHour(r) {
  const p = r.prices || {};
  const s = r.spec || {};
  let micro = 0;
  if (r.kind === 'minipc') {
    micro = (Number(s.cores) || 0) * (Number(p.cpu_core_h) || 0) + (Number(s.ram_gb) || 0) * (Number(p.ram_gb_h) || 0)
      + ((Number(s.disk_gb) || 0) * (Number(p.disk_gb_day) || 0)) / 24;
  } else if (r.kind === 'storage') {
    // hubs v10+ ('gb' price): storage is paid once per GB when it starts, nothing per hour
    micro = p.gb !== undefined && p.gb !== null ? 0 : ((Number(s.gb) || 0) * (Number(p.gb_day) || 0)) / 24;
  } else if (r.kind === 'gpu') {
    micro = (Number(p.gpu_min) || 0) * 60;
  }
  if (r.backup && r.has_standby) micro *= 1.25; // (a PC that only waits for a move costs nothing extra)
  return toCredits(micro);
}

function execWithInput(conn, command, input, timeoutMs) {
  return new Promise((resolve, reject) => {
    conn.exec(command, (err, ch) => {
      if (err) {
        reject(err);
        return;
      }
      let out = '';
      let code = null;
      const timer = setTimeout(() => {
        ch.close();
        reject(new Error(`${command} timed out`));
      }, timeoutMs);
      ch.on('data', (d) => { out += d; });
      ch.stderr.on('data', (d) => { out += d; });
      ch.on('exit', (c) => { code = c; });
      ch.on('close', () => {
        clearTimeout(timer);
        resolve({ code, out });
      });
      ch.end(input);
    });
  });
}

// While a mini-PC's host has not been reached yet in private mode: a host's new private (Tor) address can take a few
// minutes before others can reach it.
const PRIVATE_WAIT = 'Reaching the host through private mode (this can take a few minutes)…';

// One renter's live connection to one rented mini-PC. Reconnects by itself.
class MiniPcSession extends EventEmitter {
  constructor(role, rental) {
    super();
    this.role = role;
    this.rental = rental;
    this.id = rental.rental_id;
    this.epoch = rental.epoch;
    this.state = 'connecting';
    this.message = 'Starting your mini-PC…';
    this.conn = null;
    this.closed = false;
    this.attempt = 0;
    this.running = false;
    this.reached = false; // the host answered once
    this.run();
  }

  // Private mode and the host not reached yet.
  privateWait() {
    return !this.reached && !!this.rental.host?.address?.onion;
  }

  set(state, message) {
    this.state = state;
    this.message = message;
    this.emit('state');
    this.role.emit('changed');
  }

  async run() {
    if (this.running) return;
    this.running = true;
    try {
      while (!this.closed) {
        try {
          await this.connectOnce();
          return;
        } catch (e) {
          if (this.closed) return;
          this.role.log(`ssh ${this.id.slice(0, 8)}: ${e.message}`);
          if (e.fatal) {
            this.set('error', e.message);
            return;
          }
          this.attempt += 1;
          // e.retry: the host answered (it is still making the mini-PC), so it was reached
          if (e.retry) this.reached = true;
          this.set('connecting', e.retry ? e.message : this.privateWait() ? PRIVATE_WAIT : friendly(e));
          // e.retry: the host answered that it is still making the mini-PC (it already waited a while): ask again soon
          await sleep(e.retry ? 2000 : Math.min(30000, 1500 * this.attempt));
        }
      }
    } finally {
      this.running = false;
    }
  }

  async connectOnce() {
    const role = this.role;
    const identity = role.engine.identity;
    // progress: hosts that know it answer "still starting" (with what they are doing) every few seconds, so the start
    // progress bar moves; older hosts ignore it and answer once the mini-PC runs (or after about 100 s)
    if (this.privateWait() && this.state === 'connecting' && this.message !== PRIVATE_WAIT) this.set('connecting', PRIVATE_WAIT);
    const stream = await role.openTunnel(this.rental, { ...role.sshPurpose(this.rental), progress: true }, 150000);
    this.reached = true;
    const conn = new Client();
    await new Promise((resolve, reject) => {
      const fail = (err) => {
        conn.removeAllListeners('ready');
        stream.destroy();
        reject(err);
      };
      conn.once('ready', () => {
        conn.off('error', fail);
        resolve();
      });
      conn.once('error', fail);
      conn.connect({
        sock: stream,
        username: 'fc',
        privateKey: identity.renterSsh.private,
        hostVerifier: (key) => role.checkHostKey(this.rental, key),
        readyTimeout: 90000,
        keepaliveInterval: 20000,
        keepaliveCountMax: 6,
      });
    });
    conn.on('error', (e) => role.log(`ssh ${this.id.slice(0, 8)}: ${e.message}`));
    // A host that shuts down cleanly half-closes the tunnel: ssh2 then emits 'end' but never 'close' (and treats the
    // connection as unusable), so close the tunnel to get 'close' and reconnect.
    conn.on('end', () => stream.destroy());
    conn.on('close', () => {
      if (this.conn === conn) this.conn = null;
      if (!this.closed) {
        this.set('connecting', 'Reconnecting…');
        setTimeout(() => this.run(), 2000);
      }
    });
    this.conn = conn;
    this.set('unlocking', 'Unlocking your private disk…');
    const pass = role.passphrase(this.rental);
    const { code, out } = await execWithInput(conn, 'sudo -n /usr/local/sbin/fc-unlock', `${pass}\n`, 180000);
    if (code === 2) {
      const e = new Error('Your private disk did not accept the key saved on this PC.');
      e.fatal = true;
      throw e;
    }
    if (code !== 0) throw new Error(`Could not unlock your private disk (${String(out).trim().slice(0, 160) || code})`);
    role.afterUnlock(this.rental, String(out));
    await role.setLoginPassword(this, conn);
    this.attempt = 0;
    role.markStarted(this.rental);
    this.set('ready', 'Ready');
    this.startInternet();
    this.startUseCheck();
  }

  // Hub v14 use check: every 5 minutes, how much CPU the mini-PC itself says it used (its own /proc/stat, read over this
  // private login) goes to the hub, which compares it with what the host reports. Hubs before v14 don't know it: it stops.
  startUseCheck() {
    if (this.useTimer || this.closed || this.rental.kind !== 'minipc') return;
    this.useSample = null;
    const tick = async () => {
      const conn = this.conn;
      if (!conn || this.closed || this.useBusy) return;
      this.useBusy = true;
      try {
        const { code, out } = await execWithInput(conn, 'cat /proc/stat', '', 15000);
        const busy = code === 0 ? busySeconds(out) : null;
        if (busy === null) return;
        const now = Date.now();
        const last = this.useSample;
        this.useSample = { busy, at: now };
        if (!last || busy < last.busy) return; // the first look, or the mini-PC started again (moved or restarted)
        const period = (now - last.at) / 1000;
        if (period < 60) return;
        await this.role.engine.hub.rpc('report_renter_usage', {
          p_rental: this.id, p_usage: { period_s: Math.round(period), cpu_s: Math.round((busy - last.busy) * 10) / 10 },
        });
      } catch (e) {
        if (e.hubOld) this.stopUseCheck();
        else this.role.log(`use check ${this.id.slice(0, 8)}: ${e.message}`);
      } finally {
        this.useBusy = false;
      }
    };
    this.useTimer = setInterval(tick, USE_CHECK_MS);
    if (this.useTimer.unref) this.useTimer.unref();
    tick();
  }

  stopUseCheck() {
    clearInterval(this.useTimer);
    this.useTimer = null;
  }

  // The mini-PC's internet is MY internet: its only way out (127.0.0.1:3128 inside it) is a reverse forward over
  // a second SSH login (user fcnet: that forward and nothing else) to the filtering proxy on this PC. The host
  // only passes encrypted bytes along: its own internet is never used and it can't see where the traffic goes.
  startInternet() {
    if (this.inet || this.closed) return;
    const role = this.role;
    const identity = role.engine.identity;
    const inet = { client: null, timer: null, attempt: 0, sockets: new Set(), stopped: false };
    this.inet = inet;
    const again = () => {
      if (inet.stopped || this.closed) return;
      const delay = Math.min(30000, 2000 * 2 ** Math.min(inet.attempt++, 4));
      inet.timer = setTimeout(connect, delay);
    };
    const connect = async () => {
      if (inet.stopped || this.closed) return;
      let port;
      let stream;
      try {
        port = await role.ensureProxy();
        stream = await role.openTunnel(this.rental, role.sshPurpose(this.rental), 60000);
      } catch (e) {
        role.log(`internet ${this.id.slice(0, 8)}: ${e.message}`);
        again();
        return;
      }
      if (inet.stopped || this.closed) {
        stream.destroy();
        return;
      }
      const client = new Client();
      inet.client = client;
      let noLogin = false;
      client.on('ready', () => {
        client.forwardIn('127.0.0.1', 3128, (err) => {
          if (err) {
            role.log(`internet ${this.id.slice(0, 8)}: the mini-PC refused the internet pipe (${err.message})`);
            client.end();
            return;
          }
          inet.attempt = 0;
          role.log(`internet ${this.id.slice(0, 8)}: on (through this PC)`);
        });
      });
      client.on('tcp connection', (info, accept, reject) => {
        if (inet.stopped || info.destPort !== 3128) {
          reject();
          return;
        }
        const ch = accept();
        const sock = net.connect({ host: '127.0.0.1', port });
        // Which computer this connection comes from (gpu.fastcompute.internal answers for its graphics card).
        let localPort = null;
        sock.once('connect', () => {
          localPort = sock.localPort;
          role.vmPorts.set(localPort, this.id);
        });
        inet.sockets.add(sock);
        sock.on('error', () => ch.destroy());
        ch.on('error', () => sock.destroy());
        sock.on('close', () => {
          if (localPort !== null) role.vmPorts.delete(localPort);
          inet.sockets.delete(sock);
          ch.end();
        });
        ch.on('close', () => sock.destroy());
        ch.pipe(sock);
        sock.pipe(ch);
      });
      client.on('error', (e) => {
        // A host app from before renter-only internet keeps that login for itself: no internet pipe there.
        if (e.level === 'client-authentication') noLogin = true;
        else role.log(`internet ${this.id.slice(0, 8)}: ${e.message}`);
      });
      client.on('end', () => stream.destroy());
      client.on('close', () => {
        if (inet.client === client) inet.client = null;
        if (noLogin) {
          role.log(`internet ${this.id.slice(0, 8)}: this host's mini-PC has no internet pipe for renters`);
          return;
        }
        again();
      });
      client.connect({
        sock: stream,
        username: 'fcnet',
        privateKey: identity.renterSsh.private,
        hostVerifier: (key) => role.checkHostKey(this.rental, key),
        readyTimeout: 60000,
        keepaliveInterval: 20000,
        keepaliveCountMax: 6,
      });
    };
    connect();
  }

  stopInternet() {
    const inet = this.inet;
    if (!inet) return;
    this.inet = null;
    inet.stopped = true;
    clearTimeout(inet.timer);
    for (const s of inet.sockets) s.destroy();
    inet.sockets.clear();
    try {
      inet.client?.end();
    } catch {
      // already closed
    }
  }

  shell(cols, rows) {
    return new Promise((resolve, reject) => {
      if (!this.conn) {
        reject(new Error('Your mini-PC is not connected yet.'));
        return;
      }
      this.conn.shell({ term: 'xterm-256color', cols, rows }, (err, ch) => (err ? reject(err) : resolve(ch)));
    });
  }

  waitReady(ms) {
    if (this.state === 'ready') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = (err) => {
        clearTimeout(timer);
        this.off('state', onState);
        if (err) reject(err);
        else resolve();
      };
      const onState = () => {
        if (this.state === 'ready') done();
        else if (this.state === 'error') done(new Error(this.message));
      };
      const timer = setTimeout(() => done(new Error(`Your mini-PC is not ready yet. ${this.message}`)), ms);
      this.on('state', onState);
    });
  }

  close() {
    this.closed = true;
    this.stopInternet();
    this.stopUseCheck();
    try {
      this.conn?.end();
    } catch {
      // already closed
    }
    this.conn = null;
  }
}

class RenterRole extends EventEmitter {
  constructor(engine) {
    super();
    this.engine = engine;
    this.renting = [];
    this.sessions = new Map(); // rentalId -> MiniPcSession
    this.terms = new Map(); // termId -> { ch, rentalId }
    this.bridges = new Map(); // rentalId -> { server, port }
    this.desktops = new Map(); // rentalId -> { wss, token, port } (Ubuntu desktop screens)
    this.osCache = new Map(); // rentalId -> 'terminal' | 'alpine' | 'ubuntu' | 'ubuntu2604' | 'ubuntu2610'
    this.loginState = new Map(); // rentalId -> 'ready' | 'unavailable' (its password, set when this PC connects)
    this.startedCache = new Map(); // rentalId -> true once its mini-PC was ready here (no start progress after that)
    this.consoles = new Map(); // rentalId -> a starting mini-PC's screen for the "Starting your computer" window
    this.consoleSweep = null;
    this.storage = null;
    this.gpuClient = null;
    this.gpuApi = null; // gpu.fastcompute.internal inside my computers (engine/vm/gpu-api.js)
    this.vmPorts = new Map(); // this PC's end of a computer's internet connection (local port) -> its rental id
    this.cliPath = null;
    this.started = false;
  }

  log(msg) {
    this.engine.log(`renter: ${msg}`);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.stopFailover = every(30000, () => this.checkFailovers());
    this.initStorage();
    this.writeCliShim();
  }

  async stop() {
    this.started = false;
    this.stopFailover?.();
    this.stopRepair?.();
    this.stopFailover = null;
    this.stopRepair = null;
    for (const t of this.terms.values()) {
      try {
        t.ch.close();
      } catch {
        // already closed
      }
    }
    this.terms.clear();
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
    for (const id of [...this.consoles.keys()]) this.dropConsole(id);
    for (const b of this.bridges.values()) b.server.close();
    this.bridges.clear();
    for (const id of [...this.desktops.keys()]) this.closeDesktop({ rentalId: id });
    const proxy = this.proxy;
    this.proxy = null;
    this.proxyPort = null;
    await proxy?.close().catch(() => {});
    try {
      this.storage?.close();
    } catch {
      // already closed
    }
    this.storage = null;
    this.gpuClient = null;
    this.gpuApi = null;
    this.vmPorts.clear();
  }

  onSync(s) {
    this.renting = s.renting || [];
    const active = new Map();
    for (const r of this.renting) if (r.kind === 'minipc' && !ENDED.has(r.state)) active.set(r.rental_id, r);
    for (const [id, sess] of this.sessions) {
      const r = active.get(id);
      if (!r || r.epoch !== sess.epoch) {
        sess.close();
        this.sessions.delete(id);
        this.closeTerminalsOf(id);
        this.closeDesktop({ rentalId: id });
      } else {
        sess.rental = r; // the host's address may have changed
      }
    }
    if (this.started) {
      for (const [id, r] of active) if (!this.sessions.has(id)) this.sessions.set(id, new MiniPcSession(this, r));
    }
    this.emit('changed');
  }

  // Opens an encrypted tunnel to the host of a rental; resolves once the host said "ok".
  openTunnel(rental, purpose, statusTimeoutMs = 120000) {
    return openTunnel(this.engine, rental.host, { ...purpose, rental: rental.rental_id, epoch: rental.epoch }, statusTimeoutMs);
  }

  // The filtering proxy my mini-PCs use as their internet (on this PC, 127.0.0.1 only). It refuses this PC's own
  // network (LAN, router) and e-mail sending. In private mode it goes through Tor, so websites never see my IP.
  async ensureProxy() {
    if (!this.proxyPort) {
      if (!this.proxyStart) {
        this.proxyStart = (async () => {
          const { NetProxy } = require('../vm/netproxy');
          const { GPU_HOST } = require('../vm/gpu-api');
          const proxy = new NetProxy({
            allow: () => this.started && (this.engine.transportMode !== 'tor' || !!this.engine.tor?.socksPort),
            upstream: () => (this.engine.transportMode === 'tor'
              ? { type: 'socks5', host: '127.0.0.1', port: this.engine.tor?.socksPort }
              : { type: 'direct' }),
            log: (l) => this.log(`internet: ${l}`),
            local: { [GPU_HOST]: (client, req) => this.gpuApiHandler()(client, req) },
          });
          const port = await proxy.listen();
          this.proxy = proxy;
          this.proxyPort = port;
          return port;
        })().finally(() => {
          this.proxyStart = null;
        });
      }
      return this.proxyStart;
    }
    return this.proxyPort;
  }

  vaultRecord(rental) {
    return this.engine.profile.readSecret(`rental-${rental.rental_id}`, {}) || {};
  }

  // Which kind of PC I picked when renting it: 'terminal' (the small Linux), 'ubuntu' / 'ubuntu2604' / 'ubuntu2610' (the
  // Ubuntu 24.04 / 26.04 / 26.10 desktop) or 'alpine' (the same small Linux as terminal, with its handy tools). Kept only
  // on this PC; the host learns it when the mini-PC is first made, and is told 'terminal' for alpine.
  osOf(rental) {
    const id = rental.rental_id;
    if (!this.osCache.has(id)) this.osCache.set(id, this.vaultRecord(rental).os || 'terminal');
    return this.osCache.get(id);
  }

  setOs(rentalId, os) {
    const name = `rental-${rentalId}`;
    const rec = this.engine.profile.readSecret(name, {}) || {};
    rec.os = os;
    this.engine.profile.writeSecret(name, rec);
    this.osCache.set(rentalId, os);
  }

  sshPurpose(rental) {
    const os = this.osOf(rental);
    return { kind: 'ssh', sshKey: this.engine.identity.renterSsh.public, os: isDesktop(os) ? os : 'terminal' };
  }

  // A mini-PC that was ready once on this PC is not "starting" any more when it reconnects later.
  startedOnce(rental) {
    const id = rental.rental_id;
    if (!this.startedCache.has(id)) this.startedCache.set(id, !!this.vaultRecord(rental).started);
    return this.startedCache.get(id);
  }

  markStarted(rental) {
    if (this.startedOnce(rental)) return;
    const name = `rental-${rental.rental_id}`;
    const rec = this.vaultRecord(rental);
    rec.started = true;
    this.engine.profile.writeSecret(name, rec);
    this.startedCache.set(rental.rental_id, true);
  }

  // The mini-PC's own key is trusted the first time we see it (per host move) and must never change after.
  checkHostKey(rental, key) {
    const name = `rental-${rental.rental_id}`;
    const rec = this.vaultRecord(rental);
    const fp = crypto.createHash('sha256').update(key).digest('hex');
    rec.hostKeys = rec.hostKeys || {};
    const known = rec.hostKeys[rental.epoch];
    if (!known) {
      rec.hostKeys[rental.epoch] = fp;
      this.engine.profile.writeSecret(name, rec);
      return true;
    }
    return known === fp;
  }

  // The private disk's key: random, made on this PC, never sent to the hub.
  passphrase(rental) {
    const name = `rental-${rental.rental_id}`;
    const rec = this.vaultRecord(rental);
    if (!rec.passphrase) {
      rec.passphrase = crypto.randomBytes(32).toString('base64url');
      this.engine.profile.writeSecret(name, rec);
    }
    return rec.passphrase;
  }

  // The rented PC's password (user fc, for sudo): a new one for every rental, made on this PC and kept in its vault.
  // It is sent to the rented PC only over the private SSH login (the host never sees it) and set there every time this
  // PC connects (the same one again, also after a move to the backup host). Never sent to the hub.
  loginPassword(rental) {
    const name = `rental-${rental.rental_id}`;
    const rec = this.vaultRecord(rental);
    if (!rec.loginPassword) {
      rec.loginPassword = newPassword();
      this.engine.profile.writeSecret(name, rec);
    }
    return rec.loginPassword;
  }

  /**
   * Sets the rented PC's password right after its private disk is unlocked. Rented PCs from older hosts have no
   * fc-setpass (sudo says no): then the app says "no password" there. Never stops the connection.
   */
  async setLoginPassword(session, conn) {
    const id = session.id;
    try {
      const { code, out } = await execWithInput(conn, 'sudo -n /usr/local/sbin/fc-setpass', `${this.loginPassword(session.rental)}\n`, 30000);
      const ok = code === 0 && /\bset\b/.test(String(out));
      this.loginState.set(id, ok ? 'ready' : 'unavailable');
      if (!ok) this.log(`rental ${id.slice(0, 8)}: no password on this PC (${String(out).trim().slice(0, 120) || code})`);
    } catch (e) {
      this.loginState.set(id, 'unavailable');
      this.log(`rental ${id.slice(0, 8)}: could not set the password: ${e.message}`);
    }
  }

  // The rented PC's login for the app: { username, status: 'ready' | 'pending' | 'unavailable' } (no password).
  // pending: not connected yet (the password is set when it is ready); unavailable: an older host's PC (no fc-setpass).
  loginOf(r) {
    if (r.kind !== 'minipc' || ENDED.has(r.state)) return null;
    const known = this.loginState.get(r.rental_id);
    if (known === 'unavailable') return { username: LOGIN_USER, status: 'unavailable' };
    const ready = known === 'ready' && this.sessions.get(r.rental_id)?.state === 'ready';
    return { username: LOGIN_USER, status: ready ? 'ready' : 'pending' };
  }

  // "Show" / "Copy" in My stuff and the "Starting your computer" window: the rented PC's username and password.
  login(rentalId) {
    const id = String(rentalId || '');
    const r = this.renting.find((x) => x.rental_id === id && x.kind === 'minipc' && !ENDED.has(x.state));
    if (!r) throw new Error('This computer is not in your list any more.');
    const info = this.loginOf(r);
    const status = info ? info.status : 'pending';
    // A PC from an older host has no password (no sudo there): nothing to show.
    return { username: LOGIN_USER, password: status === 'unavailable' ? null : this.loginPassword(r), status };
  }

  // After a move to the backup host, tell the renter whether their files came along.
  afterUnlock(rental, out) {
    const name = `rental-${rental.rental_id}`;
    const rec = this.vaultRecord(rental);
    const moved = rec.lastEpoch !== undefined && rec.lastEpoch !== rental.epoch;
    if (moved && /formatted/.test(out)) {
      this.engine.toast('warn', 'Your mini-PC moved to another PC, but your old files could not come along this time. Sorry!');
    } else if (moved) {
      this.engine.toast('success', 'Your mini-PC moved to another PC. Your files came along!');
    }
    if (rec.lastEpoch !== rental.epoch) {
      rec.lastEpoch = rental.epoch;
      this.engine.profile.writeSecret(name, rec);
    }
  }

  async checkFailovers() {
    for (const r of this.renting) {
      if (r.kind !== 'minipc' || ENDED.has(r.state) || r.host?.online !== false) continue;
      try {
        const res = await this.engine.hub.rpc('check_failover', { p_rental: r.rental_id });
        if (res.epoch !== r.epoch || res.state !== r.state) this.engine.syncNow();
      } catch (e) {
        this.log(`check_failover: ${e.message}`);
      }
    }
  }

  // ------------------------------------------------------------------ terminals

  async openTerminal(rentalId) {
    const s = this.sessions.get(rentalId);
    if (!s) throw new Error('That mini-PC is not running.');
    await s.waitReady(180000);
    const ch = await s.shell(100, 30);
    const termId = newId();
    const decoder = new StringDecoder('utf8');
    const emitData = (d) => {
      const data = decoder.write(d);
      if (data) this.engine.emit('terminal.data', { termId, data });
    };
    ch.on('data', emitData);
    ch.stderr.on('data', emitData);
    let code = 0;
    ch.on('exit', (c) => { code = c ?? 0; });
    ch.on('close', () => {
      this.terms.delete(termId);
      this.engine.emit('terminal.exit', { termId, code });
    });
    this.terms.set(termId, { ch, rentalId });
    return { termId };
  }

  writeTerminal(termId, data) {
    const t = this.terms.get(termId);
    if (!t) throw new Error('This terminal is closed.');
    t.ch.write(String(data ?? ''));
    return {};
  }

  resizeTerminal(termId, cols, rows) {
    const t = this.terms.get(termId);
    if (t) t.ch.setWindow(clamp(Math.round(rows) || 24, 2, 500), clamp(Math.round(cols) || 80, 10, 1000), 0, 0);
    return {};
  }

  closeTerminal(termId) {
    const t = this.terms.get(termId);
    if (t) t.ch.close();
    return {};
  }

  closeTerminalsOf(rentalId) {
    for (const t of this.terms.values()) {
      if (t.rentalId === rentalId) {
        try {
          t.ch.close();
        } catch {
          // already closed
        }
      }
    }
  }

  // ------------------------------------------------------------------ the "Starting your computer" window

  // What that window shows for one of my mini-PCs (it asks about every second): the start progress and the mini-PC's
  // screen while it starts. Keeps ONE 'console' tunnel to the host per starting mini-PC while a window keeps asking,
  // reconnects if it drops while the mini-PC still starts, and closes it when the mini-PC is ready or stopped, or when
  // no window asked for 30 s. Hosts older than this window answer no: then there is only the progress (screen 'none').
  bootConsole(rentalId) {
    const id = String(rentalId || '');
    const row = this.renting.find((x) => x.rental_id === id && x.kind === 'minipc') || null;
    if (!row) {
      return {
        found: false, state: 'ended', ready: false, start: null, os: null, host: '', hostName: null,
        message: 'This computer is not in your list any more.', startedAt: null, screen: 'none', lines: [],
      };
    }
    const ui = this.rentalsState([row])[0];
    const starting = !!ui.start && ui.state !== 'requested';
    let c = this.consoles.get(id);
    if (!c && starting) {
      c = { text: new ConsoleText(), stream: null, connecting: false, unsupported: false, closed: false, retryAt: 0, failures: 0, askedAt: 0, live: null };
      this.consoles.set(id, c);
      this.startConsoleSweep();
    }
    if (c) {
      c.askedAt = Date.now();
      // 'connecting': the mini-PC already runs and this PC is logging in, so there is nothing more to see.
      if (starting && ui.start.step !== 'connecting') this.connectConsole(id, c);
      else if (!ui.start) this.closeConsoleStream(c);
    }
    const waitingForUbuntu = isDesktop(ui.os) && ui.start?.step === 'image' && (ui.start.prep?.what || 'ubuntu') === 'ubuntu';
    const ubuntuFailed = isDesktop(ui.os) && /could not get Ubuntu ready/i.test(String(ui.message || ''));
    return {
      found: true, state: ui.state, ready: ui.state === 'active' && !ui.start, start: ui.start, os: ui.os,
      host: ui.host, hostName: ui.hostName, message: ui.message, startedAt: ui.startedAt,
      screen: c && !c.unsupported ? (c.stream ? 'live' : 'waiting') : 'none',
      lines: c ? c.text.snapshot() : [],
      spentCredits: ui.spentCredits,
      // "Use Alpine instead (starts now)": while its host is still getting Ubuntu ready, or could not
      canUseAlpine: waitingForUbuntu || ubuntuFailed,
      // the rented PC's login (username and status; the password only comes from rental.login)
      login: ui.login || null,
    };
  }

  connectConsole(id, c) {
    if (c.stream || c.connecting || c.unsupported || c.closed || Date.now() < c.retryAt) return;
    const row = this.renting.find((x) => x.rental_id === id);
    if (!row || ENDED.has(row.state) || row.state === 'requested' || row.host?.online === false) return;
    c.connecting = true;
    // framed: hosts from V0.0.1.9 also send the start progress every second (older hosts ignore it: plain text)
    this.openTunnel(row, { kind: 'console', framed: 1 }, 20000).then((stream) => {
      c.connecting = false;
      if (c.closed || this.consoles.get(id) !== c) {
        stream.destroy();
        return;
      }
      c.stream = stream;
      c.failures = 0;
      let fresh = true;
      const screen = (d) => {
        // Every connection starts with the last part of the screen again: start the text over.
        if (fresh) {
          fresh = false;
          c.text = new ConsoleText();
        }
        c.text.write(d);
      };
      if (stream.status?.framed === 1) {
        const decoder = new StringDecoder('utf8');
        let buf = '';
        stream.on('data', (d) => {
          buf += decoder.write(d);
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            let f = null;
            try { f = JSON.parse(line); } catch { /* not a frame */ }
            if (f && typeof f.t === 'string') {
              screen(Buffer.from(f.t, 'base64'));
            } else if (f && f.p) {
              const live = cleanLive(f.p);
              if (live) {
                c.live = { ...live, at: Date.now() };
                this.emit('changed'); // the start bars move every second
              }
            }
          }
          if (buf.length > 2 * 1024 * 1024) stream.destroy(); // a "line" that never ends: not a FastCompute host
        });
      } else {
        stream.on('data', screen);
      }
      const gone = () => {
        if (c.stream !== stream) return;
        c.stream = null;
        c.retryAt = Date.now() + CONSOLE_RETRY_MS;
      };
      stream.on('end', () => {
        gone();
        stream.destroy();
      });
      stream.on('close', gone);
      stream.on('error', gone);
    }, (e) => {
      c.connecting = false;
      if (e.retry === false) {
        // The host answered no (an older host does not know this window): show only the progress.
        c.unsupported = true;
        this.log(`boot screen ${id.slice(0, 8)}: ${e.message}`);
        return;
      }
      // e.retry: the mini-PC is not made yet on the host; anything else: the host could not be reached (try slower)
      c.failures += 1;
      c.retryAt = Date.now() + (e.retry ? CONSOLE_RETRY_MS : Math.min(30000, CONSOLE_RETRY_MS * c.failures));
    });
  }

  closeConsoleStream(c) {
    const s = c.stream;
    c.stream = null;
    if (s) s.destroy();
  }

  dropConsole(id) {
    const c = this.consoles.get(id);
    if (!c) return;
    c.closed = true;
    this.consoles.delete(id);
    this.closeConsoleStream(c);
    if (!this.consoles.size && this.consoleSweep) {
      clearInterval(this.consoleSweep);
      this.consoleSweep = null;
    }
  }

  startConsoleSweep() {
    if (this.consoleSweep) return;
    this.consoleSweep = setInterval(() => this.sweepConsoles(), 5000);
    this.consoleSweep.unref?.();
  }

  sweepConsoles(now = Date.now()) {
    for (const [id, c] of [...this.consoles]) {
      const row = this.renting.find((x) => x.rental_id === id);
      if (!row || now - c.askedAt > CONSOLE_IDLE_MS) this.dropConsole(id);
      else if (c.stream && !this.startOf(row)) this.closeConsoleStream(c);
    }
  }

  // ------------------------------------------------------------------ storage

  initStorage() {
    if (this.storage || !this.engine.user) return;
    try {
      const { StorageClient } = require('../storage/client');
      this.storage = new StorageClient({
        profile: this.engine.profile,
        userId: this.engine.user.id,
        openTunnel: (rental, purpose) => this.openTunnel(rental, purpose),
        getRentals: () => this.renting.filter((r) => r.kind === 'storage' && !ENDED.has(r.state)),
        log: (l) => this.log(`storage: ${l}`),
        onChange: () => this.emit('changed'),
      });
      this.storageError = null;
      this.stopRepair = every(5 * 60 * 1000, () => this.storage?.repair());
    } catch (e) {
      this.storageError = e.message;
      this.log(`storage unavailable: ${e.message}`);
    }
  }

  storageState() {
    if (!this.storage) return { files: [], usedGb: 0, quotaGb: 0 };
    return this.storage.state();
  }

  requireStorage() {
    if (!this.storage) throw new Error(`Storage is not ready yet${this.storageError ? `: ${this.storageError}` : '.'}`);
    if (!this.renting.some((r) => r.kind === 'storage' && !ENDED.has(r.state))) {
      throw new Error('Get some storage space first, then add files.');
    }
  }

  async uploadFiles(paths) {
    this.requireStorage();
    let list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p) : [];
    if (!list.length) list = (await this.engine.bridge.pickFiles({ title: 'Pick files to lock away' })) || [];
    if (!list.length) return { started: 0 };
    return this.storage.upload(list);
  }

  async downloadFile(fileId) {
    if (!this.storage) throw new Error('Storage is not ready yet.');
    const f = this.storage.state().files.find((x) => x.id === fileId);
    if (!f) throw new Error('That file is not in your storage.');
    const dest = await this.engine.bridge.pickSaveFile({ title: 'Save your file', defaultPath: f.name });
    if (!dest) return { savedTo: null };
    await this.storage.download(fileId, dest);
    return { savedTo: dest };
  }

  async deleteFile(fileId) {
    if (!this.storage) throw new Error('Storage is not ready yet.');
    await this.storage.delete(fileId);
    return {};
  }

  // ------------------------------------------------------------------ GPU

  async waitForRental(id, ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      await this.engine.freshSync();
      const r = this.renting.find((x) => x.rental_id === id);
      if (r && r.host?.address) return r;
      await sleep(1000);
    }
    throw new Error('The GPU host did not answer in time.');
  }

  gpuClientFor() {
    if (!this.gpuClient) {
      const { GpuClient } = require('../gpu/client');
      this.gpuClient = new GpuClient({ openTunnel: (r, p) => this.openTunnel(r, p), log: (l) => this.log(`gpu: ${l}`) });
    }
    return this.gpuClient;
  }

  gpuCredits(rental, gpuSeconds) {
    return toCredits((gpuSeconds / 60) * Number(rental.prices?.gpu_min || 0));
  }

  async runGpuDemo(demo) {
    if (!['fractal', 'speedtest'].includes(demo)) throw new Error('Unknown GPU demo.');
    let rental = this.renting.find((r) => r.kind === 'gpu' && !ENDED.has(r.state) && r.host?.online !== false);
    if (!rental) {
      const { rentalId } = await this.engine.rentGpu({});
      rental = await this.waitForRental(rentalId, 30000);
    }
    const res = await this.gpuClientFor().run(rental, demo);
    const gpuSeconds = Number(res.gpuSeconds) || 0;
    return { image: res.image, text: res.text, gpuSeconds, credits: this.gpuCredits(rental, gpuSeconds) };
  }

  // The graphics card a computer of mine may use from inside (gpu.fastcompute.internal): the one assembled with it,
  // else any graphics card I rent. Only my own computers' connections count (vmPorts).
  gpuForComputer(pcRentalId) {
    if (!pcRentalId) return null;
    const gpus = this.renting.filter((r) => r.kind === 'gpu' && !ENDED.has(r.state) && r.state !== 'requested');
    if (!gpus.length) return null;
    const computer = this.engine.cart?.computerOf(pcRentalId) ?? null;
    return (computer && gpus.find((r) => this.engine.cart.computerOf(r.rental_id) === computer)) || gpus[0];
  }

  gpuApiHandler() {
    if (!this.gpuApi) {
      const { createGpuApi } = require('../vm/gpu-api');
      this.gpuApi = createGpuApi({
        find: (client) => this.gpuForComputer(this.vmPorts.get(client.remotePort)),
        describe: (r) => ({
          name: r.gpu_name ? `${r.gpu_name} (Host #${r.host?.alias || '…'})` : `the graphics card of Host #${r.host?.alias || '…'}`,
          price: toCredits(Number(r.prices?.gpu_min || 0)),
        }),
        runDemo: async (r, demo) => {
          const res = await this.gpuClientFor().run(r, demo);
          const gpuSeconds = Number(res.gpuSeconds) || 0;
          return { ...res, gpuSeconds, credits: this.gpuCredits(r, gpuSeconds) };
        },
        runJob: async (r, job) => {
          const client = this.gpuClientFor();
          if (typeof client.runJob !== 'function') throw new Error('This FastCompute can\'t run your own GPU programs yet.');
          const res = await client.runJob(r, job);
          const gpuSeconds = Number(res.gpuSeconds) || 0;
          return { ...res, gpuSeconds, credits: this.gpuCredits(r, gpuSeconds) };
        },
        log: (l) => this.log(`gpu (in a computer): ${l}`),
      });
    }
    return this.gpuApi;
  }

  // ------------------------------------------------------------------ the `fc` command (bin/fc.js)

  // %LOCALAPPDATA%\FastCompute\bin\fc.cmd runs bin/fc.js with this app's own Node (or Electron as Node).
  writeCliShim() {
    try {
      const dir = path.join(this.engine.profile.root, 'bin');
      fs.mkdirSync(dir, { recursive: true });
      const script = path.join(__dirname, '..', '..', 'bin', 'fc.js');
      const profileName = this.engine.profile.name;
      const body = ['@echo off', 'setlocal', 'set ELECTRON_RUN_AS_NODE=1',
        profileName !== 'default' ? `if not defined FC_PROFILE set FC_PROFILE=${profileName}` : '',
        `"${process.execPath}" "${script}" %*`, ''].filter((l) => l !== '').join('\r\n');
      fs.writeFileSync(path.join(dir, 'fc.cmd'), body);
      this.cliPath = path.join(dir, 'fc.cmd');
    } catch (e) {
      this.log(`fc shim: ${e.message}`);
    }
  }

  // ------------------------------------------------------------------ connect apps (SSH bridge, VS Code)

  async keyFile() {
    const file = this.engine.profile.path('keys', `renter-${this.engine.user.id}`);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, this.engine.identity.renterSsh.private, { mode: 0o600 });
      // only this Windows user may read the key (OpenSSH refuses keys others can read)
      await new Promise((resolve) => {
        const p = spawn('icacls.exe', [file, '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`], { windowsHide: true });
        p.on('error', resolve);
        p.on('exit', resolve);
      });
    }
    return file;
  }

  async openBridge(rentalId) {
    const s = this.sessions.get(rentalId);
    if (!s) throw new Error('That mini-PC is not running.');
    let b = this.bridges.get(rentalId);
    if (!b) {
      const server = net.createServer({ pauseOnConnect: true }, (sock) => {
        sock.on('error', () => {});
        const rental = this.sessions.get(rentalId)?.rental;
        if (!rental) {
          sock.destroy();
          return;
        }
        this.openTunnel(rental, this.sshPurpose(rental), 150000).then((stream) => {
          const close = () => {
            sock.destroy();
            stream.destroy();
          };
          stream.on('error', close);
          stream.on('close', close);
          sock.on('close', close);
          sock.pipe(stream);
          stream.pipe(sock);
          sock.resume();
        }).catch(() => sock.destroy());
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      b = { server, port: server.address().port };
      this.bridges.set(rentalId, b);
    }
    const keyPath = await this.keyFile();
    return {
      host: '127.0.0.1', port: b.port, user: 'fc', keyPath,
      sshCommand: `ssh -i "${keyPath}" -p ${b.port} -o StrictHostKeyChecking=accept-new fc@127.0.0.1`,
    };
  }

  async openVSCode(rentalId) {
    const b = await this.openBridge(rentalId);
    const name = `fastcompute-${rentalId.slice(0, 8)}`;
    const dir = path.join(os.homedir(), '.ssh');
    const file = path.join(dir, 'config');
    const begin = `# >>> ${name} (added by FastCompute)`;
    const end = `# <<< ${name}`;
    const block = [begin, `Host ${name}`, '  HostName 127.0.0.1', `  Port ${b.port}`, '  User fc',
      `  IdentityFile "${b.keyPath}"`, '  IdentitiesOnly yes', '  StrictHostKeyChecking accept-new', end, ''].join('\n');
    fs.mkdirSync(dir, { recursive: true });
    let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const re = new RegExp(`${begin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${end}\\r?\\n?`);
    text = re.test(text) ? text.replace(re, block) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${block}`;
    fs.writeFileSync(file, text);
    const child = spawn('code', ['--remote', `ssh-remote+${name}`, '/home/fc/data'], { shell: true, detached: true, windowsHide: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return {};
  }

  // ------------------------------------------------------------------ Ubuntu desktop screen

  // Starts the desktop inside an Ubuntu PC (fc-desktop) and gives the app a private address for its screen: a
  // WebSocket on 127.0.0.1 with a secret path. The screen (VNC) travels inside SSH, inside the encrypted tunnel;
  // inside the mini-PC it only exists on 127.0.0.1, so nobody else can reach it.
  async openDesktop({ rentalId, width, height } = {}) {
    const s = this.sessions.get(rentalId);
    if (!s) throw new Error('That PC is not running.');
    if (!isDesktop(this.osOf(s.rental))) throw new Error('This PC has no desktop. Use its terminal instead.');
    await s.waitReady(120000);
    const w = clamp(Math.round(Number(width) || 1600), 800, 3840);
    const h = clamp(Math.round(Number(height) || 900), 600, 2160);
    const { code, out } = await execWithInput(s.conn, `/usr/local/bin/fc-desktop start ${w}x${h}`, '', 90000);
    if (code !== 0 || !/ready 5901/.test(out)) throw new Error(`The desktop did not start (${String(out).trim().slice(-160) || code}).`);
    let d = this.desktops.get(rentalId);
    if (!d) {
      const token = crypto.randomBytes(24).toString('base64url');
      const { WebSocketServer } = require('ws');
      const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: `/${token}`, maxPayload: 4 << 20 });
      await new Promise((resolve, reject) => {
        wss.once('listening', resolve);
        wss.once('error', reject);
      });
      wss.on('error', (e) => this.log(`desktop: ${e.message}`));
      wss.on('connection', (ws) => this.pipeDesktop(rentalId, ws));
      d = { wss, token, port: wss.address().port };
      this.desktops.set(rentalId, d);
    }
    return { url: `ws://127.0.0.1:${d.port}/${d.token}`, width: w, height: h };
  }

  pipeDesktop(rentalId, ws) {
    const conn = this.sessions.get(rentalId)?.conn;
    if (!conn) {
      ws.close(1011, 'not connected');
      return;
    }
    conn.forwardOut('127.0.0.1', 0, '127.0.0.1', 5901, (err, ch) => {
      if (err) {
        ws.close(1011, 'no screen');
        return;
      }
      ch.on('data', (data) => {
        if (ws.readyState === 1) ws.send(data);
      });
      ch.on('close', () => ws.close());
      ch.on('error', () => ws.close());
      ws.on('message', (data) => ch.write(data));
      ws.on('close', () => ch.close());
      ws.on('error', () => ch.close());
    });
  }

  closeDesktop({ rentalId } = {}) {
    const d = this.desktops.get(rentalId);
    if (!d) return {};
    this.desktops.delete(rentalId);
    for (const c of d.wss.clients) c.terminate();
    d.wss.close();
    return {};
  }

  // ------------------------------------------------------------------ UI state

  rentalsState(list) {
    return list.map((r) => {
      let state = r.state;
      let message = '';
      const hours = r.pay_with === 'cash_hours';
      // after a move the hub says 'failover' until the new host's first report (up to a minute): once this PC is
      // connected to the new host, it is simply ready
      const live = r.kind === 'minipc' ? this.sessions.get(r.rental_id) : null;
      const movedIn = r.state === 'failover' && live?.state === 'ready' && live.epoch === r.epoch;
      if (r.state === 'out_of_credit') message = hours ? 'Stopped: out of Bonus hours.' : END_TEXT.out_of_credit;
      else if (r.state === 'ended' || r.state === 'denied') message = END_TEXT[r.end_reason] || 'Ended.';
      else if (r.state === 'requested') message = 'Waiting for the host to say yes (you pay with Bonus hours)…';
      else if (r.state === 'failover' && !movedIn) message = 'Moving your mini-PC to another PC…';
      else if (r.kind === 'minipc') {
        const s = this.sessions.get(r.rental_id);
        if (!s) {
          state = 'starting';
          message = 'Starting…';
        } else if (s.state === 'ready') {
          state = 'active';
          message = 'Ready';
        } else if (s.state === 'unlocking') {
          state = 'booting';
          message = s.message;
        } else if (s.state === 'error') {
          state = 'error';
          message = s.message;
        } else {
          state = r.host?.online === false ? 'starting' : 'booting';
          message = r.host?.online === false ? 'Waiting for the host to come online…' : s.message;
        }
      } else if (r.kind === 'storage') {
        state = 'active';
        message = r.host?.online === false ? 'Host offline (your other copy is safe)' : 'Keeping your locked files';
      } else if (r.kind === 'gpu') {
        state = 'active';
        message = r.host?.online === false ? 'Host offline' : 'Ready for GPU jobs';
      }
      return {
        id: r.rental_id,
        kind: r.kind,
        state,
        host: `Host #${r.host?.alias || '…'}`,
        spec: uiSpec(r.spec),
        backup: !!r.backup,
        usage: {},
        spentCredits: toCredits(r.charged_micro),
        ratePerHour: hours ? 0 : maxRatePerHour(r),
        startedAt: r.created_at,
        message,
        purpose: r.purpose || r.kind,
        hostTrust: Number(r.host_trust) || 0,
        payWith: hours ? 'cash_hours' : 'platform',
        hoursUsed: Number(r.hours_used) || 0,
        requestExpiresAt: r.state === 'requested' ? r.request_expires_at || null : null,
        os: r.kind === 'minipc' ? this.osOf(r) : null,
        // the rented PC's login: { username: 'fc', status: 'ready' | 'pending' | 'unavailable' } (password: rental.login)
        login: this.loginOf(r),
        // the host said it is leaving: at this time the mini-PC moves to another PC (moving) or the rental ends
        quitAt: ENDED.has(r.state) ? null : r.quit_at || null,
        moving: !!r.quit_at && !!r.has_standby,
        notice: ENDED.has(r.state) || !r.quit_at ? null : leavingText(r),
        computerId: this.engine.cart?.computerOf(r.rental_id) ?? null, // parts assembled together share one id
        hostName: r.host_name || r.host?.host_name || null, // the host's username (hub v10+), else null
        start: this.startOf(r), // the start progress bar while a mini-PC starts (null when ready or stopped)
      };
    });
  }

  // Where a starting mini-PC is: asking the host -> making the disk -> getting Ubuntu ready (Ubuntu only, while
  // the host still makes it) -> starting -> connecting. From the host's live progress while a "Starting your computer"
  // window shows it (every second), else from what the host last answered.
  startOf(r) {
    if (r.kind !== 'minipc') return null;
    if (r.state === 'requested') return { ...START.asking };
    if (ENDED.has(r.state) || r.state === 'failover') return null;
    const s = this.sessions.get(r.rental_id);
    if (!s) return { ...START.asking };
    if (s.state === 'ready' || s.state === 'error' || this.startedOnce(r)) return null;
    if (s.state === 'unlocking') return { ...START.connecting };
    if (r.host?.online === false) return { ...START.asking };
    const live = this.liveOf(r.rental_id);
    if (live?.prep) {
      const p = live.prep;
      return {
        pct: 20 + Math.round(p.pct * 0.4), step: 'image', text: p.what === 'ubuntu' ? `Getting ${p.name || 'Ubuntu'} ready` : 'Making your disk',
        prep: { ...p },
      };
    }
    if (live?.state === 'booting') return { ...START.booting };
    if (live?.state === 'running') return { ...START.connecting };
    return startStep(s.message);
  }

  // The host's live start progress for one of my mini-PCs, if it came in the last few seconds (else null).
  liveOf(rentalId) {
    const live = this.consoles.get(rentalId)?.live;
    return live && Date.now() - live.at <= LIVE_FRESH_MS ? live : null;
  }

  // "Use Alpine instead" in the "Starting your computer" window: my Ubuntu PC whose host is still getting Ubuntu ready
  // (or could not) starts the small Linux right away instead. Hosts from V0.0.1.9 can; older ones say no.
  async useAlpine(rentalId) {
    const id = String(rentalId || '');
    const row = this.renting.find((x) => x.rental_id === id && x.kind === 'minipc' && !ENDED.has(x.state));
    if (!row) throw new Error('This computer is not in your list any more.');
    if (!isDesktop(this.osOf(row))) return { os: this.osOf(row) };
    let stream;
    try {
      stream = await this.openTunnel(row, { kind: 'system', os: 'terminal' }, 30000);
    } catch (e) {
      if (/unknown request/i.test(e.message)) {
        throw new Error('This host has an older FastCompute, so it can not switch. Cancel (it is free) and rent Alpine instead.');
      }
      throw new Error(friendly(e));
    }
    stream.destroy();
    this.setOs(id, 'alpine');
    this.log(`rental ${id.slice(0, 8)}: switched to Alpine`);
    const c = this.consoles.get(id);
    if (c) c.live = null;
    this.emit('changed');
    return { os: 'alpine' };
  }
}

module.exports = { RenterRole, startStep, cleanConsoleLine, ConsoleText, CONSOLE_LINES, newPassword, PASS_CHARS, busySeconds };
