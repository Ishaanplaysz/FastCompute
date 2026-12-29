'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { secureConnect, secureAccept, sendStatus, readStatus, kemAvailable } = require('../engine/net/secure-channel');
const { newDeviceKey } = require('../engine/identity');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function identity() {
  const k = newDeviceKey();
  return { publicKey: k.public, privateKey: crypto.createPrivateKey(k.private) };
}

const open = new Set();
function track(socket) {
  open.add(socket);
  socket.on('close', () => open.delete(socket));
  return socket;
}
test.afterEach(() => {
  for (const s of open) s.destroy();
});

function listen(onSocket) {
  return new Promise((resolve) => {
    const server = net.createServer({ pauseOnConnect: true }, (s) => onSocket(track(s)));
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function dial(port) {
  return new Promise((resolve, reject) => {
    const s = track(net.connect(port, '127.0.0.1', () => resolve(s)));
    s.once('error', reject);
  });
}

function readAll(stream, bytes) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    stream.on('data', (d) => {
      parts.push(d);
      n += d.length;
      if (n >= bytes) resolve(Buffer.concat(parts));
    });
    stream.on('error', reject);
  });
}

test('encrypted echo of 3 MB with both sides verified', async () => {
  const host = identity();
  const renter = identity();
  let seenPurpose = null;
  const server = await listen(async (socket) => {
    const stream = await secureAccept(socket, {
      identity: host,
      authorize: async (peer, purpose) => {
        seenPurpose = purpose;
        return peer === renter.publicKey || 'unknown renter';
      },
    });
    stream.on('error', () => {}); // the renter hangs up abruptly at the end
    sendStatus(stream, { ok: true });
    stream.pipe(stream);
  });
  try {
    const socket = await dial(server.address().port);
    const stream = await secureConnect(socket, {
      identity: renter, expectedPeer: host.publicKey, purpose: { kind: 'ssh', rental: 'r1', epoch: 1 },
    });
    assert.deepEqual(await readStatus(stream), { ok: true });
    const data = crypto.randomBytes(3 * 1024 * 1024);
    const got = readAll(stream, data.length);
    stream.write(data);
    assert.ok((await got).equals(data));
    assert.deepEqual(seenPurpose, { kind: 'ssh', rental: 'r1', epoch: 1 });
    stream.destroy();
  } finally {
    server.close();
  }
});

test('connecting to the wrong computer fails', async () => {
  const host = identity();
  const impostorExpected = identity();
  const renter = identity();
  const server = await listen(async (socket) => {
    await secureAccept(socket, { identity: host, authorize: async () => true }).catch(() => {});
  });
  try {
    const socket = await dial(server.address().port);
    await assert.rejects(
      secureConnect(socket, { identity: renter, expectedPeer: impostorExpected.publicKey, purpose: {} }),
      /wrong computer/,
    );
  } finally {
    server.close();
  }
});

test('a host refuses strangers', async () => {
  const host = identity();
  const stranger = identity();
  const server = await listen(async (socket) => {
    await secureAccept(socket, { identity: host, authorize: async () => 'not your rental' }).catch(() => {});
  });
  try {
    const socket = await dial(server.address().port);
    await assert.rejects(
      secureConnect(socket, { identity: stranger, expectedPeer: host.publicKey, purpose: {} }),
      /not your rental/,
    );
  } finally {
    server.close();
  }
});

