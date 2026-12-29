'use strict';
// The private relay (V0.0.2.0). When a renter's PC connects to its host, both meet at a relay (Cloudflare Realtime
// TURN) instead of going through Tor. Each PC only ever sees the relay's address, never the other one's IP, and it is
// one hop instead of about six (a key press takes about 0.05-0.1 s instead of 1-2 s).
//
//   * The WebRTC part runs in a hidden Chromium window of the app (app/relay). The engine talks to it over a
//     MessagePort (the "backend", see PortBackend): links (one RTCPeerConnection per rental and other PC) and
//     channels (one RTCDataChannel per tunnel).
//   * The hub hands out relay passes (relay_ticket: short-lived TURN usernames and passwords, only for the PCs of a
//     running rental) and passes the offer and answer between the two PCs (relay_send, relay_inbox).
//   * Only relay candidates are used (iceTransportPolicy 'relay'), and the setup text this PC sends is cleaned so it
//     holds no address of this PC. The other PC can't change that: our traffic always leaves through our relay.
//   * Every channel becomes a RelayStream (a Duplex like a TCP socket) with its own flow control, and FastCompute's
//     end-to-end lock (secure-channel.js) runs on top as before: the relay and the hub can't read anything.
//   * If the relay is off, used up for the month or does not work, the caller uses Tor like before.
//
// The direct line ("faster response time", V0.0.2.0): with Private mode off, the same links go straight from PC to PC
// (mode 'p2p'). Free public STUN servers only tell each PC its own internet address, so the two PCs can find each other
// through their home routers; nothing passes through them. Each PC then sees the other's IP address, and the setup
// text is not cleaned. A PC with Private mode on never makes or answers a direct line.
// A strict router (a new outside port for every other address) defeats STUN alone, so each PC also asks its router to
// open the direct line's port for the other PC (net/portmap.js: UPnP, NAT-PMP or PCP, like torrent apps) and adds
// that outside address to its setup text. One PC with an open port is enough. The port closes with the line.
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const os = require('node:os');
const { Duplex } = require('node:stream');
const { EventEmitter } = require('node:events');
const { isPrivateV4 } = require('./portmap');
const { noteOwnAddress } = require('../vm/netproxy');

// Tunnels that go through the relay. Storage and backups (big files) stay on Tor, so the free relay GB last.
const RELAY_KINDS = new Set(['ssh', 'console', 'system', 'space', 'gpu']);
const LINK_MS = 25000;               // a new link: pass + setup + the other PC's answer + connecting
const OPEN_MS = 10000;               // a new channel on an open link
const FAIL_PAUSE_MS = 2 * 60 * 1000; // after a link failed, that PC is reached through Tor for a while
const IDLE_MS = 10 * 60 * 1000;      // links without tunnels close after this
const LOST_MS = 15000;               // "disconnected" for this long: the link is gone
const POLL_MS = 1500;                // while a link is being set up, look for the answer this often
const REPORT_MS = 5 * 60 * 1000;     // tell the hub how much came through the relay (its monthly limit)
const TICKET_SPARE_MS = 30 * 60 * 1000;
const BACKEND_MS = 15000;
const LIVE = new Set(['starting', 'active', 'failover']);

// Tunnels that may use the direct line: all of them (it costs nothing), also big files and the main host's backups.
const P2P_KINDS = new Set(['ssh', 'console', 'system', 'space', 'gpu', 'storage', 'backup']);
// Free public STUN servers (no account): they answer "your internet address is ..." and nothing else.
const STUN_SERVERS = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const P2P_FAIL_PAUSE_MS = 10 * 60 * 1000; // a router blocked the direct line: don't make every new tunnel wait again
const P2P_MAX_CANDIDATES = 24;            // (the hub takes setup messages up to 20,000 characters)
// The router's opened port in the setup text: a server-reflexive candidate (type preference 100, the best local
// preference), so the other PC tries it before the STUN ones. "fcmap" marks it (and keeps routerBlocksForTest off it).
const ROUTER_PORT_FOUNDATION = 'fcmap1';
const ROUTER_PORT_PRIORITY = (100 * 2 ** 24) + (65535 * 2 ** 8) + 255;
const ROUTER_PORT_MS = 3000; // a router answers in milliseconds; without an answer by then the line goes without

// RelayStream frames: [type][payload]. Flow control: each side may have at most WINDOW bytes of data on the way that
// the other side has not given credit for yet; credit is given as the data is read (so a slow reader never makes the
// other side pile up memory).
const DATA = 0;
const CREDIT = 1;
const END = 2;
const RESET = 3;
const WINDOW = 1024 * 1024;
const PIECE = 32 * 1024;
const GRANT = 64 * 1024;

const randomId = () => crypto.randomBytes(8).toString('hex');
const toBuffer = (u8) => (Buffer.isBuffer(u8) ? u8 : Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength));

// (Not from Node's shared buffer pool: the whole pool would be copied to the relay window with every small frame.)
function frame(type, payload) {
  const f = Buffer.allocUnsafeSlow(1 + (payload ? payload.length : 0));
  f[0] = type;
  if (payload) payload.copy(f, 1);
  return f;
}

function creditFrame(n) {
  const f = Buffer.allocUnsafeSlow(5);
  f[0] = CREDIT;
  f.writeUInt32BE(n, 1);
  return f;
}

