'use strict';
// Filtering HTTP forward proxy for mini-PC guests (CONNECT and absolute-URI
// requests). Guests reach it through an SSH reverse forward; it refuses
// private/special destinations and SMTP, and can route through Tor (SOCKS5).

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const dns = require('node:dns');
const net = require('node:net');
const os = require('node:os');
const tls = require('node:tls');

const MAX_HEAD = 16 * 1024;
const HEAD_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 15_000;
const SOCKS_TIMEOUT_MS = 60_000;

// Ports a mini-PC may never reach (security fix, Dec 2026): its internet is the renter's own, so nothing that gets the
// renter's internet connection blamed for spam or attacks: telnet, e-mail sending, Windows file sharing, remote
// desktop/VNC, databases and IRC.
const BLOCKED_PORTS = [23, 25, 135, 137, 138, 139, 445, 465, 587, 1433, 2323, 3306, 3389, 5432, 5900, 6667, 6697];

// One rental's internet limits (security fix, Dec 2026): a bad host (or a program in the mini-PC) must not be able to
// use much of the renter's internet. At most 64 open connections, 300 new ones a minute and 10 GB an hour.
// maxBytesPerHour: no data limit (the owner wants unlimited internet, 15 Dec 2026); the renter sees the data used in
// My stuff and can switch the internet off there. (Tests still pass their own limit.)
const RENTAL_LIMITS = { maxOpen: 64, maxNewPerMinute: 300, maxBytesPerHour: Infinity };

// ---------------------------------------------------------------------------
// Address filtering

function parseIPv4(s) {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = n * 256 + Number(p);
  }
  return n;
}

const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([a, bits]) => [parseIPv4(a), bits]);

function v4Blocked(n) {
  return V4_BLOCKED.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
}

/** Parses an IPv6 literal into 8 16-bit groups (zone ids are ignored). */
function parseIPv6(input) {
  let s = input.replace(/%.*$/, '').toLowerCase();
  let tail = [];
  const v4 = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const n = parseIPv4(v4[2]);
    if (n === null) return null;
    tail = [Math.floor(n / 65536), n % 65536];
    s = v4[1].endsWith('::') ? v4[1] : v4[1].slice(0, -1);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const toGroups = (h) => (h === '' ? [] : h.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
  const head = toGroups(halves[0]);
  let groups;
  if (halves.length === 2) {
    const rest = toGroups(halves[1]);
    const total = head.length + rest.length + tail.length;
    if (total > 7) return null;
    groups = [...head, ...new Array(8 - total).fill(0), ...rest, ...tail];
  } else {
    groups = [...head, ...tail];
  }
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g))) return null;
  return groups;
}

function v6Blocked(g) {
  const embedded4 = () => g[6] * 65536 + g[7];
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): judge the IPv4 address.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return v4Blocked(embedded4());
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4Blocked(embedded4());
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true; // 64:ff9b:1::/48 local-use NAT64 (to the home's IPv4)
  if (g[0] === 0x2002) return v4Blocked(g[1] * 65536 + g[2]); // 6to4
  if (g[0] === 0) return true; // ::, ::1, IPv4-compatible and other reserved
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard
  return false;
}

/** True if a guest must not reach this IP address (non-IPs count as blocked). */
function isBlockedAddress(addr) {
  const kind = net.isIP(addr);
  if (kind === 4) {
    const n = parseIPv4(addr);
    return v4Blocked(n) || selfV4(n);
  }
  if (kind === 6) {
    const g = parseIPv6(addr);
    return !g || v6Blocked(g) || selfV6(g);
  }
  return true;
}

// ---------------------------------------------------------------------------
// This PC's own addresses (security fix, Dec 2026): through the renter's public IPv4/IPv6 a mini-PC could otherwise
// reach the renter's own PC and router. Blocked: every address of this PC, the network of each public IPv4 address
// (with its router), the /56 of each global IPv6 address (16 Dec 2026, was the /64: internet providers give a home a
// /56 for all its networks) and the public addresses the app learns are this PC's (noteOwnAddress: what the STUN
// servers say, see publicAddresses, or the outside address of a router port). Read again every minute.