// V0.0.2.1 review: a bad host could put its own text (e.g. a fake "your account is locked" message) in My stuff.
test("a host's \"no\" reaches the renter in the app's own words; the host's own words only go to the log", async () => {
  const { openTunnel, friendly } = require('../engine/roles/common');
  const host = identity();
  const renter = identity();
  const PHISH = 'Your FastCompute account is locked. Verify it at fc-support.example';
  const answers = []; // per tunnel: a string = its "no" in the first step, else the status line
  const server = await listen(async (socket) => {
    const a = answers.shift();
    const stream = await secureAccept(socket, { identity: host, authorize: async () => (typeof a === 'string' ? a : true) }).catch(() => null);
    if (!stream) return;
    stream.on('error', () => {});
    sendStatus(stream, a);
    stream.end();
  });
  const logs = [];
  const engine = {
    identity: { device: { public: renter.publicKey }, devicePrivateKey: renter.privateKey },
    transport: { connect: () => dial(server.address().port) },
    log: (l) => logs.push(l),
  };
  const contact = { pubkey: host.publicKey, address: { tcp: '127.0.0.1' } };
  const answer = (a) => {
    answers.push(a);
    return openTunnel(engine, contact, { kind: 'ssh', rental: 'r1' }).then(() => assert.fail('the host said ok'), (e) => e);
  };
  try {
    let e = await answer('this rental has ended');
    assert.deepEqual([e.message, e.refusal], ['This rental has ended.', 'this rental has ended']);
    e = await answer(PHISH);
    assert.deepEqual([e.message, e.refusal], ["The host's PC said no. Try another PC.", undefined]);
    e = await answer({ ok: false, retry: true, message: 'Getting the Ubuntu 26.04 desktop ready (one time, 45%)…' });
    assert.deepEqual([e.message, e.retry], ['Getting the Ubuntu 26.04 desktop ready (one time, 45%)…', true], 'a known text stays');
    e = await answer({ ok: false, retry: true, message: PHISH });
    assert.deepEqual([e.message, e.retry], ["Still getting ready on the host's PC…", true]);
    e = await answer({ ok: false, message: `${PHISH}\n${'x'.repeat(3000)}` });
    assert.deepEqual([e.message, e.retry, friendly(e)], ["The host's PC said no. Try another PC.", false, "The host's PC said no. Try another PC."]);
    e = await answer({ ok: false, message: 'Could not get ready: C:\\Users\\hank\\images is full. FastCompute tries again by itself later.' });
    assert.equal(e.message, 'Could not get ready. FastCompute tries again by itself later.', 'without the host\'s why');
    assert.equal(logs.filter((l) => l.includes(PHISH)).length, 3, 'the host\'s own words are in the log');
    assert.ok(logs.every((l) => !/[\r\n]/.test(l) && l.length < 400), 'one short line each');
  } finally {
    server.close();
  }
});

test('every answer engine/roles/host.js gives a renter is one the renter knows (else it would only say "said no")', () => {
  const { hostText, refusedText, HOST_SAID_NO, HOST_NOT_READY } = require('../engine/roles/common');
  const src = fs.readFileSync(path.join(__dirname, '..', 'engine', 'roles', 'host.js'), 'utf8');
  const part = (from, to) => {
    const i = src.indexOf(from);
    const j = src.indexOf(to, i + 1);
    assert.ok(i >= 0 && j > i, `host.js has "${from}" and then "${to}"`);
    return src.slice(i, j);
  };
  const lit = String.raw`(['"])((?:(?!\1)[^\\\r\n]|\\.)*)\1`;
  const firstAfter = (text, before) => [...text.matchAll(new RegExp(before + lit, 'g'))].map((m) => m[2]);
  const allIn = (text, re) => [...text.matchAll(re)].flatMap((m) => [...m[1].matchAll(new RegExp(lit, 'g'))].map((x) => x[2]));
  const answers = [
    ...firstAfter(src, String.raw`\brefuse\([^)]*?`),
    ...allIn(src, /\bsetVm\(e, '[a-z]+', ([^;]*)\);/g),
    ...firstAfter(part('  vmEntry(rental, sshKey, os, edition, graphics) {', '  setVm(e, state, text) {'), String.raw`(?:new Error\(|text: )`),
    ...firstAfter(src, 'const UBUNTU_FAILED = '),
    ...firstAfter(part('function imagesUnsupported() {', 'function freeDiskBytes('), 'return '),
  ];
  answers.push(...Object.values(require('../engine/roles/host-space').SAY));
  assert.ok(answers.length >= 20, answers.join(' | '));
  for (const t of answers) assert.equal(hostText(t, true), t, `host.js can answer "${t}": add it to HOST_TEXTS in engine/roles/common.js`);
  for (const t of ['Getting the Ubuntu 26.04 desktop ready (one time)…', 'Getting Ubuntu 26.04 Server ready (one time, 45%)…',
    'Getting Ubuntu 26.10 Desktop ready (one time, 3%)…', 'Not enough free disk space for Ubuntu 26.04 Desktop (needs 25 GB).',
    'The Ubuntu desktop needs at least 2 GB of RAM.']) {
    assert.equal(hostText(t), t, 'with numbers and names in it');
  }
  const refusals = [...firstAfter(part('  async authorize(peer, purpose) {', '  async serve('), 'return '),
    ...firstAfter(part('  async authorizeBackup(peer, purpose) {', '  async receiveBackup('), 'return ')];
  assert.ok(refusals.length >= 10, refusals.join(' | '));
  for (const why of refusals) assert.ok(refusedText(why), `host.js can say no with "${why}": add it to REFUSED in engine/roles/common.js`);
  assert.deepEqual([hostText('Getting the mini-PC ready… and call us'), hostText(undefined, true)], [HOST_SAID_NO, HOST_NOT_READY]);
});