/** One tunnel through the relay: behaves like a TCP socket for secure-channel.js and the roles. */
class RelayStream extends Duplex {
  constructor({ send, close }) {
    super({ allowHalfOpen: true, highWaterMark: 256 * 1024 });
    this.sendFrame = send;          // (Buffer) => void
    this.closeChannel = close;      // () => void
    this.credit = WINDOW;           // data bytes we may still send
    this.queue = [];                // [{ buf, cb }] waiting for credit
    this.finalCb = null;
    this.owed = 0;                  // bytes received that we have not given credit for yet
    this.unacked = 0;               // bytes the other side sent beyond our credit so far (for a cheating peer)
    this.held = false;              // push() said stop: give credit when _read asks again
    this.endSent = false;
    this.remoteEnded = false;
    this.channelClosed = false;
    this.received = 0;
    this.remoteAddress = 'relay';
  }

  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  setTimeout() { return this; }

  // A message from the data channel.
  onFrame(u8) {
    if (this.destroyed) return;
    const buf = toBuffer(u8);
    if (!buf.length) return;
    const type = buf[0];
    if (type === DATA) {
      if (this.remoteEnded) {
        this.destroy(new Error('relay: data after the end'));
        return;
      }
      const payload = buf.subarray(1);
      this.received += payload.length;
      this.unacked += payload.length;
      if (this.unacked > WINDOW + PIECE) {
        this.destroy(new Error('relay: the other PC ignored the flow control'));
        return;
      }
      this.owed += payload.length;
      if (this.push(payload)) this.grant(false);
      else this.held = true;
    } else if (type === CREDIT && buf.length >= 5) {
      this.credit += buf.readUInt32BE(1);
      this.pump();
    } else if (type === END) {
      if (this.remoteEnded) return;
      this.remoteEnded = true;
      this.grant(true);
      this.push(null);
    } else if (type === RESET) {
      this.destroy(new Error('connection closed'));
    }
  }

  // The data channel closed (the other PC, the relay or this app closed it).
  onChannelClosed() {
    this.channelClosed = true;
    if (!this.destroyed && !(this.remoteEnded && this.endSent)) this.destroy(new Error('connection closed'));
  }

  grant(force) {
    if (this.owed <= 0 || this.destroyed || (!force && this.owed < GRANT)) return;
    const n = this.owed;
    this.owed = 0;
    this.unacked -= n;
    this.safeSend(creditFrame(n));
  }

  safeSend(f) {
    try {
      this.sendFrame(f);
      return true;
    } catch (e) {
      this.destroy(e);
      return false;
    }
  }

  pump() {
    while (this.queue.length && !this.destroyed) {
      const item = this.queue[0];
      if (item.buf.length > this.credit) return;
      this.queue.shift();
      this.credit -= item.buf.length;
      if (!this.safeSend(frame(DATA, item.buf))) return;
      if (item.cb) item.cb();
    }
    if (!this.queue.length && this.finalCb && !this.destroyed) {
      const cb = this.finalCb;
      this.finalCb = null;
      this.endSent = true;
      this.safeSend(frame(END));
      cb();
    }
  }

  _read() {
    if (this.held) {
      this.held = false;
      this.grant(true);
    }
  }

  _write(chunk, _enc, cb) {
    if (!chunk.length) {
      cb();
      return;
    }
    for (let i = 0; i < chunk.length; i += PIECE) {
      const end = Math.min(chunk.length, i + PIECE);
      this.queue.push({ buf: chunk.subarray(i, end), cb: end === chunk.length ? cb : null });
    }
    this.pump();
  }

  _final(cb) {
    this.finalCb = cb;
    this.pump();
  }

  _destroy(err, cb) {
    this.queue = [];
    this.finalCb = null;
    if (!this.channelClosed) {
      if (err || !(this.endSent && this.remoteEnded)) {
        try {
          this.sendFrame(frame(RESET));
        } catch {
          // the channel is already gone
        }
      }
      try {
        this.closeChannel();
      } catch {
        // already closed
      }
    }
    cb(err);
  }
}

// ---------------------------------------------------------------------------------------------- the setup text (SDP)

/**
 * Cleans our setup text before it leaves this PC: only relay candidates stay, and their "related address" (the
 * address this PC had when it reached the relay) is wiped. The remaining addresses are the relay's own.
 */
function cleanSdp(sdp) {
  const out = [];
  for (const line of String(sdp || '').split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('a=candidate:')) {
      if (!/ typ relay(?: |$)/.test(line)) continue;
      out.push(line.replace(/ raddr \S+ rport \d+/, ' raddr 0.0.0.0 rport 0'));
    } else if (/^c=IN IP6 /.test(line)) {
      out.push('c=IN IP6 ::');
    } else if (/^c=IN IP4 /.test(line)) {
      out.push('c=IN IP4 0.0.0.0');
    } else if (line.startsWith('a=rtcp:')) {
      out.push(line.replace(/ IN IP[46] \S+/, ' IN IP4 0.0.0.0'));
    } else {
      out.push(line);
    }
  }
  return `${out.join('\r\n')}\r\n`;
}

/** The other PC's setup text with only its relay candidates (our relay never sends to anything else). */
const onlyRelay = (sdp) => cleanSdp(sdp);
const hasRelayCandidate = (sdp) => /(^|\n)a=candidate:[^\r\n]* typ relay(?: |\r|\n|$)/.test(String(sdp || ''));
const hasCandidate = (sdp) => /(^|\n)a=candidate:/.test(String(sdp || ''));