const SELF_REFRESH_MS = 60_000;
const NOTED_MAX = 32; // learned addresses kept; the oldest go first (the current ones are learned again and again)
const SELF = { at: 0, v4: [], v6: new Set(), v6nets: new Set(), noted: new Set(), read: () => os.networkInterfaces() };

const v6key = (g) => g.map((x) => x.toString(16)).join(':');
// The /56 of a global (2000::/3) IPv6 address, or null.
const v6net = (g) => ((g[0] & 0xe000) === 0x2000 && !v6Blocked(g) ? v6key([g[0], g[1], g[2], g[3] & 0xff00]) : null);

/** An address in one form: no zone, lower case, IPv4-mapped IPv6 as IPv4, other IPv6 with all 8 groups. */
function canonIp(ip) {
  const s = String(ip || '').replace(/%.*$/, '').toLowerCase();
  const g = net.isIP(s) === 6 ? parseIPv6(s) : null;
  if (!g) return s;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.');
  return v6key(g);
}

function refreshSelf(force = false) {
  if (!force && Date.now() - SELF.at < SELF_REFRESH_MS) return;
  SELF.at = Date.now();
  const v4 = [];
  const v6 = new Set();
  const v6nets = new Set();
  let ifaces = {};
  try {
    ifaces = SELF.read() || {};
  } catch {
    // no list: keep the noted addresses only
  }
  for (const list of Object.values(ifaces)) {
    for (const a of list || []) {
      if (net.isIP(a.address) === 4) {
        const n = parseIPv4(a.address);
        const bits = Number(String(a.cidr || '').split('/')[1]);
        // a public address: its whole network (the router is in it); else just the address
        v4.push([n, !v4Blocked(n) && bits >= 16 && bits <= 32 ? bits : 32]);
      } else if (net.isIP(a.address) === 6) {
        const g = parseIPv6(a.address);
        if (!g) continue;
        v6.add(v6key(g));
        if (v6net(g)) v6nets.add(v6net(g));
      }
    }
  }
  for (const ip of SELF.noted) {
    if (net.isIP(ip) === 4) v4.push([parseIPv4(ip), 32]);
    else {
      const g = parseIPv6(ip);
      if (!g) continue;
      v6.add(v6key(g));
      if (v6net(g)) v6nets.add(v6net(g));
    }
  }
  SELF.v4 = v4;
  SELF.v6 = v6;
  SELF.v6nets = v6nets;
}

function selfV4(n) {
  refreshSelf();
  return SELF.v4.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
}

function selfV6(g) {
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): judge the IPv4 address
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return selfV4(g[6] * 65536 + g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return selfV4(g[6] * 65536 + g[7]);
  refreshSelf();
  const net56 = v6net(g);
  return SELF.v6.has(v6key(g)) || (net56 !== null && SELF.v6nets.has(net56));
}

/** Remembers a public address of this PC (e.g. what a router or STUN server says it is), so mini-PCs can't reach it. */
function noteOwnAddress(ip) {
  const key = canonIp(ip);
  if (!net.isIP(key)) return;
  const known = SELF.noted.delete(key);
  SELF.noted.add(key); // (the newest last: an address learned again moves to the end)
  for (const old of SELF.noted) {
    if (SELF.noted.size <= NOTED_MAX) break;
    SELF.noted.delete(old);
  }
  if (!known) refreshSelf(true);
}

// This PC's public addresses as the internet sees them (security fix, 16 Dec 2026): the app learned them only from a
// direct line (net/relay.js), so a renter whose hosts are in Private mode never did, and a mini-PC could reach the
// home router through the public IPv4 address (hairpin NAT). One STUN request per address family to the direct line's
// free STUN servers (relay.js STUN_SERVERS: they answer "your address is ..." and nothing else).

const STUN_MS = 2000;
const STUN_COOKIE = Buffer.from([0x21, 0x12, 0xa4, 0x42]);
const OWN_REFRESH_MS = 10 * 60_000; // a NetProxy learns them when it starts and this often
const OWN_WAIT_MS = 3000; // its first connections wait at most this long for that (then they go anyway)

