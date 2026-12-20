'use strict';
// Security fixes (Dec 2026): a host can't unmask a Private-mode renter with a plain TCP address, and a mini-PC can't
// misuse the renter's internet (limits, blocked ports, this PC's own addresses).
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { NetProxy, RentalNet, isBlockedAddress, noteOwnAddress, publicAddresses, parseIPv6, _self, _refreshSelf, _route,
  _viaOtherAdapter } = require('../engine/vm/netproxy');
const { Transport, onionTarget } = require('../engine/net/transport');
const { Engine } = require('../engine/engine');

const ONION = `${'abcdefghijklmnopqrstuvwxyz234567'.repeat(2).slice(0, 56)}.onion`;

test('a host that publishes only plain TCP is never connected to outside tests, and onion addresses are checked', async () => {
  const t = new Transport({ mode: 'tcp', tor: null, profile: null });
  await assert.rejects(t.connect({ tcp: '127.0.0.1:9' }), /no safe way in/);
  const tor = { connect: async (host, port) => ({ host, port }) };
  const t2 = new Transport({ mode: 'tor', tor, profile: null });
  await assert.rejects(t2.connect({ onion: 'x.onion', port: 443 }), /broken address/);
  await assert.rejects(t2.connect({ onion: ONION, port: 99999 }), /broken address/);
  await assert.rejects(t2.connect({ onion: `${'A'.repeat(56)}.onion` }), /broken address/);
  assert.deepEqual(await t2.connect({ onion: ONION }), { host: ONION, port: 443 });
  assert.equal(onionTarget({ onion: ONION, port: '80' }).port, 80);
  // tests on one PC (FASTCOMPUTE_TRANSPORT=tcp) still use it
  const server = net.createServer((s) => s.end());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const t3 = new Transport({ mode: 'tcp', tor: null, profile: null, allowTcp: true });
  const sock = await t3.connect({ tcp: `127.0.0.1:${server.address().port}` });
  sock.destroy();
  await new Promise((r) => server.close(r));
});

test('the offer list leaves out hosts that only have plain TCP, except in tests on one PC', () => {
  const tcpOnly = { reach: { tor: false, direct: false, relay: false } };
  const canReach = (transport) => Engine.prototype.canReach.call({ config: { transport }, relay: null }, tcpOnly);
  assert.equal(canReach(undefined), false);
  assert.equal(canReach('tor'), false);
  assert.equal(canReach('tcp'), true);
  assert.equal(Engine.prototype.canReach.call({ config: {}, relay: null }, { reach: { tor: true } }), true);
});

test('per-rental internet limits: open connections, new ones a minute, data an hour', () => {
  let now = 1_000_000;
  const n = new RentalNet({ maxOpen: 2, maxNewPerMinute: 3, maxBytesPerHour: 1000 }, () => now);
  assert.equal(n.refuse(), null);
  n.opened();
  n.opened();
  assert.equal(n.refuse(), 'open');
  n.closed();
  n.opened();
  n.closed();
  n.closed();
  assert.equal(n.refuse(), 'rate', '3 new ones this minute');
  now += 60_000;
  assert.equal(n.refuse(), null, 'a minute later');
  assert.equal(n.count(600), false);
  assert.equal(n.count(400), true, 'the hour cap is reached');
  assert.equal(n.refuse(), 'data');
  assert.equal(n.capUntil(), 1_000_000 + 3_600_000);
  now = 1_000_000 + 3_600_000;
  assert.equal(n.refuse(), null, 'the next hour');
  assert.equal(n.used, 1000);
});

test('the proxy refuses abuse ports (mail, Windows sharing, remote desktop, databases, IRC)', async () => {
  const proxy = new NetProxy({ allow: () => true });
  const port = await proxy.listen();
  const ask = (target) => new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let out = '';
    s.on('data', (d) => { out += d; });
    s.on('end', () => resolve(out.split('\r\n')[0]));
    s.on('error', reject);
  });
  try {
    for (const p of [25, 445, 3389, 3306, 6667]) assert.match(await ask(`93.184.216.34:${p}`), /403/, `port ${p}`);
  } finally {
    await proxy.close();
  }
});