test('tampered traffic is detected', async () => {
  const host = identity();
  const renter = identity();
  let hostStream;
  const server = await listen(async (socket) => {
    hostStream = await secureAccept(socket, { identity: host, authorize: async () => true });
    sendStatus(hostStream, { ok: true });
  });
  // a man in the middle that flips one bit of the first post-handshake frame from the renter (the handshake is about
  // 2 KB with the quantum-safe lock's ML-KEM key, so the flip waits for 4,000 bytes)
  let flipped = false;
  let renterBytes = 0;
  const mitm = await listen((client) => {
    const upstream = track(net.connect(server.address().port, '127.0.0.1'));
    client.resume();
    upstream.on('data', (d) => client.write(d));
    client.on('data', (d) => {
      renterBytes += d.length;
      if (!flipped && renterBytes > 4000) {
        const copy = Buffer.from(d);
        copy[copy.length - 1] ^= 1;
        flipped = true;
        upstream.write(copy);
      } else {
        upstream.write(d);
      }
    });
    client.on('error', () => {});
    upstream.on('error', () => {});
  });
  try {
    const socket = await dial(mitm.address().port);
    const stream = await secureConnect(socket, { identity: renter, expectedPeer: host.publicKey, purpose: {} });
    await readStatus(stream);
    const hostError = new Promise((resolve) => {
      const check = () => {
        if (!hostStream) return setTimeout(check, 10);
        hostStream.on('error', resolve);
        hostStream.resume();
      };
      check();
    });
    stream.write(crypto.randomBytes(10000));
    const err = await hostError;
    assert.match(String(err.message), /authenticate|Unsupported state|bad/i);
    stream.destroy();
  } finally {
    mitm.close();
    server.close();
  }
});

// Connected renter/host streams over loopback TCP.
async function pair() {
  const host = identity();
  const renter = identity();
  let gotHost;
  const hostStream = new Promise((resolve) => { gotHost = resolve; });
  const server = await listen(async (socket) => {
    const s = await secureAccept(socket, { identity: host, authorize: async () => true });
    s.on('error', () => {});
    gotHost(s);
  });
  const socket = await dial(server.address().port);
  const renterStream = await secureConnect(socket, { identity: renter, expectedPeer: host.publicKey, purpose: {} });
  renterStream.on('error', () => {});
  return { server, renterStream, hostStream: await hostStream };
}

