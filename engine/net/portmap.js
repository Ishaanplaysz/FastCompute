'use strict';
// Router port opening for the direct line (Private mode off, V0.0.2.0). Like torrent apps, FastCompute asks the home
// router to let the other PC in on the port this PC's direct line uses, for as long as that line is in use. Then the
// line also works behind a strict router (one that gives every outside address a different port, so the free STUN
// servers alone can't get two PCs through). The router itself does it, in whichever way it speaks: PCP (RFC 6887),
// NAT-PMP (RFC 6886) or UPnP (IGD: WANIPConnection / WANPPPConnection). No account and no server.
// When the router can't (UPnP turned off, or the internet provider's own router sits in front of it), nothing changes:
// the direct line tries the usual ways, and then Tor.
//
//   * Only the direct line's own UDP port is opened, only while that line exists (leases of 2 hours, renewed while it
//     is in use, closed when it ends). Whatever comes in on it still needs that line's keys (WebRTC's checks and DTLS),
//     and FastCompute's end-to-end lock runs on top.
//   * At start, UPnP ports an earlier run could not close (closed hard) are removed: only exactly ours (cleanup()).
//   * Never with Private mode on (there are no direct lines then).
//   * Only the router itself (the default gateway) is asked and believed: answers from any other address are ignored,
//     and UPnP requests only go to the router's own address.
const crypto = require('node:crypto');
const dgram = require('node:dgram');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');

const LIFETIME_S = 2 * 60 * 60;    // the lease asked for (renewed at half time while the line is in use)
const ASK_MS = 1200;               // PCP, NAT-PMP and SSDP (a router answers within milliseconds, or never)
const HTTP_MS = 2000;              // one UPnP request
const FOUND_MS = 10 * 60 * 1000;   // a router that can open ports is checked again after this
const NONE_MS = 5 * 60 * 1000;     // "this router can't" is believed for this long
const ROUTES_MS = 60 * 1000;
const PMP_PORT = 5351;             // PCP and NAT-PMP
const SSDP_ADDRESS = ['239.255.255.250', 1900];
const MAX_TEXT = 128 * 1024;
const DESCRIPTION = 'FastCompute direct line';
const MAX_LISTED = 128;            // router ports looked at when removing ones an earlier run left open
const SEARCH = [
  'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
  'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];
const SERVICES = [
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];
const BEHIND = 'the router is behind another router (the internet provider\'s), so opening a port there would not help';

// ------------------------------------------------------------------------------------------------------- addresses

const octets = (ip) => (net.isIPv4(String(ip)) ? String(ip).split('.').map(Number) : null);

/** A home-network address (10.x, 172.16-31.x, 192.168.x). */
function isPrivateV4(ip) {
  const b = octets(ip);
  return !!b && (b[0] === 10 || (b[0] === 172 && b[1] >= 16 && b[1] <= 31) || (b[0] === 192 && b[1] === 168));
}

/** An internet address other PCs can send to (not a home, internet-provider-shared (CGNAT), test or special one). */
function isPublicV4(ip) {
  const b = octets(ip);
  if (!b || isPrivateV4(ip)) return false;
  if (b[0] === 0 || b[0] === 127 || b[0] >= 224) return false;
  if (b[0] === 100 && b[1] >= 64 && b[1] <= 127) return false;
  if (b[0] === 169 && b[1] === 254) return false;
  if (b[0] === 192 && b[1] === 0 && (b[2] === 0 || b[2] === 2)) return false;
  if (b[0] === 198 && (b[1] === 18 || b[1] === 19)) return false;
  if ((b[0] === 198 && b[1] === 51 && b[2] === 100) || (b[0] === 203 && b[1] === 0 && b[2] === 113)) return false;
  return true;
}

/** The default routes in Windows' "route print -4" text: [{ gateway, iface, metric }], best first. */
function parseRoutes(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+)\s*$/.exec(line);
    if (m && net.isIPv4(m[1]) && net.isIPv4(m[2])) out.push({ gateway: m[1], iface: m[2], metric: Number(m[3]) });
  }
  return out.sort((a, b) => a.metric - b.metric);
}

function readRoutes() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'route.exe');
  return new Promise((resolve) => {
    execFile(exe, ['print', '-4', '0.0.0.0'], { windowsHide: true, timeout: 5000 }, (err, out) => resolve(err ? [] : parseRoutes(out)));
  });
}

