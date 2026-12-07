'use strict';
// Live check of private mode, set up like two real computers: one Tor instance hosts an onion
// address for a local server, a second Tor instance (separate data folder) connects to it as a
// renter through the encrypted channel. Prints bootstrap time, publish -> reachable time and
// upload/download speed.
//   node scripts/dev.mjs node scripts/tor-smoke.js [--mb 2] [--rounds 1] [--raw] [--single]
//     --mb N      transfer size per direction (default 1)
//     --rounds N  repeat the transfers N times (default 1)
//     --raw       also measure plain TCP through the same onion (no encrypted channel), for comparison
//     --single    use one Tor instance for both sides (host reaches its own onion)
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { Readable } = require('node:stream');
const { Tor } = require('../engine/net/tor');
const { secureConnect, secureAccept, sendStatus, readStatus } = require('../engine/net/secure-channel');
const { newDeviceKey } = require('../engine/identity');

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : def;
};
const MB = opt('mb', 1);
const ROUNDS = opt('rounds', 1);
const RAW = args.includes('--raw');
const SINGLE = args.includes('--single');
const WATCHDOG_MS = 20 * 60 * 1000;

const vendorDir = process.env.FASTCOMPUTE_VENDOR || path.join(process.env.LOCALAPPDATA, 'FastCompute', 'vendor');
const testRoot = path.join(process.env.LOCALAPPDATA, 'FastCompute');
const t0 = Date.now();
const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s] ${msg}`);
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const kbps = (bytes, ms) => `${(bytes / 1024 / (ms / 1000)).toFixed(0)} KB/s`;
const ident = () => {
  const k = newDeviceKey();
  return { publicKey: k.public, privateKey: crypto.createPrivateKey(k.private) };
};

const tors = [];
const dirs = [];
let server = null;

function source(bytes) {
  const block = crypto.randomBytes(64 * 1024);
  let left = bytes;
  return new Readable({
    read() {
      if (left <= 0) return this.push(null);
      const n = Math.min(block.length, left);
      left -= n;
      this.push(n === block.length ? block : block.subarray(0, n));
    },
  });
}

function startTor(name) {
  const dataDir = path.join(testRoot, `tor-test-${process.pid}-${name}`);
  dirs.push(dataDir);
  const tor = new Tor({ vendorDir, dataDir });
  tors.push(tor);
  let last = -1;
  tor.on('status', (s) => {
    if (s.progress !== last && s.progress % 25 === 0) log(`${name} tor: ${s.state} ${s.progress}% ${s.message}`);
    last = s.progress;
  });
  const started = Date.now();
  return tor.start().then(() => {
    log(`${name} tor bootstrapped in ${secs(Date.now() - started)} (pid ${tor.proc?.pid}, socks ${tor.socksPort})`);
    return tor;
  });
}

// ---- host side --------------------------------------------------------------------------
function hostServer(hostId, renterId) {
  return net.createServer({ pauseOnConnect: true }, (socket) => {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30000);
    socket.on('error', () => {});
    socket.once('data', (first) => {
      socket.pause();
      socket.unshift(first);
      if (first.subarray(0, 4).toString() === 'RAW ') rawHost(socket);
      else secureHost(socket, hostId, renterId);
    });
    socket.resume();
  });
}

async function secureHost(socket, hostId, renterId) {
  let s;
  try {
    s = await secureAccept(socket, { identity: hostId, authorize: async (peer) => peer === renterId.publicKey || 'unknown renter' });
  } catch (e) {
    log(`host: handshake failed: ${e.message}`);
    return;
  }
  s.on('error', (e) => log(`host: stream error: ${e.message}`));
  sendStatus(s, { ok: true });
  const { kind, bytes } = s.purpose;
  if (kind === 'up') {
    let n = 0;
    s.on('data', (d) => {
      n += d.length;
      if (n === bytes) s.end(`${n}\n`);
    });
  } else if (kind === 'down') {
    source(bytes).pipe(s);
  } else {
    s.end('pong\n');
  }
}

function rawHost(socket) {
  let head = '';
  const onData = (d) => {
    head += d.toString('latin1');
    const nl = head.indexOf('\n');
    if (nl < 0) return;
    socket.off('data', onData);
    const [, kind, n] = head.slice(0, nl).split(' ');
    const bytes = Number(n);
    if (kind === 'up') {
      let got = head.length - nl - 1;
      const check = () => {
        if (got >= bytes) socket.end('ok\n');
      };
      socket.on('data', (c) => {
        got += c.length;
        check();
      });
      check();
    } else {
      source(bytes).pipe(socket);
    }
  };
  socket.on('data', onData);
  socket.resume();
}

// ---- renter side ------------------------------------------------------------------------
async function reach(tor, onion) {
  const started = Date.now();
  const socket = await tor.connect(onion, 443, 300000);
  socket.on('error', () => {});
  return { socket, ms: Date.now() - started };
}

async function secureTransfer(tor, onion, renterId, hostKey, kind, bytes) {
  const { socket, ms: connectMs } = await reach(tor, onion);
  const hs = Date.now();
  const s = await secureConnect(socket, { identity: renterId, expectedPeer: hostKey, purpose: { kind, bytes } });
  s.on('error', () => {});
  const status = await readStatus(s);
  if (!status.ok) throw new Error('host refused');
  const handshakeMs = Date.now() - hs;
  const started = Date.now();
  let firstByte = 0;
  await new Promise((resolve, reject) => {
    let n = 0;
    let reply = '';
    s.on('data', (d) => {
      if (!firstByte) firstByte = Date.now();
      if (kind === 'down') n += d.length;
      else reply += d;
    });
    s.on('end', () => {
      if (kind === 'down' && n !== bytes) reject(new Error(`download got ${n} of ${bytes} bytes`));
      else if (kind === 'up' && Number(reply) !== bytes) reject(new Error(`host got ${reply.trim()} of ${bytes} bytes`));
      else resolve();
    });
    s.on('error', reject);
    if (kind === 'up') source(bytes).pipe(s, { end: false });
  });
  const total = Date.now() - started;
  // hang up cleanly (end frame), so the host does not see an unexpected close
  s.end();
  setTimeout(() => s.destroy(), 5000).unref();
  return { connectMs, handshakeMs, total, firstByteMs: firstByte - started };
}

async function rawTransfer(tor, onion, kind, bytes) {
  const { socket } = await reach(tor, onion);
  const started = Date.now();
  let firstByte = 0;
  await new Promise((resolve, reject) => {
    let n = 0;
    let reply = '';
    socket.on('data', (d) => {
      if (!firstByte) firstByte = Date.now();
      if (kind === 'down') n += d.length;
      else reply += d;
    });
    socket.on('end', () => {
      if (kind === 'down' && n !== bytes) reject(new Error(`raw download got ${n} of ${bytes} bytes`));
      else if (kind === 'up' && !reply.startsWith('ok')) reject(new Error('raw upload not confirmed'));
      else resolve();
    });
    socket.on('error', reject);
    socket.write(`RAW ${kind} ${bytes}\n`);
    if (kind === 'up') source(bytes).pipe(socket, { end: false });
    socket.resume();
  });
  const total = Date.now() - started;
  socket.destroy();
  return { total, firstByteMs: firstByte - started };
}

// ---- main -------------------------------------------------------------------------------
async function cleanup() {
  if (server) server.close();
  for (const tor of tors) {
    const proc = tor.proc;
    tor.stop();
    if (proc && proc.exitCode === null) await new Promise((r) => { proc.once('exit', r); setTimeout(r, 5000); });
  }
  for (const d of dirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch (e) {
      log(`could not delete ${d}: ${e.message}`);
    }
  }
}

async function main() {
  log(`tor smoke test: ${SINGLE ? 'one Tor instance' : 'two Tor instances (host + renter)'}, ${MB} MB each way, ${ROUNDS} round(s)`);
  const [hostTor, renterTor] = SINGLE
    ? await startTor('shared').then((t) => [t, t])
    : await Promise.all([startTor('host'), startTor('renter')]);

  const hostId = ident();
  const renterId = ident();
  server = hostServer(hostId, renterId);
  server.on('error', (e) => log(`host: server error: ${e.message}`));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  renterTor.on('connect-retry', (r) => log(`renter: connect attempt ${r.attempt} failed (${r.error}), retrying in ${secs(r.waitMs)}`));
  const firstUpload = { at: 0 };
  if (args.includes('--verbose')) {
    for (const [name, tor] of [['host', hostTor], ['renter', renterTor]]) tor.on('control-event', (line) => log(`${name}: ${line}`));
  }
  hostTor.on('hsdesc', (e) => {
    if (e.action === 'UPLOADED' && !firstUpload.at) firstUpload.at = Date.now();
    log(`host: descriptor ${e.action.toLowerCase()} ${String(e.hsdir).slice(0, 12)}…`);
  });
  const pubStart = Date.now();
  const { serviceId } = await hostTor.publish(server.address().port);
  const publishMs = Date.now() - pubStart;
  const onion = `${serviceId}.onion`;
  log(`host: published ${onion} in ${secs(publishMs)} (first upload after ${secs(firstUpload.at - pubStart)})`);

  const bytes = Math.round(MB * 1024 * 1024);
  const results = [];
  for (let round = 1; round <= ROUNDS; round++) {
    const up = await secureTransfer(renterTor, onion, renterId, hostId.publicKey, 'up', bytes);
    log(`renter: upload ${MB} MB: ${kbps(bytes, up.total)} (${secs(up.total)}; connect ${secs(up.connectMs)}, handshake+status ${secs(up.handshakeMs)})`);
    const down = await secureTransfer(renterTor, onion, renterId, hostId.publicKey, 'down', bytes);
    log(`renter: download ${MB} MB: ${kbps(bytes, down.total)} (${secs(down.total)}; first byte ${secs(down.firstByteMs)}; connect ${secs(down.connectMs)})`);
    const r = { round, up, down };
    if (RAW) {
      r.rawUp = await rawTransfer(renterTor, onion, 'up', bytes);
      log(`renter: raw TCP upload ${MB} MB: ${kbps(bytes, r.rawUp.total)} (${secs(r.rawUp.total)})`);
      r.rawDown = await rawTransfer(renterTor, onion, 'down', bytes);
      log(`renter: raw TCP download ${MB} MB: ${kbps(bytes, r.rawDown.total)} (${secs(r.rawDown.total)}; first byte ${secs(r.rawDown.firstByteMs)})`);
    }
    results.push(r);
  }

  const first = results[0];
  console.log('');
  console.log('SUMMARY');
  console.log(`  publish -> descriptor uploaded : ${secs(publishMs)}`);
  console.log(`  uploaded -> first connection   : ${secs(first.up.connectMs)}`);
  for (const r of results) {
    console.log(`  round ${r.round}: up ${kbps(bytes, r.up.total)}, down ${kbps(bytes, r.down.total)}` +
      (r.rawUp ? ` | raw TCP up ${kbps(bytes, r.rawUp.total)}, down ${kbps(bytes, r.rawDown.total)}` : ''));
  }
}

const watchdog = setTimeout(() => {
  log('TOR SMOKE: FAIL (watchdog: took longer than 20 minutes)');
  cleanup().finally(() => process.exit(1));
}, WATCHDOG_MS);

process.on('uncaughtException', (e) => {
  log(`TOR SMOKE: FAIL (uncaught: ${e.stack || e})`);
  cleanup().finally(() => process.exit(1));
});

main().then(async () => {
  clearTimeout(watchdog);
  await cleanup();
  console.log('TOR SMOKE: PASS');
  process.exit(0);
}, async (e) => {
  clearTimeout(watchdog);
  log(`TOR SMOKE: FAIL ${e.message}`);
  for (const tor of tors) for (const line of tor.recentLog().slice(-15)) console.log(`    tor: ${line}`);
  await cleanup();
  process.exit(1);
});
