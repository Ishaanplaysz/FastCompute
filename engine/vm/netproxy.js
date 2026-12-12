'use strict';
// Filtering HTTP forward proxy for mini-PC guests (CONNECT and absolute-URI
// requests). Guests reach it through an SSH reverse forward; it refuses
// private/special destinations and SMTP, and can route through Tor (SOCKS5).

const dns = require('node:dns');
const net = require('node:net');
const tls = require('node:tls');

const MAX_HEAD = 16 * 1024;
const HEAD_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 15_000;
const SOCKS_TIMEOUT_MS = 60_000;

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
  if (kind === 4) return v4Blocked(parseIPv4(addr));
  if (kind === 6) {
    const g = parseIPv6(addr);
    return !g || v6Blocked(g);
  }
  return true;
}

function validHostname(host) {
  if (host.length > 253 || host === 'localhost' || host.endsWith('.localhost')) return false;
  const labels = host.split('.');
  if (labels.some((l) => !/^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(l))) return false;
  // A numeric last label would let the resolver read the name as an IP (e.g. "2130706433").
  return !/^(\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1]);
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
   *   log?: (line: string) => void, maxConnections?: number, idleTimeoutMs?: number, blockedPorts?: number[] }} [opts]
   */
  constructor({ allow = () => true, upstream = () => ({ type: 'direct' }), log = () => {},
    maxConnections = 64, idleTimeoutMs = 5 * 60_000, blockedPorts = [25], local = {} } = {}) {
    this.allow = allow;
    this.upstream = upstream;
    this.log = log;
    this.maxConnections = maxConnections;
    this.idleTimeoutMs = idleTimeoutMs;
    this.blockedPorts = new Set(blockedPorts);
    // Addresses answered on this PC instead of the internet (http:// only): host name -> async (client, request).
    this.local = new Map(Object.entries(local).map(([host, fn]) => [host.toLowerCase(), fn]));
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
        resolve(this.port);
      });
    });
  }

  close() {
    for (const s of this._sockets) s.destroy();
    this._sockets.clear();
    const server = this._server;
    this._server = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => server.close(() => resolve()));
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
      for (const addr of addrs) {
        try {
          upstream = await connectTcp(addr, port, CONNECT_TIMEOUT_MS);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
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

module.exports = { NetProxy, isBlockedAddress, parseIPv6 };