/**
 * Our setup text for a direct line: every UDP address stays (that is the point), TCP ones go (a home router never lets
 * them in), and at most P2P_MAX_CANDIDATES, so the message fits through the hub even on a PC with many network adapters.
 * allowed (security fix, Dec 2026): this PC's addresses on the adapter the internet goes through (routeIps). Then only
 * those of the home addresses are shown to the other PC (not VPNs or virtual adapters); outside (srflx) ones all stay.
 */
function p2pSdp(sdp, allowed = null) {
  const out = [];
  let kept = 0;
  const only = allowed && allowed.size ? allowed : null;
  for (const raw of String(sdp || '').split(/\r?\n/)) {
    let line = raw;
    if (!line) continue;
    if (line.startsWith('a=candidate:')) {
      if (/ tcptype /.test(line) || kept >= P2P_MAX_CANDIDATES) continue;
      const m = /^a=candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ (\S+)/.exec(line);
      if (only && m && m[2] === 'host' && !only.has(m[1].toLowerCase())) continue;
      // the local address behind an outside one (raddr) is not needed by the other PC
      if (only && m && m[2] === 'srflx') line = line.replace(/ raddr (\S+) rport (\d+)/, (all, ip) => (only.has(ip.toLowerCase()) ? all : ' raddr 0.0.0.0 rport 0'));
      if (m && m[2] === 'srflx') noteOwnAddress(m[1]);
      kept++;
    }
    out.push(line);
  }
  return `${out.join('\r\n')}\r\n`;
}

// This PC's address for reaching the internet in one family (a UDP "connect" picks the adapter; nothing is sent).
function routeIp(type, target) {
  return new Promise((resolve) => {
    let s;
    try {
      s = dgram.createSocket(type);
    } catch {
      resolve(null);
      return;
    }
    const done = (ip) => {
      try {
        s.close();
      } catch {
        // closed
      }
      resolve(ip);
    };
    s.on('error', () => done(null));
    try {
      s.connect(53, target, (err) => {
        if (err) return done(null);
        try {
          return done(s.address().address);
        } catch {
          return done(null);
        }
      });
    } catch {
      done(null);
    }
  });
}

/** Every address of the network adapter(s) this PC reaches the internet through (an empty Set when offline). */
async function routeIps() {
  const picked = (await Promise.all([routeIp('udp4', '8.8.8.8'), routeIp('udp6', '2001:4860:4860::8888')]))
    .filter((ip) => ip && ip !== '0.0.0.0' && ip !== '::');
  const ips = new Set(picked.map((ip) => ip.toLowerCase()));
  let ifaces = {};
  try {
    ifaces = os.networkInterfaces();
  } catch {
    // only the picked ones
  }
  for (const list of Object.values(ifaces)) {
    if (!(list || []).some((a) => ips.has(String(a.address).toLowerCase()))) continue;
    for (const a of list) if (!a.internal) ips.add(String(a.address).replace(/%.*$/, '').toLowerCase());
  }
  return ips;
}

/**
 * Test only (FASTCOMPUTE_TEST_ROUTER_BLOCKS=1 on the renter's PC, scripts/app-e2e.js --router-blocks and
 * --router-port): act as if a router dropped every packet of the direct line. Both PCs' addresses in the setup texts
 * this PC uses become 192.0.2.1 (a test address nobody has), so the line times out just like behind a strict router and
 * the next way is used. A port a router opened (fcmap) stays: that router lets it in.
 */
function routerBlocksForTest(sdp) {
  if (process.env.FASTCOMPUTE_TEST_ROUTER_BLOCKS !== '1') return sdp;
  return String(sdp || '').replace(/^(a=candidate:(?!fcmap)\S+ \d+ \S+ \d+ )\S+( \d+ typ )/gm, '$1192.0.2.1$2');
}

/** Our direct line's address on the home network (UDP, the one a router can open a port to), or null. */
function homeCandidate(sdp) {
  for (const line of String(sdp || '').split(/\r?\n/)) {
    const m = /^a=candidate:\S+ 1 udp \d+ (\d+\.\d+\.\d+\.\d+) (\d+) typ host(?: |$)/i.exec(line);
    if (m && isPrivateV4(m[1]) && Number(m[2]) > 0 && Number(m[2]) < 65536) return { ip: m[1], port: Number(m[2]) };
  }
  return null;
}

/** Our setup text with the port the router opened (net/portmap.js) next to the other addresses. */
function withRouterPort(sdp, mapping, home) {
  const lines = String(sdp || '').split(/\r?\n/).filter(Boolean);
  let last = -1;
  lines.forEach((l, i) => {
    if (l.startsWith('a=candidate:')) last = i;
  });
  if (last < 0) return sdp;
  lines.splice(last + 1, 0, `a=candidate:${ROUTER_PORT_FOUNDATION} 1 udp ${ROUTER_PORT_PRIORITY} ${mapping.externalIp} `
    + `${mapping.externalPort} typ srflx raddr ${home.ip} rport ${home.port} generation 0`);
  return `${lines.join('\r\n')}\r\n`;
}

