'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const { secureConnect, secureAccept, sendStatus, readStatus } = require('../engine/net/secure-channel');
const { newDeviceKey } = require('../engine/identity');
const { GpuHost } = require('../engine/gpu/host-gpu');
const { GpuClient } = require('../engine/gpu/client');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function identity() {
  const k = newDeviceKey();
  return { publicKey: k.public, privateKey: crypto.createPrivateKey(k.private) };
}

const open = new Set();
const servers = new Set();
function track(socket) {
  open.add(socket);
  socket.on('close', () => open.delete(socket));
  return socket;
}
test.afterEach(() => {
  for (const s of open) s.destroy();
});
test.after(() => {
  for (const s of servers) s.close();
});

// A loopback "host computer": every accepted tunnel goes to onTunnel(stream, purpose) after {ok:true}.
async function startHost(onTunnel) {
  const host = identity();
  const renter = identity();
  const server = net.createServer({ pauseOnConnect: true }, async (socket) => {
    track(socket);
    try {
      const stream = await secureAccept(socket, {
        identity: host,
        authorize: async (peer, purpose) => (peer === renter.publicKey && purpose.kind === 'gpu') || 'not your rental',
      });
      sendStatus(stream, { ok: true });
      onTunnel(stream, stream.purpose);
    } catch {
      socket.destroy();
    }
  });
  servers.add(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const purposes = [];
  const openTunnel = async (rental, purpose) => {
    purposes.push(purpose);
    const socket = track(net.connect(server.address().port, '127.0.0.1'));
    socket.on('error', () => {});
    await new Promise((resolve) => socket.once('connect', resolve));
    const stream = await secureConnect(socket, { identity: renter, expectedPeer: host.publicKey, purpose });
    const status = await readStatus(stream);
    if (!status.ok) throw new Error(status.message);
    return stream;
  };
  return { openTunnel, purposes };
}

function fakeBridge(handler) {
  const jobs = [];
  return { jobs, gpuRun: async (job) => { jobs.push(job); return handler(job); } };
}

async function hostWith(bridge) {
  const logs = [];
  const gpu = new GpuHost({ bridge, log: (m) => logs.push(m) });
  const busy = [];
  gpu.on('busy', (b) => busy.push(b));
  const { openTunnel, purposes } = await startHost((stream, purpose) => gpu.handle(stream, { rentalId: purpose.rental }));
  const clientLogs = [];
  return { gpu, busy, purposes, logs, clientLogs, client: new GpuClient({ openTunnel, log: (m) => clientLogs.push(m) }), openTunnel };
}

const rental = { rental_id: 'r-1', epoch: 2 };

test('a renter runs both demos on a host and the GPU time is billed', async () => {
  const bridge = fakeBridge(async (job) => {
    await sleep(60);
    return job.demo === 'fractal'
      ? { image: PNG, text: 'Drew a 768×768 fractal', gpuSeconds: 0.05 }
      : { text: 'Your GPU did 900 billion math steps per second', gpuSeconds: 30 }; // more than it really took
  });
  const { gpu, busy, purposes, logs, clientLogs, client } = await hostWith(bridge);

  const fractal = await client.run(rental, 'fractal');
  assert.deepEqual(fractal, { image: PNG, text: 'Drew a 768×768 fractal', gpuSeconds: 0.05 });
  const speed = await client.run(rental, 'speedtest');
  assert.equal(speed.text, 'Your GPU did 900 billion math steps per second');
  assert.ok(speed.gpuSeconds >= 0.05 && speed.gpuSeconds < 1, `billed ${speed.gpuSeconds}`);
  assert.equal(speed.image, undefined);

  assert.deepEqual(bridge.jobs, [{ demo: 'fractal' }, { demo: 'speedtest' }]);
  assert.deepEqual(purposes[0], { kind: 'gpu', rental: 'r-1', epoch: 2 });
  assert.ok(Math.abs(gpu.secondsFor('r-1') - (0.05 + speed.gpuSeconds)) < 1e-9);
  assert.equal(gpu.secondsFor('someone-else'), 0);
  assert.deepEqual(busy, [true, false, true, false]);
  assert.equal(gpu.busy, false);
  // both sides hang up cleanly
  await sleep(100);
  assert.deepEqual(logs.filter((m) => m.startsWith('gpu tunnel')), []);
  assert.deepEqual(clientLogs, []);
});

test('the host refuses bad requests without touching the GPU', async () => {
  const bridge = fakeBridge(() => assert.fail('the GPU must not run'));
  const { gpu, openTunnel, client } = await hostWith(bridge);
  const ask = async (raw) => {
    const stream = await openTunnel(rental, { kind: 'gpu', rental: 'r-1', epoch: 2 });
    stream.on('error', () => {});
    stream.write(raw);
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
  assert.equal((await ask('{"v":1,"demo":"bitcoin-miner"}\n')).error, 'Unknown GPU job.');
  assert.equal((await ask('{"v":1,"demo":"fractal","size":100000}\n')).error, 'Bad GPU request.');
  assert.equal((await ask('{"v":7,"demo":"fractal"}\n')).ok, false);
  assert.equal((await ask(`${'x'.repeat(5000)}\n`)).error, 'message too large');
  await assert.rejects(client.run(rental, 'rm -rf'), /Unknown GPU job/);
  assert.equal(bridge.jobs.length, 0);
  assert.equal(gpu.secondsFor('r-1'), 0);
});

test('GPU failures reach the renter and are not billed', async () => {
  const bridge = fakeBridge(async () => {
    throw new Error('The GPU took too long and was stopped.');
  });
  const { gpu, client } = await hostWith(bridge);
  await assert.rejects(client.run(rental, 'fractal'), /took too long/);
  assert.equal(gpu.secondsFor('r-1'), 0);
  assert.equal(gpu.busy, false);
});

test('one job at a time per rental', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const bridge = fakeBridge(async () => {
    await gate;
    return { text: 'fast', gpuSeconds: 0.01 };
  });
  const { gpu, client } = await hostWith(bridge);
  const first = client.run(rental, 'speedtest');
  while (!gpu.busy) await sleep(5);
  await assert.rejects(client.run(rental, 'speedtest'), (e) => /still running/.test(e.message) && e.retry === true);
  release();
  assert.equal((await first).text, 'fast');
  assert.equal(bridge.jobs.length, 1);
});

test('the renter rejects a bad answer from a host', async () => {
  const { openTunnel } = await startHost((stream) => {
    stream.on('error', () => {});
    stream.once('readable', () => {
      stream.end(`${JSON.stringify({ ok: true, result: { image: 'data:text/html;base64,PHNjcmlwdD4=', text: 'hi', gpuSeconds: 1 } })}\n`);
    });
  });
  await assert.rejects(new GpuClient({ openTunnel }).run(rental, 'fractal'), /bad picture/);

  const silent = await startHost((stream) => stream.on('error', () => {}));
  await assert.rejects(new GpuClient({ openTunnel: silent.openTunnel, timeoutMs: 300 }).run(rental, 'speedtest'), /did not answer/);
});

test('a slow answer that keeps arriving is not cut off, but there is a total limit', async () => {
  const answer = Buffer.from(`${JSON.stringify({ ok: true, result: { text: 'slow but sure', gpuSeconds: 0.5 } })}\n`);
  const { openTunnel } = await startHost((stream) => {
    stream.on('error', () => {});
    stream.once('readable', async () => {
      const piece = Math.ceil(answer.length / 8);
      for (let i = 0; i < answer.length && !stream.destroyed; i += piece) {
        stream.write(answer.subarray(i, i + piece));
        await sleep(100);
      }
      if (!stream.destroyed) stream.end();
    });
  });
  const r = await new GpuClient({ openTunnel, timeoutMs: 600 }).run(rental, 'speedtest');
  assert.equal(r.text, 'slow but sure');
  await assert.rejects(new GpuClient({ openTunnel, timeoutMs: 600, maxMs: 450 }).run(rental, 'speedtest'), /did not answer/);
});