/** The direct line's STUN servers as { host, port } (read when needed: relay.js loads this file first). */
function stunServers() {
  const out = [];
  for (const s of require('../net/relay').STUN_SERVERS || []) {
    for (const url of [].concat(s.urls || [])) {
      const m = /^stun:([a-z0-9.-]+):(\d+)$/i.exec(url);
      if (m) out.push({ host: m[1], port: Number(m[2]) });
    }
  }
  return out;
}

/** The address in a STUN Binding answer to our request `id` (XOR-MAPPED-ADDRESS, else MAPPED-ADDRESS), or null. */
function stunAnswer(msg, id) {
  if (msg.length < 20 || msg.readUInt16BE(0) !== 0x0101 || !msg.subarray(4, 8).equals(STUN_COOKIE) || !msg.subarray(8, 20).equals(id)) return null;
  const end = Math.min(msg.length, 20 + msg.readUInt16BE(2));
  const mask = msg.subarray(4, 20); // the cookie and the transaction id
  let plain = null;
  for (let at = 20; at + 4 <= end;) {
    const type = msg.readUInt16BE(at);
    const len = msg.readUInt16BE(at + 2);
    const v = msg.subarray(at + 4, Math.min(end, at + 4 + len));
    at += 4 + Math.ceil(len / 4) * 4;
    const size = { 1: 4, 2: 16 }[v[1]];
    if ((type !== 0x0020 && type !== 0x0001) || !size || v.length < 4 + size) continue;
    const b = [...v.subarray(4, 4 + size)].map((x, i) => (type === 0x0020 ? x ^ mask[i] : x));
    const ip = size === 4 ? b.join('.') : Array.from({ length: 8 }, (_, i) => ((b[2 * i] << 8) | b[2 * i + 1]).toString(16)).join(':');
    if (type === 0x0020) return ip;
    plain = ip;
  }
  return plain;
}

/** Asks each STUN server once over 'udp4' or 'udp6'; resolves with the addresses they saw (none on a UDP-blocked net). */
function stunQuery(type, servers, timeoutMs = STUN_MS) {
  return new Promise((resolve) => {
    let sock;
    try {
      sock = dgram.createSocket(type);
    } catch {
      resolve([]);
      return;
    }
    const id = crypto.randomBytes(12);
    const found = new Set();
    const answered = new Set();
    let left = servers.length;
    let over = false;
    const done = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        // closed
      }
      resolve([...found]);
    };
    const timer = setTimeout(done, timeoutMs);
    sock.on('error', () => {}); // (an unreachable server: the others may still answer, else the timer ends it)
    sock.on('message', (msg, from) => {
      const ip = stunAnswer(msg, id);
      if (!ip || answered.has(`${from.address}:${from.port}`)) return;
      answered.add(`${from.address}:${from.port}`);
      found.add(ip);
      if (--left <= 0) done();
    });
    if (!left) done();
    const request = Buffer.concat([Buffer.from([0, 1, 0, 0]), STUN_COOKIE, id]); // a Binding request, no attributes
    for (const { host, port } of servers) {
      try {
        sock.send(request, port, host, (err) => {
          if (err && --left <= 0) done();
        });
      } catch {
        if (--left <= 0) done();
      }
    }
  });
}

/** This PC's public IPv4 and IPv6 addresses, as the direct line's STUN servers see them (none when UDP is blocked). */
async function publicAddresses(servers = stunServers(), timeoutMs = STUN_MS) {
  const found = await Promise.all(['udp4', 'udp6'].map((type) => stunQuery(type, servers, timeoutMs)));
  return [...new Set(found.flat())];
}

// Destinations behind another network adapter (security fix, 16 Dec 2026): a VPN or a company/university network can
// lead to public addresses too (its own servers). A mini-PC may only use the adapter(s) this PC reaches the internet
// through: the ones that lead to three big public DNS services. Which adapter a destination uses: a UDP "connect" makes
// the system pick the local address (like net/relay.js routeIp; nothing is sent). When unsure, nothing is refused.

