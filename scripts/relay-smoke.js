'use strict';
// The private relay for real: two hidden relay windows (app/relay, real Chromium WebRTC) connect through a TURN server,
// using the engine's own relay code (engine/net/relay.js) and FastCompute's end-to-end lock on top. Checks that no
// address of either PC is in what they send each other, then measures key latency and speed.
// With --p2p it checks the direct line instead (Private mode off): only the free STUN servers, real addresses in the
// setup text (no .local names), no relay pass, then the same latency and speed checks.
//
//   & "$env:LOCALAPPDATA\FastCompute\dev\node_modules\electron\dist\electron.exe" scripts\relay-smoke.js
//       [--p2p]                         the direct line (no TURN server needed)
//       [--ip <this PC's LAN IP>]       a local TURN server (node-turn, test-only: see below) on that address
//       [--ice <file.json>]             or real relay servers: the "iceServers" answer of a Cloudflare pass
//       [--mb 32]                       how much to send for the speed test
//       [--hold 90]                     then keep the link that long: half with a key every 2 s, half idle
//       [--turn-log DEBUG]              the local TURN server's own log (OFF, ERROR, WARN, INFO, DEBUG, TRACE)
//
// The local TURN server is node-turn (MIT), test-only, started by scripts/test-turn.js (which also works around two of
// its bugs). Install it outside the repo:
//   cd %LOCALAPPDATA%\FastCompute\dev\relay-test; npm install --allow-remote=all node-turn@0.0.6
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { app } = require('electron');

const DEV_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'FastCompute', 'dev');
process.env.NODE_PATH = process.env.NODE_PATH || process.env.FASTCOMPUTE_DEPS || path.join(DEV_DIR, 'node_modules');
Module._initPaths();

const { Relay, PortBackend, cleanSdp, turnServers, STUN_SERVERS } = require('../engine/net/relay');
const { createRelayRunner } = require('../app/main/relay-runner');
const { secureConnect, secureAccept, sendStatus, readStatus } = require('../engine/net/secure-channel');
const { newDeviceKey } = require('../engine/identity');
const { startTestTurn } = require('./test-turn');

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const MB = Number(opt('mb', 32));
const HOLD = Math.max(0, Number(opt('hold', 0)) || 0);
const P2P = argv.includes('--p2p');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Like the app (app/main/main.js): real addresses in direct-line setup texts, not .local names.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  (${detail})` : ''}`);
}

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) return a.address;
  }
  throw new Error('no LAN address: pass --ip');
}

const identity = () => {
  const k = newDeviceKey();
  return { pub: k.public, key: { publicKey: k.public, privateKey: crypto.createPrivateKey(k.private) } };
};