// --------------------------------------------------------------------------------------------- asking over UDP

/** Sends packet to host:port from bindIp (again after 250 and 750 ms) until accept(answer) gives something back. */
function udpAsk({ bindIp, host, port, packet, accept, ms = ASK_MS }) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const timers = [];
    let done = false;
    const end = (v) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      try {
        s.close();
      } catch {
        // already closed
      }
      resolve(v || null);
    };
    s.on('error', () => end(null));
    s.on('message', (msg, from) => {
      if (from.address !== host || from.port !== port) return; // only the router itself
      let v = null;
      try {
        v = accept(msg);
      } catch {
        v = null;
      }
      if (v) end(v);
    });
    s.bind(0, bindIp, () => {
      for (const at of [0, 250, 750]) timers.push(setTimeout(() => !done && s.send(packet, port, host, () => {}), at));
      timers.push(setTimeout(() => end(null), ms));
    });
  });
}

// PCP (RFC 6887): a 24-byte header, then the MAP request (36 bytes). Addresses are IPv4-mapped IPv6 (::ffff:a.b.c.d).
const PCP_ANNOUNCE = 0;
const PCP_MAP = 1;

function mapped(ip) {
  const b = Buffer.alloc(16);
  b[10] = 0xff;
  b[11] = 0xff;
  octets(ip).forEach((x, i) => {
    b[12 + i] = x;
  });
  return b;
}

function pcpRequest(opcode, lifetime, clientIp, body = null) {
  const head = Buffer.alloc(24);
  head[0] = 2;
  head[1] = opcode;
  head.writeUInt32BE(lifetime >>> 0, 4);
  mapped(clientIp).copy(head, 8);
  return body ? Buffer.concat([head, body]) : head;
}

function pcpMapBody(nonce, internalPort, externalPort) {
  const b = Buffer.alloc(36);
  nonce.copy(b, 0);
  b[12] = 17; // UDP
  b.writeUInt16BE(internalPort, 16);
  b.writeUInt16BE(externalPort, 18);
  mapped('0.0.0.0').copy(b, 20); // any outside address
  return b;
}

/** The router's answer to our MAP request (same nonce): { result, lifetime, externalPort, externalIp }. */
function pcpMapAnswer(msg, nonce) {
  if (msg.length < 60 || msg[0] !== 2 || msg[1] !== (0x80 | PCP_MAP) || !msg.subarray(24, 36).equals(nonce)) return null;
  if (msg[3] !== 0) return { result: msg[3] };
  if (msg[54] !== 0xff || msg[55] !== 0xff) return { result: 'no IPv4 address' };
  return { result: 0, lifetime: msg.readUInt32BE(4), externalPort: msg.readUInt16BE(42), externalIp: `${msg[56]}.${msg[57]}.${msg[58]}.${msg[59]}` };
}

// NAT-PMP (RFC 6886).
function pmpAddressAnswer(msg) {
  if (msg.length < 12 || msg[0] !== 0 || msg[1] !== 128) return null;
  const result = msg.readUInt16BE(2);
  return result ? { result } : { result, externalIp: `${msg[8]}.${msg[9]}.${msg[10]}.${msg[11]}` };
}

function pmpMapRequest(internalPort, externalPort, lifetime) {
  const b = Buffer.alloc(12);
  b[1] = 1; // UDP
  b.writeUInt16BE(internalPort, 4);
  b.writeUInt16BE(externalPort, 6);
  b.writeUInt32BE(lifetime >>> 0, 8);
  return b;
}

function pmpMapAnswer(msg, internalPort) {
  if (msg.length < 16 || msg[0] !== 0 || msg[1] !== 129 || msg.readUInt16BE(8) !== internalPort) return null;
  const result = msg.readUInt16BE(2);
  return result ? { result } : { result, externalPort: msg.readUInt16BE(10), lifetime: msg.readUInt32BE(12) };
}

// ------------------------------------------------------------------------------------------------------------ UPnP

/** A UPnP address, only if it is plain http on the home-network device that answered (never anywhere else). */
function deviceUrl(text, host) {
  let u;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' || u.hostname !== host || u.username || u.password) return null;
  if (!isPrivateV4(host) && !/^127\./.test(host)) return null;
  return u.href;
}