const ROUTE_TARGETS = { 4: ['8.8.8.8', '1.1.1.1', '9.9.9.9'], 6: ['2001:4860:4860::8888', '2606:4700:4700::1111', '2620:fe::fe'] };
const ROUTE_AGAIN_MS = 2000; // before refusing, the adapters are read again if older than this (a VPN may just have come on)
const ROUTE = { at: 0, nets: null, ifaces: {}, run: null, read: () => os.networkInterfaces(), local: routeLocal };

/** The local address this PC would use to reach `ip` (family 4 or 6), or null when it has no way there. */
function routeLocal(family, ip) {
  return new Promise((resolve) => {
    let s;
    try {
      s = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
    } catch {
      resolve(null);
      return;
    }
    const done = (local) => {
      try {
        s.close();
      } catch {
        // closed
      }
      resolve(local);
    };
    s.on('error', () => done(null));
    try {
      s.connect(53, ip, (err) => {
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

/** The name of the network adapter (os.networkInterfaces()) that has this local address, or null. */
function adapterOf(ifaces, local) {
  const want = canonIp(local);
  for (const [name, list] of Object.entries(ifaces || {})) if ((list || []).some((a) => canonIp(a.address) === want)) return name;
  return null;
}

/** Reads this PC's adapters again, and which of them lead to the internet (per address family). */
function readRoutes() {
  if (!ROUTE.run) {
    ROUTE.run = (async () => {
      let ifaces = {};
      try {
        ifaces = ROUTE.read() || {};
      } catch {
        // none
      }
      const nets = { 4: new Set(), 6: new Set() };
      await Promise.all([4, 6].flatMap((family) => ROUTE_TARGETS[family].map(async (ip) => {
        const name = adapterOf(ifaces, await ROUTE.local(family, ip));
        if (name) nets[family].add(name);
      })));
      Object.assign(ROUTE, { at: Date.now(), nets, ifaces });
    })().finally(() => {
      ROUTE.run = null;
    });
  }
  return ROUTE.run;
}

/** True if this PC reaches `addr` through another adapter than the internet's (a VPN, a company network). */
async function viaOtherAdapter(addr) {
  const ip = canonIp(addr);
  const family = net.isIP(ip);
  const local = family ? await ROUTE.local(family, ip) : null;
  if (!local) return false; // (no way there at all: connecting fails by itself)
  const judge = () => {
    const name = adapterOf(ROUTE.ifaces, local);
    // (no IPv6 internet: the IPv4 one's adapters, so VPN-only IPv6 routes still count as another network)
    const inet = ROUTE.nets[family].size ? ROUTE.nets[family] : new Set([...ROUTE.nets[4], ...ROUTE.nets[6]]);
    if (!inet.size || (name && inet.has(name))) return 'internet';
    return name ? 'other' : 'unknown';
  };
  if (!ROUTE.nets || Date.now() - ROUTE.at > SELF_REFRESH_MS) await readRoutes();
  let seen = judge();
  if (seen !== 'internet' && Date.now() - ROUTE.at > ROUTE_AGAIN_MS) {
    await readRoutes();
    seen = judge();
  }
  return seen === 'other';
}

function validHostname(host) {
  if (host.length > 253 || host === 'localhost' || host.endsWith('.localhost')) return false;
  const labels = host.split('.');
  if (labels.some((l) => !/^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(l))) return false;
  // A numeric last label would let the resolver read the name as an IP (e.g. "2130706433").
  return !/^(\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1]);
}

// ---------------------------------------------------------------------------

/** One rental's internet use and limits (RENTAL_LIMITS); `now` is for tests. */
class RentalNet {
  constructor(limits = {}, now = () => Date.now()) {
    this.limits = { ...RENTAL_LIMITS, ...limits };
    this.now = now;
    this.open = 0;
    this.used = 0; // bytes in and out since the app started
    this.recent = []; // when the connections of the last minute opened
    this.hourStart = now();
    this.hourBytes = 0;
  }

  _roll(t) {
    if (t - this.hourStart >= 3_600_000) {
      this.hourStart = t;
      this.hourBytes = 0;
    }
    while (this.recent.length && t - this.recent[0] >= 60_000) this.recent.shift();
  }

  /** Why a new connection may not open now ('data', 'open' or 'rate'), or null when it may. */
  refuse() {
    this._roll(this.now());
    if (this.hourBytes >= this.limits.maxBytesPerHour) return 'data';
    if (this.open >= this.limits.maxOpen) return 'open';
    if (this.recent.length >= this.limits.maxNewPerMinute) return 'rate';
    return null;
  }

  opened() {
    this.open++;
    this.recent.push(this.now());
  }

  closed() {
    this.open = Math.max(0, this.open - 1);
  }

  /** Counts bytes; true once this hour's data is used up (then the open connections end too). */
  count(n) {
    this._roll(this.now());
    this.used += n;
    this.hourBytes += n;
    return this.hourBytes >= this.limits.maxBytesPerHour;
  }

  /** When the hour's data cap ends (ms since 1970), or null when there is data left. */
  capUntil() {
    this._roll(this.now());
    return this.hourBytes >= this.limits.maxBytesPerHour ? this.hourStart + 3_600_000 : null;
  }
}

// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const STATUS_TEXT = {
  400: 'Bad Request', 403: 'Forbidden', 431: 'Request Header Fields Too Large',
  502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
};

function reply(socket, status, message) {
  if (socket.destroyed) return;
  const body = `${message || STATUS_TEXT[status]}\n`;
  socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status] || 'Error'}\r\nContent-Type: text/plain\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new HttpError(504, message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function connectTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`connect to ${host}:${port} timed out`)); }, timeoutMs);
    sock.once('connect', () => { clearTimeout(timer); sock.removeAllListeners('error'); resolve(sock); });
    sock.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

