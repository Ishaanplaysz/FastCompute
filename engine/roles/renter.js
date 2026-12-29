'use strict';
// Renter side: reaches the mini-PCs, storage and GPUs this user rents through encrypted tunnels (Tor or
// direct), unlocks the mini-PC's private disk with a key that only this PC knows, and runs terminals.
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { isDeepStrictEqual } = require('node:util');
const { Client } = require('ssh2');
const { MICRO, every, newId, sleep, clamp } = require('../util');
const { ENDED, uiSpec, friendly, openTunnel, oneLine, hostText, localGpuPreview, localGraphicsPeer, graphicsLease, GRAPHICS_UNAVAILABLE, VENUS_LAB,
  HCS_GPU, canHaveCard, GPU_PC_UNAVAILABLE, GPU_PC_BUSY, GPU_PC_NO_CARD, GPU_PC_ENDED, GPU_PC_HUNG, graphicsUnavailable, requireRemoteJobs, blenderPreview,
  blenderBackend, farmPreview, DRIVE_ENDED } = require('./common');
const { BLENDER_OFF } = require('../gpu/protocol');
const { deviceId } = require('../vm/gpu-api');
const { RentalNet } = require('../vm/netproxy');
const { DESKTOP_OSES, REAL_DESKTOPS } = require('../vm/ubuntu-image');
const { desktopFiles } = require('./desktop-files');
const { DesktopAudio } = require('./desktop-audio');
const { RenterSpaces } = require('./renter-space');

// The Ubuntu desktops (engine/roles/host.js DESKTOPS): 'ubuntu2604' = 26.04, 'ubuntu2610' = 26.10; and 'ubuntu' = 24.04,
// only for a PC rented before V0.0.3.0.
const isDesktop = (os) => os === 'ubuntu' || DESKTOP_OSES.includes(os);
const hasGnomeImage = (os) => Object.hasOwn(REAL_DESKTOPS, os);
// GPUs need no boot step. The hub calls a new rental 'starting' until the host's first usage report.
function gpuReady(r) {
  return (r.state === 'starting' || r.state === 'active') && !r.card_pc && !r.gpu_connecting && !r.gpu_missing
    && r.host?.online === true && !!r.host.address && !!r.host.pubkey;
}
const gpuLost = (r) => r.gpu_waiting || r.gpu_missing || r.host?.online === false;
const slotId = (r) => r.gpu_root || r.rental_id;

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
// ssh2 disconnects when the missed count exceeds the limit: four 15-second ticks.
const SSH_KEEPALIVE = { keepaliveInterval: 15000, keepaliveCountMax: 3 };
const PING_MIN_MS = 2000;
const PING_TIMEOUT_MS = 4000;
const nextPingAt = new WeakMap();

// ssh2 1.17's own keepalive is a single SSH global request. There is no public Client.ping.
// Replies are FIFO, without IDs: never queue behind another request or remove a timed-out
// callback. Its eventual reply must not be mistaken for the next keepalive's.
function sshPing(conn) {
  const { _protocol: protocol, _callbacks: replies, _sock: sock } = conn;
  const start = performance.now();
  if (typeof protocol?.ping !== 'function' || !Array.isArray(replies) || replies.length ||
      !sock?.writable || sock.destroyed || sock.writableNeedDrain || start < (nextPingAt.get(conn) || 0)) return null;
  nextPingAt.set(conn, start + PING_MIN_MS);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), PING_TIMEOUT_MS);
    const reply = (failed) => {
      clearTimeout(timer);
      const ms = performance.now() - start;
      // SSH REQUEST_FAILURE (true) is a real reply too. A lost connection passes an Error.
      resolve(typeof failed === 'boolean' && ms < PING_TIMEOUT_MS ? ms : null);
    };
    replies.push(reply);
    try {
      protocol.ping();
    } catch {
      if (replies[0] === reply) replies.shift();
      reply();
    }
  });
}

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
  stop_timer: 'Stopped by your timer.',
  renter_canceled: 'You canceled the request.',
  host_lost: 'The host went offline for too long.',
  host_stopped: 'The host stopped sharing.',
  host_left: 'The host stopped sharing (they told you before).',
  gpu_upgraded: 'Switched to a closer GPU match.',
  out_of_credit: 'Stopped: out of credits.',
  host_denied: 'The host said no. Try another host.',
  request_expired: 'The host did not answer in time. Try another host.',
  request_unavailable: 'That rental is no longer available. Nothing was charged.',
  cash_removed: 'Stopped: it was paid with Cash credits, and Cash credits were removed.',
  // hub v15
  never_ready: 'It never got ready on the host, so it stopped after 45 minutes.',
  price_no_answer: 'You did not answer the price question within 45 minutes, so it stopped. Nothing was charged for the new PC.',
  gpu_not_confirmed: 'Stopped: this PC did not say how long the graphics card worked.',
  renter_gone: 'Stopped: FastCompute on this PC was closed for more than 3 minutes.',
  storage_unpaid: 'Stopped: not enough credits for 30 more days of storage.',
  storage_wallet_limit: 'Storage stopped: not enough Wallet limit left to renew this copy.',
  wallet_limit: 'Stopped: you reached your Wallet limit.',
  computer_limit: 'Stopped: this computer reached its spending limit.',
  computer_stopped: 'Stopped with its computer.',
  moderator_stopped: 'A moderator stopped it.',
  account_banned: 'Stopped: one of the accounts was blocked.',
};

// The hub also says never_ready when the price question after a move was never answered.
const endText = (r) => END_TEXT[r.end_reason === 'never_ready' && r.price_ok === false ? 'price_no_answer' : r.end_reason] || 'Ended.';