/** The relay servers from a pass: TURN only (no STUN: that is for direct lines, which would show IPs). */
function turnServers(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const urls = (Array.isArray(s.urls) ? s.urls : [s.urls]).filter((u) => typeof u === 'string' && /^turns?:/i.test(u));
    if (!urls.length || typeof s.username !== 'string' || typeof s.credential !== 'string') continue;
    out.push({ urls, username: s.username, credential: s.credential });
  }
  return out;
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => {
    d.resolve = resolve;
    d.reject = reject;
  });
  d.promise.catch(() => {});
  return d;
}

// ---------------------------------------------------------------------------------------------- the backend

/**
 * The engine's end of the MessagePort to the hidden relay window (app/relay/relay.js). Requests carry an id; the window
 * answers with { re: id, ok, ... }. Events from the window: state, incoming, opened, data, closed.
 */
class PortBackend extends EventEmitter {
  constructor(port) {
    super();
    this.port = port;
    this.waits = new Map();
    this.nextReq = 1;
    this.gone = false;
    port.on('message', (e) => this.onMessage(e?.data));
    port.on('close', () => this.die('the relay window closed'));
    port.start();
  }

  onMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.re) {
      const w = this.waits.get(m.re);
      if (!w) return;
      this.waits.delete(m.re);
      clearTimeout(w.timer);
      if (m.ok) w.resolve(m);
      else w.reject(new Error(String(m.error || 'the relay window said no').slice(0, 300)));
      return;
    }
    if (m.op === 'data') this.emit('data', m.ch, m.data);
    else if (m.op === 'state') this.emit('state', m.pc, m.state);
    else if (m.op === 'incoming') this.emit('incoming', m.pc, m.ch, m.label);
    else if (m.op === 'closed') this.emit('closed', m.ch);
  }

  request(op, args, timeoutMs = 20000) {
    if (this.gone) return Promise.reject(new Error('the relay window is gone'));
    const req = this.nextReq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waits.delete(req);
        reject(new Error(`relay window: ${op} took too long`));
      }, timeoutMs);
      timer.unref?.();
      this.waits.set(req, { resolve, reject, timer });
      this.port.postMessage({ ...args, op, req });
    });
  }

  post(msg) {
    if (!this.gone) this.port.postMessage(msg);
  }

  // policy 'relay': only through the relay servers; 'all': the direct line (this PC's own addresses too)
  async peer(pc, { servers, offer, policy = 'relay' }) {
    return (await this.request('peer', { pc, servers, offer: offer || null, policy })).sdp;
  }

  async answer(pc, sdp) {
    await this.request('answer', { pc, sdp });
  }

  async open(pc, ch) {
    await this.request('open', { pc, ch }, OPEN_MS);
  }

  send(ch, data) {
    if (this.gone) throw new Error('the relay window is gone');
    this.port.postMessage({ op: 'send', ch, data });
  }

  close(ch) {
    this.post({ op: 'close', ch });
  }

  drop(pc) {
    this.post({ op: 'drop', pc });
  }

  servers(pc, servers) {
    this.post({ op: 'servers', pc, servers });
  }

  die(why) {
    if (this.gone) return;
    this.gone = true;
    for (const w of this.waits.values()) {
      clearTimeout(w.timer);
      w.reject(new Error(why));
    }
    this.waits.clear();
    try {
      this.port.close();
    } catch {
      // already closed
    }
    this.emit('gone', why);
  }
}

// ---------------------------------------------------------------------------------------------- links

class Link {
  constructor({ rental, peer, pc, role, mode = 'relay' }) {
    this.key = `${mode}|${rental}|${peer}`;
    this.mode = mode;            // 'relay' (through the relay, no IPs shown) | 'p2p' (the direct line)
    this.rental = rental;
    this.peer = peer;            // the other PC's public key
    this.pc = pc;                // the link id (also the hub's p_link)
    this.role = role;            // 'offer' (this PC asked) | 'answer'
    this.state = 'setup';        // setup | open | closed
    this.channels = new Map();   // ch -> RelayStream
    this.lastUsed = Date.now();
    this.answer = deferred();
    this.connected = deferred();
    this.ready = null;
    this.lostTimer = null;
    this.routerPort = null;      // direct lines: the port this PC's router opened for it (net/portmap.js Mapping)
    this.renewTimer = null;
  }
}

/**
 * The relay for one engine. engine: { hub, identity, user, hostRole, log, bridge }. backend: a ready backend (tests),
 * otherwise the app's relay window is started when first needed (bridge.relayStart, then attachPort). portmap: a
 * net/portmap.js PortMapper that asks this PC's router to open ports for direct lines (null: never).
 */
class Relay extends EventEmitter {
  // onlyRoute: direct lines show only the addresses of the adapter the internet goes through (p2pSdp). Tests that bring
  // their own backend (made-up addresses) keep every address.
  constructor({ engine, backend = null, linkMs = LINK_MS, portmap = null, routerPortMs = ROUTER_PORT_MS, onlyRoute = !backend }) {
    super();
    this.engine = engine;
    this.linkMs = linkMs;
    this.portmap = portmap;
    this.routerPortMs = routerPortMs;
    this.onlyRoute = onlyRoute;
    this.backend = null;
    this.enabled = false;          // the hub says the relay is on
    this.fast = false;             // Private mode is off on this PC: it makes and answers direct lines (setFast)
    this.links = new Map();        // key -> Link
    this.byPc = new Map();         // pc -> Link
    this.channels = new Map();     // ch -> { link, stream }
    this.tickets = new Map();      // rental -> { servers, expiresAt }
    this.failedUntil = new Map();  // key -> time
    this.lastSignal = 0;
    this.received = 0;             // bytes that came through the relay since the last report
    this.nextCh = 0;
    this.polling = false;
    this.pollAgain = false;
    this.portWait = null;
    this.stopped = false;
    if (backend) this.useBackend(backend);
    this.timer = setInterval(() => this.tick(), POLL_MS);
    this.timer.unref?.();
    this.lastReport = Date.now();
  }

