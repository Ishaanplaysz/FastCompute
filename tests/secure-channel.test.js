'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const { once } = require('node:events');
const { secureConnect, secureAccept, sendStatus, readStatus } = require('../engine/net/secure-channel');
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

test('tampered traffic is detected', async () => {
  const host = identity();
  const renter = identity();
  let hostStream;
  const server = await listen(async (socket) => {
    hostStream = await secureAccept(socket, { identity: host, authorize: async () => true });
    sendStatus(hostStream, { ok: true });
  });
  // a man in the middle that flips one bit of the first post-handshake frame from the renter
  let flipped = false;
  let renterBytes = 0;
  const mitm = await listen((client) => {
    const upstream = track(net.connect(server.address().port, '127.0.0.1'));
    client.resume();
    upstream.on('data', (d) => client.write(d));
    client.on('data', (d) => {
      renterBytes += d.length;
      if (!flipped && renterBytes > 2000) {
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
    stream.write(crypto.randomBytes(5000));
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
