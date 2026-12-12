'use strict';
// The private relay (engine/net/relay.js) without Electron: a fake WebRTC backend and a fake hub. The real WebRTC
// path (the app's relay window with a real TURN server) is checked by scripts/relay-smoke.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { Relay, RelayStream, cleanSdp, hasRelayCandidate, hasCandidate, p2pSdp, turnServers, STUN_SERVERS, WINDOW, frame, DATA } = require('../engine/net/relay');
const { secureConnect, secureAccept, sendStatus, readStatus } = require('../engine/net/secure-channel');
const { newDeviceKey } = require('../engine/identity');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A Chrome-like offer: this PC's LAN and public addresses (host, srflx) and a relay candidate whose raddr is this PC.
const LAN = '192.168.1.20';
const PUBLIC = '198.51.100.7';
const RELAY_IP = '104.30.1.2';
const chromeSdp = (kind) => [
  'v=0', `o=- 4611731400430051336 2 IN IP4 127.0.0.1`, 's=-', 't=0 0', 'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', `c=IN IP4 ${RELAY_IP}`,
  `a=candidate:1 1 udp 2122260223 ${LAN} 54321 typ host generation 0 network-id 1`,
  `a=candidate:2 1 udp 1686052607 ${PUBLIC} 54321 typ srflx raddr ${LAN} rport 54321 generation 0`,
  `a=candidate:3 1 udp 41885439 ${RELAY_IP} 30000 typ relay raddr ${PUBLIC} rport 54321 generation 0`,
  'a=ice-ufrag:abcd', 'a=ice-pwd:0123456789abcdef0123456789', `a=setup:${kind === 'offer' ? 'actpass' : 'active'}`,
  'a=mid:0', 'a=sctp-port:5000',
].join('\r\n') + '\r\n';
// A direct-line offer or answer (STUN only): no relay candidate, and a TCP one that never gets through a home router.
const directSdp = (kind) => chromeSdp(kind).replace(/^a=candidate:3.*\r\n/m, `a=candidate:4 1 tcp 1518280447 ${LAN} 9 typ host tcptype active generation 0\r\n`);

test('the setup text that leaves this PC has only relay candidates and no address of this PC', () => {
  const clean = cleanSdp(chromeSdp('offer'));
  assert.ok(hasRelayCandidate(clean));
  assert.ok(!clean.includes(LAN) && !clean.includes(PUBLIC), clean);
  assert.ok(clean.includes(`${RELAY_IP} 30000 typ relay raddr 0.0.0.0 rport 0`));
  assert.ok(clean.includes('c=IN IP4 0.0.0.0'));
  assert.equal((clean.match(/^a=candidate:/gm) || []).length, 1);
  assert.ok(!hasRelayCandidate(cleanSdp(chromeSdp('offer').replace(/^a=candidate:3.*\r\n/m, ''))), 'no relay candidate: not usable');
});

test('relay passes: only TURN servers with a username and password are used (never STUN)', () => {
  assert.deepEqual(turnServers([
    { urls: ['stun:stun.cloudflare.com:3478'] },
    { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'stun:x', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'p' },
    { urls: 'turn:no-password.example' },
    'junk',
  ]), [{ urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'p' }]);
  assert.deepEqual(turnServers(null), []);
});

// Two RelayStreams joined by a fake data channel (messages arrive a moment later, like the real one).
function streamPair() {
  const pair = {};
  const deliver = (to) => (f) => setImmediate(() => to().onFrame(new Uint8Array(f)));
  pair.a = new RelayStream({ send: deliver(() => pair.b), close: () => setImmediate(() => pair.b.onChannelClosed()) });
  pair.b = new RelayStream({ send: deliver(() => pair.a), close: () => setImmediate(() => pair.a.onChannelClosed()) });
  return pair;
}