  log(line) {
    this.engine.log?.(`relay: ${line}`);
  }

  // ------------------------------------------------------------------ is it on?

  /** The app can run relay links (the app window, or a test backend). Headless engines can't. */
  canRun() {
    return !this.engine.config?.loopbackOnly && (!!this.backend || typeof this.engine.bridge?.relayStart === 'function');
  }

  /** This PC can answer renters through the relay (the host publishes { relay: 1 } in its address). */
  canAnswer() {
    return this.enabled && this.canRun() && !this.stopped;
  }

  setEnabled(on) {
    const was = this.enabled;
    this.enabled = !!on;
    if (was && !this.enabled) {
      for (const link of [...this.links.values()]) if (link.mode === 'relay') this.dropLink(link, 'the relay was turned off');
    }
  }

  /** This PC can make and answer direct lines (Private mode off, the app can run the links, the hub passes them). */
  p2pOn() {
    return this.fast && this.canRun() && !this.stopped && this.engine.hubHasLinks?.() !== false;
  }

  /** Private mode off (true) or on (false). Turning Private mode on closes the direct lines (they show this PC's IP). */
  setFast(on) {
    const was = this.fast;
    this.fast = !!on;
    if (was && !this.fast) {
      for (const link of [...this.links.values()]) if (link.mode === 'p2p') this.dropLink(link, 'Private mode was turned on');
    }
  }

  /** Should this tunnel try the relay first? (Only for hosts that can answer through it.) */
  wants(purpose, contact) {
    if (!this.canAnswer() || !this.engine.user || !this.engine.identity?.deviceId) return false;
    if (!purpose || !RELAY_KINDS.has(purpose.kind) || typeof purpose.rental !== 'string') return false;
    if (!contact?.pubkey || contact.address?.relay !== 1) return false;
    return (this.failedUntil.get(`relay|${purpose.rental}|${contact.pubkey}`) || 0) <= Date.now();
  }

  /** Should this tunnel use the direct line? (Both PCs have Private mode off: the host publishes { p2p: 1 }.) */
  wantsP2p(purpose, contact) {
    if (!this.p2pOn() || !this.engine.user || !this.engine.identity?.deviceId) return false;
    if (!purpose || !P2P_KINDS.has(purpose.kind) || typeof purpose.rental !== 'string') return false;
    if (!contact?.pubkey || contact.address?.p2p !== 1) return false;
    return !this.p2pFailed(purpose.rental, contact.pubkey);
  }

  /** The direct line to that PC failed a moment ago (a router blocks it): don't try again for a while. */
  p2pFailed(rental, peer) {
    return (this.failedUntil.get(`p2p|${rental}|${peer}`) || 0) > Date.now();
  }

  // ------------------------------------------------------------------ the backend

  useBackend(backend) {
    if (this.backend === backend) return;
    if (this.backend) this.backend.removeAllListeners();
    this.backend = backend;
    backend.on('data', (ch, data) => {
      const c = this.channels.get(ch);
      if (!c) return;
      if (c.link.mode === 'relay') this.received += data?.byteLength || 0; // (direct lines use no relay GB)
      c.link.lastUsed = Date.now();
      c.stream.onFrame(data);
    });
    backend.on('closed', (ch) => this.channels.get(ch)?.stream.onChannelClosed());
    backend.on('state', (pc, state) => this.onPeerState(pc, state));
    backend.on('incoming', (pc, ch, label) => this.onIncoming(pc, ch, label));
    backend.on('gone', (why) => {
      if (this.backend !== backend) return;
      this.backend = null;
      this.log(`window gone (${why})`);
      for (const link of [...this.links.values()]) this.dropLink(link, 'the relay window closed', false);
    });
    if (this.portWait) {
      this.portWait.resolve(backend);
      this.portWait = null;
    }
  }

  /** The app main process sends the MessagePort to the relay window (after bridge.relayStart). */
  attachPort(port) {
    this.useBackend(new PortBackend(port));
  }

  async ensureBackend() {
    if (this.backend && !this.backend.gone) return this.backend;
    if (typeof this.engine.bridge?.relayStart !== 'function') throw new Error('the relay needs the FastCompute app');
    if (!this.portWait) {
      this.portWait = deferred();
      this.engine.bridge.relayStart().catch((e) => {
        this.portWait?.reject(e);
        this.portWait = null;
      });
    }
    return withTimeout(this.portWait.promise, BACKEND_MS, 'the relay window did not start');
  }

  // ------------------------------------------------------------------ passes and messages (the hub)

  get deviceId() {
    return this.engine.identity?.deviceId;
  }

