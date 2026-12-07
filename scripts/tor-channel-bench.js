'use strict';
// Throughput of the encrypted channel over plain loopback TCP (no Tor), to separate our own
// framing/backpressure costs from Tor's.
//   node scripts/dev.mjs node scripts/tor-channel-bench.js [MB]
const crypto = require('node:crypto');
const net = require('node:net');
const { Readable } = require('node:stream');
const { secureConnect, secureAccept, sendStatus, readStatus } = require('../engine/net/secure-channel');
const { newDeviceKey } = require('../engine/identity');

const MB = Number(process.argv[2]) || 256;
const ident = () => {
  const k = newDeviceKey();
  return { publicKey: k.public, privateKey: crypto.createPrivateKey(k.private) };
};
const host = ident();
const renter = ident();

// server side: kind 'sink' counts bytes and answers with the count, 'source' sends N bytes, 'echo' pipes back
function serve(socket) {
  socket.setNoDelay(true);
  socket.on('error', () => {});
  secureAccept(socket, { identity: host, authorize: async () => true }).then((s) => {
    s.on('error', () => {});
    sendStatus(s, { ok: true });
    const { kind, bytes, chunk } = s.purpose;
    if (kind === 'sink') {
      let n = 0;
      s.on('data', (d) => {
        n += d.length;
        if (n === bytes) s.end(`${n}\n`);
      });
    } else if (kind === 'source') {
      source(bytes, chunk).pipe(s);
    } else if (kind === 'echo') {
      s.pipe(s);
    }
  }).catch(() => socket.destroy());
}

// A readable that produces `bytes` bytes in `chunk`-sized pieces (reuses one random buffer).
function source(bytes, chunk) {
  const block = crypto.randomBytes(chunk);
  let left = bytes;
  return new Readable({
    highWaterMark: chunk,
    read() {
      if (left <= 0) return this.push(null);
      const n = Math.min(chunk, left);
      left -= n;
      this.push(n === chunk ? block : block.subarray(0, n));
    },
  });
}

async function open(port, purpose) {
  const socket = net.connect(port, '127.0.0.1');
  socket.setNoDelay(true);
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  socket.pause();
  const s = await secureConnect(socket, { identity: renter, expectedPeer: host.publicKey, purpose });
  s.on('error', (e) => console.log('client stream error', e.message));
  await readStatus(s);
  return s;
}

const rate = (bytes, ms) => `${(bytes / 1048576 / (ms / 1000)).toFixed(1)} MB/s`;

async function upload(port, bytes, chunk) {
  const s = await open(port, { kind: 'sink', bytes });
  const t = process.hrtime.bigint();
  let maxQueued = 0;
  const sock = s.socket;
  const timer = setInterval(() => { maxQueued = Math.max(maxQueued, sock.writableLength + s.writableLength); }, 5);
  const reply = new Promise((resolve, reject) => {
    let txt = '';
    s.on('data', (d) => { txt += d; });
    s.on('end', () => resolve(txt));
    s.on('error', reject);
  });
  source(bytes, chunk).pipe(s);
  const got = await reply;
  clearInterval(timer);
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  if (Number(got) !== bytes) throw new Error(`upload: host got ${got}`);
  return { ms, maxQueued };
}

async function download(port, bytes, chunk) {
  const s = await open(port, { kind: 'source', bytes, chunk });
  const t = process.hrtime.bigint();
  await new Promise((resolve, reject) => {
    let n = 0;
    s.on('data', (d) => { n += d.length; });
    s.on('end', () => (n === bytes ? resolve() : reject(new Error(`download: got ${n}`))));
    s.on('error', reject);
  });
  return { ms: Number(process.hrtime.bigint() - t) / 1e6 };
}

async function echo(port, bytes, chunk) {
  const s = await open(port, { kind: 'echo' });
  const t = process.hrtime.bigint();
  const done = new Promise((resolve, reject) => {
    let n = 0;
    s.on('data', (d) => {
      n += d.length;
      if (n >= bytes) resolve();
    });
    s.on('error', reject);
  });
  source(bytes, chunk).pipe(s, { end: false });
  await done;
  s.destroy();
  return { ms: Number(process.hrtime.bigint() - t) / 1e6 };
}

// Receiver stops reading for a while: the sender must not queue the whole transfer in memory.
async function slowReader(port, bytes) {
  const s = await open(port, { kind: 'source', bytes, chunk: 64 * 1024 });
  s.pause();
  await new Promise((r) => setTimeout(r, 1500));
  const queued = s.readableLength + s.socket.readableLength;
  const t = process.hrtime.bigint();
  await new Promise((resolve, reject) => {
    let n = 0;
    s.on('data', (d) => { n += d.length; });
    s.on('end', () => (n === bytes ? resolve() : reject(new Error(`slow reader: got ${n}`))));
    s.on('error', reject);
    s.resume();
  });
  return { ms: Number(process.hrtime.bigint() - t) / 1e6, queued };
}

(async () => {
  const server = net.createServer({ pauseOnConnect: true }, serve);
  server.on('error', (e) => console.log('server error', e.message));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const bytes = MB * 1048576;
  console.log(`secure channel over loopback, ${MB} MB per test`);
  for (const chunk of [1024 * 1024, 64 * 1024, 16 * 1024, 1024]) {
    const n = chunk < 16384 ? Math.min(bytes, 32 * 1048576) : bytes;
    const up = await upload(port, n, chunk);
    const down = await download(port, n, chunk);
    const ec = await echo(port, n, chunk);
    console.log(`chunk ${String(chunk / 1024).padStart(4)} KB: up ${rate(n, up.ms)} (sender queued max ${(up.maxQueued / 1048576).toFixed(1)} MB), ` +
      `down ${rate(n, down.ms)}, echo ${rate(n, ec.ms)}`);
  }
  const slow = await slowReader(port, Math.min(bytes, 64 * 1048576));
  console.log(`paused reader: ${(slow.queued / 1048576).toFixed(1)} MB buffered at the receiver while paused, then ${rate(Math.min(bytes, 64 * 1048576), slow.ms)}`);
  server.close();
  process.exit(0);
})().catch((e) => {
  console.log('BENCH FAIL', e.stack);
  process.exit(1);
});