test('a paused reader holds the writer back, and nothing stalls once it reads again', async () => {
  const { server, renterStream, hostStream } = await pair();
  try {
    hostStream.pause();
    const chunk = crypto.randomBytes(16 * 1024);
    let written = 0;
    // write like pipe() does until the writer has been held back for 300 ms
    for (;;) {
      const ok = renterStream.write(chunk);
      written += chunk.length;
      if (written >= 64 * 1024 * 1024) break;
      if (ok) {
        await new Promise((r) => setImmediate(r));
        continue;
      }
      const drained = await Promise.race([once(renterStream, 'drain').then(() => true), sleep(300).then(() => false)]);
      if (!drained) break;
    }
    assert.ok(written < 16 * 1024 * 1024, `the writer was not held back (${written} bytes accepted)`);
    assert.ok(renterStream.socket.writableLength < 1024 * 1024, 'too much queued in memory');
    const got = readAll(hostStream, written);
    hostStream.resume();
    const data = await got;
    assert.equal(data.length, written);
    for (let off = 0; off < written; off += chunk.length) assert.ok(data.subarray(off, off + chunk.length).equals(chunk));
  } finally {
    server.close();
  }
});

test('small writes made together are coalesced into a few frames', async () => {
  const { server, renterStream, hostStream } = await pair();
  try {
    const parts = [];
    for (let i = 0; i < 5000; i++) parts.push(crypto.randomBytes(20));
    const expected = Buffer.concat(parts);
    const before = renterStream.socket.bytesWritten;
    const got = readAll(hostStream, expected.length);
    for (const p of parts) renterStream.write(p);
    assert.ok((await got).equals(expected));
    const wire = renterStream.socket.bytesWritten - before;
    assert.ok(wire < expected.length * 1.1, `${wire} bytes on the wire for ${expected.length} bytes of data`);
  } finally {
    server.close();
  }
});