test('relay streams: 3 MB both ways intact, a slow reader never piles up more than the window, and a clean end', async () => {
  const { a, b } = streamPair();
  const data = crypto.randomBytes(3 * 1024 * 1024);
  // b reads slowly: 64 KiB every 5 ms. Its buffer may never hold much more than the window.
  let most = 0;
  const got = [];
  const slow = (async () => {
    let n = 0;
    while (n < data.length) {
      const c = b.read(64 * 1024);
      if (c) {
        got.push(c);
        n += c.length;
      } else {
        await sleep(5);
      }
      most = Math.max(most, b.readableLength);
    }
  })();
  a.write(data);
  a.end();
  await slow;
  assert.ok(Buffer.concat(got).equals(data), 'the data arrived in order and intact');
  assert.ok(most <= WINDOW + 256 * 1024, `the reader's buffer held at most ${most} bytes`);
  b.resume();
  b.end(Buffer.from('bye'));
  const back = [];
  a.on('data', (d) => back.push(d));
  await Promise.all([once(a, 'close'), once(b, 'close')]);
  assert.equal(Buffer.concat(back).toString(), 'bye');
  assert.ok(!a.errored && !b.errored);
});

test('relay streams: closing one side abruptly errors the other; a peer that ignores the flow control is cut off', async () => {
  const p = streamPair();
  p.a.destroy();
  const [err] = await once(p.b, 'error');
  assert.match(err.message, /connection closed/);

  // A cheating sender: 1.2 MB of data frames without waiting for credit.
  const victim = new RelayStream({ send: () => {}, close: () => {} });
  victim.on('error', () => {});
  const chunk = frame(DATA, Buffer.alloc(32 * 1024));
  for (let i = 0; i < 40 && !victim.destroyed; i++) victim.onFrame(chunk);
  assert.ok(victim.destroyed);
  assert.match(victim.errored.message, /flow control/);
});

// ------------------------------------------------------------------------------------------------ a fake world

// A fake WebRTC "network": backends find each other by link id, channels carry frames a moment later.
class FakeNet {
  constructor() {
    this.offers = new Map(); // pc -> backend that offered
    this.seenServers = [];
    this.policies = [];      // 'relay' (relay candidates only) or 'all' (direct line)
    this.directSetups = [];  // the setup texts that arrived on direct lines
  }
}

class FakeBackend extends EventEmitter {
  constructor(net, { reachRelay = true, blocksDirect = false } = {}) {
    super();
    this.net = net;
    this.reachRelay = reachRelay;
    this.blocksDirect = blocksDirect; // a router that lets no direct line in
    this.links = new Map();    // pc -> other backend
    this.chans = new Map();    // my ch -> { other, ch }
    this.policies = new Map(); // pc -> policy
    this.nextIn = 0;
  }

  async peer(pc, { servers, offer, policy = 'relay' }) {
    this.net.seenServers.push(servers);
    this.net.policies.push(policy);
    this.policies.set(pc, policy);
    const direct = policy === 'all';
    const sdp = direct ? directSdp(offer ? 'answer' : 'offer')
      : this.reachRelay ? chromeSdp(offer ? 'answer' : 'offer') : chromeSdp('offer').replace(/^a=candidate:3.*\r\n/m, '');
    if (!offer) {
      this.net.offers.set(pc, this);
      return sdp;
    }
    if (direct) this.net.directSetups.push(offer);
    else assert.ok(!offer.includes(LAN) && !offer.includes(PUBLIC), 'the offer that arrived had no address of the other PC');
    const other = this.net.offers.get(pc);
    if (!other) throw new Error('no such offer');
    this.links.set(pc, other);
    other.links.set(pc, this);
    return sdp;
  }

  async answer(pc, sdp) {
    const direct = this.policies.get(pc) === 'all';
    if (direct) this.net.directSetups.push(sdp);
    else assert.ok(!sdp.includes(LAN) && !sdp.includes(PUBLIC), 'the answer that arrived had no address of the other PC');
    const other = this.links.get(pc);
    if (direct && (this.blocksDirect || other.blocksDirect)) return; // the line never connects
    setTimeout(() => {
      this.emit('state', pc, 'connected');
      other.emit('state', pc, 'connected');
    }, 5);
  }