/** TLS client on an already-connected (vetted) socket; certificates are verified. */
function tlsWrap(socket, host) {
  return new Promise((resolve, reject) => {
    const opts = { socket, ALPNProtocols: ['http/1.1'] };
    if (!net.isIP(host)) opts.servername = host;
    const t = tls.connect(opts);
    const timer = setTimeout(() => { t.destroy(); reject(new Error('TLS handshake timed out')); }, CONNECT_TIMEOUT_MS);
    t.once('secureConnect', () => { clearTimeout(timer); t.removeAllListeners('error'); resolve(t); });
    t.once('error', (err) => { clearTimeout(timer); socket.destroy(); reject(err); });
  });
}

/** SOCKS5 CONNECT without authentication; the hostname is resolved by the proxy (Tor). */
async function socks5Connect(proxyHost, proxyPort, host, port) {
  const sock = await connectTcp(proxyHost, proxyPort, CONNECT_TIMEOUT_MS);
  let buf = Buffer.alloc(0);
  let waiter = null;
  const onData = (d) => {
    buf = Buffer.concat([buf, d]);
    if (waiter) waiter();
  };
  sock.on('data', onData);
  const need = (n) => new Promise((resolve, reject) => {
    const check = () => {
      if (buf.length >= n) { waiter = null; const out = buf.subarray(0, n); buf = buf.subarray(n); resolve(out); }
    };
    waiter = check;
    sock.once('close', () => reject(new Error('SOCKS proxy closed the connection')));
    check();
  });
  try {
    return await withTimeout((async () => {
      sock.write(Buffer.from([5, 1, 0]));
      const hello = await need(2);
      if (hello[0] !== 5 || hello[1] !== 0) throw new Error('SOCKS proxy refused the handshake');
      let addr;
      if (net.isIP(host) === 4) addr = Buffer.from([1, ...host.split('.').map(Number)]);
      else if (net.isIP(host) === 6) addr = Buffer.from([4, ...parseIPv6(host).flatMap((g) => [g >> 8, g & 255])]);
      else addr = Buffer.concat([Buffer.from([3, Buffer.byteLength(host)]), Buffer.from(host)]);
      sock.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, Buffer.from([port >> 8, port & 255])]));
      const head = await need(4);
      if (head[1] !== 0) throw new Error(`SOCKS connect failed (code ${head[1]})`);
      const atyp = head[3];
      const len = atyp === 1 ? 4 : atyp === 4 ? 16 : (await need(1))[0];
      await need(len + 2);
      sock.removeListener('data', onData);
      if (buf.length) sock.unshift(buf);
      return sock;
    })(), SOCKS_TIMEOUT_MS, 'SOCKS proxy timed out');
  } catch (err) {
    sock.destroy();
    throw err;
  }
}