  async servers(rental) {
    const t = this.tickets.get(rental);
    if (t && t.expiresAt - Date.now() > TICKET_SPARE_MS) return t.servers;
    const r = await this.engine.hub.rpc('relay_ticket', { p_rental: rental, p_device: this.deviceId });
    if (!r || !r.relay) {
      // (Links that are open keep working: their passes are still good.)
      if (r?.reason === 'month_limit') this.log('this month\'s relay GB are used up');
      throw new Error(r?.reason === 'month_limit' ? 'the relay is used up for this month' : 'the relay is off');
    }
    const servers = turnServers(r.ice_servers);
    if (!servers.length) throw new Error('the relay pass has no servers');
    this.tickets.set(rental, { servers, expiresAt: Date.parse(r.expires_at) || Date.now() + 3600e3 });
    return servers;
  }

  signal(rental, peer, pc, payload) {
    return this.engine.hub.rpc('relay_send', { p_rental: rental, p_device: this.deviceId, p_to: peer, p_link: pc, p_payload: payload });
  }

  /** Reads the setup messages for this PC (the hub's realtime nudge, the sync's "waiting" count, or the timer). */
  async poll() {
    if (this.stopped || !this.engine.user || !this.deviceId) return;
    if (this.polling) {
      this.pollAgain = true;
      return;
    }
    this.polling = true;
    try {
      do {
        this.pollAgain = false;
        const list = await this.engine.hub.rpc('relay_inbox', { p_device: this.deviceId, p_after: this.lastSignal });
        for (const m of Array.isArray(list) ? list : []) {
          this.lastSignal = Math.max(this.lastSignal, Number(m.id) || 0);
          this.onSignal(m);
        }
      } while (this.pollAgain && !this.stopped);
    } catch (e) {
      this.log(`inbox: ${e.message}`);
    } finally {
      this.polling = false;
    }
  }

  onSignal(m) {
    const p = m?.payload && typeof m.payload === 'object' ? m.payload : {};
    const link = this.byPc.get(m.link);
    if (p.t === 'answer') {
      if (link && link.role === 'offer' && link.peer === m.from && typeof p.sdp === 'string') link.answer.resolve(p.sdp);
    } else if (p.t === 'bye') {
      if (link && link.peer === m.from) this.dropLink(link, 'the other PC closed the link', false);
    } else if (p.t === 'offer' && typeof p.sdp === 'string') {
      this.answerLink(m).catch((e) => this.log(`answer: ${e.message}`));
    }
  }

  // ------------------------------------------------------------------ connecting (the renter's side)

  /**
   * A new tunnel to the other PC of a rental: mode 'relay' through the relay, 'p2p' on the direct line. Rejects if that
   * can't be done (then the caller uses Tor, or says the PC can't be reached).
   */
  async connect({ rental, peer, mode = 'relay' }) {
    const key = `${mode}|${rental}|${peer}`;
    let link = this.links.get(key);
    if (link && link.state === 'closed') link = null;
    if (!link) link = this.offerLink(rental, peer, mode);
    try {
      await withTimeout(link.ready, this.linkMs, mode === 'p2p' ? 'the direct line did not connect in time' : 'the relay did not connect in time');
      return await this.openStream(link);
    } catch (e) {
      this.failedUntil.set(key, Date.now() + (mode === 'p2p' ? P2P_FAIL_PAUSE_MS : FAIL_PAUSE_MS));
      this.dropLink(link, e.message);
      throw e;
    }
  }

  offerLink(rental, peer, mode = 'relay') {
    const p2p = mode === 'p2p';
    const link = new Link({ rental, peer, pc: randomId(), role: 'offer', mode });
    this.addLink(link);
    link.ready = (async () => {
      if (p2p) this.portmap?.warm(); // (finds the router while the addresses are gathered)
      const backend = await this.ensureBackend();
      const servers = p2p ? STUN_SERVERS : await this.servers(rental);
      const raw = await backend.peer(link.pc, { servers, offer: null, policy: p2p ? 'all' : 'relay' });
      const sdp = p2p ? routerBlocksForTest(await this.openRouterPort(link, p2pSdp(raw, this.onlyRoute ? await routeIps() : null))) : cleanSdp(raw);
      if (p2p && !hasCandidate(sdp)) throw new Error('this PC has no network for a direct line');
      if (!p2p && !hasRelayCandidate(sdp)) throw new Error('the relay could not be reached from this PC');
      await this.signal(rental, peer, link.pc, p2p ? { t: 'offer', sdp, via: 'p2p' } : { t: 'offer', sdp });
      this.poll();
      const answer = await link.answer.promise;
      if (link.state === 'closed') throw new Error('the link was closed');
      await backend.answer(link.pc, p2p ? routerBlocksForTest(answer) : onlyRelay(answer));
      await link.connected.promise;
      this.markOpen(link);
    })();
    link.ready.catch(() => {});
    return link;
  }

  async openStream(link) {
    const ch = `o${++this.nextCh}`;
    const stream = this.addStream(link, ch);
    try {
      await this.backend.open(link.pc, ch);
    } catch (e) {
      stream.destroy(e);
      throw e;
    }
    return stream;
  }

  // ------------------------------------------------------------------ answering (the host's side)