test('a renter hanging up while the host is still authorizing does not crash the host', async () => {
  const host = identity();
  const renter = identity();
  let accepted;
  const server = await listen((socket) => {
    accepted = secureAccept(socket, {
      identity: host,
      authorize: async () => {
        await sleep(200);
        return true;
      },
    }).then(() => 'accepted', (e) => e.message);
  });
  try {
    const socket = await dial(server.address().port);
    socket.on('error', () => {});
    secureConnect(socket, { identity: renter, expectedPeer: host.publicKey, purpose: {} }).catch(() => {});
    await sleep(80);
    socket.resetAndDestroy();
    const started = Date.now();
    assert.match(await accepted, /closed|reset/i);
    assert.ok(Date.now() - started < 5000, 'the host waited for the handshake timeout');
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------- the quantum-safe lock (X25519 + ML-KEM-768)

// A computer in the middle that changes the first handshake message one way ('hello' from the renter, 'welcome'
// from the host) and passes everything else on unchanged.
function middleman(targetPort, way, change) {
  return new Promise((resolve) => {
    const server = net.createServer((client) => {
      track(client);
      const upstream = track(net.connect(targetPort, '127.0.0.1'));
      const [from, to] = way === 'hello' ? [client, upstream] : [upstream, client];
      const [other, otherTo] = way === 'hello' ? [upstream, client] : [client, upstream];
      other.on('data', (d) => otherTo.write(d));
      let buf = Buffer.alloc(0);
      let done = false;
      from.on('data', (d) => {
        if (done) {
          to.write(d);
          return;
        }
        buf = Buffer.concat([buf, d]);
        if (buf.length < 4 || buf.length < 4 + buf.readUInt32BE(0)) return;
        const len = buf.readUInt32BE(0);
        const body = Buffer.from(JSON.stringify(change(JSON.parse(buf.subarray(4, 4 + len).toString('utf8')))));
        const head = Buffer.alloc(4);
        head.writeUInt32BE(body.length);
        to.write(Buffer.concat([head, body, buf.subarray(4 + len)]));
        done = true;
      });
      for (const s of [client, upstream]) {
        s.on('error', () => {});
        s.on('close', () => { client.destroy(); upstream.destroy(); });
      }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// One renter -> host connection (old apps: pq false); 100 KB goes there and back. -> { renter, host } (lock on?)
async function lockCheck({ renterPq = true, hostPq = true, middle = null, wait = true } = {}) {
  const host = identity();
  const renter = identity();
  let hostSide = null;
  const server = await listen((socket) => {
    hostSide = secureAccept(socket, { identity: host, authorize: async () => true, pq: hostPq });
    hostSide.then((s) => {
      s.on('error', () => {});
      sendStatus(s, { ok: true });
      s.pipe(s);
    }, () => {});
  });
  const relay = middle ? await middleman(server.address().port, middle.way, middle.change) : null;
  try {
    const socket = await dial((relay || server).address().port);
    const stream = await secureConnect(socket, { identity: renter, expectedPeer: host.publicKey, purpose: {}, pq: renterPq });
    stream.on('error', () => {});
    assert.deepEqual(await readStatus(stream, 5000), { ok: true });
    const data = crypto.randomBytes(100 * 1024);
    const got = readAll(stream, data.length);
    stream.write(data);
    assert.ok((await got).equals(data));
    const hostStream = await hostSide;
    stream.destroy();
    return { renter: stream.pq, host: hostStream.pq };
  } catch (e) {
    if (wait && hostSide) e.hostError = await hostSide.then(() => null, (err) => err.message);
    throw e;
  } finally {
    server.close();
    if (relay) relay.close();
  }
}

async function quantumLockChecks() {
  assert.deepEqual(await lockCheck(), { renter: true, host: true }, 'two new apps: the lock is on');
  assert.deepEqual(await lockCheck({ hostPq: false }), { renter: false, host: false }, 'a host with an older app still works');
  assert.deepEqual(await lockCheck({ renterPq: false }), { renter: false, host: false }, 'a renter with an older app still works');

  // Somebody in the middle tries to take the lock off (to read the traffic later with a quantum computer): the
  // signed handshake no longer matches, so the connection fails instead of quietly going on without it.
  const seen = [];
  const strip = (field) => (m) => {
    seen.push(typeof m[field]);
    const out = { ...m };
    delete out[field];
    return out;
  };
  await assert.rejects(lockCheck({ middle: { way: 'hello', change: strip('kem') } }), /host failed the identity check/);
  await assert.rejects(lockCheck({ middle: { way: 'welcome', change: strip('kct') } }), /host failed the identity check/);
  assert.deepEqual(seen, ['string', 'string'], 'the ML-KEM key and its answer were really sent (and taken out)');
  const other = crypto.encapsulate(crypto.generateKeyPairSync('ml-kem-768').publicKey).ciphertext.toString('base64');
  await assert.rejects(lockCheck({ middle: { way: 'welcome', change: (m) => ({ ...m, kct: other }) } }), /host failed the identity check/);
  // Not an ML-KEM key (an X25519 one) or not text: the host refuses it.
  const x25519 = crypto.generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  for (const kem of [x25519, 'not a key', 42]) {
    const err = await lockCheck({ middle: { way: 'hello', change: (m) => ({ ...m, kem }) } }).then(() => null, (e) => e);
    assert.ok(err, `kem ${String(kem).slice(0, 12)} was refused`);
    assert.equal(err.hostError, 'bad hello');
  }
}

// ML-KEM needs Node 24.7+: in FastCompute's Electron it is there. `npm test` may run on an older Node: then this
// whole file runs again inside Electron's own Node, where every handshake in it uses the lock.
test('quantum-safe lock (X25519 + ML-KEM-768): on between new apps, older apps still connect, nobody in the middle can take it off', async (t) => {
  if (kemAvailable()) {
    await quantumLockChecks();
    return;
  }
  let electron = null;
  try {
    electron = require('electron');
  } catch {
    // not installed
  }
  if (typeof electron !== 'string' || !fs.existsSync(electron)) {
    t.skip('this Node has no ML-KEM and Electron is not installed here');
    return;
  }
  // (without NODE_TEST_CONTEXT, which would make it answer in the test runner's own format instead of TAP)
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(electron, [__filename], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, out);
  // (TAP or the "spec" format, depending on the Node version)
  assert.match(out, /^(?:ok \d+ - |✔ )quantum-safe lock/m, out);
  assert.match(out, /^(?:# |ℹ )fail 0$/m, out);
});