class NetProxy {
  /**
   * @param {{ allow?: () => boolean, upstream?: () => ({ type: 'direct' } | { type: 'socks5', host: string, port: number }),
   *   log?: (line: string) => void, maxConnections?: number, idleTimeoutMs?: number, blockedPorts?: number[],
   *   ownAddresses?: () => Promise<string[]>, ownWaitMs?: number }} [opts]
   */
  constructor({ allow = () => true, upstream = () => ({ type: 'direct' }), log = () => {},
    maxConnections = 256, idleTimeoutMs = 5 * 60_000, blockedPorts = BLOCKED_PORTS, local = {},
    ownAddresses = null, ownWaitMs = OWN_WAIT_MS } = {}) {
    this.allow = allow;
    this.upstream = upstream;
    this.log = log;
    this.maxConnections = maxConnections;
    this.idleTimeoutMs = idleTimeoutMs;
    this.blockedPorts = new Set(blockedPorts);
    // Addresses answered on this PC instead of the internet (http:// only): host name -> async (client, request).
    this.local = new Map(Object.entries(local).map(([host, fn]) => [host.toLowerCase(), fn]));
    // This PC's public addresses (publicAddresses), so mini-PCs can't reach the home router through them (_learnOwn).
    this.ownAddresses = ownAddresses;
    this.ownWaitMs = ownWaitMs;
    this._own = null; // the lookup running now
    this._ownDone = false; // a lookup finished: new connections don't wait for one any more
    this._ownTimer = null;
    this._ownLogged = false;
    this.bytes = 0;
    this.active = 0;
    this.port = null;
    this._sockets = new Set();
    this._server = null;
  }

  /** Starts listening on 127.0.0.1; resolves with the port. */
  listen(port = 0) {
    return new Promise((resolve, reject) => {
      // allowHalfOpen: a client that half-closes after its request (busybox wget)
      // must still receive the whole response.
      const server = net.createServer({ allowHalfOpen: true }, (sock) => this._onConnection(sock));
      server.on('error', reject);
      server.listen({ host: '127.0.0.1', port }, () => {
        server.removeListener('error', reject);
        server.on('error', (err) => this.log(`proxy server error: ${err.message}`));
        this._server = server;
        this.port = server.address().port;
        if (this.ownAddresses) {
          this._learnOwn();
          this._ownTimer = setInterval(() => this._learnOwn(), OWN_REFRESH_MS);
          this._ownTimer.unref?.();
        }
        resolve(this.port);
      });
    });
  }