  /**
   * Only the renter of a rental this PC hosts (and that still runs) may set up a link to it, and the main host of a
   * rental this PC is the backup host for (it sends its backups).
   */
  allowed(rentalId, from) {
    const r = this.engine.hostRole?.findRental?.(rentalId);
    if (!r || !LIVE.has(r.state)) return false;
    return r.renter_pubkey === from || (r.role === 'standby' && !!r.main?.pubkey && r.main.pubkey === from);
  }

  async answerLink(m) {
    const p2p = m.payload?.via === 'p2p';
    if (this.byPc.has(m.link) || this.stopped) return;
    if (!p2p && !this.canAnswer()) return;
    if (!this.allowed(m.rental_id, m.from)) {
      await this.engine.freshSync?.();
      if (!this.allowed(m.rental_id, m.from)) {
        this.log(`offer for ${String(m.rental_id).slice(0, 8)} refused (not a rental this PC runs)`);
        return;
      }
    }
    if (p2p && !this.p2pOn()) {
      // Private mode is on here (or this app can't make direct lines): say no at once, so the other PC doesn't wait.
      this.log(`direct line for ${String(m.rental_id).slice(0, 8)} refused (Private mode is on)`);
      if (this.engine.user) this.signal(m.rental_id, m.from, m.link, { t: 'bye' }).catch(() => {});
      return;
    }
    const mode = p2p ? 'p2p' : 'relay';
    const old = this.links.get(`${mode}|${m.rental_id}|${m.from}`);
    if (old) this.dropLink(old, 'the renter set up a new link', false);
    const link = new Link({ rental: m.rental_id, peer: m.from, pc: m.link, role: 'answer', mode });
    this.addLink(link);
    link.ready = (async () => {
      if (p2p) this.portmap?.warm();
      const backend = await this.ensureBackend();
      const servers = p2p ? STUN_SERVERS : await this.servers(link.rental);
      const raw = await backend.peer(link.pc, { servers, offer: p2p ? m.payload.sdp : onlyRelay(m.payload.sdp), policy: p2p ? 'all' : 'relay' });
      const sdp = p2p ? await this.openRouterPort(link, p2pSdp(raw, this.onlyRoute ? await routeIps() : null)) : cleanSdp(raw);
      if (p2p && !hasCandidate(sdp)) throw new Error('this PC has no network for a direct line');
      if (!p2p && !hasRelayCandidate(sdp)) throw new Error('the relay could not be reached from this PC');
      await this.signal(link.rental, link.peer, link.pc, { t: 'answer', sdp });
      await link.connected.promise;
      this.markOpen(link);
    })();
    try {
      await withTimeout(link.ready, this.linkMs, 'the renter did not connect in time');
    } catch (e) {
      this.dropLink(link, e.message, false);
      throw e;
    }
  }

  onIncoming(pc, ch, label) {
    const link = this.byPc.get(pc);
    if (!link || link.state === 'closed') {
      this.backend?.close(ch);
      return;
    }
    if (label === 'fc') return; // the link's own setup channel
    const stream = this.addStream(link, ch);
    this.emit('stream', stream, { rental: link.rental, peer: link.peer });
  }

  // ------------------------------------------------------------------ bookkeeping

  /**
   * A direct line: asks this PC's router to open the line's port for the other PC (net/portmap.js) and, if it did,
   * adds that outside address to our setup text. Without a router answer in time, the setup text stays as it was.
   */
  async openRouterPort(link, sdp) {
    const home = this.portmap ? homeCandidate(sdp) : null;
    if (!home) return sdp;
    const opening = this.portmap.open(home.ip, home.port);
    let mapping = null;
    try {
      mapping = await withTimeout(opening, this.routerPortMs, 'the router did not answer in time');
    } catch {
      opening.then((m) => m?.close()).catch(() => {}); // (if it opens the port later after all: close it again)
      return sdp;
    }
    if (!mapping) return sdp;
    if (link.state === 'closed') {
      mapping.close().catch(() => {});
      return sdp;
    }
    link.routerPort = mapping;
    if (mapping.renewMs) {
      link.renewTimer = setInterval(() => mapping.renew().catch((e) => this.log(`router port: ${e.message}`)), mapping.renewMs);
      link.renewTimer.unref?.();
    }
    this.log(`direct line: the router opened port ${mapping.externalPort} for ${link.peer.slice(0, 8)} (${mapping.method})`);
    noteOwnAddress(mapping.externalIp); // (this PC's outside address: mini-PCs may not reach it, vm/netproxy.js)
    return withRouterPort(sdp, mapping, home);
  }

  // Closes the port a router opened for this line. Resolves once the router answered (or failed: it never rejects).
  closeRouterPort(link) {
    const mapping = link.routerPort;
    if (!mapping) return Promise.resolve();
    link.routerPort = null;
    clearInterval(link.renewTimer);
    link.renewTimer = null;
    return mapping.close().then(
      () => this.log(`direct line: the router closed port ${mapping.externalPort} again`),
      (e) => this.log(`router port ${mapping.externalPort}: closing failed (${e.message}); the router closes it by itself later`),
    );
  }
  addLink(link) {
    this.links.set(link.key, link);
    this.byPc.set(link.pc, link);
  }

  markOpen(link) {
    if (link.state !== 'setup') return;
    link.state = 'open';
    link.lastUsed = Date.now();
    this.log(`${link.mode === 'p2p' ? 'direct line' : 'link'} to ${link.peer.slice(0, 8)} for rental ${link.rental.slice(0, 8)} is open`);
  }