test('direct line setup text: only the home addresses of the adapter the internet goes through are shown', () => {
  const { p2pSdp } = require('../engine/net/relay');
  const sdp = ['v=0',
    'a=candidate:1 1 udp 2122260223 192.168.1.20 50000 typ host generation 0',
    'a=candidate:2 1 udp 2122194687 10.8.0.5 50001 typ host generation 0',
    'a=candidate:3 1 udp 1686052607 81.2.69.10 40000 typ srflx raddr 10.8.0.5 rport 50001 generation 0',
    'a=candidate:4 1 udp 1686052607 81.2.69.11 40001 typ srflx raddr 192.168.1.20 rport 50000 generation 0'].join('\r\n');
  const out = p2pSdp(sdp, new Set(['192.168.1.20']));
  assert.ok(out.includes('192.168.1.20 50000 typ host'));
  assert.ok(!out.includes('10.8.0.5'), 'the VPN address is not shown');
  assert.ok(out.includes('81.2.69.10 40000 typ srflx raddr 0.0.0.0 rport 0'));
  assert.ok(out.includes('raddr 192.168.1.20 rport 50000'));
  assert.ok(isBlockedAddress('81.2.69.11'), 'the outside address is this PC: mini-PCs may not reach it');
  assert.equal(p2pSdp(sdp), `${sdp}\r\n`, 'without the list (offline, tests) every address stays');
  _self.noted.clear();
  _refreshSelf(true);
});

const fakeBackend = () => Object.assign(new (require('node:events').EventEmitter)(), { drop() {} });

test('quitting closes the ports routers opened for direct lines, and waits for the router (but not for ever)', async () => {
  const { Relay } = require('../engine/net/relay');
  const relay = new Relay({ engine: { log() {} }, backend: fakeBackend() });
  const closed = [];
  const mapping = (port, ms) => ({ externalPort: port, close: () => new Promise((r) => setTimeout(() => { closed.push(port); r(); }, ms)) });
  const link = (key, routerPort) => ({ key, pc: key, rental: 'r1', peer: 'peerpeerpeer', mode: 'p2p', state: 'open', routerPort,
    answer: { reject() {} }, connected: { reject() {} }, channels: new Map() });
  relay.links.set('a', link('a', mapping(40001, 30)));
  relay.links.set('b', link('b', null));
  await relay.stop();
  assert.deepEqual(closed, [40001], 'the router was asked before stop() resolved');
  assert.equal(relay.links.size, 0);
  const slow = new Relay({ engine: { log() {} }, backend: fakeBackend() });
  slow.links.set('c', link('c', mapping(40002, 1500)));
  const t0 = Date.now();
  await slow.stop(200);
  assert.ok(Date.now() - t0 < 1000, 'a router that does not answer does not hold up quitting');
});

test("the proxy blocks this PC's own addresses, its public IPv4 network and the /56 of its IPv6 addresses", () => {
  const read = _self.read;
  _self.read = () => ({
    wifi: [
      { address: '81.2.69.10', family: 'IPv4', cidr: '81.2.69.10/24' },
      { address: '2a02:1234:5678:9abc::10', family: 'IPv6', cidr: '2a02:1234:5678:9abc::10/64' },
      { address: 'fe80::1', family: 'IPv6', cidr: 'fe80::1/64' },
    ],
  });
  try {
    _refreshSelf(true);
    assert.ok(isBlockedAddress('81.2.69.10'));
    assert.ok(isBlockedAddress('81.2.69.1'), 'the router in the same network');
    assert.ok(!isBlockedAddress('81.2.70.1'));
    assert.ok(isBlockedAddress('2a02:1234:5678:9abc:ffff::1'), 'the home network (/64)');
    assert.ok(isBlockedAddress('2a02:1234:5678:9abd::1'), "the home's other networks (its /56)");
    assert.ok(!isBlockedAddress('2a02:1234:5678:9b00::1'), 'another home');
    assert.ok(isBlockedAddress('::ffff:81.2.69.1'), 'IPv4-mapped');
    assert.ok(!isBlockedAddress('8.8.8.8'));
    noteOwnAddress('8.8.4.4');
    assert.ok(isBlockedAddress('8.8.4.4'), 'a public address the app learned');
  } finally {
    _self.read = read;
    _self.noted.clear();
    _refreshSelf(true);
  }
});