  close() {
    clearInterval(this._ownTimer);
    this._ownTimer = null;
    for (const s of this._sockets) s.destroy();
    this._sockets.clear();
    const server = this._server;
    this._server = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  // Learns this PC's public addresses while mini-PCs' traffic leaves from this PC (not through Tor: then websites only
  // see Tor's address, and this PC asks nobody). Without an answer the internet still works; that is logged once.
  _learnOwn() {
    if (this._own) return this._own;
    if (!this.ownAddresses || !this._server || (this.upstream() || {}).type === 'socks5') return Promise.resolve();
    this._own = (async () => {
      let ips = [];
      try {
        ips = (await this.ownAddresses()) || [];
      } catch {
        ips = [];
      }
      for (const ip of ips) noteOwnAddress(ip);
      if (!ips.length && !this._ownLogged) {
        this._ownLogged = true;
        this.log("this PC's public address is not known (no answer from the STUN servers); mini-PCs use the internet anyway");
      }
    })().finally(() => {
      this._own = null;
      this._ownDone = true;
    });
    return this._own;
  }

  /** Waits for the first lookup of this PC's public addresses, at most ownWaitMs. */
  _ownWait() {
    let timer;
    return Promise.race([this._learnOwn(), new Promise((resolve) => { timer = setTimeout(resolve, this.ownWaitMs); })])
      .finally(() => clearTimeout(timer));
  }

  _track(sock) {
    this._sockets.add(sock);
    sock.on('close', () => this._sockets.delete(sock));
    sock.on('error', () => {});
  }

  _onConnection(client) {
    this._track(client);
    if (this.active >= this.maxConnections) {
      reply(client, 503, 'too many connections');
      return;
    }
    this.active++;
    client.once('close', () => { this.active--; });
    client.setTimeout(HEAD_TIMEOUT_MS, () => client.destroy());

    let buf = Buffer.alloc(0);
    let headDone = false;
    client.once('end', () => { if (!headDone) client.destroy(); });
    const onData = (chunk) => {
      this.bytes += chunk.length;
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buf.length > MAX_HEAD) {
          client.removeListener('data', onData);
          reply(client, 431);
        }
        return;
      }
      headDone = true;
      client.removeListener('data', onData);
      client.pause();
      const head = buf.subarray(0, end).toString('latin1');
      const rest = buf.subarray(end + 4);
      this._handle(client, head, rest).catch((err) => {
        const status = err instanceof HttpError ? err.status : 502;
        if (status !== 403) this.log(`proxy: ${err.message}`);
        reply(client, status, err.message);
      });
    };
    client.on('data', onData);
  }

  _localFor(method, target) {
    if (!this.local.size) return null;
    let host;
    if (method === 'CONNECT') {
      host = target.replace(/:\d+$/, '');
    } else {
      try {
        const url = new URL(target);
        if (url.protocol !== 'http:') return null;
        host = url.hostname;
      } catch {
        return null;
      }
    }
    host = host.toLowerCase().replace(/\.$/, '');
    const fn = this.local.get(host);
    if (!fn) return null;
    if (method === 'CONNECT') return async () => { throw new HttpError(400, `use http://${host}/ (not https)`); };
    return fn;
  }

  async _handle(client, head, rest) {
    const lines = head.split('\r\n');
    const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(lines[0]);
    if (!m) throw new HttpError(400, 'malformed request');
    const [, method, target] = m;
    const local = this._localFor(method, target);
    if (local) return local(client, { method, target, lines, rest });
    if (!this.allow()) throw new HttpError(403, 'internet access is disabled for this mini-PC');

    const isConnect = method === 'CONNECT';
    let host;
    let port;
    let tlsOrigin = false;
    let pathAndQuery = '/';
    if (isConnect) {
      const am = /^(?:\[([0-9a-fA-F:.]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(target);
      if (!am) throw new HttpError(400, 'bad CONNECT target');
      host = am[1] || am[2];
      port = Number(am[3]);
    } else {
      let url;
      try {
        url = new URL(target);
      } catch {
        throw new HttpError(400, 'proxy requests need an absolute http:// or https:// URL');
      }
      // Some clients (busybox wget) send "GET https://..." instead of CONNECT;
      // the proxy then makes the TLS connection itself, verifying the certificate.
      tlsOrigin = url.protocol === 'https:';
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new HttpError(400, 'only http:// and https:// URLs');
      host = url.hostname.replace(/^\[|\]$/g, '');
      port = url.port ? Number(url.port) : (tlsOrigin ? 443 : 80);
      pathAndQuery = `${url.pathname || '/'}${url.search || ''}`;
    }
    host = host.toLowerCase().replace(/\.$/, '');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'bad port');
    if (this.blockedPorts.has(port)) throw new HttpError(403, `port ${port} is blocked`);
    // (the first connections wait briefly until this PC's public addresses are known: _learnOwn)
    if (this.ownAddresses && !this._ownDone && (this.upstream() || {}).type !== 'socks5') await this._ownWait();

    const isIp = net.isIP(host) !== 0;
    if (isIp ? isBlockedAddress(host) : !validHostname(host)) throw new HttpError(403, `destination ${host} is not allowed`);

    const up = this.upstream() || { type: 'direct' };
    let upstream;
    if (up.type === 'socks5') {
      try {
        upstream = await socks5Connect(up.host, up.port, host, port);
      } catch (err) {
        throw new HttpError(502, `upstream (SOCKS) failed: ${err.message}`);
      }
    } else {
      let addrs;
      if (isIp) {
        addrs = [host];
      } else {
        try {
          const found = await withTimeout(dns.promises.lookup(host, { all: true, verbatim: true }), 10_000, `DNS lookup of ${host} timed out`);
          addrs = found.map((a) => a.address);
        } catch (err) {
          throw new HttpError(502, `cannot resolve ${host}: ${err.code || err.message}`);
        }
        if (!addrs.length) throw new HttpError(502, `cannot resolve ${host}`);
        // Every address must be public, and we connect to a vetted address
        // ourselves, so a DNS answer cannot rebind the guest into the LAN.
        if (addrs.some(isBlockedAddress)) throw new HttpError(403, `destination ${host} resolves to a blocked address`);
      }
      let lastErr;
      let elsewhere = 0;
      for (const addr of addrs) {
        // only through the adapter the internet goes through, not a VPN or company network (viaOtherAdapter)
        if (await viaOtherAdapter(addr)) {
          elsewhere++;
          continue;
        }
        try {
          upstream = await connectTcp(addr, port, CONNECT_TIMEOUT_MS);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!upstream && elsewhere === addrs.length) throw new HttpError(403, `destination ${host} is behind another network of this PC (a VPN or company network)`);
      if (!upstream) throw new HttpError(502, `cannot connect to ${host}:${port}: ${lastErr && (lastErr.code || lastErr.message)}`);
    }
    this._track(upstream);
    if (tlsOrigin) {
      try {
        upstream = await tlsWrap(upstream, host);
      } catch (err) {
        throw new HttpError(502, `TLS to ${host}:${port} failed: ${err.code || err.message}`);
      }
      this._track(upstream);
    }
    if (client.destroyed) {
      upstream.destroy();
      return;
    }

    if (isConnect) {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
    } else {
      const authority = net.isIP(host) === 6 ? `[${host}]` : host;
      const headers = lines.slice(1).filter((l) => {
        const name = l.split(':', 1)[0].trim().toLowerCase();
        return name && !['host', 'connection', 'proxy-connection', 'proxy-authorization', 'keep-alive'].includes(name);
      });
      const hostHeader = port === (tlsOrigin ? 443 : 80) ? authority : `${authority}:${port}`;
      upstream.write(`${method} ${pathAndQuery} HTTP/1.1\r\nHost: ${hostHeader}\r\n${headers.map((h) => `${h}\r\n`).join('')}Connection: close\r\n\r\n`);
    }
    if (rest.length) upstream.write(rest);
    this._pipe(client, upstream, isConnect);
  }

  _pipe(client, upstream, tunnel) {
    const count = (d) => { this.bytes += d.length; };
    client.on('data', count);
    upstream.on('data', count);
    for (const s of [client, upstream]) s.setTimeout(this.idleTimeoutMs, () => { client.destroy(); upstream.destroy(); });
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    // Nobody is left to read the response once the client is fully gone.
    client.on('close', () => upstream.destroy());
    // A tunnel passes half-closes through; a forwarded request is already
    // complete ("Connection: close"), so the origin never sees the client's FIN.
    client.pipe(upstream, { end: tunnel });
    upstream.pipe(client);
    client.resume();
  }
}

module.exports = {
  NetProxy, RentalNet, isBlockedAddress, parseIPv6, noteOwnAddress, publicAddresses, BLOCKED_PORTS, RENTAL_LIMITS,
  _self: SELF, _refreshSelf: refreshSelf, _route: ROUTE, _viaOtherAdapter: viaOtherAdapter,
};