// The hub part (relay_ticket, relay_send, relay_inbox) in this process; supabase/setup.sql has the real one.
function fakeHub(servers) {
  const hub = { signals: [], nextId: 1, sent: [], engines: new Map(), tickets: 0 };
  hub.client = (pubkey) => ({
    async rpc(fn, a) {
      if (fn === 'relay_ticket') {
        hub.tickets++;
        return { relay: true, ice_servers: servers, expires_at: new Date(Date.now() + 3600e3).toISOString() };
      }
      if (fn === 'relay_send') {
        const m = { id: hub.nextId++, to: a.p_to, rental_id: a.p_rental, from: pubkey, link: a.p_link, payload: a.p_payload };
        hub.signals.push(m);
        hub.sent.push(m);
        setImmediate(() => hub.engines.get(a.p_to)?.relay.poll());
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

// A relay window with the engine's end of its MessagePort (like the app: relay-runner.js + engine/main.js).
async function relayWindow(log) {
  const runner = createRelayRunner({ log });
  let port = null;
  await runner.start({ postMessage: (_msg, ports) => { port = ports[0]; } });
  return { runner, backend: new PortBackend(port) };
}

function readN(stream, n) {
  return new Promise((resolve) => {
    const parts = [];
    let got = 0;
    const onData = (d) => {
      parts.push(d);
      got += d.length;
      if (got >= n) {
        stream.off('data', onData);
        resolve(Buffer.concat(parts));
      }
    };
    stream.on('data', onData);
  });
}

// One byte there and back within ms (false if it did not come back).
function echoOnce(stream, ms) {
  return new Promise((resolve) => {
    const done = (ok) => {
      clearTimeout(timer);
      stream.off('data', onData);
      resolve(ok);
    };
    const onData = () => done(true);
    const timer = setTimeout(() => done(false), ms);
    stream.on('data', onData);
    stream.write(Buffer.from([7]));
  });
}

async function main() {
  const started = Date.now();
  let turn = null;
  let servers;
  const iceFile = opt('ice', null);
  let ip = null;
  if (P2P) {
    servers = [];
    console.log(`direct line: STUN only (${STUN_SERVERS.map((s) => s.urls.join(' ')).join(' | ')}), no relay`);
  } else if (iceFile) {
    const raw = JSON.parse(fs.readFileSync(iceFile, 'utf8'));
    servers = turnServers(Array.isArray(raw) ? raw : raw.iceServers);
    console.log(`relay servers from ${iceFile}: ${servers.map((s) => s.urls.join(' ')).join(' | ')}`);
  } else {
    ip = opt('ip', null) || lanIp();
    turn = startTestTurn(ip, {
      level: opt('turn-log', 'OFF'),
      log: (message) => console.log(`  [turn] ${((Date.now() - started) / 1000).toFixed(1)}s ${message}`),
    });
    servers = turn.servers;
    console.log(`local TURN server on ${ip}:3478 (udp)`);
  }
  if (!P2P) check('the relay pass has TURN servers only', servers.length > 0 && servers.every((s) => s.urls.every((u) => /^turns?:/.test(u))));

  const hub = fakeHub(servers);
  const rental = crypto.randomUUID();
  const host = identity();
  const renter = identity();
  const logs = [];
  const engine = (me, role) => ({
    user: { id: role },
    identity: { deviceId: `${role}-device` },
    hub: hub.client(me.pub),
    log: (l) => logs.push(`${role}: ${l}`),
    freshSync: async () => {},
    hostRole: { findRental: (id) => (role === 'host' && id === rental ? { rental_id: id, state: 'active', renter_pubkey: renter.pub } : null) },
  });
  const winLog = (l) => logs.push(`window: ${l}`);
  const hw = await relayWindow(winLog);
  const rw = await relayWindow(winLog);
  // What the renter's window really made, before the relay code cleans it.
  const rawOffers = [];
  const peer = rw.backend.peer.bind(rw.backend);
  rw.backend.peer = async (pc, o) => {
    const sdp = await peer(pc, o);
    rawOffers.push(sdp);
    return sdp;
  };
  const hostEngine = engine(host, 'host');
  const renterEngine = engine(renter, 'renter');
  hostEngine.relay = new Relay({ engine: hostEngine, backend: hw.backend });
  renterEngine.relay = new Relay({ engine: renterEngine, backend: rw.backend });
  hostEngine.relay.setEnabled(true);
  renterEngine.relay.setEnabled(true);
  hostEngine.relay.setFast(P2P);
  renterEngine.relay.setFast(P2P);
  hub.engines.set(host.pub, hostEngine);
  hub.engines.set(renter.pub, renterEngine);

  // The host: every tunnel gets the same lock and checks as on Tor. 'echo' echoes, 'sink' counts and says how much.
  hostEngine.relay.on('stream', async (socket) => {
    let s;
    try {
      s = await secureAccept(socket, { identity: host.key, authorize: async (p) => (p === renter.pub ? true : 'not your rental') });
    } catch (e) {
      logs.push(`host: tunnel refused: ${e.message}`);
      return;
    }
    s.on('error', () => {});
    sendStatus(s, { ok: true });
    if (s.purpose.kind === 'ssh') {
      s.pipe(s);
    } else {
      let n = 0;
      s.on('data', (d) => {
        n += d.length;
        if (n >= MB * 1024 * 1024) s.end(Buffer.from(String(n)));
      });
    }
  });

  const vias = [];
  const tunnel = async (kind) => {
    const socket = await renterEngine.relay.connect({ rental, peer: host.pub, mode: P2P ? 'p2p' : 'relay' });
    vias.push(socket.remoteAddress);
    const s = await secureConnect(socket, { identity: renter.key, expectedPeer: host.pub, purpose: { kind, rental, epoch: 1 } });
    const st = await readStatus(s, 15000);
    if (!st.ok) throw new Error(st.message);
    s.on('error', () => {});
    return s;
  };

  let t0 = Date.now();
  const s = await tunnel('ssh');
  const lock = s.pq ? 'X25519 + ML-KEM-768' : 'X25519';
  const offer = rawOffers[0] || '';
  const sent = hub.sent.map((m) => m.payload.sdp || '').join('\n');
  if (P2P) {
    const cands = offer.match(/^a=candidate:[^\r\n]*/gm) || [];
    const count = (type) => cands.filter((c) => c.includes(` typ ${type}`)).length;
    check('a tunnel on the direct line with the end-to-end lock', vias[0] === 'p2p', `${Date.now() - t0} ms to set up, lock ${lock}`);
    check('the window offered real addresses (no .local names)', count('host') > 0 && !/\.local /.test(offer), `${count('host')} host, ${count('srflx')} srflx`);
    check('a STUN server told this PC its internet address (needed between two homes)', count('srflx') > 0);
    check('no relay pass was asked for', hub.tickets === 0);
    check('the offer said "direct line"', hub.sent[0]?.payload.via === 'p2p');
  } else {
    check('a tunnel through the relay with the end-to-end lock', vias[0] === 'relay', `${Date.now() - t0} ms to set up, lock ${lock}`);
    check('the window offered no address of this PC (relay only)', !/ typ (host|srflx|prflx)/.test(offer), `${(offer.match(/^a=candidate:/gm) || []).length} candidates, all relay`);
    check('what went through the hub had only relay candidates, with the PC address wiped', !/ typ (host|srflx|prflx)/.test(sent)
      && !/ raddr (?!0\.0\.0\.0 )/.test(sent) && / typ relay /.test(sent));
  }
  check('the setup was only an offer and an answer', hub.sent.map((m) => m.payload.t).join(',') === 'offer,answer', hub.sent.map((m) => m.payload.t).join(','));
  if (ip) check('the relay addresses are the relay\'s', (sent.match(/a=candidate:[^\r\n]*/g) || []).every((c) => c.includes(` ${ip} `)));
  if (!P2P) check('cleanSdp leaves it as it is', cleanSdp(sent.split('\n')[0] || '') !== '');

  // Key latency: a byte there and back, 100 times.
  const times = [];
  for (let i = 0; i < 100; i++) {
    const t = process.hrtime.bigint();
    s.write(Buffer.from([i]));
    await readN(s, 1);
    times.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  times.sort((a, b) => a - b);
  const p50 = times[49];
  const p95 = times[94];
  check('key press there and back', p50 < 200, `median ${p50.toFixed(1)} ms, 95% under ${p95.toFixed(1)} ms`);

  // Speed: MB megabytes in a second tunnel on the same link.
  const sink = await tunnel('system');
  check('a second tunnel uses the same link (no new setup)', hub.sent.length === 2);
  const data = crypto.randomBytes(MB * 1024 * 1024);
  t0 = Date.now();
  const total = new Promise((resolve) => {
    const parts = [];
    sink.on('data', (d) => parts.push(d));
    sink.on('end', () => resolve(Number(Buffer.concat(parts).toString())));
  });
  sink.write(data);
  const n = await total;
  const secs = (Date.now() - t0) / 1000;
  check(`${MB} MB ${P2P ? 'on the direct line' : 'through the relay'}`, n === data.length, `${(MB / secs).toFixed(1)} MB/s (${(MB * 8 / secs).toFixed(0)} Mbit/s) in ${secs.toFixed(1)} s`);
  if (P2P) check('nothing was counted as relay GB', renterEngine.relay.received === 0 && hostEngine.relay.received === 0);

  // A long session: the link must stay up with a key now and then, and while nothing is typed at all.
  if (HOLD > 0) {
    const t1 = Date.now();
    const at = () => `${((Date.now() - t1) / 1000).toFixed(1)}s`;
    const timeline = [];
    hw.backend.on('state', (_pc, st) => timeline.push(`${at()} host ${st}`));
    rw.backend.on('state', (_pc, st) => timeline.push(`${at()} renter ${st}`));
    const busyEnd = t1 + HOLD * 500;
    let keys = 0;
    let missed = 0;
    while (Date.now() < busyEnd && !s.destroyed) {
      keys++;
      if (!(await echoOnce(s, 5000))) {
        missed++;
        timeline.push(`${at()} key ${keys} did not come back`);
      }
      await sleep(2000);
    }
    check(`${Math.round(HOLD / 2)} s with a key every 2 s`, !s.destroyed && missed === 0, `${keys - missed}/${keys} keys came back`);
    while (Date.now() < t1 + HOLD * 1000 && !s.destroyed) await sleep(1000);
    const after = !s.destroyed && (await echoOnce(s, 5000));
    check(`still works after ${Math.round(HOLD / 2)} s with nothing typed`, after);
    console.log(`  link states: ${timeline.join(', ') || 'no changes'}`);
    console.log(`  relay: ${JSON.stringify(renterEngine.relay.status())}`);
  }

  // The rental ends: both sides drop the link and the tunnels close.
  const closed = new Promise((resolve) => s.once('close', resolve));
  renterEngine.relay.onSync({ renting: [], hosting: [] });
  hostEngine.relay.onSync({ renting: [], hosting: [] });
  await Promise.race([closed, new Promise((r) => setTimeout(r, 5000))]);
  check('the rental end closes the link on both PCs', s.destroyed && !renterEngine.relay.status().length && !hostEngine.relay.status().length);

  renterEngine.relay.stop();
  hostEngine.relay.stop();
  hw.runner.close();
  rw.runner.close();
  if (turn) turn.stop();
  const bad = results.filter((r) => !r.ok).length;
  if (bad) console.log(logs.slice(-30).join('\n'));
  console.log(`${results.length - bad}/${results.length} passed`);
  return bad ? 1 : 0;
}

app.on('window-all-closed', () => {}); // (the hidden windows are ours to close)
app.whenReady().then(() => main()).then((code) => app.exit(code), (e) => {
  console.error(`FAIL  ${e.stack || e.message}`);
  app.exit(2);
});
setTimeout(() => {
  console.error(`FAIL  took more than ${3 + Math.ceil(HOLD / 60)} minutes`);
  app.exit(3);
}, 180000 + HOLD * 1000).unref();