  async open(pc, ch) {
    const other = this.links.get(pc);
    if (!other) throw new Error('no such link');
    const inCh = `i${++other.nextIn}`;
    this.chans.set(ch, { other, ch: inCh });
    other.chans.set(inCh, { other: this, ch });
    setImmediate(() => other.emit('incoming', pc, inCh, `t${ch}`));
  }

  send(ch, data) {
    const c = this.chans.get(ch);
    if (!c) return;
    const copy = new Uint8Array(data);
    setImmediate(() => c.other.emit('data', c.ch, copy));
  }

  close(ch) {
    const c = this.chans.get(ch);
    this.chans.delete(ch);
    if (c) setImmediate(() => c.other.emit('closed', c.ch));
  }

  drop(pc) {
    const other = this.links.get(pc);
    this.links.delete(pc);
    if (other?.links.get(pc) === this) setImmediate(() => other.emit('state', pc, 'closed'));
  }

  servers() {}
}

// A fake hub with the relay functions (supabase/setup.sql has the real ones; tests/hub-db.test.js checks them).
function fakeHub() {
  const hub = { signals: [], nextId: 1, sent: [], engines: new Map(), ticketsFor: [], relayOn: true };
  hub.client = (pubkey, rentals) => ({
    async rpc(fn, a) {
      if (fn === 'relay_ticket') {
        if (!rentals().has(a.p_rental)) throw new Error('not your rental');
        hub.ticketsFor.push(pubkey);
        if (!hub.relayOn) return { relay: false };
        return {
          relay: true, expires_at: new Date(Date.now() + 12 * 3600e3).toISOString(),
          ice_servers: [{ urls: ['stun:stun.example'] }, { urls: ['turn:turn.example:3478?transport=udp'], username: 'u', credential: 'p' }],
        };
      }
      if (fn === 'relay_send') {
        if (!rentals().has(a.p_rental)) throw new Error('this rental has ended');
        const m = { id: hub.nextId++, to: a.p_to, rental_id: a.p_rental, from: pubkey, link: a.p_link, payload: a.p_payload };
        hub.signals.push(m);
        hub.sent.push(m);
        setImmediate(() => hub.engines.get(a.p_to)?.relay.poll()); // the realtime nudge
        return { id: m.id };
      }
      if (fn === 'relay_inbox') {
        hub.signals = hub.signals.filter((s) => !(s.to === pubkey && s.id <= a.p_after));
        return hub.signals.filter((s) => s.to === pubkey).map((s) => ({ id: s.id, rental_id: s.rental_id, from: s.from, link: s.link, payload: s.payload }));
      }
      if (fn === 'relay_report') return null;
      throw new Error(`unexpected ${fn}`);
    },
  });
  return hub;
}

function identity() {
  const k = newDeviceKey();
  return { pub: k.public, key: { publicKey: k.public, privateKey: crypto.createPrivateKey(k.private) } };
}

// A host and a renter with one running rental between them, each with its own relay.
function world({ hostReachesRelay = true, linkMs, hostFast = false, renterFast = false, hostBlocksDirect = false } = {}) {
  const net = new FakeNet();
  const hub = fakeHub();
  const rental = crypto.randomUUID();
  const live = new Set([rental]);
  const host = identity();
  const renter = identity();
  const logs = [];
  const engine = (me, role) => ({
    user: { id: role },
    identity: { deviceId: `${role}-device` },
    hub: hub.client(me.pub, () => live),
    log: (l) => logs.push(`${role}: ${l}`),
    freshSync: async () => {},
    hostRole: { findRental: (id) => (role === 'host' && live.has(id) ? { rental_id: id, state: 'active', renter_pubkey: renter.pub } : null) },
  });
  const hostEngine = engine(host, 'host');
  const renterEngine = engine(renter, 'renter');
  hostEngine.relay = new Relay({ engine: hostEngine, backend: new FakeBackend(net, { reachRelay: hostReachesRelay, blocksDirect: hostBlocksDirect }), linkMs });
  renterEngine.relay = new Relay({ engine: renterEngine, backend: new FakeBackend(net), linkMs });
  hostEngine.relay.setEnabled(true);
  renterEngine.relay.setEnabled(true);
  hostEngine.relay.setFast(hostFast); // (Private mode off on that PC)
  renterEngine.relay.setFast(renterFast);
  hub.engines.set(host.pub, hostEngine);
  hub.engines.set(renter.pub, renterEngine);
  const stop = () => {
    hostEngine.relay.stop();
    renterEngine.relay.stop();
  };
  return { net, hub, rental, live, host, renter, hostEngine, renterEngine, logs, stop };
}