// What a renter sees when their host gave notice.
function leavingText(r) {
  const at = new Date(r.quit_at);
  const time = Number.isNaN(at.getTime()) ? 'soon' : `at ${at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
  if (r.kind === 'gpu') return `Host #${r.host?.alias || '…'} (${oneLine(r.gpu_name || 'GPU', 80)}) is leaving ${time}. `
    + (r.gpu_original ? 'We’ll look for a similar GPU then.' : 'This rental ends then.') + ' Jobs do not move to another card.';
  if (r.has_standby) {
    const paid = r.pay_with !== 'cash_hours' && Object.values(r.prices || {}).some((v) => Number(v) > 0);
    return `The host is leaving ${time}. Your mini-PC will move to another PC by itself. ${paid ? "From then on that PC's own price counts. " : ''}Save your work before then.`;
  }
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
// host is not trusted: only known words and numbers are kept, and the words are the app's own.
const LIVE_STATES = ['preparing', 'booting', 'running', 'error'];
const PREP_STEPS = ['download', 'setup', 'pack', 'check'];
const PREP_VERB = { download: 'Downloading', setup: 'Setting up', pack: 'Packing', check: 'Checking' }; // (as host.js)
const LIVE_FRESH_MS = 8000;
const shortText = (v, max) => cleanConsoleLine(typeof v === 'string' ? v : '').slice(0, max);
// The line under the bar (host.js prepWords): only these, with the host's numbers in them...
const NUM = String.raw`\d{1,7}(?:\.\d{1,2})?`;
const PREP_DETAILS = [
  /^(?:Checking the download|Packing it into one file|Checking that it is all there|Waiting for its turn|Downloading Ubuntu|Starting the setup computer)$/,
  /^Getting Ubuntu \d{2}\.\d{2}(?: Server| Desktop)?$/,
  new RegExp(String.raw`^Downloaded ${NUM} of ${NUM} MB(?:, ${NUM} MB/s)?$`),
  new RegExp(String.raw`^Checking the download: checked ${NUM} of ${NUM} MB$`),
  new RegExp(String.raw`^Waiting for free memory \(${NUM} GB free, needs ${NUM} GB\)$`),
];
// ...or the setup's numbers after its own words ("Installing the desktop: installed 9 of 153 parts"): the numbers only.
const SETUP_NUMBERS = new RegExp(String.raw`(?:^|: )((?:(?:downloading|downloaded|installed|removed|copied|checked) ${NUM} of ${NUM} (?:MB|GB|parts)`
  + String.raw`|downloaded ${NUM} MB of package lists)(?: \(still working: \d{1,6} s\))?|still working: \d{1,6} s)$`);
function prepDetail(v) {
  const t = shortText(v, 120);
  if (PREP_DETAILS.some((re) => re.test(t))) return t;
  const m = SETUP_NUMBERS.exec(t);
  return m ? m[1][0].toUpperCase() + m[1].slice(1) : '';
}
function cleanLive(p) {
  if (!p || typeof p !== 'object') return null;
  let prep = null;
  if (p.prep && typeof p.prep === 'object') {
    const what = p.prep.what === 'small' ? 'small' : 'ubuntu';
    // the Ubuntu's name ("Ubuntu 26.04", hosts from V0.0.1.9; "Ubuntu 26.04 Server" or "... Desktop", V0.0.2.1)
    const name = typeof p.prep.name === 'string' && /^Ubuntu \d{2}\.\d{2}( Server| Desktop)?$/.test(p.prep.name) ? p.prep.name : null;
    const step = PREP_STEPS.includes(p.prep.step) ? p.prep.step : 'setup';
    prep = {
      what,
      ...(name ? { name } : {}),
      pct: Math.max(0, Math.min(100, Math.round((Number(p.prep.pct) || 0) * 10) / 10)),
      step,
      label: what === 'small' ? 'Getting the mini-PC ready' : `${PREP_VERB[step]} ${name || 'Ubuntu'}`,
      detail: prepDetail(p.prep.detail),
    };
  }
  return {
    state: LIVE_STATES.includes(p.state) ? p.state : null,
    os: isDesktop(p.os) ? p.os : 'terminal',
    text: typeof p.text === 'string' && p.text ? hostText(p.text, p.state !== 'error') : '',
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
function maxRatePerHour(r, extraPct) {
  const p = r.prices || {};
  const s = r.spec || {};
  let micro = 0;
  if (r.kind === 'minipc') {
    micro = (Number(s.cores) || 0) * (Number(p.cpu_core_h) || 0) + (Number(s.ram_gb) || 0) * (Number(p.ram_gb_h) || 0)
      + ((Number(s.disk_gb) || 0) * (Number(p.disk_gb_day) || 0)) / 24;
  } else if (r.kind === 'storage') {
    // No hourly cost for prepaid storage.
    micro = p.gb !== undefined && p.gb !== null ? 0 : ((Number(s.gb) || 0) * (Number(p.gb_day) || 0)) / 24;
  } else if (r.kind === 'gpu') {
    micro = (Number(p.gpu_min) || 0) * 60;
  }
  // Every rental keeps the share it started with. Hubs that don't send it (and rentals from then) take 25%.
  if (r.backup && (r.backup_charging ?? r.has_standby)) micro *= 1 + Number(r.backup_extra ?? (extraPct ?? 25) / 100);
  return Math.round(micro) / MICRO;
}

// ssh2 errors that carry the mini-PC's own words (why it hung up, or why it said no to a channel): the mini-PC runs on
// the host's PC, so its words are not shown; they stay in e.detail for the log.
function sshError(err) {
  const words = String(err?.message || '');
  if (typeof err?.code === 'number') return Object.assign(new Error('The mini-PC closed the connection.'), { detail: oneLine(words) });
  if (/^\(SSH\) Channel open failure/.test(words)) return Object.assign(new Error('The mini-PC said no.'), { detail: oneLine(words) });
  // (checkHostKey said no)
  if (/^Host denied/.test(words)) return Object.assign(new Error('Safety check failed: that is not the PC you rented.'), { fatal: true });
  // ssh2 calls every broken connection fatal; here that would mean "never try again" (MiniPcSession.run)
  if (err?.fatal) err.fatal = false;
  return err;
}

// fc-unlock (engine/vm/guest/fc-unlock) did not unlock, in the app's words (2, the wrong key, is handled first).
const UNLOCK_FAILED = { 3: 'Your private disk has other files on it, so FastCompute did not touch it.' };

function execWithInput(conn, command, input, timeoutMs, signal, operation = command) {
  let timer, abort;
  return new Promise((resolve, reject) => {
    // The channel open itself can stall even when SSH keepalives still work.
    let channel;
    let stopped = false;
    const stop = (err) => {
      stopped = true;
      reject(err);
      channel?.close();
    };
    abort = () => stop(signal.reason);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', abort);
    timer = setTimeout(() => stop(new Error(`${operation} timed out`)), timeoutMs);
    conn.exec(command, (err, ch) => {
      if (err) {
        reject(sshError(err));
        return;
      }
      ch.on('error', (e) => reject(sshError(e)));
      if (stopped) {
        ch.close();
        return;
      }
      channel = ch;
      let out = '';
      let stdout = '';
      let code = null;
      ch.on('data', (d) => {
        stdout += d;
        out += d;
      });
      ch.stderr.on('data', (d) => { out += d; });
      ch.on('exit', (c) => { code = c; });
      ch.on('close', () => resolve({ code, out, stdout }));
      if (typeof input === 'function') input(ch); // (it writes what the command asks for)
      else ch.end(input);
    });
  }).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  });
}

// fc-netd (engine/vm/guest/fc-netd), put into the rented PCs by RenterRole.ensureNetd(): its text with Linux line endings
// (whatever this checkout has: "#!/usr/bin/env python3\r" would not run) and that text's SHA-256.
const NETD_FILE = path.join(__dirname, '..', 'vm', 'guest', 'fc-netd');
const NETD_BIN = '/usr/local/sbin/fc-netd';
function netdFile() {
  const text = fs.readFileSync(NETD_FILE, 'utf8').replace(/\r\n/g, '\n');
  return { text, sha: crypto.createHash('sha256').update(text).digest('hex') };
}
// As root in the rented PC (inside '...': no ' in it): the copy fc put in ~fc/.cache/fc-netd becomes NETD_BIN only if it
// is exactly that text (nothing in the PC changed it on the way), then "fc-netd install" (--restart: a new version).
function netdSetup(sha) {
  const copy = `${NETD_BIN}.new`;
  return ['set -e', 'umask 077',
    `cat ~fc/.cache/fc-netd/fc-netd.new > ${copy}`,
    'rm -f ~fc/.cache/fc-netd/fc-netd.new',
    `echo "${sha}  ${copy}" | sha256sum -c >/dev/null 2>&1 || { rm -f ${copy}; echo "fc-netd: the copy changed on the way"; exit 3; }`,
    `chmod 0755 ${copy}`,
    `again=; cmp -s ${copy} ${NETD_BIN} || again=--restart`,
    `mv -f ${copy} ${NETD_BIN}`,
    `exec ${NETD_BIN} install $again`,
  ].join('\n');
}

// Older GNOME rentals keep their original disk. Run the current launcher as fc, not root.
// The graphics preview always uses XFCE; other 26.x hosts can have either desktop.
function desktopStart(system, size, graphics) {
  const basic = `/usr/local/bin/fc-desktop start ${size}`;
  if (graphics === VENUS_LAB || !hasGnomeImage(system)) {
    const env = graphics === VENUS_LAB ? require('../vm/guest-graphics').desktopEnv : '';
    return { command: env + basic, input: '', timeout: 90000 };
  }
  const file = path.join(__dirname, '..', 'vm', 'guest-ubuntu-desktop', 'fc-desktop');
  const input = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const sha = crypto.createHash('sha256').update(input).digest('hex');
  const command = [
    `if [ ! -x /usr/local/sbin/fc-gnome-session ]; then exec ${basic}; fi`,
    'set -e; umask 077',
    'dir="$HOME/.cache/fastcompute"; mkdir -p "$dir"',
    'tmp=$(mktemp "$dir/fc-desktop.XXXXXX")',
    'trap \'rm -f "$tmp"\' EXIT',
    'cat >"$tmp"',
    `[ "$(sha256sum <"$tmp" | cut -c1-64)" = ${sha} ] || exit 1`,
    'chmod 700 "$tmp"; mv -fT "$tmp" "$dir/fc-desktop"',
    `exec "$dir/fc-desktop" start ${size}`,
  ].join('\n');
  // Let the guest's two-minute cold login finish before giving up on the SSH channel.
  return { command, input, timeout: 150000 };
}

// While a mini-PC's host has not been reached yet in private mode: a host's new private (Tor) address can take a few
// minutes before others can reach it.
const PRIVATE_WAIT = 'Reaching the host through private mode (this can take a few minutes)…';

// A PC that can't have the graphics card I pay for right now. It is off then, and costs nothing (ensureCard).
const CARD_MODERATED = 'A moderator ended the graphics card of this PC, so the PC is off. You pay nothing for it now.';
const CARD_STOPPED = 'You stopped the graphics card of this PC, so the PC is off. Its files stay. To start it again, quit FastCompute and open it.';
const CARD_WAIT = "This PC's graphics card is in use or not shared right now. FastCompute tries again by itself. Your files stay.";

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

  // Even a direct host can advertise an onion address as a backup.
  privateWait() {
    return !this.reached && !!this.role.engine.profile?.settings?.privateMode && !!this.rental.host?.address?.onion;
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
          if (this.closed || this.conn) return;
          // A drop during unlock belongs to this loop, not a second retry.
          await sleep(2000);
        } catch (e) {
          if (this.closed) return;
          const conn = this.conn;
          this.conn = null;
          conn?.end();
          this.stopCardClock();
          this.role.log(`ssh ${this.id.slice(0, 8)}: ${e.message}${e.detail ? ` (the mini-PC said: ${e.detail})` : ''}`);
          // ("not right now" can pass, so it only counts before the first start)
          const noCard = e.message === GPU_PC_NO_CARD
            || ([GPU_PC_UNAVAILABLE, GPU_PC_BUSY].includes(e.message) && !this.role.startedOnce(this.rental));
          if (!e.retry && noCard && await this.endWithoutCard()) return;
          if (e.message === DRIVE_ENDED && !this.toldFull) {
            this.toldFull = true; // (when the rental is over, only "the host stopped" would be left to read)
            this.role.engine.toast?.('warn', e.message);
          }
          if (e.fatal || [GRAPHICS_UNAVAILABLE, GPU_PC_HUNG].includes(e.message)) {
            this.set('error', e.message);
            return;
          }
          this.attempt += 1;
          // e.retry: the host answered (it is still making the mini-PC), so it was reached
          if (e.retry) this.reached = true;
          this.set('connecting', e.retry || e.wait ? e.message : this.privateWait() ? PRIVATE_WAIT : friendly(e));
          // e.retry: the host answered that it is still making the mini-PC (it already waited a while): ask again soon
          await sleep(e.wait || (e.retry ? 2000 : Math.min(30000, 1500 * this.attempt)));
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
    const paid = !!role.vaultRecord(this.rental).card && await this.ensureCard(); // the card of someone who is not a friend
    if (this.closed) return;
    const { stream, graphics } = await role.openSshTunnel(this.rental, true);
    const card = graphics?.backend === HCS_GPU; // the host's own graphics card is in it; the rest is like a normal PC
    const offline = graphics && !card;
    if (this.closed) {
      stream.destroy();
      return;
    }
    this.reached = true;
    const first = paid && role.cardUnproven(this.rental); // (such a card counts from when it worked here once: checkCard)
    if (paid && !first) this.startCardClock();
    const conn = new Client();
    this.connectingStream = stream;
    // A clean shutdown can half-close the tunnel without a 'close' from ssh2.
    conn.on('end', () => stream.destroy());
    await new Promise((resolve, reject) => {
      const fail = (err) => {
        conn.removeAllListeners('ready');
        stream.destroy();
        reject(sshError(err));
      };
      const lost = () => fail(new Error('Connection closed while logging in.'));
      conn.once('close', lost);
      conn.once('ready', () => {
        conn.off('error', fail);
        conn.off('close', lost);
        resolve();
      });
      // on, not once: ssh2 can raise a second error (a broken tunnel while connecting), and an 'error' with no
      // listener kills the engine
      conn.on('error', fail);
      conn.connect({
        sock: stream,
        username: 'fc',
        privateKey: identity.renterSsh.private,
        hostVerifier: (key) => role.checkHostKey(this.rental, key),
        readyTimeout: 90000,
        ...SSH_KEEPALIVE,
      });
    }).finally(() => { this.connectingStream = null; });
    conn.on('error', (e) => role.log(`ssh ${this.id.slice(0, 8)}: ${e.message}`));
    conn.on('close', () => {
      if (this.conn !== conn) return;
      this.conn = null;
      this.graphics = null;
      this.stopCardClock();
      role.closeDesktop({ rentalId: this.id });
      if (!this.closed) {
        this.set('connecting', 'Reconnecting…');
        if (!this.running) setTimeout(() => this.run(), 2000);
      }
    });
    if (this.closed) {
      conn.end();
      return;
    }
    this.conn = conn;
    this.via = stream.via;
    this.set('unlocking', 'Unlocking your private disk…');
    const pass = role.passphrase(this.rental);
    const { code, out, stdout } = await execWithInput(conn, 'sudo -n /usr/local/sbin/fc-unlock', `${pass}\n`, 180000);
    if (this.closed || this.conn !== conn) return;
    if (code === 2) {
      const e = new Error('Your private disk did not accept the key saved on this PC.');
      e.fatal = true;
      throw e;
    }
    if (code !== 0) {
      // (what the mini-PC printed only goes to the log: the host runs it)
      const e = new Error(UNLOCK_FAILED[code] || 'Could not unlock your private disk. Trying again…');
      e.detail = oneLine(out || `exit ${code}`, 200);
      throw e;
    }
    role.afterUnlock(this.rental, stdout);
    // On first boot only, overlap GNOME with the remaining login work, never with disk unlock.
    // The launcher retries on open if the user session is not ready yet.
    if (!offline && hasGnomeImage(role.osOf(this.rental)) && role.editionOf(this.rental) === 'desktop' && !role.startedOnce(this.rental)) {
      const start = 'if [ -x /usr/local/sbin/fc-gnome-session ]; then sudo -n /usr/local/sbin/fc-gnome-session start; fi';
      execWithInput(conn, start, '', 15000).then(({ code }) => {
        if (code !== 0) role.log(`desktop ${this.id.slice(0, 8)}: early GNOME start exited ${code}`);
      }, (err) => role.log(`desktop ${this.id.slice(0, 8)}: early GNOME start: ${oneLine(err.message, 200)}`));
    }
    await role.setLoginPassword(this, conn);
    if (this.closed || this.conn !== conn) return;
    if (!graphics) await role.spaces.open(this, conn);
    if (this.closed || this.conn !== conn) return;
    if (card) {
      const { gpu } = stream.status;
      const name = typeof gpu?.name === 'string' ? oneLine(gpu.name, 80) : '';
      this.graphics = graphics.backend;
      this.gpuText = name ? `Graphics card: ${name}` : 'With a graphics card';
    } else if (graphics) {
      if (graphics.backend !== VENUS_LAB) throw new Error(GRAPHICS_UNAVAILABLE);
      const { probe, isArc } = require('../vm/guest-graphics');
      const result = await execWithInput(conn, probe, '', 45000);
      if (this.closed || this.conn !== conn) return;
      if (result.code !== 0 || !isArc(result.stdout)) {
        role.log(`graphics: ${oneLine(result.out, 240)}`);
        throw new Error(GRAPHICS_UNAVAILABLE);
      }
      this.graphics = graphics.backend;
    }
    this.attempt = 0;
    role.markStarted(this.rental);
    this.set('ready', 'Ready');
    if (!first) this.confirmReady();
    if (!offline) this.startInternet();
    if (!first) this.startUseCheck();
    if (card || (!graphics && !role.engine.config?.loopbackOnly)) role.ensureNetd(this, conn);
    if (card) this.checkCard(conn, first).catch((e) => role.log(`graphics card ${this.id.slice(0, 8)}: ${e.message}`));
  }

  // The PC should have its host's graphics card but can't get it. Until the card has worked in it once, the rental ends
  // by itself: a PC without the card is not what I picked. Later my files are in it, so it stays mine and tries again.
  async endWithoutCard() {
    if (this.closed || !this.role.cardUnproven(this.rental)) return false;
    const { engine } = this.role;
    this.set('error', GPU_PC_ENDED);
    try {
      await engine.endRental({ rentalId: this.id });
    } catch (e) {
      this.role.log(`end ${this.id.slice(0, 8)}: ${e.message}`);
      return false;
    }
    engine.toast('warn', GPU_PC_ENDED);
    return true;
  }

  // The host put its graphics card into the PC. Its Ubuntu says in this file whether the card works there too, up to two
  // minutes after the start, later if it is slow (engine/vm/guest-ubuntu-gpu/fc-gpu-mount). Only a clear No counts: no
  // answer, or one that says nothing, is asked for again, now and at the next connection.
  // first: a card I pay for that never worked here. Its host counts after 330 seconds (host.js cardCounts), so no good
  // answer until then is a No.
  async checkCard(conn, first = false) {
    let said = null;
    let code = null;
    if (first) this.cardCheckUntil ??= Date.now() + 240_000;
    for (let i = 0; i < (said ? 90 : 45) && !['ready', 'failed', 'none', 'off'].includes(said?.state); i++) {
      if (i && first && Date.now() > this.cardCheckUntil) break;
      if (i) await sleep(3000);
      if (this.closed || this.conn !== conn) return;
      const answer = await execWithInput(conn, 'head -c 65536 /run/fc-gpu.json || [ -c /dev/dxg ]', '', 15000)
        .catch((e) => this.role.log(`graphics card ${this.id.slice(0, 8)}: ${oneLine(e.message, 200)}`));
      code = answer?.code;
      try {
        said = JSON.parse(answer.stdout);
      } catch {
        // not written yet, or no answer
      }
    }
    if (this.closed || this.conn !== conn) return;
    if (said?.state === 'ready') {
      this.role.markCardWorked(this.rental);
      if (first) {
        this.startCardClock();
        this.confirmReady();
        this.startUseCheck();
      }
      return;
    }
    this.role.log(`graphics card ${this.id.slice(0, 8)}: ${oneLine(said?.reason || 'its Ubuntu says nothing about it', 200)}`);
    const no = first || (said ? ['failed', 'none', 'off'].includes(said.state) : code === 1);
    if (no && await this.endWithoutCard()) return;
    const unsure = !no && this.role.cardUnproven(this.rental);
    if (!said && !no && !unsure) return;
    this.gpuText = `The graphics card ${unsure ? 'could not be checked' : 'stopped working'}. Save your files, then restart this PC.`;
    this.role.emit('changed');
  }

  // The graphics card of someone who is not a friend is its own rental, for this PC only (engine.bookCard). Its host starts
  // the PC only while it sees that rental. It ends when my app is closed, so here it is rented again first.
  async ensureCard() {
    const { role, id } = this;
    const { engine } = role;
    const { card, graphics } = role.vaultRecord(this.rental);
    if (!card || graphics?.backend !== HCS_GPU) return false;
    if (card.failed) throw new Error(GPU_PC_UNAVAILABLE); // (rentMiniPC could not book it or end this PC: run ends it)
    if (!role.cardOf(id)) await engine.freshSync();
    if (this.closed) return false;
    const now = role.cardOf(id);
    if (now) {
      Object.assign(this, { cardId: now.rental_id, hadCard: true });
      return true;
    }
    const [last] = role.renting.filter((r) => r.card_pc === id).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    const off = last?.end_reason === 'moderator_stopped' ? CARD_MODERATED
      : last?.end_reason === 'renter_stopped' && this.hadCard ? CARD_STOPPED : null;
    if (off) throw Object.assign(new Error(off), { fatal: true });
    let r;
    try {
      r = await engine.bookCard(id, card, this.rental.computer_limit_micro != null);
    } catch (e) {
      if (e.hubOld || /did not answer in time|can't reach the hub|not connected to the hub|lost connection to the hub|fetch failed|very busy/i.test(e.message)) throw e;
      if (!role.startedOnce(this.rental)) throw new Error(GPU_PC_UNAVAILABLE); // (then run ends this PC)
      throw Object.assign(new Error(/not available|can't give you|in use|price changed/i.test(e.message) ? CARD_WAIT : e.message), { wait: 30_000 });
    }
    Object.assign(this, { cardId: r.rental_id, hadCard: true, cardLeft: 0, cardOffAt: null });
    await engine.freshSync();
    return true;
  }

  // How long this PC really ran with the card I pay for. The hub takes the smaller of this and what the host says, and
  // ends the card when this app says nothing for about 5 minutes.
  startCardClock() {
    if (this.cardTimer || this.closed) return;
    const off = this.cardOffAt; // (after a short drop: the PC went on meanwhile, and its host counted that too)
    this.cardAt = off && Date.now() - off < 300_000 ? off : Date.now();
    this.cardTimer = setInterval(() => this.confirmCard(), 60_000);
    this.cardTimer.unref?.();
  }

  stopCardClock() {
    if (!this.cardTimer) return;
    clearInterval(this.cardTimer);
    this.cardTimer = null;
    this.confirmCard();
    this.cardOffAt = this.cardAt;
  }

  confirmCard() {
    const { hub } = this.role.engine;
    const now = Date.now();
    this.cardLeft = (this.cardLeft || 0) + Math.min(300, (now - this.cardAt) / 1000);
    this.cardAt = now;
    const id = this.role.cardOf(this.id)?.rental_id || this.cardId;
    const seconds = Math.min(300, Math.round(this.cardLeft * 10) / 10);
    if (!hub || !id || seconds < 1) return;
    this.cardLeft -= seconds;
    this.lastCard = hub.rpc('report_gpu_use', { p_rental: id, p_gpu_s: seconds }).catch((e) => {
      this.cardLeft += seconds;
      this.role.log(`graphics card time ${this.id.slice(0, 8)}: ${e.message}`);
    });
  }

  // Hub v15: the mini-PC costs nothing until we say it is ready (older hubs don't know this; the use check below
  // says it too, a few minutes later).
  confirmReady() {
    const { engine } = this.role;
    engine.hub.rpc('rental_ready', { p_rental: this.id, p_epoch: this.rental.epoch }).then(() => engine.syncNow?.(), (e) => {
      if (!e.hubOld) this.role.log(`ready ${this.id.slice(0, 8)}: ${e.message}`);
    });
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
  // Because it is my internet, each rental has limits (RentalNet: open connections, new ones a minute, data an hour)
  // and a switch in My stuff ("Internet for this computer", rental.internet) that turns the pipe off.
  startInternet() {
    if (this.inet || this.closed || this.role.internetOff(this.rental)) return;
    const role = this.role;
    const card = this.graphics === HCS_GPU; // it has the internet in private test builds too
    const identity = role.engine.identity;
    const inet = { client: null, timer: null, attempt: 0, sockets: new Set(), stopped: false };
    this.inet = inet;
    if (!this.netUse) this.netUse = new RentalNet();
    const netUse = this.netUse;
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
        port = await (card ? role.ensureCardProxy() : role.ensureProxy());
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
          if (role.engine.config?.loopbackOnly && !card) {
            role.log(`mini-PC ${this.id.slice(0, 8)}: local GPU service only`);
            return;
          }
          role.log(`internet ${this.id.slice(0, 8)}: on (through this PC)`);
          if (this.conn) role.ensureNetd(this, this.conn); // (the Alpine PC gets nftables for it from the internet)
        });
      });
      client.on('tcp connection', (info, accept, reject) => {
        if (inet.stopped || info.destPort !== 3128) {
          reject();
          return;
        }
        const why = netUse.refuse();
        if (why) {
          reject();
          this.netLimitNote(why);
          return;
        }
        const ch = accept();
        netUse.opened();
        const sock = net.connect({ host: '127.0.0.1', port });
        // Which computer this connection comes from (gpu.fastcompute.internal answers for its graphics card).
        let localPort = null;
        sock.once('connect', () => {
          localPort = sock.localPort;
          role.vmPorts.set(localPort, this.id);
        });
        inet.sockets.add(sock);
        const count = (d) => {
          if (!netUse.count(d.length)) return;
          // this hour's data is used up: every open connection ends (new ones are refused until the hour is over)
          for (const s of inet.sockets) s.destroy();
          this.netLimitNote('data');
        };
        ch.on('data', count);
        sock.on('data', count);
        sock.on('error', () => ch.destroy());
        ch.on('error', () => sock.destroy());
        sock.on('close', () => {
          netUse.closed();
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
        ...SSH_KEEPALIVE,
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

  // A rental's internet hit a limit (RentalNet): the log says which; the data cap also tells the person, once an hour.
  netLimitNote(why) {
    const now = Date.now();
    this.netNoted = this.netNoted || {};
    if (now - (this.netNoted[why] || 0) < 3_600_000) return;
    this.netNoted[why] = now;
    const what = { data: 'used 10 GB in one hour', open: 'has 64 connections open', rate: 'opened 300 connections in one minute' };
    this.role.log(`internet ${this.id.slice(0, 8)}: limit reached (the computer ${what[why] || why})`);
    if (why === 'data') {
      this.role.engine.toast?.('info', 'One of your computers used a lot of internet (10 GB in one hour), so its internet is '
        + 'paused for a while. It comes back by itself within the hour.');
    }
    this.role.engine.emitState?.();
  }

  shell(cols, rows) {
    return new Promise((resolve, reject) => {
      if (!this.conn) {
        reject(new Error('Your mini-PC is not connected yet.'));
        return;
      }
      this.conn.shell({ term: 'xterm-256color', cols, rows }, (err, ch) => (err ? reject(sshError(err)) : resolve(ch)));
    });
  }

  waitReady(ms, signal) {
    return new Promise((resolve, reject) => {
      const done = (err) => {
        clearTimeout(timer);
        this.off('state', onState);
        signal?.removeEventListener('abort', onState);
        if (err) reject(err);
        else resolve();
      };
      const onState = () => {
        if (signal?.aborted) done(signal.reason);
        else if (this.closed) done(new Error('That PC is not running.'));
        else if (this.state === 'ready') done();
        else if (this.state === 'error') done(new Error(this.message));
      };
      const timer = setTimeout(() => done(new Error(`Your mini-PC is not ready yet. ${this.message}`)), ms);
      this.on('state', onState);
      signal?.addEventListener('abort', onState);
      onState();
    });
  }

  close() {
    this.closed = true;
    this.emit('state');
    this.desktopRequest?.abort(new Error('That PC is not running.'));
    this.connectingStream?.destroy();
    this.stopInternet();
    this.stopUseCheck();
    this.stopCardClock();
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
    this.rentingLoaded = false; // true once the hub sent this account's list
    this.sessions = new Map(); // rentalId -> MiniPcSession
    this.terms = new Map(); // termId -> { ch, rentalId, conn }
    this.desktops = new Map(); // rentalId -> { wss, token, port } (Ubuntu desktop screens)
    this.osCache = new Map(); // rentalId -> 'terminal' | 'alpine' | 'ubuntu' | 'ubuntu2604' | 'ubuntu2610'
    this.editionCache = new Map(); // rentalId -> 'desktop' | 'server' (Ubuntu PCs, V0.0.2.1)
    this.netOffCache = new Map();
    this.loginState = new Map(); // rentalId -> 'ready' | 'unavailable' (its password, set when this PC connects)
    this.startedCache = new Map(); // rentalId -> true once its mini-PC was ready here (no start progress after that)
    this.backupHistoryCache = new Map();
    this.consoles = new Map(); // rentalId -> a starting mini-PC's screen for the "Starting your computer" window
    this.consoleSweep = null;
    this.storage = null;
    this.gpuClient = null;
    this.gpuApi = null; // gpu.fastcompute.internal inside my computers (engine/vm/gpu-api.js)
    this.gpuSearchErrors = new Map();
    this.blenderTasks = new Set();
    this.vmPorts = new Map(); // this PC's end of a computer's internet connection (local port) -> its rental id
    this.spaces = new RenterSpaces(this, execWithInput); // "Give my rented PC more space"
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
    this.rentingLoaded = false; // (the next account must not be judged by this account's rentals)
    this.gpuPv?.cut('renter stopped');
    for (const task of this.blenderTasks) task.controller.abort();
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
    const { hub } = this.engine;
    const cards = [...this.sessions.values()].map((s) => [s, this.cardOf(s.id)?.rental_id]).filter(([, id]) => id);
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
    // Nobody says how long a card I pay for works while this app is closed, so its rental ends now. That PC turns off and
    // keeps its files. The card is rented again when the app is back (ensureCard).
    const ended = cards.map(([s, id]) => Promise.resolve(s.lastCard).then(() => hub.rpc('end_rental', { p_rental: id }))
      .catch((e) => this.log(`end a graphics card: ${e.message}`)));
    this.backupHistoryCache.clear();
    for (const id of [...this.consoles.keys()]) this.dropConsole(id);
    for (const id of [...this.desktops.keys()]) this.closeDesktop({ rentalId: id });
    const proxy = this.proxy;
    const cardProxy = this.cardProxy;
    this.proxy = null;
    this.proxyPort = null;
    this.cardProxy = null;
    await proxy?.close().catch(() => {});
    await cardProxy?.then((c) => c.proxy.close()).catch(() => {});
    try {
      this.storage?.close();
    } catch {
      // already closed
    }
    this.storage = null;
    this.gpuClient = null;
    this.gpuApi = null;
    this.gpuSearchErrors.clear();
    this.vmPorts.clear();
    this.spaces.clear();
    if (ended.length) await Promise.race([Promise.all(ended), sleep(3000)]);
  }

  onSync(s) {
    const previous = this.renting;
    this.renting = s.renting || [];
    this.rentingLoaded = Array.isArray(s.renting);
    // A dedicated GPU-PV pair never makes an SSH session, even on cancelled checkout.
    if (this.gpuPv) {
      this.gpuPv.onSync();
      this.emit('changed');
      return;
    }
    for (const task of this.blenderTasks) if (!task.current()) task.controller.abort();
    for (const id of this.gpuSearchErrors.keys()) {
      if (!this.renting.some((r) => r.rental_id === id && r.gpu_original && gpuLost(r))) this.gpuSearchErrors.delete(id);
    }
    // Respond to a departure as soon as the hub tells us. Retry on the regular timer, not every sync.
    for (const r of this.renting) {
      if (r.gpu_original && gpuLost(r) && !previous.some((old) => old.rental_id === r.rental_id && gpuLost(old))) {
        this.checkGpu(r);
      }
    }
    const active = new Map();
    // hub v17: a mini-PC that moved to a PC that costs a lot more stays closed until I say yes (rental.acceptPrice)
    for (const r of this.renting) {
      if (r.kind === 'minipc' && !ENDED.has(r.state) && r.price_ok !== false && !this.startedElsewhere(r)) active.set(r.rental_id, r);
    }
    for (const [id, sess] of this.sessions) {
      const r = active.get(id);
      if (!r || r.epoch !== sess.epoch || (sess.graphics && !this.graphicsValid(r, this.vaultRecord(r).graphics))) {
        sess.close();
        this.sessions.delete(id);
        this.closeTerminalsOf(id);
        this.closeDesktop({ rentalId: id });
      } else {
        sess.rental = r; // the host's address may have changed
      }
    }
    if (this.started) {
      for (const [id, r] of active) {
        if (!this.sessions.has(id) && !this.spaces.holds(id)) this.sessions.set(id, new MiniPcSession(this, r));
      }
    }
    this.spaces.onSync();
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
          const { proxy, port } = await this.newProxy(this.engine.config?.loopbackOnly);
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

  // In a private test build that proxy only answers for the GPU service. A PC with the host's own graphics card (HCS_GPU)
  // has the internet there too, through a second one.
  async ensureCardProxy() {
    this.cardProxy ??= this.newProxy(false);
    try {
      return (await this.cardProxy).port;
    } catch (e) {
      this.cardProxy = null;
      throw e;
    }
  }

  async newProxy(localOnly) {
    const { NetProxy, publicAddresses } = require('../vm/netproxy');
    const { GPU_HOST } = require('../vm/gpu-api');
    // NetProxy answers GPU_HOST locally before checking whether it may forward a request.
    const proxy = new NetProxy({
      allow: () => !localOnly && this.started && (this.engine.transportMode !== 'tor' || !!this.engine.tor?.socksPort),
      upstream: () => (this.engine.transportMode === 'tor'
        ? { type: 'socks5', host: '127.0.0.1', port: this.engine.tor?.socksPort }
        : { type: 'direct' }),
      ownAddresses: localOnly ? null : publicAddresses, // No STUN in the private build.
      log: (l) => this.log(`internet: ${l}`),
      local: { [GPU_HOST]: (client, req) => this.gpuApiHandler()(client, req) },
    });
    return { proxy, port: await proxy.listen() };
  }

  // The running rental of the graphics card I pay for in my PC (hub v17 card_pc), or null.
  cardOf(id) {
    return this.renting.find((r) => r.kind === 'gpu' && r.card_pc === id && !ENDED.has(r.state)) || null;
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

  // V0.0.2.1 "Desktop or Server?": 'desktop' or 'server' for my Ubuntu PCs (null for the others). Kept on this PC with
  // the os; else what the hub says (hub v15), else the desktop (rentals from before V0.0.2.1).
  editionOf(rental) {
    if (!isDesktop(this.osOf(rental))) return null;
    const id = rental.rental_id;
    if (!this.editionCache.has(id)) {
      const mine = this.vaultRecord(rental).edition;
      const said = mine === 'server' || mine === 'desktop' ? mine : rental.edition;
      this.editionCache.set(id, said === 'server' ? 'server' : 'desktop');
    }
    return this.editionCache.get(id);
  }

  // paid: the PC of someone who is not a friend, whose card is its own rental (ensureCard)
  graphicsValid(pc, binding, paid = !!pc && !!this.vaultRecord(pc).card) {
    return this.graphicsRenterLease(pc, binding, binding?.backend === HCS_GPU ? HCS_GPU : VENUS_LAB, paid);
  }

  graphicsRenterLease(pc, binding, expectedBackend, paid = false) {
    const { identity } = this.engine;
    return localGraphicsPeer(this.engine, pc?.host?.pubkey, expectedBackend) && !!identity.deviceId && pc.renter_device === identity.deviceId
      && pc.has_standby === false && pc.backup_charging === false
      && graphicsLease(pc, binding, pc.host, identity.device.public, pc.offer_id ?? binding?.offer, expectedBackend, this.gpuPv?.edition, paid && expectedBackend === HCS_GPU);
  }

  setOs(rentalId, os, edition = null, graphics = null, card = null) {
    const name = `rental-${rentalId}`;
    const rec = this.engine.profile.readSecret(name, {}) || {};
    rec.os = os;
    rec.edition = isDesktop(os) && edition === 'server' ? 'server' : isDesktop(os) ? 'desktop' : null;
    if (graphics) rec.graphics = graphics;
    if (card) rec.card = card; // { offer, prices }: the graphics card I pay for in it (engine.bookCard)
    if (graphics && graphics.backend !== HCS_GPU) {
      rec.internetOff = true;
      this.netOffCache.set(rentalId, true);
    }
    this.engine.profile.writeSecret(name, rec);
    this.osCache.set(rentalId, os);
    this.editionCache.delete(rentalId);
  }

  sshPurpose(rental) {
    if (this.gpuPv) throw new Error(GRAPHICS_UNAVAILABLE);
    const os = this.osOf(rental);
    const rec = this.vaultRecord(rental);
    const { graphics } = rec;
    const card = graphics?.backend === HCS_GPU;
    if (graphics !== undefined && ((!card && (rec.internetOff !== true || !this.internetOff(rental))) || !canHaveCard(os, graphics?.backend)
      || rec.os !== os || rec.edition !== 'desktop' || !this.graphicsValid(rental, graphics))) {
      // (the hub's word about a friend's PC can change back; only that PC's own No counts: endWithoutCard)
      throw Object.assign(new Error(graphicsUnavailable(graphics?.backend)), card ? { retry: true } : {});
    }
    return {
      kind: 'ssh', sshKey: this.engine.identity.renterSsh.public, os: isDesktop(os) ? os : 'terminal',
      ...(graphics ? { graphics, edition: 'desktop' } : this.editionOf(rental) === 'server' ? { edition: 'server' } : {}),
    };
  }

  async openSshTunnel(rental, progress = false) {
    const purpose = this.sshPurpose(rental);
    const { graphics } = purpose;
    const card = graphics?.backend === HCS_GPU;
    const stream = await this.openTunnel(rental, { ...purpose, progress }, 150000);
    const agreed = isDeepStrictEqual(stream.status?.graphics, graphics) && (!graphics || card || stream.via === 'tcp');
    if (!agreed || (graphics && !this.graphicsValid(this.renting.find((r) => r.rental_id === rental.rental_id), graphics))) {
      stream.destroy();
      throw Object.assign(new Error(graphicsUnavailable(graphics?.backend)), agreed && card ? { retry: true } : {});
    }
    return { stream, graphics };
  }

  // A mini-PC that was ready once on this PC is not "starting" any more when it reconnects later.
  startedOnce(rental) {
    const id = rental.rental_id;
    if (!this.startedCache.has(id)) this.startedCache.set(id, !!this.vaultRecord(rental).started);
    return this.startedCache.get(id);
  }

  // Rented on this person's other PC: only that one can open it (the host lets in the PC that rented it).
  startedElsewhere(rental) {
    const me = this.engine.identity?.deviceId;
    return !!me && !!rental.renter_device && rental.renter_device !== me;
  }

  markStarted(rental) {
    if (this.startedOnce(rental)) return;
    const name = `rental-${rental.rental_id}`;
    const rec = this.vaultRecord(rental);
    rec.started = true;
    if (rec.graphics?.backend === HCS_GPU) rec.cardWorked = false;
    this.engine.profile.writeSecret(name, rec);
    this.startedCache.set(rental.rental_id, true);
  }

  // A PC with its host's graphics card, until that card has worked in it once. (PCs that started before cardWorked was
  // kept count as checked.)
  cardUnproven(rental) {
    const { graphics, started, cardWorked } = this.vaultRecord(rental);
    return graphics?.backend === HCS_GPU && (!started || cardWorked === false);
  }

  markCardWorked(rental) {
    const rec = this.vaultRecord(rental);
    if (rec.cardWorked !== false) return;
    rec.cardWorked = true;
    this.engine.profile.writeSecret(`rental-${rental.rental_id}`, rec);
  }

  // "Internet for this computer" (My stuff): on unless I turned it off for that rental (kept on this PC only).
  internetOff(rental) {
    if (!rental?.rental_id) return false;
    const id = rental.rental_id;
    if (!this.netOffCache.has(id)) this.netOffCache.set(id, !!this.vaultRecord(rental).internetOff);
    return this.netOffCache.get(id);
  }

  setInternet(rentalId, on) {
    const s = this.sessions.get(rentalId);
    if (!s) throw new Error('That computer is not running here.');
    const rec = this.vaultRecord(s.rental);
    const card = rec.graphics?.backend === HCS_GPU;
    if (on && !card && this.engine.config?.loopbackOnly) throw new Error('Internet access is off in private test builds.');
    if (on && !card && rec.graphics) throw new Error('The local graphics preview must stay offline.');
    if (on) delete rec.internetOff;
    else rec.internetOff = true;
    this.engine.profile.writeSecret(`rental-${rentalId}`, rec);
    this.netOffCache.set(rentalId, !on);
    if (!on) s.stopInternet();
    else if (s.state === 'ready') s.startInternet();
    this.engine.emitState?.();
    return { on: !!on };
  }

  // The internet line of a mini-PC in My stuff: { on, usedBytes (since the app started), pausedUntil (the data cap) }.
  internetOf(r) {
    if (this.engine.config?.loopbackOnly && this.vaultRecord(r).graphics?.backend !== HCS_GPU) return null;
    const s = this.sessions.get(r.rental_id);
    return {
      on: !this.internetOff(r),
      usedBytes: s?.netUse?.used || 0,
      pausedUntil: s?.netUse?.capUntil() || null,
    };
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

  /**
   * fc-netd (engine/vm/guest/fc-netd): the internet for EVERY program in a rented PC (any TCP connection and DNS, through
   * the same pipe to this PC's filtering proxy), not only for the ones that use the proxy settings. The images do not
   * have it (V0.0.2.1), so after every login and whenever its internet comes on this checks (as fc, no sudo) that the
   * same version runs, and else puts it in as root with the rental's password: so it works on every PC whose host has
   * fc-setpass (V0.0.1.9 and newer, also the real Ubuntu Desktop) and a hotfix can update it. PCs without a password are
   * skipped, and "sudo fc-netd off" inside the PC keeps it off. Never stops the connection; logs only when the result
   * changes. 'later': the Alpine PC first needs nftables from the internet (asked again when its internet comes on).
   */
  async ensureNetd(session, conn) {
    if (!conn || this.loginState.get(session.id) !== 'ready') return 'unavailable';
    if (session.netdBusy) {
      session.netdAgain = true;
      return 'busy';
    }
    session.netdBusy = true;
    session.netdAgain = false;
    let result;
    try {
      const { text, sha } = netdFile();
      const now = await execWithInput(conn, `[ "$(sha256sum ${NETD_BIN} 2>/dev/null | cut -c1-64)" = ${sha} ] && ${NETD_BIN} status || echo old`, '', 30000);
      result = String(now.out).trim().split('\n').pop();
      if (result !== 'running' && result !== 'off') {
        await execWithInput(conn, 'umask 077 && mkdir -p .cache/fc-netd && cat > .cache/fc-netd/fc-netd.new', text, 60000);
        const r = await execWithInput(conn, `sudo -S -k -p '' sh -c '${netdSetup(sha)}'`, `${this.loginPassword(session.rental)}\n`, 360000);
        const line = (String(r.out).match(/^fc-netd: .*$/gm) || []).pop() || `exit ${r.code}`;
        if (r.code === 0 && /^fc-netd: ok\b/.test(line)) result = 'running';
        else if (/^fc-netd: off\b/.test(line)) result = 'off';
        else if (/waiting for the internet/.test(line)) result = 'later';
        else result = line.replace(/[^\x20-\x7e]/g, '?').slice(0, 200); // (the PC's own words: plain text, log only)
      }
    } catch (e) {
      result = /timed out$/.test(e.message) ? 'no answer in time' : String(e.message).split('\n')[0].slice(0, 160);
    } finally {
      session.netdBusy = false;
    }
    if (result !== session.netdResult) {
      const what = { running: 'on', off: 'turned off inside the PC (sudo fc-netd on)', later: 'waits for the internet (it needs nftables)' };
      this.log(`rental ${session.id.slice(0, 8)}: internet for every program: ${what[result] || result}`);
    }
    session.netdResult = result;
    if (session.netdAgain && result === 'later' && session.conn === conn) return this.ensureNetd(session, conn);
    return result;
  }

  // The rented PC's login for the app: { username, status: 'ready' | 'pending' | 'unavailable' } (no password).
  // pending: not connected yet (the password is set when it is ready); unavailable: an older host's PC (no fc-setpass).
  loginOf(r) {
    if (this.gpuPv || r.kind !== 'minipc' || ENDED.has(r.state)) return null;
    const known = this.loginState.get(r.rental_id);
    if (known === 'unavailable') return { username: LOGIN_USER, status: 'unavailable' };
    const ready = known === 'ready' && this.sessions.get(r.rental_id)?.state === 'ready';
    return { username: LOGIN_USER, status: ready ? 'ready' : 'pending' };
  }

  // "Show" / "Copy" in My stuff and the "Starting your computer" window: the rented PC's username and password.
  login(rentalId) {
    if (this.gpuPv) throw new Error(GRAPHICS_UNAVAILABLE);
    const id = String(rentalId || '');
    const r = this.renting.find((x) => x.rental_id === id && x.kind === 'minipc' && !ENDED.has(x.state));
    if (!r) throw new Error('This computer is not in your list any more.');
    const info = this.loginOf(r);
    const status = info ? info.status : 'pending';
    // A PC from an older host has no password (no sudo there): nothing to show.
    return { username: LOGIN_USER, password: status === 'unavailable' ? null : this.loginPassword(r), status };
  }

  backupHistoryOf(rental) {
    const id = rental.rental_id;
    if (!this.backupHistoryCache.has(id)) {
      const history = this.vaultRecord(rental).backupHistory || [];
      this.backupHistoryCache.set(id, history.map(({ at, diskReset }) => ({ at, diskReset })));
    }
    return this.backupHistoryCache.get(id);
  }

  // Only the hub's standby promotion advances the epoch. Record it here, after the new VM unlocks, not when
  // a disk is copied or when the hub first assigns the standby. The encrypted vault also deduplicates reconnects.
  afterUnlock(rental, stdout) {
    const name = `rental-${rental.rental_id}`;
    const rec = this.vaultRecord(rental);
    const epoch = rental.epoch;
    if (!Number.isInteger(epoch) || epoch <= (rec.lastEpoch ?? 0)) return;
    const moved = rec.lastEpoch > 0;
    rec.lastEpoch = epoch;
    const diskReset = stdout.trim() === 'formatted';
    if (moved) rec.backupHistory = [{ at: new Date().toISOString(), diskReset }, ...(rec.backupHistory || [])];
    this.engine.profile.writeSecret(name, rec);
    if (!moved) return;
    this.backupHistoryCache.delete(rental.rental_id);
    if (diskReset) {
      this.engine.toast('warn', 'Your mini-PC moved to another PC, but your old files could not come along this time. Sorry!');
    } else {
      this.engine.toast('success', 'Your mini-PC moved to another PC. Your files came along!');
    }
  }

  async checkGpu(r) {
    const e = this.engine;
    const identity = e.identity;
    if (!this.started || !identity?.deviceId || r.renter_device !== identity.deviceId || e.accountBusy || e.rentShareBlocked
      || e.cart?.busy || r.pay_with !== 'platform' || !r.gpu_original || !this.renting.includes(r)) return;
    if (!gpuLost(r) && (!r.gpu_temporary || r.gpu_connecting || r.quit_at)) return;
    if ([...this.blenderTasks].some((task) => task.farm && task.hosts.has(deviceId(r)))) return;
    const routes = {};
    if (e.config?.transport === 'tcp') routes.tcp = 1;
    if (e.relay?.canAnswer()) routes.relay = 1;
    if (e.relay?.p2pOn()) routes.p2p = 1;
    try {
      await this.gpuApiHandler().whenIdle(r, async () => {
        const res = await e.hub.rpc('replace_gpu', { p_rental: r.rental_id, p_device: identity.deviceId, p_routes: routes });
        if (!this.started || e.identity !== identity) return;
        if (this.gpuSearchErrors.delete(r.rental_id)) this.emit('changed');
        if (res.state !== (r.gpu_waiting ? 'searching' : r.state)) await e.freshSync();
      });
    } catch (err) {
      this.log(`replace_gpu: ${err.message}`);
      if (this.started && e.identity === identity && gpuLost(r)) {
        this.gpuSearchErrors.set(r.rental_id, oneLine(err.message));
        this.emit('changed');
      }
    }
  }

  async checkFailovers() {
    for (const r of this.renting) {
      if (r.kind === 'gpu' && r.gpu_original) {
        await this.checkGpu(r);
        continue;
      }
      // Without replacement, the old offline grace period still applies.
      if ((r.kind !== 'minipc' && r.kind !== 'gpu') || ENDED.has(r.state) || r.host?.online !== false) continue;
      try {
        const res = await this.engine.hub.rpc('check_failover', { p_rental: r.rental_id });
        if (res.epoch !== r.epoch || res.state !== r.state) this.engine.syncNow();
      } catch (e) {
        this.log(`check_failover: ${e.message}`);
      }
    }
  }

  // Only probe the login carrying this open view, even if the rental reconnects under the same ID.
  async ping({ rentalId, termId, desktopId } = {}) {
    const s = this.sessions.get(rentalId);
    const conn = s?.conn;
    const current = () => {
      if (!conn || s.closed || s.state !== 'ready' || s.conn !== conn || this.sessions.get(rentalId) !== s) return false;
      if (termId) {
        const t = this.terms.get(termId);
        return !desktopId && t?.rentalId === rentalId && t.conn === conn;
      }
      const d = this.desktops.get(rentalId);
      return desktopId && d?.desktopId === desktopId && d.conn === conn && d.request === s.desktopRequest && !d.request.signal.aborted;
    };
    if (!current()) return { ms: null };
    const ms = await sshPing(conn);
    return { ms: current() ? ms : null };
  }

  // ------------------------------------------------------------------ terminals

  async openTerminal(rentalId) {
    const s = this.sessions.get(rentalId);
    if (!s) throw new Error('That mini-PC is not running.');
    await s.waitReady(180000);
    const conn = s.conn;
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
    this.terms.set(termId, { ch, rentalId, conn });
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
    if (t) {
      t.conn = null;
      t.ch.close();
    }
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
    const starting = !this.gpuPv && !!ui.start && ui.state !== 'requested';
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
      found: true, state: ui.state, ready: ui.state === 'active' && !ui.start, start: ui.start, os: ui.os, edition: ui.edition,
      host: ui.host, hostName: ui.hostName, message: ui.message, startedAt: ui.startedAt,
      screen: c && !c.unsupported ? (c.stream ? 'live' : 'waiting') : 'none',
      lines: c ? c.text.snapshot() : [],
      spentCredits: ui.spentCredits, storageOnStop: ui.storageOnStop, payWith: ui.payWith,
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
        // null: not loaded yet, so no file may count as "not stored any more"
        getRentals: () => (this.rentingLoaded
        ? this.renting.filter((r) => r.kind === 'storage' && !ENDED.has(r.state) && !this.spaces.isSpace(r)) : null),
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
    if (!this.renting.some((r) => r.kind === 'storage' && !ENDED.has(r.state) && !this.spaces.isSpace(r))) {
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

  async deleteFiles(fileIds) {
    if (!this.storage) throw new Error('Storage is not ready yet.');
    return this.storage.deleteMany(fileIds);
  }

  // Works without rented storage too: old failed uploads must not need a new rental to go away.
  async clearFailedFiles() {
    if (!this.storage) throw new Error('Storage is not ready yet.');
    return this.storage.clearFailed();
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

  // Confirm each job with the hub. The estimate is per job; Wallet shows the settled usage reports.
  gpuResult(rental, result) {
    const { gpuSeconds } = result;
    const send = (tries) => this.engine.hub.rpc('report_gpu_use', {
      p_rental: rental.rental_id, p_gpu_s: Math.round(gpuSeconds * 1000) / 1000,
    }).catch((e) => {
      if (e.hubOld) return;
      if (tries > 1) setTimeout(() => send(tries - 1), 5000).unref();
      else this.log(`gpu use ${String(rental.rental_id).slice(0, 8)}: ${e.message}`);
    });
    if (gpuSeconds > 0) send(3);
    const payWith = rental.pay_with === 'cash_hours' ? 'cash_hours' : 'platform';
    const credits = payWith === 'cash_hours' ? 0 : Math.floor(gpuSeconds * (rental.prices?.gpu_min ?? 0) / 60) / MICRO;
    return { ...result, credits, payWith };
  }

  gpuDemoCard(r) {
    if (r.kind !== 'gpu' || !gpuReady(r) || !this.engine.identity?.deviceId
      || r.renter_device !== this.engine.identity.deviceId || !['platform', 'cash_hours'].includes(r.pay_with)
      || !Number.isSafeInteger(r.prices?.gpu_min) || r.prices.gpu_min < 0) return null;
    return { device: deviceId(r), price: r.prices.gpu_min / MICRO, payWith: r.pay_with };
  }

  async runGpuDemo(demo, selection = {}) {
    requireRemoteJobs(selection);
    if (!['fractal', 'speedtest'].includes(demo)) throw new Error('Unknown GPU demo.');
    if ('device' in selection || 'price' in selection || 'payWith' in selection) {
      const rental = this.renting.find((r) => r.kind === 'gpu' && deviceId(r) === selection.device);
      const quote = rental && this.gpuDemoCard(rental);
      if (!quote) throw new Error('That graphics card is no longer available. Choose a ready card.');
      if (quote.price !== selection.price || quote.payWith !== selection.payWith) {
        throw new Error('The GPU price or payment method changed. Review the card before running the demo.');
      }
      return this.gpuApiHandler().runDemo(rental, demo);
    }
    // Legacy clients did not send a selection. A stale explicit choice must never reach this path.
    let rental = this.renting.find((r) => r.kind === 'gpu' && gpuReady(r));
    if (!rental) {
      if (this.renting.some((r) => r.gpu_original)) throw new Error('Your GPU is not ready. Check My stuff for a replacement.');
      const { rentalId } = await this.engine.rentGpu({ graphics: 'jobs' });
      rental = await this.waitForRental(rentalId, 30000);
    }
    return this.gpuApiHandler().runDemo(rental, demo);
  }

  // Only the computer at this end of the private link (vmPorts) can use the cards assembled with it.
  gpusForComputer(pcRentalId) {
    const computer = pcRentalId && this.engine.cart?.computerOf(pcRentalId);
    return computer ? this.gpusOf(computer) : [];
  }

  gpusOf(computer) {
    return this.renting.filter((r) => r.kind === 'gpu' && !ENDED.has(r.state)
      && this.engine.cart?.computerOf(slotId(r)) === computer);
  }

  defaultGpuId(computer) {
    // The cart saves the PC, then its GPUs, then storage. It keeps the original IDs even after ended rentals leave sync.
    return this.engine.cart.data().computers[computer]?.rentalIds?.[1];
  }

  // The computer's shared hourly limit still applies if a graphics card leaves.
  gpuBudget(gpu) {
    const computer = this.engine.cart?.computerOf(slotId(gpu)) ?? null;
    const count = computer ? this.gpusOf(computer).filter(gpuReady).length : 1;
    return { key: computer || slotId(gpu), seconds: 3600 * Math.max(1, count) };
  }

  blenderCard(r) {
    const backend = blenderBackend(this.engine, r);
    if (!backend || !this.started || !gpuReady(r) || r.pay_with !== 'platform'
      || !Number.isSafeInteger(r.prices?.gpu_min) || r.prices.gpu_min < 0
      || !this.engine.identity?.deviceId || r.renter_device !== this.engine.identity.deviceId) return null;
    const computer = this.engine.cart?.computerOf(slotId(r));
    if (computer && !localGpuPreview(this.engine, 'multiGpu') && this.defaultGpuId(computer) !== slotId(r)) return null;
    return { device: deviceId(r), backend, price: Number(r.prices.gpu_min) / MICRO };
  }

  quotedBlender({ device, backend, price }) {
    const rental = device && this.renting.find((r) => this.blenderCard(r)?.device === device && r.blender === backend);
    if (!rental) throw new Error(BLENDER_OFF);
    if (price !== rental.prices.gpu_min / MICRO) throw new Error('The GPU price changed. Review the price before rendering.');
    return rental;
  }

  checkBlenderRequest(requestId) {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 64
      || [...this.blenderTasks].some((t) => t.requestId === requestId)) throw new Error('Open the Blender preview again.');
  }

  // Only a native picker on the renter's PC can supply the project path.
  async pickBlenderFile(signal) {
    const paths = await this.engine.bridge.pickFiles({ blender: true, title: 'Choose a trusted Blender file to preview' });
    if (signal.aborted) throw new Error('Blender preview stopped.');
    if (!paths.length) return null;
    if (paths.length !== 1) throw new Error('Choose just one Blender file.');
    return paths[0];
  }

  async renderBlender(options) {
    requireRemoteJobs(options);
    const { device, backend, price, source, requestId } = options;
    const rental = this.quotedBlender({ device, backend, price });
    if (source !== 'file' && source !== 'sample') throw new Error('Choose a Blender file or the sample.');
    this.checkBlenderRequest(requestId);
    return this.gpuApiHandler().renderBlender(rental, backend, async (signal) => {
      const { exportScene, sampleScene } = require('../gpu/blender');
      if (source === 'sample') return sampleScene();
      const file = await this.pickBlenderFile(signal);
      return file ? exportScene(file, signal) : null;
    }, requestId);
  }

  async renderFrames(options) {
    requireRemoteJobs(options);
    const { cards, first, last, requestId } = options;
    if (!farmPreview(this.engine)) throw new Error('The render farm needs the local multi-GPU and Blender previews.');
    this.checkBlenderRequest(requestId);
    if ([...this.blenderTasks].some((t) => t.farm)) throw new Error('Another frame batch is still running.');
    const { renderFrames } = require('../gpu/render-farm');
    const { exportFrames } = require('../gpu/blender');
    const controller = new AbortController();
    const hosts = new Map();
    const current = () => farmPreview(this.engine) && cards.every((c) => this.renting.some((r) =>
      r.host?.pubkey === hosts.get(c.device) && this.blenderCard(r)?.device === c.device
      && r.blender === c.backend && r.prices.gpu_min / MICRO === c.price));
    const task = { controller, current, requestId, farm: true, hosts };
    this.blenderTasks.add(task);
    try {
      return await renderFrames({
        cards, first, last,
        // Stop the batch before the app's 15-minute IPC deadline, including picking and exporting.
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(14 * 60 * 1000)]),
        load: async (signal) => {
          for (const card of cards) {
            const rental = this.quotedBlender(card);
            // Each host has one opt-in Cycles worker, even if it offers several WebGPU cards.
            if ([...hosts.values()].includes(rental.host.pubkey)) throw new Error('Choose only one Blender card per host.');
            hosts.set(card.device, rental.host.pubkey);
          }
          const file = await this.pickBlenderFile(signal);
          if (!file) return null;
          if (!current()) throw new Error(BLENDER_OFF);
          return exportFrames(file, first, last, signal);
        },
        render: (card, scene, signal) => {
          if (!current()) throw new Error(BLENDER_OFF);
          const rental = this.quotedBlender(card);
          return this.gpuApiHandler().renderBlender(rental, card.backend, () => scene, undefined, signal);
        },
      });
    } finally {
      this.blenderTasks.delete(task);
    }
  }

  cancelBlender({ requestId }) {
    const task = requestId && [...this.blenderTasks].find((t) => t.requestId === requestId);
    if (task) task.controller.abort();
    return { stopped: !!task };
  }

  async runBlender(rental, backend, readScene, { requestId, signal } = {}) {
    const device = deviceId(rental);
    const host = rental.host.pubkey;
    const price = rental.prices.gpu_min;
    const current = () => this.renting.find((r) => r.host?.pubkey === host && r.blender === backend
      && r.prices?.gpu_min === price && this.blenderCard(r)?.device === device);
    const controller = new AbortController();
    const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const task = { controller, current, requestId };
    this.blenderTasks.add(task);
    try {
      const scene = await readScene(stop);
      if (!scene) return null;
      const card = current();
      if (!card) throw new Error(BLENDER_OFF);
      if (stop.aborted) throw new Error('Blender preview stopped.');
      const res = await this.gpuClientFor().runBlender(card, backend, scene, stop);
      if (stop.aborted) throw new Error('Blender preview stopped.');
      if (!current()) throw new Error(BLENDER_OFF);
      return this.gpuResult(card, res);
    } finally {
      this.blenderTasks.delete(task);
    }
  }

  gpuApiHandler() {
    if (!this.gpuApi) {
      const { createGpuApi } = require('../vm/gpu-api');
      this.gpuApi = createGpuApi({
        multiGpu: () => localGpuPreview(this.engine, 'multiGpu'),
        find: (client) => this.gpusForComputer(this.vmPorts.get(client.remotePort)),
        isDefault: (r) => this.defaultGpuId(this.engine.cart.computerOf(slotId(r))) === slotId(r),
        isReady: gpuReady,
        budget: (r) => this.gpuBudget(r),
        describe: (r) => ({
          name: oneLine(r.gpu_name ? `${r.gpu_name} (Host #${r.host?.alias || '…'})` : `the graphics card of Host #${r.host?.alias || '…'}`),
          price: Number(r.prices?.gpu_min || 0) / MICRO,
          blender: this.blenderCard(r)?.backend,
        }),
        runBlender: (r, backend, read, options) => this.runBlender(r, backend, read, options),
        runDemo: async (r, demo) => this.gpuResult(r, await this.gpuClientFor().run(r, demo)),
        runJob: async (r, job) => {
          const client = this.gpuClientFor();
          if (typeof client.runJob !== 'function') throw new Error('This FastCompute can\'t run your own GPU programs yet.');
          return this.gpuResult(r, await client.runJob(r, job));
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

  // ------------------------------------------------------------------ Ubuntu desktop screen

  // Starts the desktop inside an Ubuntu PC (fc-desktop) and gives the app a private address for its screen: a
  // WebSocket on 127.0.0.1 with a secret path. The screen (VNC) travels inside SSH, inside the encrypted tunnel;
  // inside the mini-PC it only exists on 127.0.0.1, so nobody else can reach it.
  async openDesktop({ rentalId, width, height, graphics, graphicsRentalId } = {}) {
    if (graphics !== undefined || graphicsRentalId !== undefined) throw new Error("You can't add a graphics card to a PC you already rent.");
    if (this.gpuPv) return this.gpuPv.open(rentalId);
    const s = this.sessions.get(rentalId);
    if (!s) throw new Error('That PC is not running.');
    if (!isDesktop(this.osOf(s.rental)) || this.editionOf(s.rental) === 'server') throw new Error('This PC has no desktop. Use its terminal instead.');
    // Closing, reconnecting or moving to a backup PC invalidates an in-flight start.
    s.desktopRequest?.abort(new Error('The desktop connection changed.'));
    const request = new AbortController();
    s.desktopRequest = request;
    await s.waitReady(120000, request.signal);
    const conn = s.conn;
    const current = () => !request.signal.aborted && this.sessions.get(rentalId) === s && conn && s.conn === conn;
    if (!current()) throw new Error('The desktop connection changed.');
    const saved = this.vaultRecord(s.rental).graphics;
    if ((s.graphics || saved !== undefined)
      && (![VENUS_LAB, HCS_GPU].includes(s.graphics) || this.sshPurpose(s.rental).graphics?.backend !== s.graphics)) {
      throw new Error(graphicsUnavailable(saved?.backend));
    }
    const w = clamp(Math.floor(Number(width) || 1600), 800, 3840);
    const h = clamp(Math.floor(Number(height) || 900), 600, 2160);
    const { command, input, timeout } = desktopStart(this.osOf(s.rental), `${w}x${h}`, s.graphics);
    const { code, out, stdout } = await execWithInput(conn, command, input, timeout, request.signal, 'Starting the desktop');
    if (!current()) throw new Error('The desktop connection changed.');
    if (code !== 0 || !/^ready 5901\r?$/m.test(stdout)) {
      // (what the PC printed only goes to the log: the host runs it)
      this.log(`desktop ${String(rentalId).slice(0, 8)}: fc-desktop said (exit ${code}): ${oneLine(out, 200)}`);
      throw new Error('The desktop did not start. Try again in a moment.');
    }
    const d = await this.desktopListener(rentalId, current);
    if (!current()) throw new Error('The desktop connection changed.');
    d.desktopId = newId(12);
    d.request = request;
    d.conn = conn;
    return { url: `ws://127.0.0.1:${d.port}/${d.token}`, desktopId: d.desktopId, width: w, height: h,
      fastInput: s.via === 'direct' || s.via === 'tcp', ...(s.graphics ? { graphics: s.graphics } : {}) };
  }

  async desktopListener(rentalId, current) {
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
      if (!current()) {
        wss.close();
        throw new Error('The desktop connection changed.');
      }
      wss.on('connection', (ws) => this.pipeDesktop(rentalId, ws));
      d = { wss, token, port: wss.address().port };
      this.desktops.set(rentalId, d);
    }
    return d;
  }

  async desktopFiles(p) {
    const s = this.sessions.get(p.rentalId);
    const d = this.desktops.get(p.rentalId);
    if (!d || d.desktopId !== p.desktopId || !s?.conn || s.state !== 'ready' ||
        s.desktopRequest !== d.request || d.request.signal.aborted) throw new Error('Open the desktop again to transfer files.');
    return desktopFiles(s.conn, this.engine.bridge, d, p);
  }

  async desktopAudio(p) {
    const s = this.sessions.get(p.rentalId);
    const d = this.desktops.get(p.rentalId);
    if (!s?.conn || s.closed || s.state !== 'ready' || !d?.audio || d.desktopId !== p.desktopId ||
        s.conn !== d.audio.conn || s.desktopRequest !== d.request || d.request.signal.aborted) {
      throw new Error('Open the Ubuntu desktop again to use audio.');
    }
    return d.audio.call(p);
  }

  pipeDesktop(rentalId, ws) {
    if (this.gpuPv) return this.gpuPv.pipe(rentalId, ws);
    const conn = this.sessions.get(rentalId)?.conn;
    const desktop = this.desktops.get(rentalId);
    const desktopId = desktop?.desktopId;
    ws.on('error', () => ws.terminate());
    if (!conn) {
      ws.close(1011, 'not connected');
      return;
    }
    const forwarded = (err, ch) => {
      if (err) {
        this.log(`desktop: could not reach the screen: ${oneLine(err.message, 200)}`);
        ws.close(1011, 'no screen');
        return;
      }
      ch.on('error', () => ws.close());
      if (ws.readyState !== 1 || this.sessions.get(rentalId)?.conn !== conn) {
        ch.close();
        ws.close();
        return;
      }
      if (desktopId && desktop === this.desktops.get(rentalId) && desktop.desktopId === desktopId && !desktop.request.signal.aborted) {
        desktop.audio?.close();
        desktop.audio = new DesktopAudio(conn, ws, ch, desktop.request.signal,
          (info) => this.engine.emit('desktop.audioEnded', { rentalId, desktopId, ...info }));
      }
      ch.on('data', (data) => {
        if (ws.readyState === 1) ws.send(data);
      });
      ch.on('end', () => ws.close());
      ch.on('close', () => ws.close());
      ws.on('message', (data) => ch.write(data));
      ws.on('close', () => ch.close());
    };
    try {
      conn.forwardOut('127.0.0.1', 0, '127.0.0.1', 5901, forwarded);
    } catch (e) {
      // ssh2 throws if the transport stopped accepting writes just before 'close'.
      forwarded(e);
    }
  }

  closeDesktop({ rentalId } = {}) {
    if (this.gpuPv?.binding && this.gpuPv.binding.pc === rentalId && !this.gpuPv.closed) {
      this.gpuPv.cut('desktop closed');
      return {};
    }
    this.sessions.get(rentalId)?.desktopRequest?.abort(new Error('The desktop connection changed.'));
    const d = this.desktops.get(rentalId);
    if (!d) return {};
    d.audio?.close();
    this.desktops.delete(rentalId);
    for (const c of d.wss.clients) c.terminate();
    d.wss.close();
    return {};
  }

  // ------------------------------------------------------------------ UI state

  rentalsState(list) {
    const endingStorage = new Set(list.filter((r) => r.kind === 'storage' && r.stop_with_pc && !ENDED.has(r.state)
      && !this.spaces.isSpace(r)).map((r) => r.stop_with_pc));
    const extraPct = new Map((this.engine.sync?.rented || []).map((x) => [x?.id, x?.backup?.extra_pct]));
    // The rental of the card in my PC shows as part of that PC.
    const cards = list.filter((r) => r.card_pc && list.some((pc) => pc.rental_id === r.card_pc));
    return list.filter((r) => !cards.includes(r)).map((r) => {
      const inPc = cards.filter((c) => c.card_pc === r.rental_id);
      let state = r.state;
      let message = '';
      const hours = r.pay_with === 'cash_hours';
      // after a move the hub says 'failover' until the new host's first report (up to a minute): once this PC is
      // connected to the new host, it is simply ready
      const live = r.kind === 'minipc' ? this.sessions.get(r.rental_id) : null;
      const movedIn = r.state === 'failover' && live?.state === 'ready' && live.epoch === r.epoch;
      if (r.gpu_waiting) {
        state = 'searching';
        message = 'Your GPU host left. ' + (r.renter_device === this.engine.identity?.deviceId
          ? `Looking for a match for ${oneLine(r.gpu_original, 80)}. No charge while searching.`
          : 'Open FastCompute on the PC you rented from to look for a replacement.');
      } else if (r.state === 'out_of_credit') message = hours ? 'Stopped: out of Bonus hours.' : END_TEXT.out_of_credit;
      else if (r.state === 'ended' || r.state === 'denied') message = endText(r);
      else if (r.state === 'requested') message = hours ? 'Waiting for the host to say yes (you pay with Bonus hours)…'
        : 'Waiting for host approval. Nothing starts or costs credits until the host says yes.';
      else if (r.price_ok === false) message = 'Your host left and the next PC costs more. You pay nothing until you say yes on the Rented page.';
      else if (r.state === 'failover' && !movedIn) message = 'Moving your PC to another PC…';
      else if (r.kind === 'minipc' && this.gpuPv) {
        const pv = this.gpuPv;
        const ready = pv.ready && r.rental_id === pv.binding.pc && pv.current();
        state = pv.closed ? 'error' : ready ? 'active' : 'booting';
        message = pv.closed ? 'The offline GPU preview has ended.' : ready
          ? 'Free local GPU preview · Offline' : 'Starting the offline GPU preview…';
      } else if (r.kind === 'minipc') {
        const s = this.sessions.get(r.rental_id);
        if (!s) {
          state = 'starting';
          message = this.spaces.holds(r.rental_id) ? 'Adding your extra space…' : 'Starting…';
        } else if (s.state === 'ready') {
          state = 'active';
          message = s.graphics === HCS_GPU ? s.gpuText : s.graphics ? 'Intel Arc graphics preview · Offline' : 'Ready';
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
        message = this.spaces.isSpace(r) ? 'More space for your PC'
          : r.host?.online === false ? 'Host offline. Check your other copies.' : 'Keeping your locked files';
      } else if (r.kind === 'gpu') {
        if (r.gpu_original && gpuLost(r)) {
          state = 'searching';
          message = r.gpu_missing ? 'The selected GPU is unavailable. Looking for a replacement.' : 'GPU host offline. Looking for a replacement.';
        } else if (r.host?.online === false) {
          state = 'error';
          message = 'GPU host offline. This rental ends if the host stays offline for 15 minutes.';
        } else if (!gpuReady(r)) {
          state = 'starting';
          message = r.gpu_connecting ? 'Replacement found. Waiting for its host to connect…' : 'Waiting for the GPU host…';
        } else {
          state = 'active';
          message = r.gpu_previous ? (r.gpu_previous.upgrade ? 'Closer GPU match active.'
            : `Host #${r.gpu_previous.host} left. Replacement GPU active.`) : 'Ready for GPU jobs';
          if (r.gpu_temporary) message += ` Still looking for ${oneLine(r.gpu_original, 80)}.`;
        }
      }
      if (state === 'searching' && this.gpuSearchErrors.has(r.rental_id)) {
        message = `GPU search paused: ${this.gpuSearchErrors.get(r.rental_id)} We’ll try again.`;
      }
      return {
        id: r.rental_id,
        kind: r.kind,
        state,
        host: `Host #${r.host?.alias || '…'}`,
        spec: uiSpec(r.spec),
        backup: !!r.backup,
        ...(r.kind === 'gpu' ? { gpuName: oneLine(r.gpu_name || '', 80), gpuDemo: this.gpuDemoCard(r),
          autoReplace: !!r.gpu_original, gpuReplaced: !!r.gpu_previous } : {}),
        ...(r.kind === 'gpu' && blenderPreview(this.engine) ? { blender: this.blenderCard(r) } : {}),
        ...(r.kind === 'minipc' ? {
          backupHistory: this.backupHistoryOf(r),
          computerLimit: r.computer_limit_micro == null ? null : r.computer_limit_micro / MICRO,
          computerLeft: r.computer_left_micro == null ? null : r.computer_left_micro / MICRO,
          storageOnStop: endingStorage.has(r.rental_id) ? 'end' : this.engine.cart?.storageOnStop?.(r.rental_id) ?? null,
          space: ENDED.has(r.state) ? null : this.spaces.stateOf(r),
          canSetTimer: r.timer_available === true && !ENDED.has(r.state) && r.renter_device === this.engine.identity?.deviceId,
        } : {}),
        stopAt: ENDED.has(r.state) && r.state !== 'requested' ? null : r.stop_at || null,
        ...(r.kind === 'storage' ? { use: this.spaces.isSpace(r) ? 'os' : 'files' } : {}),
        ...(r.kind === 'storage' && !ENDED.has(r.state) && r.storage_renews_at ? {
          storageRenewsAt: r.storage_renews_at, storageCost: r.storage_period_micro / MICRO,
        } : {}),
        usage: {},
        spentCredits: inPc.reduce((sum, c) => sum + (c.charged_micro ?? 0), r.charged_micro ?? 0) / MICRO,
        ratePerHour: state === 'searching' ? null : hours ? 0 : inPc.filter((c) => !ENDED.has(c.state))
          .reduce((sum, c) => sum + maxRatePerHour(c), maxRatePerHour(r, extraPct.get(r.rental_id))),
        startedAt: r.started_at === undefined ? r.created_at : r.started_at,
        endedAt: r.ended_at || null,
        message,
        // it ran on this PC before, so it is not booting: only the connection is gone
        ...(r.kind === 'minipc' && ['starting', 'booting'].includes(state) && this.startedOnce(r) ? { reconnecting: true } : {}),
        ...(r.kind === 'minipc' && !ENDED.has(r.state) && this.startedElsewhere(r) ? { otherPc: true } : {}),
        purpose: r.purpose || r.kind,
        hostTrust: Number(r.host_trust) || 0,
        payWith: hours ? 'cash_hours' : 'platform',
        hoursUsed: Number(r.hours_used) || 0,
        requestExpiresAt: r.state === 'requested' ? r.request_expires_at || null : null,
        os: r.kind === 'minipc' ? this.osOf(r) : null,
        // V0.0.2.1: 'desktop' | 'server' for an Ubuntu PC (a Server has no desktop: Open terminal only), else null
        edition: r.kind === 'minipc' ? this.editionOf(r) : null,
        // the rented PC's login: { username: 'fc', status: 'ready' | 'pending' | 'unavailable' } (password: rental.login)
        login: this.loginOf(r),
        // the host said it is leaving: at this time the mini-PC moves to another PC (moving) or the rental ends
        quitAt: ENDED.has(r.state) ? null : r.quit_at || null,
        moving: !!r.quit_at && !!r.has_standby,
        notice: ENDED.has(r.state) || !r.quit_at ? null : leavingText(r),
        computerId: this.engine.cart?.computerOf(slotId(r)) ?? null, // a replacement belongs to the original computer
        hostName: r.host_name || r.host?.host_name || null, // the host's username (hub v10+), else null
        start: this.startOf(r), // the start progress bar while a mini-PC starts (null when ready or stopped)
        // mini-PCs: "Internet for this computer" (its internet is this PC's own): { on, usedBytes, pausedUntil }
        internet: r.kind === 'minipc' && !ENDED.has(r.state) ? this.internetOf(r) : null,
      };
    });
  }

  // Where a starting mini-PC is: asking the host -> making the disk -> getting Ubuntu ready (Ubuntu only, while
  // the host still makes it) -> starting -> connecting. From the host's live progress while a "Starting your computer"
  // window shows it (every second), else from what the host last answered.
  startOf(r) {
    if (r.kind !== 'minipc') return null;
    if (this.gpuPv) return this.gpuPv.closed || this.gpuPv.ready || ENDED.has(r.state) ? null : { ...START.booting };
    if (r.state === 'requested' && r.pay_with === 'cash_hours') return { ...START.asking };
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
    if (this.gpuPv) throw new Error(GRAPHICS_UNAVAILABLE);
    const id = String(rentalId || '');
    const row = this.renting.find((x) => x.rental_id === id && x.kind === 'minipc' && !ENDED.has(x.state));
    if (!row) throw new Error('This computer is not in your list any more.');
    if (!isDesktop(this.osOf(row))) return { os: this.osOf(row) };
    const { graphics } = this.vaultRecord(row);
    if (graphics !== undefined) throw new Error(graphicsUnavailable(graphics?.backend));
    let stream;
    try {
      stream = await this.openTunnel(row, { kind: 'system', os: 'terminal' }, 30000);
    } catch (e) {
      if (e.refusal === 'unknown request') {
        throw new Error('This host has an older FastCompute, so it can not switch. Cancel and rent Alpine instead.');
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

module.exports = { RenterRole, startStep, cleanConsoleLine, ConsoleText, CONSOLE_LINES, newPassword, PASS_CHARS, busySeconds, sshError, endText, leavingText };