// One CONNECT through the proxy: its whole answer.
function proxyAnswer(port, target) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let out = '';
    s.on('data', (d) => { out += d; });
    s.on('end', () => resolve(out));
    s.on('error', reject);
  });
}

test("the proxy first learns this PC's public addresses, so a mini-PC can't reach the home router through them", async () => {
  const read = _self.read;
  _self.read = () => ({});
  _refreshSelf(true);
  let asked = 0;
  const proxy = new NetProxy({
    ownAddresses: async () => {
      asked++;
      await new Promise((r) => setTimeout(r, 150));
      return ['81.2.69.77', '2a02:1234:5678:9a00::5'];
    },
  });
  const port = await proxy.listen();
  try {
    assert.match(await proxyAnswer(port, '81.2.69.77:8080'), /^HTTP\/1\.1 403/, 'the public IPv4 address (the router, through hairpin NAT)');
    assert.match(await proxyAnswer(port, '[2a02:1234:5678:9aff::1]:443'), /^HTTP\/1\.1 403/, "the home's other IPv6 networks (/56)");
    assert.equal(asked, 1, 'asked once, when it started');
  } finally {
    await proxy.close();
    _self.read = read;
    _self.noted.clear();
    _refreshSelf(true);
  }
});

test('without an answer about its public address the proxy waits only briefly and logs it once; through Tor it asks nobody', async () => {
  const stuck = new NetProxy({ ownAddresses: () => new Promise(() => {}), ownWaitMs: 300 });
  const logs = [];
  const failing = new NetProxy({ ownAddresses: async () => [], log: (l) => logs.push(l) });
  let asked = 0;
  const viaTor = new NetProxy({ upstream: () => ({ type: 'socks5', host: '127.0.0.1', port: 9 }), ownAddresses: async () => { asked++; return []; } });
  try {
    let t0 = Date.now();
    assert.match(await proxyAnswer(await stuck.listen(), '10.0.0.1:443'), /^HTTP\/1\.1 403/);
    const waited = Date.now() - t0;
    assert.ok(waited >= 250 && waited < 2500, `waited ${waited} ms`);
    const port = await failing.listen();
    await failing._learnOwn();
    await failing._learnOwn();
    t0 = Date.now();
    assert.match(await proxyAnswer(port, '10.0.0.1:443'), /^HTTP\/1\.1 403/);
    assert.ok(Date.now() - t0 < 250, 'no more waiting once a lookup ended');
    assert.equal(logs.filter((l) => /public address is not known/.test(l)).length, 1, 'logged once');
    assert.match(await proxyAnswer(await viaTor.listen(), '10.0.0.1:443'), /^HTTP\/1\.1 403/);
    assert.equal(asked, 0, 'Private mode (Tor): this PC asks no STUN server');
  } finally {
    await Promise.all([stuck.close(), failing.close(), viaTor.close()]);
  }
});

test('local-use NAT64 is blocked, and the learned addresses keep the newest ones (the current ones never fall out)', () => {
  assert.ok(isBlockedAddress('64:ff9b:1::a00:1'), 'local-use NAT64 (64:ff9b:1::/48) into the home network');
  assert.ok(isBlockedAddress('64:ff9b:1:ffff::808:808'));
  assert.ok(!isBlockedAddress('64:ff9b::808:808'), 'the well-known NAT64 prefix to a public address still works');
  _self.noted.clear();
  try {
    noteOwnAddress('81.2.69.10'); // this PC's current address: learned again and again
    for (let i = 0; i < 40; i++) {
      noteOwnAddress(`81.2.70.${i}`);
      if (i === 30) noteOwnAddress('81.2.69.10');
    }
    assert.equal(_self.noted.size, 32);
    assert.ok(isBlockedAddress('81.2.69.10'), 'the current address is still there');
    assert.ok(isBlockedAddress('81.2.70.39'), 'the newest are there');
    assert.ok(!isBlockedAddress('81.2.70.0'), 'the oldest went first');
    noteOwnAddress('2A02:1234:5678:9A00::5');
    assert.ok(isBlockedAddress('2a02:1234:5678:9aff::1'), 'a learned IPv6 address: its whole /56');
    assert.ok(!isBlockedAddress('2a02:1234:5678:9b00::1'));
  } finally {
    _self.noted.clear();
    _refreshSelf(true);
  }
});