test('relay: the renter reaches its host through the relay, the end-to-end lock runs on top, and the rental end closes it', async (t) => {
  const w = world();
  t.after(w.stop);
  const purpose = { kind: 'ssh', rental: w.rental, epoch: 1 };
  const contact = { pubkey: w.host.pub, address: { onion: 'x.onion', port: 443, relay: 1 } };
  assert.ok(w.renterEngine.relay.wants(purpose, contact));
  assert.ok(!w.renterEngine.relay.wants({ ...purpose, kind: 'storage' }, contact), 'big file transfers stay on Tor');
  assert.ok(!w.renterEngine.relay.wants(purpose, { ...contact, address: { onion: 'x.onion', port: 443 } }), 'older hosts: Tor');

  // The host answers every tunnel like on Tor: the same lock and checks, then echoes.
  w.hostEngine.relay.on('stream', async (socket) => {
    let s;
    try {
      s = await secureAccept(socket, { identity: w.host.key, authorize: async (peer) => (peer === w.renter.pub ? true : 'no') });
    } catch {
      return; // (the second tunnel below closes before its lock is set up)
    }
    s.on('error', () => {}); // (when the rental ends)
    sendStatus(s, { ok: true });
    s.pipe(s);
  });
  const started = Date.now();
  const socket = await w.renterEngine.relay.connect({ rental: w.rental, peer: w.host.pub });
  const s = await secureConnect(socket, { identity: w.renter.key, expectedPeer: w.host.pub, purpose });
  assert.equal((await readStatus(s, 5000)).ok, true);
  s.write('hello through the relay');
  const [echo] = await once(s, 'data');
  assert.equal(echo.toString(), 'hello through the relay');
  assert.ok(Date.now() - started < 5000);

  // Only two setup messages went through the hub, and neither had an address of either PC.
  assert.deepEqual(w.hub.sent.map((m) => m.payload.t), ['offer', 'answer']);
  for (const m of w.hub.sent) assert.ok(!m.payload.sdp.includes(LAN) && !m.payload.sdp.includes(PUBLIC));
  assert.ok(w.net.seenServers.every((list) => list.every((srv) => srv.urls.every((u) => u.startsWith('turn')))), 'no STUN');

  // A second tunnel uses the same link (no new setup through the hub).
  const second = await w.renterEngine.relay.connect({ rental: w.rental, peer: w.host.pub });
  assert.equal(w.hub.sent.length, 2);
  second.destroy();

  // The rental ends: both sides close the link, and the open tunnel breaks.
  w.live.delete(w.rental);
  s.on('error', () => {}); // ("connection closed")
  const closed = new Promise((resolve) => s.once('close', resolve));
  w.renterEngine.relay.onSync({ renting: [], hosting: [] });
  w.hostEngine.relay.onSync({ renting: [], hosting: [] });
  await closed;
  assert.deepEqual(w.renterEngine.relay.status(), []);
  assert.deepEqual(w.hostEngine.relay.status(), []);
});

test('relay: a host that cannot reach the relay makes the renter fall back quickly, and that PC is not tried again for a while', async (t) => {
  const w = world({ hostReachesRelay: false, linkMs: 1500 });
  t.after(w.stop);
  const purpose = { kind: 'console', rental: w.rental };
  const contact = { pubkey: w.host.pub, address: { onion: 'x.onion', port: 443, relay: 1 } };
  await assert.rejects(w.renterEngine.relay.connect({ rental: w.rental, peer: w.host.pub }), /did not connect in time|connection closed/);
  assert.ok(!w.renterEngine.relay.wants(purpose, contact), 'Tor for this host for the next minutes');
});