  addStream(link, ch) {
    const stream = new RelayStream({
      send: (f) => this.backend.send(ch, f),
      close: () => this.backend?.close(ch),
    });
    stream.remoteAddress = link.mode; // 'relay' | 'p2p' (openTunnel tells the ways apart by it)
    link.channels.set(ch, stream);
    this.channels.set(ch, { link, stream });
    link.lastUsed = Date.now();
    stream.on('close', () => {
      link.channels.delete(ch);
      this.channels.delete(ch);
      link.lastUsed = Date.now();
    });
    return stream;
  }

  onPeerState(pc, state) {
    const link = this.byPc.get(pc);
    if (!link) return;
    if (state === 'connected') {
      clearTimeout(link.lostTimer);
      link.lostTimer = null;
      link.connected.resolve();
    } else if (state === 'disconnected') {
      clearTimeout(link.lostTimer);
      link.lostTimer = setTimeout(() => this.dropLink(link, `the ${link.mode === 'p2p' ? 'direct line' : 'relay connection'} was lost`), LOST_MS);
      link.lostTimer.unref?.();
    } else if (state === 'failed' || state === 'closed') {
      const what = link.mode === 'p2p' ? 'direct line' : 'relay connection';
      this.dropLink(link, state === 'failed' ? `the ${what} failed` : `the ${what} closed`);
    }
  }

  dropLink(link, why, sayBye = true) {
    if (!link || link.state === 'closed') return;
    const wasOpen = link.state === 'open';
    link.state = 'closed';
    clearTimeout(link.lostTimer);
    this.closeRouterPort(link);
    const err = new Error(why);
    link.answer.reject(err);
    link.connected.reject(err);
    for (const s of [...link.channels.values()]) s.destroy(new Error('connection closed'));
    link.channels.clear();
    this.backend?.drop(link.pc);
    if (this.links.get(link.key) === link) this.links.delete(link.key);
    if (this.byPc.get(link.pc) === link) this.byPc.delete(link.pc);
    if (wasOpen) this.log(`${link.mode === 'p2p' ? 'direct line' : 'link'} to ${link.peer.slice(0, 8)} closed (${why})`);
    if (sayBye && this.engine.user) this.signal(link.rental, link.peer, link.pc, { t: 'bye' }).catch(() => {});
  }

  /** After every hub sync: is the relay on, are there messages, and which rentals still run. */
  onSync(s) {
    if (s?.relay && typeof s.relay === 'object') {
      this.setEnabled(!!s.relay.on);
      if (Number(s.relay.waiting) > 0) this.poll();
    }
    const live = new Set();
    for (const r of [...(s?.renting || []), ...(s?.hosting || [])]) if (LIVE.has(r.state)) live.add(r.rental_id);
    for (const link of [...this.links.values()]) {
      if (!live.has(link.rental)) this.dropLink(link, 'the rental ended', false);
    }
    for (const rental of [...this.tickets.keys()]) if (!live.has(rental)) this.tickets.delete(rental);
  }

  tick() {
    if (this.stopped) return;
    const now = Date.now();
    let settingUp = false;
    for (const link of [...this.links.values()]) {
      if (link.state === 'setup') settingUp = true;
      else if (link.state === 'open' && !link.channels.size && now - link.lastUsed > IDLE_MS) this.dropLink(link, 'not used');
    }
    if (settingUp) this.poll();
    if (now - this.lastReport > REPORT_MS && this.received > 0 && this.engine.user && this.deviceId) {
      const bytes = this.received;
      this.received = 0;
      this.lastReport = now;
      this.engine.hub.rpc('relay_report', { p_device: this.deviceId, p_bytes: bytes }).catch((e) => {
        this.received += bytes;
        this.log(`report: ${e.message}`);
      });
    }
  }

  /** Every link right now, relay and direct (for the log and the tests). */
  status() {
    return [...this.links.values()].map((l) => ({ rental: l.rental, peer: l.peer, role: l.role, mode: l.mode, state: l.state, tunnels: l.channels.size }));
  }

  /** Signed out (or another account): no links, passes or messages of the old account. */
  reset() {
    for (const link of [...this.links.values()]) this.dropLink(link, 'signed out', false);
    this.tickets.clear();
    this.failedUntil.clear();
    this.lastSignal = 0;
    this.received = 0;
  }

  // FastCompute is closing: every link ends, and every port a router opened for a direct line is closed again. The
  // promise waits for the routers' answers (at most waitMs), so the app does not quit before it asked them.
  stop(waitMs = 2500) {
    this.stopped = true;
    clearInterval(this.timer);
    const closing = [];
    for (const link of [...this.links.values()]) {
      if (link.routerPort) closing.push(this.closeRouterPort(link));
      this.dropLink(link, 'FastCompute is closing', false);
    }
    if (!closing.length) return Promise.resolve();
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, waitMs);
    });
    return Promise.race([Promise.all(closing), late]).then(() => clearTimeout(timer));
  }
}

module.exports = {
  Relay, RelayStream, PortBackend, RELAY_KINDS, P2P_KINDS, STUN_SERVERS, cleanSdp, onlyRelay, hasRelayCandidate,
  hasCandidate, p2pSdp, homeCandidate, withRouterPort, turnServers, WINDOW, frame, DATA, CREDIT, END, RESET,
};