/** SSDP: the description address of the first internet gateway that answers (from onlyFrom, if given), or null. */
function ssdpSearch({ bindIp, targets, onlyFrom = null, ms = ASK_MS }) {
  if (!targets.length) return Promise.resolve(null);
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const timers = [];
    let done = false;
    const end = (v) => {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      try {
        s.close();
      } catch {
        // already closed
      }
      resolve(v || null);
    };
    s.on('error', () => end(null));
    s.on('message', (msg, from) => {
      if (onlyFrom && from.address !== onlyFrom) return; // (another device on the home network: not the router)
      const text = msg.toString('latin1');
      if (!/^HTTP\/1\.[01] 200/i.test(text) || !/InternetGatewayDevice|WAN(IP|PPP)Connection/i.test(text)) return;
      const loc = /^location:[ \t]*(\S+)[ \t]*$/im.exec(text);
      const url = loc && deviceUrl(loc[1], from.address);
      if (url) end(url);
    });
    s.bind(0, bindIp, () => {
      try {
        s.setMulticastInterface(bindIp);
        s.setMulticastTTL(2);
      } catch {
        // (unicast targets only)
      }
      const send = () => {
        for (const st of SEARCH) {
          const m = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ${st}\r\n\r\n`);
          for (const [host, port] of targets) if (!done) s.send(m, port, host, () => {});
        }
      };
      timers.push(setTimeout(send, 0), setTimeout(send, 300), setTimeout(() => end(null), ms));
    });
  });
}

function httpText(url, { method = 'GET', headers = {}, body = null, ms = HTTP_MS } = {}) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const req = http.request(url, { method, headers: { ...headers, Connection: 'close' }, agent: false }, (res) => {
      const parts = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_TEXT) req.destroy(new Error('the router said too much'));
        else parts.push(c);
      });
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, text: Buffer.concat(parts).toString('utf8') });
      });
      res.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    timer = setTimeout(() => req.destroy(new Error('the router did not answer in time')), ms);
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.end(body || undefined);
  });
}

/** The router's WAN connection services in its description (best first), with their control addresses. */
function wanServices(xml, location) {
  const base = (/<URLBase>\s*([^<\s]+)\s*<\/URLBase>/i.exec(xml) || [])[1] || location;
  const host = new URL(location).hostname;
  const found = [];
  for (const m of String(xml).matchAll(/<service>([\s\S]*?)<\/service>/gi)) {
    const type = (/<serviceType>\s*([^<\s]+)\s*<\/serviceType>/i.exec(m[1]) || [])[1];
    const control = (/<controlURL>\s*([^<\s]+)\s*<\/controlURL>/i.exec(m[1]) || [])[1];
    if (!type || !control || !SERVICES.includes(type)) continue;
    let url;
    try {
      url = new URL(control, base);
    } catch {
      continue;
    }
    if (url.protocol === 'http:' && url.hostname === host) found.push({ type, control: url.href });
  }
  return found.sort((a, b) => SERVICES.indexOf(a.type) - SERVICES.indexOf(b.type)).slice(0, 3);
}

const xmlText = (v) => String(v).replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Is this UDP port of this PC in use right now (e.g. a direct line of another FastCompute here)? Then a router port
// that points at it is not a leftover.
function udpInUse(ip, port) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.once('error', () => {
      try {
        s.close();
      } catch {
        // not open
      }
      resolve(true);
    });
    s.bind({ port, address: ip, exclusive: true }, () => {
      s.close();
      resolve(false);
    });
  });
}

async function soap(control, type, action, args = {}) {
  const inner = Object.entries(args).map(([k, v]) => `<${k}>${xmlText(v)}</${k}>`).join('');
  const body = '<?xml version="1.0"?>\r\n<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
    + `s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${type}">${inner}`
    + `</u:${action}></s:Body></s:Envelope>\r\n`;
  const r = await httpText(control, {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${type}#${action}"`, 'Content-Length': Buffer.byteLength(body) },
  });
  if (r.status === 200) return { ok: true, text: r.text };
  return { ok: false, code: Number((/<errorCode>\s*(\d+)\s*<\/errorCode>/i.exec(r.text) || [])[1]) || r.status };
}

// ------------------------------------------------------------------------------------------------- the mapping

/** One opened port: { method, externalIp, externalPort, lifetime }. renew() before the lease ends, close() after. */
class Mapping {
  constructor({ method, externalIp, externalPort, lifetime, renew, close }) {
    this.method = method;
    this.externalIp = externalIp;
    this.externalPort = externalPort;
    this.lifetime = lifetime; // seconds (0: until closed)
    this.renewFn = renew;
    this.closeFn = close;
    this.closed = false;
  }

  /** How often to ask again while the line is in use (0: never needed). */
  get renewMs() {
    return this.renewFn && this.lifetime > 0 ? Math.max(60, Math.floor(this.lifetime / 2)) * 1000 : 0;
  }

  async renew() {
    if (!this.closed && this.renewFn) await this.renewFn();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.closeFn();
  }
}

/**
 * Finds this PC's router and asks it to open ports. log(line). Test hooks: routes() (the default routes), pmpPort,
 * ssdpTargets ([[host, port]] instead of the SSDP multicast address), testIgd (a UPnP description address on this PC
 * to use instead of searching: FASTCOMPUTE_TEST_IGD, scripts/app-e2e.js --router-port; that "router" may also have a
 * home-network outside address).
 */
class PortMapper {
  constructor({ log = () => {}, routes = readRoutes, pmpPort = PMP_PORT, ssdpTargets = null, testIgd = process.env.FASTCOMPUTE_TEST_IGD } = {}) {
    this.log = log;
    this.readRoutes = routes;
    this.pmpPort = pmpPort;
    this.ssdpTargets = ssdpTargets;
    this.testIgd = typeof testIgd === 'string' && /^http:\/\/127\.0\.0\.1:\d+\//.test(testIgd) ? testIgd : null;
    this.routes = null;       // { at, promise }
    this.routers = new Map(); // home-network address -> { until, promise }
    this.opened = new Set();  // UPnP outside ports this run opened (and has not closed yet)
    this.lastNote = '';
  }

  note(line) {
    if (line === this.lastNote) return; // (said once, not for every direct line)
    this.lastNote = line;
    this.log(line);
  }

  reachable(ip) {
    return isPublicV4(ip) || (!!this.testIgd && net.isIPv4(String(ip)));
  }

  /** Starts looking for the router now (while the direct line gathers its addresses). */
  warm() {
    this.router(null).catch(() => {});
  }

  defaultRoutes() {
    if (!this.routes || Date.now() - this.routes.at > ROUTES_MS) {
      this.routes = { at: Date.now(), promise: Promise.resolve().then(() => this.readRoutes()).catch(() => []) };
    }
    return this.routes.promise;
  }

  /** The router in front of this home-network address (null: the default route's) and how to ask it, or null. */
  async router(ip) {
    let iface = ip;
    let gateway = null;
    if (!this.testIgd) {
      const routes = await this.defaultRoutes();
      const route = (ip ? routes.find((r) => r.iface === ip) : routes[0]) || null;
      if (!route) return null;
      iface = route.iface;
      gateway = route.gateway;
    }
    if (!iface) return null;
    const known = this.routers.get(iface);
    if (known && known.until > Date.now()) return known.promise;
    const entry = { until: Date.now() + FOUND_MS, promise: null };
    entry.promise = this.discover(iface, gateway).catch((e) => {
      this.note(`checking the router failed: ${e.message}`);
      return null;
    }).then((r) => {
      if (!r) entry.until = Date.now() + NONE_MS;
      return r;
    });
    this.routers.set(iface, entry);
    return entry.promise;
  }

  async discover(iface, gateway) {
    let ways;
    if (this.testIgd) {
      ways = [await this.upnpRouter(this.testIgd)];
    } else {
      const targets = this.ssdpTargets || [SSDP_ADDRESS, ...(gateway ? [[gateway, SSDP_ADDRESS[1]]] : [])];
      ways = await Promise.all([
        gateway ? this.pcpCheck(iface, gateway) : null,
        gateway ? this.pmpCheck(iface, gateway) : null,
        ssdpSearch({ bindIp: iface, targets, onlyFrom: gateway }).then((loc) => (loc ? this.upnpRouter(loc) : null)).catch(() => null),
      ]);
    }
    ways = ways.filter(Boolean);
    if (!ways.length) {
      this.note('the router does not open ports (no UPnP, NAT-PMP or PCP answer)');
      return null;
    }
    this.note(`the router can open ports (${ways.map((w) => w.method).join(', ')})`);
    return { iface, ways };
  }

  async pcpCheck(iface, gateway) {
    const a = await udpAsk({
      bindIp: iface, host: gateway, port: this.pmpPort, packet: pcpRequest(PCP_ANNOUNCE, 0, iface),
      // (a NAT-PMP-only router answers in its own, older format)
      accept: (m) => (m.length >= 2 && m[0] === 0 ? { result: 'NAT-PMP only' }
        : m.length >= 24 && m[0] === 2 && m[1] === (0x80 | PCP_ANNOUNCE) ? { result: m[3] } : null),
    });
    return a && a.result === 0 ? { method: 'PCP', gateway } : null;
  }

  async pmpCheck(iface, gateway) {
    const a = await udpAsk({
      bindIp: iface, host: gateway, port: this.pmpPort, packet: Buffer.from([0, 0]),
      accept: (m) => (m.length >= 2 && m[0] === 2 ? { result: 'PCP only' } : pmpAddressAnswer(m)),
    });
    if (!a || a.result !== 0) return null;
    if (!this.reachable(a.externalIp)) {
      this.note(BEHIND);
      return null;
    }
    return { method: 'NAT-PMP', gateway, externalIp: a.externalIp };
  }

  async upnpRouter(location) {
    const desc = await httpText(location).catch(() => null);
    if (!desc || desc.status !== 200) return null;
    for (const svc of wanServices(desc.text, location)) {
      const r = await soap(svc.control, svc.type, 'GetExternalIPAddress').catch(() => null);
      const ip = r?.ok ? (/<NewExternalIPAddress>\s*([^<\s]*)\s*</i.exec(r.text) || [])[1] : null;
      if (!ip) continue; // (a WAN connection that is not up)
      if (!this.reachable(ip)) {
        this.note(BEHIND);
        return null;
      }
      return { method: 'UPnP', control: svc.control, type: svc.type, externalIp: ip };
    }
    return null;
  }

  /**
   * Asks the router to send UDP for one of its outside ports to ip:port. Resolves to a Mapping, or null when there is
   * no router that can (never throws).
   */
  async open(ip, port) {
    if (!net.isIPv4(String(ip)) || !(port > 0 && port < 65536)) return null;
    const r = await this.router(ip).catch(() => null);
    if (!r) return null;
    for (const way of r.ways) {
      try {
        const m = way.method === 'PCP' ? await this.pcpOpen(way, r.iface, port)
          : way.method === 'NAT-PMP' ? await this.pmpOpen(way, r.iface, port) : await this.upnpOpen(way, r.iface, port);
        if (m && this.reachable(m.externalIp) && m.externalPort > 0 && m.externalPort < 65536) return m;
        if (m) await m.close().catch(() => {});
      } catch (e) {
        this.note(`${way.method}: ${e.message}`);
      }
    }
    return null;
  }

  /**
   * At app start: removes router ports an earlier run opened for direct lines but could not close (FastCompute was
   * closed hard, or the router keeps ports until they are closed). Only UPnP routers can list their ports (PCP and
   * NAT-PMP ports end by themselves when their lease runs out). A port is removed only when it is exactly ours: UDP,
   * our description, for any outside address, pointing at this PC's address toward the router, on a port of this PC
   * that nothing uses now (a direct line of another FastCompute on this PC keeps its port). Best effort: resolves to
   * the number removed and never throws.
   */
  async cleanup() {
    try {
      const r = await this.router(null).catch(() => null);
      const way = r?.ways.find((w) => w.method === 'UPnP');
      if (!way) return 0;
      const field = (xml, name) => ((new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`, 'i').exec(xml) || [])[1] ?? null);
      const stale = [];
      for (let i = 0; i < MAX_LISTED; i++) {
        const e = await soap(way.control, way.type, 'GetGenericPortMappingEntry', { NewPortMappingIndex: i });
        if (!e.ok) break; // (713: the end of the list; any other answer: stop asking)
        const ext = Number(field(e.text, 'NewExternalPort'));
        const port = Number(field(e.text, 'NewInternalPort'));
        if (field(e.text, 'NewPortMappingDescription') !== DESCRIPTION || field(e.text, 'NewProtocol') !== 'UDP') continue;
        if (field(e.text, 'NewInternalClient') !== r.iface || (field(e.text, 'NewRemoteHost') || '') !== '') continue;
        if (!(ext > 0 && ext < 65536 && port > 0 && port < 65536)) continue;
        stale.push({ ext, port });
      }
      let removed = 0;
      for (const { ext, port } of stale) {
        if (this.opened.has(ext) || await udpInUse(r.iface, port) || await udpInUse('0.0.0.0', port)) continue;
        const d = await soap(way.control, way.type, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: ext, NewProtocol: 'UDP' });
        if (d.ok) removed++;
      }
      if (removed) this.log(`removed ${removed} router port${removed === 1 ? '' : 's'} an earlier run left open`);
      return removed;
    } catch (e) {
      this.note(`removing old router ports failed: ${e.message}`);
      return 0;
    }
  }

  async pcpOpen(way, iface, port) {
    const nonce = crypto.randomBytes(12);
    const ask = async (lifetime, externalPort) => {
      const a = await udpAsk({
        bindIp: iface, host: way.gateway, port: this.pmpPort,
        packet: pcpRequest(PCP_MAP, lifetime, iface, pcpMapBody(nonce, port, externalPort)), accept: (m) => pcpMapAnswer(m, nonce),
      });
      if (!a) throw new Error('the router did not answer');
      if (a.result !== 0) throw new Error(`the router said no (${a.result})`);
      return a;
    };
    const a = await ask(LIFETIME_S, port);
    if (!this.reachable(a.externalIp)) {
      await ask(0, 0).catch(() => {});
      this.note(BEHIND);
      return null;
    }
    return new Mapping({
      method: 'PCP', externalIp: a.externalIp, externalPort: a.externalPort, lifetime: a.lifetime,
      renew: () => ask(LIFETIME_S, a.externalPort), close: () => ask(0, 0),
    });
  }

  async pmpOpen(way, iface, port) {
    const ask = async (lifetime, externalPort) => {
      const a = await udpAsk({
        bindIp: iface, host: way.gateway, port: this.pmpPort,
        packet: pmpMapRequest(port, externalPort, lifetime), accept: (m) => pmpMapAnswer(m, port),
      });
      if (!a) throw new Error('the router did not answer');
      if (a.result !== 0) throw new Error(`the router said no (${a.result})`);
      return a;
    };
    const a = await ask(LIFETIME_S, port);
    return new Mapping({
      method: 'NAT-PMP', externalIp: way.externalIp, externalPort: a.externalPort, lifetime: a.lifetime,
      renew: () => ask(LIFETIME_S, a.externalPort), close: () => ask(0, 0),
    });
  }

  async upnpOpen(way, iface, port) {
    const add = (externalPort, lease) => soap(way.control, way.type, 'AddPortMapping', {
      NewRemoteHost: '', NewExternalPort: externalPort, NewProtocol: 'UDP', NewInternalPort: port, NewInternalClient: iface,
      NewEnabled: 1, NewPortMappingDescription: DESCRIPTION, NewLeaseDuration: lease,
    });
    let externalPort = port;
    let lease = LIFETIME_S;
    for (let i = 0; i < 4; i++) {
      const r = await add(externalPort, lease);
      if (r.ok) {
        const ext = externalPort;
        const time = lease;
        this.opened.add(ext); // (cleanup() leaves the ports of this run alone)
        return new Mapping({
          method: 'UPnP', externalIp: way.externalIp, externalPort: ext, lifetime: time,
          renew: time ? async () => {
            const again = await add(ext, time);
            if (!again.ok) throw new Error(`the router said no (${again.code})`);
          } : null,
          close: () => {
            this.opened.delete(ext);
            return soap(way.control, way.type, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: ext, NewProtocol: 'UDP' });
          },
        });
      }
      if (r.code === 725 && lease) lease = 0; // OnlyPermanentLeasesSupported (closed with the line all the same)
      else if (r.code === 718) externalPort = 20000 + crypto.randomInt(40000); // ConflictInMappingEntry: another port
      else throw new Error(`the router said no (${r.code})`);
    }
    throw new Error('the router had no free port');
  }
}

module.exports = {
  PortMapper, Mapping, isPrivateV4, isPublicV4, parseRoutes, readRoutes, wanServices, pcpRequest, pcpMapBody, pcpMapAnswer,
  pmpMapRequest, pmpMapAnswer, pmpAddressAnswer, LIFETIME_S,
};