test('relay: offers from PCs that are not the renter of a rental this PC runs are ignored', async (t) => {
  const w = world({ linkMs: 1500 });
  t.after(w.stop);
  const stranger = identity();
  w.hub.engines.set(stranger.pub, { relay: { poll() {} } });
  // The stranger fakes an offer for the rental (the real hub refuses this already; the host checks again).
  w.hub.signals.push({ id: w.hub.nextId++, to: w.host.pub, rental_id: w.rental, from: stranger.pub, link: 'feedfacecafebeef', payload: { t: 'offer', sdp: chromeSdp('offer') } });
  await w.hostEngine.relay.poll();
  await sleep(20);
  assert.deepEqual(w.hostEngine.relay.status(), []);
  assert.ok(w.logs.some((l) => /refused/.test(l)));
  assert.equal(w.hub.sent.length, 0, 'no answer');
});

// ------------------------------------------------------------------------------------------------ the direct line

test('direct line setup text: every UDP address stays, TCP ones go, and at most 24 of them', () => {
  const sdp = p2pSdp(directSdp('offer'));
  assert.ok(sdp.includes(LAN) && sdp.includes(PUBLIC), 'the addresses stay (the other PC needs them)');
  assert.ok(!/ tcptype /.test(sdp));
  assert.ok(hasCandidate(sdp));
  assert.ok(!hasCandidate(p2pSdp(directSdp('offer').replace(/^a=candidate:.*\r\n/gm, ''))), 'no network: not usable');
  const extra = Array.from({ length: 40 }, (_, i) => `a=candidate:${10 + i} 1 udp 2122260223 10.0.${i}.2 5000${i % 10} typ host generation 0\r\n`).join('');
  const many = p2pSdp(directSdp('offer').replace('a=ice-ufrag', `${extra}a=ice-ufrag`));
  assert.equal((many.match(/^a=candidate:/gm) || []).length, 24, 'fits through the hub');
});

test('direct line: with Private mode off on both PCs the tunnel goes straight from PC to PC, needs no relay pass and uses no relay GB', async (t) => {
  const w = world({ hostFast: true, renterFast: true });
  t.after(w.stop);
  w.hub.relayOn = false; // (the relay is off or used up: the direct line does not need it)
  const purpose = { kind: 'storage', rental: w.rental };
  const contact = { pubkey: w.host.pub, address: { p2p: 1 } };
  assert.ok(w.renterEngine.relay.wantsP2p(purpose, contact), 'big files too');
  assert.ok(!w.renterEngine.relay.wants(purpose, contact), 'not through the relay');
  assert.ok(!w.renterEngine.relay.wantsP2p(purpose, { pubkey: w.host.pub, address: { onion: 'x.onion', port: 443 } }), 'a host with Private mode on: Tor');
  assert.ok(!w.renterEngine.relay.wantsP2p({ ...purpose, kind: 'something-else' }, contact));

  w.hostEngine.relay.on('stream', (socket, info) => {
    assert.deepEqual(info, { rental: w.rental, peer: w.renter.pub });
    socket.on('error', () => {}); // (when the line closes)
    socket.pipe(socket);
  });
  const socket = await w.renterEngine.relay.connect({ rental: w.rental, peer: w.host.pub, mode: 'p2p' });
  assert.equal(socket.remoteAddress, 'p2p');
  socket.write('hello on the direct line');
  const [echo] = await once(socket, 'data');
  assert.equal(echo.toString(), 'hello on the direct line');

  assert.deepEqual(w.hub.ticketsFor, [], 'no relay pass');
  assert.deepEqual(w.net.policies, ['all', 'all']);
  assert.ok(w.net.seenServers.every((list) => list === STUN_SERVERS), 'only the free STUN servers');
  assert.deepEqual(w.hub.sent.map((m) => [m.payload.t, m.payload.via]), [['offer', 'p2p'], ['answer', undefined]]);
  assert.equal(w.net.directSetups.length, 2);
  for (const sdp of w.net.directSetups) assert.ok(sdp.includes(PUBLIC) && !/ tcptype /.test(sdp), sdp);
  assert.equal(w.renterEngine.relay.received + w.hostEngine.relay.received, 0, 'no relay GB');
  assert.deepEqual(w.renterEngine.relay.status().map((l) => [l.mode, l.state]), [['p2p', 'open']]);

  // Turning the relay off keeps the direct line; turning Private mode on closes it at once.
  w.renterEngine.relay.setEnabled(false);
  w.hostEngine.relay.setEnabled(false);
  assert.deepEqual(w.renterEngine.relay.status().map((l) => l.mode), ['p2p']);
  socket.on('error', () => {});
  const closed = new Promise((resolve) => socket.once('close', resolve));
  w.renterEngine.relay.setFast(false);
  await closed;
  assert.deepEqual(w.renterEngine.relay.status(), []);
  assert.ok(!w.renterEngine.relay.wantsP2p(purpose, contact), 'Private mode on: never a direct line');
});

