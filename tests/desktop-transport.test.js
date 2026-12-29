'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { duplexPair } = require('node:stream');
const { Client, Server } = require('ssh2');
const { newDeviceKey, newSshKey } = require('../engine/identity');
const { RelayStream } = require('../engine/net/relay');
const { secureConnect, secureAccept } = require('../engine/net/secure-channel');

function identity() {
  const key = newDeviceKey();
  return { publicKey: key.public, privateKey: crypto.createPrivateKey(key.private) };
}

// No WebRTC, Tor or network sockets: exercise the Direct message adapter and the
// ordered byte stream used with Tor. Count secure-channel bytes, not link headers.
function directPair() {
  const host = new RelayStream({ send: (f) => setImmediate(() => renter.onFrame(f)), close() {} });
  const renter = new RelayStream({ send: (f) => setImmediate(() => host.onFrame(f)), close() {} });
  return [host, renter];
}

for (const [path, pair] of [['Direct adapter', directPair], ['Tor byte stream', duplexPair]]) {
  test(`${path}: the first desktop SSH packet need not wait for the whole burst`, { timeout: 5000 }, async (t) => {
    const [a, b] = pair();
    const hostId = identity(), renterId = identity();
    const purpose = { kind: 'ssh', os: 'ubuntu2604', rental: 'fixture' };
    const [host, renter] = await Promise.all([
      secureAccept(a, { identity: hostId, authorize: (peer) => peer === renterId.publicKey }),
      secureConnect(b, { identity: renterId, expectedPeer: hostId.publicKey, purpose }),
    ]);
    const client = new Client();
    t.after(() => {
      client.destroy();
      renter.destroy();
      host.destroy();
    });
    let screen;
    const guest = new Server({ hostKeys: [newSshKey('test').private] }, (conn) => {
      conn.on('authentication', (ctx) => ctx.accept());
      conn.on('tcpip', (accept) => { screen = accept(); });
    });
    guest.injectSocket(host);
    const ready = once(client, 'ready');
    client.connect({ sock: renter, username: 'fc' });
    await ready;
    const viewer = await new Promise((resolve, reject) => {
      client.forwardOut('127.0.0.1', 0, '127.0.0.1', 5901, (err, ch) => err ? reject(err) : resolve(ch));
    });

    let wire = 0, first = 0, received = 0;
    const burst = crypto.randomBytes(64 * 1024);
    b.prependListener('data', (chunk) => { wire += chunk.length; });
    const done = new Promise((resolve, reject) => {
      const parts = [];
      viewer.on('error', reject);
      viewer.on('data', (d) => {
        parts.push(d);
        received += d.length;
        if (!first && received >= 32 * 1024) first = wire;
        if (received >= burst.length) resolve(Buffer.concat(parts));
      });
    });
    // Model adjacent SSH packets arriving together from the guest's TCP socket.
    host.cork();
    screen.write(burst);
    host.uncork();
    assert.ok((await done).equals(burst));
    // A deterministic delay model, not a measurement of WebRTC or Tor latency.
    const ms = (bytes) => (bytes * 8 / 10000).toFixed(2);
    t.diagnostic(`to first 32 KiB / full burst: ${first} / ${wire} secure bytes, ` +
      `${ms(first)} / ${ms(wire)} ms serialization at 10 Mbit/s`);
    assert.ok(first > 0 && first < 40 * 1024, `first 32 KiB held for ${first} bytes`);
  });
}