test('destinations behind another network adapter of this PC (a VPN, a company network) are refused', async () => {
  const { local, read } = _route;
  const wifi = { 4: '192.168.1.20', 6: '2a02:1234:5678:9abc::10' };
  const vpn = { 4: '10.8.0.5', 6: 'fd00:8::5' };
  let full = false; // a VPN that takes all traffic
  _route.read = () => ({
    'Wi-Fi': [{ address: wifi[4], family: 'IPv4' }, { address: wifi[6], family: 'IPv6' }],
    'Company VPN': [{ address: vpn[4], family: 'IPv4' }, { address: vpn[6], family: 'IPv6' }],
  });
  // the company's servers (81.2.69.0/24, 2a00:8::/32) are reached through the VPN, the rest through the Wi-Fi
  _route.local = async (family, ip) => (full || ip.startsWith('81.2.69.') || ip.startsWith('2a00:8:') ? vpn : wifi)[family];
  Object.assign(_route, { at: 0, nets: null });
  const proxy = new NetProxy();
  const port = await proxy.listen();
  try {
    assert.equal(await _viaOtherAdapter('81.2.69.99'), true);
    assert.equal(await _viaOtherAdapter('2a00:8::1'), true);
    assert.equal(await _viaOtherAdapter('::ffff:81.2.69.99'), true, 'IPv4-mapped');
    assert.equal(await _viaOtherAdapter('93.184.216.34'), false, 'the internet');
    assert.equal(await _viaOtherAdapter('2606:2800:220:1::1'), false);
    assert.match(await proxyAnswer(port, '81.2.69.99:443'), /^HTTP\/1\.1 403[^]*another network/);
    full = true;
    _route.at = Date.now() - 5000;
    assert.equal(await _viaOtherAdapter('93.184.216.34'), false, 'a VPN for all traffic that just came on: read again, not refused');
    _route.local = async (family, ip) => (ip.startsWith('81.2.69.') ? vpn[family] : null);
    _route.at = 0;
    assert.equal(await _viaOtherAdapter('81.2.69.99'), false, "the internet's adapter is not known (offline): nothing is refused");
  } finally {
    await proxy.close();
    Object.assign(_route, { local, read, at: 0, nets: null });
  }
});

test('STUN: the public addresses come from the answers to our own request (IPv4 and IPv6, XOR-MAPPED-ADDRESS)', async () => {
  const dgram = require('node:dgram');
  const reply = (req, ip, otherId) => {
    const id = otherId ? Buffer.alloc(12, 7) : req.subarray(8, 20);
    const mask = Buffer.concat([Buffer.from([0x21, 0x12, 0xa4, 0x42]), id]);
    const v6 = net.isIP(ip) === 6;
    const raw = v6 ? parseIPv6(ip).flatMap((g) => [g >> 8, g & 255]) : ip.split('.').map(Number);
    const value = Buffer.from([0, v6 ? 2 : 1, 0x9c ^ 0x21, 0x40 ^ 0x12, ...raw.map((b, i) => b ^ mask[i])]);
    return Buffer.concat([Buffer.from([1, 1, 0, value.length + 4, 0x21, 0x12, 0xa4, 0x42]), id, Buffer.from([0, 0x20, 0, value.length]), value]);
  };
  const sockets = [];
  const server = async (ip, otherId = false) => {
    const s = dgram.createSocket('udp4');
    s.on('message', (req, from) => s.send(reply(req, ip, otherId), from.port, from.address));
    await new Promise((r) => s.bind(0, '127.0.0.1', r));
    sockets.push(s);
    return { host: '127.0.0.1', port: s.address().port };
  };
  try {
    const servers = [await server('81.2.69.10'), await server('2a02:1234:5678:9abc::10'), await server('8.8.8.8', true)];
    const found = await publicAddresses(servers, 500);
    assert.deepEqual(found.sort(), ['2a02:1234:5678:9abc:0:0:0:10', '81.2.69.10'], 'an answer to another request is ignored');
  } finally {
    for (const s of sockets) s.close();
  }
});