test('direct line: a host with Private mode on says no at once, and that PC is not asked again for a while', async (t) => {
  const w = world({ hostFast: false, renterFast: true, linkMs: 5000 });
  t.after(w.stop);
  const started = Date.now();
  await assert.rejects(w.renterEngine.relay.connect({ rental: w.rental, peer: w.host.pub, mode: 'p2p' }), /closed the link/);
  assert.ok(Date.now() - started < 2000, 'no waiting for the time limit');
  assert.deepEqual(w.hub.sent.map((m) => m.payload.t), ['offer', 'bye']);
  assert.ok(w.logs.some((l) => /^host: relay: direct line .* refused \(Private mode is on\)/.test(l)), w.logs.join('\n'));
  assert.deepEqual(w.hostEngine.relay.status(), [], 'the host made no line');
  assert.ok(!w.renterEngine.relay.wantsP2p({ kind: 'ssh', rental: w.rental }, { pubkey: w.host.pub, address: { p2p: 1 } }));
});

test('direct line: when a router blocks it, the renter stops waiting at the time limit and that PC is not tried again for a while', async (t) => {
  const w = world({ hostFast: true, renterFast: true, hostBlocksDirect: true, linkMs: 1500 });
  t.after(w.stop);
  const alive = setInterval(() => {}, 200); // (the relay's timers don't keep Node running; in the app, the app does)
  t.after(() => clearInterval(alive));
  await assert.rejects(w.renterEngine.relay.connect({ rental: w.rental, peer: w.host.pub, mode: 'p2p' }), /direct line did not connect in time/);
  assert.ok(w.renterEngine.relay.p2pFailed(w.rental, w.host.pub));
  assert.ok(!w.renterEngine.relay.wantsP2p({ kind: 'ssh', rental: w.rental }, { pubkey: w.host.pub, address: { p2p: 1 } }));
  assert.deepEqual(w.renterEngine.relay.status(), []);
});

test('direct line: the main host of a rental may send its backups to the backup host; other PCs may not connect', async (t) => {
  const w = world({ hostFast: true, renterFast: true });
  t.after(w.stop);
  const renter = identity();
  // This "host" is the rental's backup host, and the "renter" engine plays its main host.
  w.hostEngine.hostRole.findRental = (id) => (w.live.has(id)
    ? { rental_id: id, state: 'active', role: 'standby', renter_pubkey: renter.pub, main: { pubkey: w.renter.pub } } : null);
  assert.ok(w.hostEngine.relay.allowed(w.rental, w.renter.pub));
  assert.ok(w.hostEngine.relay.allowed(w.rental, renter.pub), 'the renter too');
  assert.ok(!w.hostEngine.relay.allowed(w.rental, identity().pub));
  w.hostEngine.hostRole.findRental = (id) => ({ rental_id: id, state: 'active', role: 'main', renter_pubkey: renter.pub, main: { pubkey: w.renter.pub } });
  assert.ok(!w.hostEngine.relay.allowed(w.rental, w.renter.pub), 'only for a backup host');
  w.hostEngine.hostRole.findRental = (id) => ({ rental_id: id, state: 'active', role: 'standby', renter_pubkey: renter.pub, main: { pubkey: w.renter.pub } });

  w.hostEngine.relay.on('stream', (socket) => {
    socket.on('error', () => {});
    socket.pipe(socket);
  });
  const socket = await w.renterEngine.relay.connect({ rental: w.rental, peer: w.host.pub, mode: 'p2p' });
  socket.write('a backup');
  const [echo] = await once(socket, 'data');
  assert.equal(echo.toString(), 'a backup');
  socket.destroy();
});

// A net/portmap.js stand-in: the router opens mapping (or nothing), after `late` ms.
function fakePortmap(mapping, { late = 0, asked = [], closed = [] } = {}) {
  return {
    asked,
    closed,
    warm() {},
    open(ip, port) {
      asked.push([ip, port]);
      const m = mapping && { ...mapping, renewMs: 0, renew: async () => {}, close: async () => closed.push(mapping.externalPort) };
      return new Promise((resolve) => setTimeout(() => resolve(m), late));
    },
  };
}

const echoStreams = (relay) => relay.on('stream', (socket) => {
  socket.on('error', () => {});
  socket.pipe(socket);
});

async function until(fn, ms = 3000) {
  for (const end = Date.now() + ms; !fn() && Date.now() < end;) await sleep(20);
}

test('direct line: the host\'s router opens its port, the renter gets that address (tried first), and it closes with the line', async (t) => {
  const w = world({ hostFast: true, renterFast: true });
  t.after(w.stop);
  const host = fakePortmap({ method: 'UPnP', externalIp: '1.2.3.4', externalPort: 40000 });
  const renter = fakePortmap(null); // the renter's router opens nothing
  w.hostEngine.relay.portmap = host;
  w.renterEngine.relay.portmap = renter;
  echoStreams(w.hostEngine.relay);
  const socket = await w.renterEngine.relay.connect({ rental: w.rental, peer: w.host.pub, mode: 'p2p' });
  socket.on('error', () => {});
  socket.write('through the opened port');
  const [echo] = await once(socket, 'data');
  assert.equal(echo.toString(), 'through the opened port');
  assert.deepEqual([...renter.asked, ...host.asked], [[LAN, 54321], [LAN, 54321]], 'each PC asked its router for its direct-line port');
  const [offer, answer] = w.net.directSetups;
  assert.ok(!offer.includes('fcmap'), 'nothing opened on the renter\'s side');
  assert.ok(answer.includes(`a=candidate:fcmap1 1 udp 1694498815 1.2.3.4 40000 typ srflx raddr ${LAN} rport 54321 generation 0\r\n`), answer);
  assert.ok(w.logs.some((l) => /^host: relay: direct line: the router opened port 40000 for \S+ \(UPnP\)$/.test(l)), w.logs.join('\n'));
  w.renterEngine.relay.setFast(false); // the line ends: the host hears "bye"
  await until(() => host.closed.length);
  assert.deepEqual(host.closed, [40000]);
  await until(() => w.logs.some((l) => /router closed port 40000 again/.test(l)));
  assert.ok(w.logs.includes('host: relay: direct line: the router closed port 40000 again'), w.logs.join('\n'));
});

test('direct line: a router that answers too late is not waited for, and the port it opens late is closed again', async (t) => {
  const w = world({ hostFast: true, renterFast: true });
  t.after(w.stop);
  const host = fakePortmap({ method: 'PCP', externalIp: '1.2.3.4', externalPort: 40001 }, { late: 400 });
  w.hostEngine.relay.portmap = host;
  w.hostEngine.relay.routerPortMs = 100;
  echoStreams(w.hostEngine.relay);
  const started = Date.now();
  const socket = await w.renterEngine.relay.connect({ rental: w.rental, peer: w.host.pub, mode: 'p2p' });
  socket.on('error', () => {});
  assert.ok(Date.now() - started < 400, 'not held up by the router');
  assert.ok(!w.net.directSetups.some((s) => s.includes('fcmap')));
  await until(() => host.closed.length);
  assert.deepEqual(host.closed, [40001]);
  socket.destroy();
});
