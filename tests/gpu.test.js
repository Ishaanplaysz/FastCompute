'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');
const { performance } = require('node:perf_hooks');
const { duplexPair } = require('node:stream');
const { secureConnect, secureAccept, sendStatus, readStatus } = require('../engine/net/secure-channel');
const { newDeviceKey } = require('../engine/identity');
const { GpuHost } = require('../engine/gpu/host-gpu');
const { GpuClient } = require('../engine/gpu/client');
const { JOB_LIMITS, GPU_STOPPED, checkJob } = require('../engine/gpu/protocol');
const { sampleScene } = require('../engine/gpu/blender');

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
  return { jobs, gpuRun: async (job, ...route) => { jobs.push(job); return handler(job, ...route); } };
}

async function hostWith(bridge, options = {}) {
  const logs = [];
  const gpu = new GpuHost({ bridge, log: (m) => logs.push(m), ...options });
  const busy = [];
  gpu.on('busy', (b) => busy.push(b));
  const { openTunnel, purposes } = await startHost((stream, purpose) => gpu.handle(stream, {
    rentalId: purpose.rental, renterId: options.renterOf?.(purpose.rental), canRender: options.canRender,
    unit: options.unitOf?.(purpose.rental), canRun: options.canRun,
  }));
  const clientLogs = [];
  return { gpu, busy, purposes, logs, clientLogs, client: new GpuClient({ openTunnel, log: (m) => clientLogs.push(m) }), openTunnel };
}

const rental = { rental_id: 'r-1', epoch: 2 };
const EXTRA = 'a0123456789abcdef';

test('a Blender tunnel sends only a checked mesh to the opted-in backend and bills a valid 512px result', async () => {
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAAIAAQAAAADcA+lXAAAANklEQVR4nO3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB8G4IAAAHSeInwAAAAAElFTkSuQmCC';
  const device = { backend: 'CUDA', id: 'simulated-card', name: 'Local GPU' };
  let allowed = true, output = image;
  const calls = [];
  const { gpu, client, purposes } = await hostWith(null, {
    unitOf: (id) => id === 'r-2' ? EXTRA : '',
    canRender: () => allowed,
    render: async (scene, selected) => {
      calls.push(selected);
      assert.deepEqual(scene, sampleScene());
      await sleep(25);
      return { device, image: output, text: 'local details', gpuSeconds: 0.01 };
    },
  });
  const run = (scene = sampleScene()) => client.runBlender({ ...rental, blender: 'CUDA' }, 'CUDA', scene);
  await assert.rejects(run(), /not sharing/);
  await assert.rejects(gpu.enableBlender('ONEAPI'), /did not confirm/);
  await gpu.enableBlender('CUDA');
  assert.equal(gpu.secondsFor('r-1'), 0, 'the local probe is free');
  await assert.rejects(client.runBlender({ ...rental, rental_id: 'r-2', blender: 'CUDA' }, 'CUDA', sampleScene()), /not sharing/);
  const bad = sampleScene();
  bad.writeFloatLE(Infinity, 8);
  const before = purposes.length;
  await assert.rejects(run(bad), /invalid positions/);
  await assert.rejects(run(Buffer.alloc(4 + 8193 * 48)), /triangles/);
  assert.equal(purposes.length, before);
  allowed = false;
  await assert.rejects(run(), /not sharing/);
  allowed = true;
  output = PNG;
  await assert.rejects(run(), /bad Blender picture|could not finish/);
  assert.equal(gpu.secondsFor('r-1'), 0);
  output = image;
  assert.deepEqual(await run(), { image, gpuSeconds: 0.01, text: 'Blender Cycles (CUDA)' });
  assert.equal(gpu.secondsFor('r-1'), 0.01);
  assert.deepEqual(calls, [{ backend: 'ONEAPI' }, { backend: 'CUDA' }, device, device]);
  gpu.disableBlender();
  await assert.rejects(run(), /not sharing/);
});

test('a cancelled Blender tunnel stops the host worker and releases the GPU without charging', { timeout: 5000 }, async () => {
  const started = Promise.withResolvers(), stopped = Promise.withResolvers();
  const { gpu, client } = await hostWith(null, {
    canRender: () => true,
    render: async (_scene, selected, signal) => {
      if (!selected.id) return { device: { backend: 'ONEAPI', id: 'simulated-card' } };
      started.resolve();
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      stopped.resolve();
      throw new Error('cancelled');
    },
  });
  await gpu.enableBlender('ONEAPI');
  const controller = new AbortController();
  const render = client.runBlender({ ...rental, blender: 'ONEAPI' }, 'ONEAPI', sampleScene(), controller.signal);
  await started.promise;
  assert.equal(gpu.busy, true);
  controller.abort();
  await assert.rejects(render, /preview stopped/);
  await stopped.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gpu.busy, false);
  assert.equal(gpu.secondsFor('r-1'), 0);
  assert.equal(gpu.running.size, 0);
});

test('Blender cancels while connecting and closes a late tunnel without sending the mesh', { timeout: 3000 }, async () => {
  const opening = Promise.withResolvers();
  const client = new GpuClient({ openTunnel: () => opening.promise });
  const controller = new AbortController();
  const pending = client.runBlender({ ...rental, blender: 'CUDA' }, 'CUDA', sampleScene(), controller.signal);
  controller.abort();
  await assert.rejects(pending, /preview stopped/);
  const late = new net.Socket();
  opening.resolve(late);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(late.destroyed, true);
  assert.equal(late.bytesWritten, 0);
});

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
  assert.equal((await ask(`{"v":1,"demo":"speedtest","unit":"${EXTRA}"}\n`)).error, 'Bad GPU request.');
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

test('consecutive GPU jobs start without artificial breaks and bill only their own work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const starts = [];
  const bridge = fakeBridge(() => {
    starts.push(Date.now());
    t.mock.timers.tick(120);
    return { text: 'done', gpuSeconds: starts.length === 1 ? 0.04 : 10 };
  });
  const gpu = new GpuHost({ bridge, getTimePct: () => 50 }); // Even a legacy caller cannot add a delay.
  await gpu.execute('first', 'speedtest');
  await gpu.execute('first', 'speedtest');
  await gpu.execute('second', 'speedtest');
  assert.deepEqual(starts, [0, 120, 240]);
  assert.equal(gpu.secondsFor('first'), 0.16);
  assert.equal(gpu.secondsFor('second'), 0.12);
  gpu.forget('first');
  assert.equal(gpu.secondsFor('first'), 0);
  assert.equal(gpu.busy, false);
});

test('a failed dispatch frees the card immediately without admitting cancelled work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  const bridge = fakeBridge(() => {
    t.mock.timers.tick(6000);
    if (bridge.jobs.length === 1) throw new Error('job failed');
    return { text: 'done', gpuSeconds: 2 };
  });
  const gpu = new GpuHost({ bridge });
  await assert.rejects(gpu.execute('first', 'speedtest', EXTRA), /job failed/);
  await assert.rejects(gpu.execute('cancelled', 'speedtest', EXTRA, () => false), /no longer sharing/);
  assert.equal((await gpu.execute('next', 'speedtest', EXTRA)).text, 'done');
  assert.equal(Date.now(), 12000);
  assert.equal(bridge.jobs.length, 2);
  assert.equal(gpu.secondsFor('first'), 0);
  assert.equal(gpu.secondsFor('cancelled'), 0);
  assert.equal(gpu.secondsFor('next'), 2);
  assert.equal(gpu.running.size, 0);
  assert.equal(gpu.busy, false);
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

// ---------------------------------------------------------------------------- custom jobs

const WGSL = `@group(0) @binding(0) var<storage, read_write> a: array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) { a[g.x] = a[g.x] + 1u; }`;
const MB16 = JOB_LIMITS.maxBufferBytes;
const words = (buf) => new Uint32Array(buf.buffer, buf.byteOffset, buf.length / 4);

// The fake GPU adds 1 to every u32 of every buffer and sends back the ones with read: true.
function addOne(job) {
  const outputs = job.buffers.filter((b) => b.read).map((b) => {
    const w = new Uint32Array(b.size / 4);
    if (b.data) w.set(new Uint32Array(b.data.buffer, b.data.byteOffset, b.size / 4));
    for (let i = 0; i < w.length; i++) w[i] += 1;
    return new Uint8Array(w.buffer);
  });
  return { outputs, text: `Ran your program ${job.passes} times`, gpuSeconds: 0.02 };
}

test('the host routes demos and programs to its selected card without changing default bridge calls', async () => {
  const routes = [];
  const bridge = fakeBridge((job, ...route) => {
    routes.push(route);
    return job.demo ? { text: 'demo', gpuSeconds: 0.01 } : addOne(job);
  });
  const { client, gpu } = await hostWith(bridge, { unitOf: (id) => id === 'r-1' ? EXTRA : '' });
  for (const card of [rental, { ...rental, rental_id: 'r-2' }]) {
    assert.equal((await client.run(card, 'speedtest')).text, 'demo');
    const result = await client.runJob(card, { code: WGSL, workgroups: [1], buffers: [{ size: 4 }] });
    assert.equal(result.outputs[0].readUInt32LE(0), 1);
    assert.ok(gpu.secondsFor(card.rental_id) > 0);
  }
  assert.deepEqual(routes, [[EXTRA], [EXTRA], [], []]);
  assert.deepEqual(bridge.jobs.slice(0, 2), bridge.jobs.slice(2));
});

test('a disabled or malformed card never falls back, and jobs cancelled during work are not billed', async () => {
  let enabled = false, unit = EXTRA;
  const bridge = fakeBridge((job) => {
    enabled = false;
    return job.demo ? { text: 'late result', gpuSeconds: 1 } : addOne(job);
  });
  const { client, gpu } = await hostWith(bridge, { unitOf: () => unit, canRun: () => enabled });
  const demo = () => client.run(rental, 'speedtest');
  const program = () => client.runJob(rental, { code: WGSL, workgroups: [1], buffers: [{ size: 4 }] });
  await assert.rejects(demo(), /no longer sharing/);
  await assert.rejects(program(), /no longer sharing/);
  enabled = true;
  for (const bad of [null, [EXTRA], 'a123', EXTRA.toUpperCase()]) {
    unit = bad;
    await assert.rejects(demo(), /no longer sharing/);
  }
  assert.equal(bridge.jobs.length, 0);
  unit = EXTRA;
  for (const run of [demo, program]) {
    enabled = true;
    await assert.rejects(run(), /no longer sharing/);
    assert.equal(gpu.secondsFor('r-1'), 0);
    assert.equal(gpu.busy, false);
    assert.equal(gpu.running.size, 0);
  }
  assert.equal(bridge.jobs.length, 2);
});

test('distinct cards run together, but a second rental on a busy card must retry', { timeout: 5000 }, async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const bridge = fakeBridge(async (job) => {
    if (!job.demo) return addOne(job);
    started.resolve();
    await release.promise;
    return { text: 'done', gpuSeconds: 0.01 };
  });
  const { client, busy } = await hostWith(bridge, { unitOf: (id) => id === 'r-3' ? 'afedcba9876543210' : EXTRA });
  const run = (id) => client.runJob({ ...rental, rental_id: id }, { code: WGSL, workgroups: [1], buffers: [{ size: 4 }] });
  const first = client.run(rental, 'speedtest');
  await started.promise;
  try {
    await assert.rejects(run('r-2'), { retry: true });
    assert.equal((await run('r-3')).outputs[0].readUInt32LE(0), 1);
    assert.deepEqual(busy, [true]);
  } finally {
    release.resolve();
    await first;
  }
  assert.deepEqual(busy, [true, false]);
  assert.equal((await run('r-2')).outputs[0].readUInt32LE(0), 1);
});

test('uploads share one host limit and recheck the rental before dispatch', { timeout: 5000 }, async () => {
  const bridge = fakeBridge(addOne);
  const gpu = new GpuHost({ bridge });
  let live = true;
  const upload = (rentalId, unit) => {
    const [host, peer] = duplexPair().map(track);
    const done = gpu.handle(host, { rentalId, unit, canRun: () => live });
    const head = { v: 1, job: 'custom', codeBytes: Buffer.byteLength(WGSL), workgroups: [1], passes: 1,
      buffers: [{ size: 4, data: false, read: true }] };
    peer.write(`${JSON.stringify(head)}\n`);
    return { peer, reply: done.then(() => JSON.parse(peer.read().toString())) };
  };
  const pending = [upload('r-1', EXTRA), upload('r-2', 'afedcba9876543210'), upload('r-3', '')];
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gpu.uploads, 3);
  assert.equal((await upload('r-4', 'a1111111111111111').reply).retry, true);
  live = false;
  for (const { peer, reply } of pending) {
    peer.write(WGSL);
    assert.match((await reply).error, /no longer sharing/);
  }
  assert.equal(bridge.jobs.length, 0);
  assert.equal(gpu.uploads, 0);
  assert.equal(gpu.running.size, 0);
});

test('a renter runs a custom GPU program: the bytes go both ways and the GPU time is billed', async () => {
  const bridge = fakeBridge(async (job) => {
    await sleep(30);
    return addOne(job);
  });
  const { gpu, busy, logs, clientLogs, client } = await hostWith(bridge);
  const start = Buffer.alloc(3 * 1024 * 1024); // bigger than a tunnel frame and the send buffer
  start.writeUInt32LE(41, 0);
  start.writeUInt32LE(0xffffffff, 4);
  const r = await client.runJob(rental, {
    code: WGSL,
    workgroups: [64],
    passes: 3,
    buffers: [{ data: start }, { size: 16, read: false }, { size: 8 }],
  });
  assert.equal(r.outputs.length, 2);
  assert.ok(Buffer.isBuffer(r.outputs[0]));
  assert.equal(r.outputs[0].length, start.length);
  assert.equal(r.outputs[0].readUInt32LE(0), 42);
  assert.equal(r.outputs[0].readUInt32LE(4), 0);
  assert.equal(r.outputs[0].readUInt32LE(start.length - 4), 1);
  assert.deepEqual([...words(r.outputs[1])], [1, 1]);
  assert.equal(r.text, 'Ran your program 3 times');
  assert.ok(r.gpuSeconds > 0 && r.gpuSeconds <= 0.02, `billed ${r.gpuSeconds}`);

  const job = bridge.jobs[0];
  assert.equal(job.type, 'custom');
  assert.equal(job.code, WGSL);
  assert.deepEqual(job.workgroups, [64, 1, 1]);
  assert.equal(job.passes, 3);
  assert.deepEqual(job.buffers.map((b) => [b.size, b.read, !!b.data]), [[start.length, true, true], [16, false, false], [8, true, false]]);
  assert.ok(Buffer.from(job.buffers[0].data).equals(start));
  assert.ok(Math.abs(gpu.secondsFor('r-1') - r.gpuSeconds) < 1e-9);
  assert.deepEqual(busy, [true, false]);
  // demos still work on the same host, and both sides hang up cleanly
  bridge.jobs.length = 0;
  const demo = fakeBridge(async () => ({ text: 'demo', gpuSeconds: 0.01 }));
  bridge.gpuRun = demo.gpuRun;
  assert.equal((await client.run(rental, 'speedtest')).text, 'demo');
  await sleep(100);
  assert.deepEqual(logs.filter((m) => m.startsWith('gpu tunnel')), []);
  assert.deepEqual(clientLogs, []);
});

test('a custom job may use the whole 32 MB', async () => {
  const bridge = fakeBridge(addOne);
  const { client } = await hostWith(bridge);
  const r = await client.runJob(rental, { code: WGSL, workgroups: [1], buffers: [{ data: Buffer.alloc(MB16, 7) }, { size: MB16 }] });
  assert.equal(r.outputs[0].length, MB16);
  assert.equal(r.outputs[1].length, MB16);
  const a = words(r.outputs[0]);
  const b = words(r.outputs[1]);
  assert.ok(a.every((w) => w === 0x07070708));
  assert.ok(b.every((w) => w === 1));
});

test('custom job limits give plain errors before anything is sent', async () => {
  const bridge = fakeBridge(() => assert.fail('the GPU must not run'));
  const { client, purposes } = await hostWith(bridge);
  const base = { code: WGSL, workgroups: [1], buffers: [{ size: 4 }] };
  const bad = [
    [{ ...base, buffers: Array.from({ length: 9 }, () => ({ size: 4 })) }, /Your GPU job can use at most 8 buffers\.$/],
    [{ ...base, buffers: [] }, /1 to 8 buffers/],
    [{ ...base, buffers: [{ size: MB16 + 4 }] }, /Buffer 0 must be 4 bytes to 16 MB/],
    [{ ...base, buffers: [{ size: 4 }, { size: 6 }] }, /Buffer 1 .*steps of 4 bytes/],
    [{ ...base, buffers: [{ size: MB16 }, { size: MB16 }, { size: 4 }] }, /together can be at most 32 MB/],
    [{ ...base, buffers: [{ data: Buffer.alloc(8), size: 16 }] }, /exactly as long as its size/],
    [{ ...base, buffers: [{ data: 'hello' }] }, /must be bytes/],
    [{ ...base, buffers: [{}] }, /needs a size or starting data/],
    [{ ...base, buffers: [{ size: 4, read: 'yes' }] }, /read must be true or false/],
    [{ ...base, workgroups: [0] }, /workgroups must be 1 to 3 whole numbers from 1 to 65,535/],
    [{ ...base, workgroups: [65536] }, /workgroups must be/],
    [{ ...base, workgroups: [1, 1, 1, 1] }, /workgroups must be/],
    [{ ...base, workgroups: [2.5] }, /workgroups must be/],
    [{ ...base, workgroups: 64 }, /workgroups must be/],
    [{ ...base, passes: 0 }, /passes must be a whole number from 1 to 1,000\.$/],
    [{ ...base, passes: 1001 }, /passes must be/],
    [{ ...base, code: 'x'.repeat(JOB_LIMITS.maxCodeChars + 1) }, /Your GPU program is too long/],
    [{ ...base, code: '  ' }, /empty/],
    [null, /missing/],
  ];
  for (const [job, message] of bad) {
    assert.throws(() => checkJob(job), message);
    await assert.rejects(client.runJob(rental, job), message);
  }
  assert.equal(purposes.length, 0);
  assert.equal(bridge.jobs.length, 0);

  const data = new Uint8Array(8);
  const clean = checkJob({ code: WGSL, workgroups: [4, 2], buffers: [{ data }, { size: 4, read: false }], other: 1 });
  assert.deepEqual(clean, { code: WGSL, workgroups: [4, 2, 1], passes: 1, buffers: [{ size: 8, read: true, data }, { size: 4, read: false }] });
  assert.deepEqual(JOB_LIMITS, {
    maxBuffers: 8, maxBufferBytes: 16 * 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024, maxCodeChars: 65536, maxWorkgroups: 65535, maxPasses: 1000,
  });
});

test('the host checks a custom job header before it reads or makes room for the bytes', async () => {
  const bridge = fakeBridge(() => assert.fail('the GPU must not run'));
  const { gpu, openTunnel } = await hostWith(bridge);
  // sends only the header: if the host waited for the bytes, this would hang
  const ask = async (over) => {
    const stream = await openTunnel(rental, { kind: 'gpu', rental: 'r-1', epoch: 2 });
    stream.on('error', () => {});
    const head = { v: 1, job: 'custom', codeBytes: 10, workgroups: [1, 1, 1], passes: 1, buffers: [{ size: 4, data: true, read: true }], ...over };
    stream.write(`${JSON.stringify(head)}\n`);
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
  const before = process.memoryUsage().arrayBuffers;
  const big = (n, size) => Array.from({ length: n }, () => ({ size, data: true, read: true }));
  assert.match((await ask({ buffers: big(8, MB16) })).error, /together can be at most 32 MB/); // 128 MB
  assert.match((await ask({ buffers: big(9, 4) })).error, /at most 8 buffers/);
  assert.match((await ask({ buffers: big(1, MB16 * 64) })).error, /16 MB/);
  assert.match((await ask({ codeBytes: 1024 * 1024 * 1024 })).error, /too long/);
  assert.match((await ask({ workgroups: [1, 1, 70000] })).error, /workgroups must be/);
  assert.match((await ask({ passes: 5000 })).error, /passes must be/);
  assert.equal((await ask({ secret: 1 })).error, 'Bad GPU request.');
  assert.equal((await ask({ unit: EXTRA })).error, 'Bad GPU request.');
  assert.equal((await ask({ buffers: [{ size: 4, data: true, read: true, more: 1 }] })).error, 'Bad GPU request.');
  assert.equal((await ask({ buffers: [{ size: 4, data: 1, read: true }] })).error, 'Bad GPU request.');
  assert.equal((await ask({ job: 'bitcoin-miner' })).error, 'Unknown GPU job.');
  assert.match((await ask({ v: 2 })).error, /different FastCompute version/);
  assert.ok(process.memoryUsage().arrayBuffers - before < 64 * 1024 * 1024, 'the host made room for a payload it refused');
  assert.equal(bridge.jobs.length, 0);
  assert.equal(gpu.secondsFor('r-1'), 0);
  assert.equal(gpu.busy, false);
});

test('three graphics card stops lock a rental out of custom jobs for 30 minutes', async () => {
  let now = 1000000;
  let stop = true;
  const bridge = fakeBridge(async (job) => {
    if (job.type !== 'custom') return { text: 'demo ok', gpuSeconds: 0.01 };
    if (stop) throw new Error(GPU_STOPPED);
    return addOne(job);
  });
  const { gpu, client } = await hostWith(bridge, { now: () => now });
  const job = { code: WGSL, workgroups: [1], buffers: [{ size: 4 }] };
  for (let i = 0; i < 3; i++) {
    await assert.rejects(client.runJob(rental, job), (e) => e.message === GPU_STOPPED && !e.retry);
    now += 60 * 1000;
  }
  await assert.rejects(client.runJob(rental, job), /Your programs stopped this graphics card 3 times, so it will not run them for 29 more minutes\./);
  assert.equal(bridge.jobs.length, 3);
  assert.equal(gpu.secondsFor('r-1'), 0);
  // demos and other rentals still work
  assert.equal((await client.run(rental, 'speedtest')).text, 'demo ok');
  stop = false;
  assert.equal((await client.runJob({ rental_id: 'r-2', epoch: 1 }, job)).outputs[0].readUInt32LE(0), 1);
  now += 29 * 60 * 1000;
  assert.equal((await client.runJob(rental, job)).outputs[0].readUInt32LE(0), 1);

  // stops more than 30 minutes apart do not add up
  stop = true;
  await assert.rejects(client.runJob(rental, job), (e) => e.message === GPU_STOPPED);
  await assert.rejects(client.runJob(rental, job), (e) => e.message === GPU_STOPPED);
  now += 31 * 60 * 1000;
  await assert.rejects(client.runJob(rental, job), (e) => e.message === GPU_STOPPED);
  stop = false;
  assert.equal((await client.runJob(rental, job)).outputs.length, 1);
});

test('the 30-minute lock follows the renter: a new rental does not start it over', async () => {
  let now = 1000000;
  const bridge = fakeBridge(async (job) => {
    if (job.type !== 'custom') return { text: 'demo ok', gpuSeconds: 0.01 };
    throw new Error(GPU_STOPPED);
  });
  const renters = { 'r-1': 'mia-key', 'r-3': 'mia-key', 'r-2': 'ben-key' };
  const { gpu, client } = await hostWith(bridge, {
    now: () => now, renterOf: (id) => renters[id], unitOf: (id) => id === 'r-3' ? EXTRA : '',
  });
  const job = { code: WGSL, workgroups: [1], buffers: [{ size: 4 }] };
  await assert.rejects(client.runJob(rental, job), (e) => e.message === GPU_STOPPED);
  await assert.rejects(client.runJob(rental, job), (e) => e.message === GPU_STOPPED);
  gpu.forget('r-1'); // her first rental ended and was settled
  const again = { rental_id: 'r-3', epoch: 1 };
  await assert.rejects(client.runJob(again, job), (e) => e.message === GPU_STOPPED);
  await assert.rejects(client.runJob(again, job), /stopped this graphics card 3 times, so it will not run them for 30 more minutes/);
  gpu.forget('r-3');
  await assert.rejects(client.runJob(rental, job), /3 times/);
  // another renter is not locked out for 30 minutes, only for the PC-wide 2-minute rest after 3 stops in a minute
  const ben = { rental_id: 'r-2', epoch: 1 };
  await assert.rejects(client.runJob(ben, job), /resting after programs stopped it, so it will not run programs for 2 more minutes/);
  now += 2 * 60 * 1000;
  await assert.rejects(client.runJob(ben, job), (e) => e.message === GPU_STOPPED);
  assert.equal(bridge.jobs.length, 4);
});

test('PC-wide: stops by many renters pause custom jobs for everyone (2 min after 3 in a minute, 30 min after 5), kept on disk', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-gpu-stops-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'gpu-stops.json');
  let now = 5000000;
  const bridge = fakeBridge(async (job) => {
    if (job.type !== 'custom') return { text: 'demo ok', gpuSeconds: 0.01 };
    throw new Error(GPU_STOPPED);
  });
  const job = { code: WGSL, workgroups: [1], buffers: [{ size: 4 }] };
  const r = (name) => ({ rental_id: `r-${name}`, epoch: 1 });
  const options = { now: () => now, renterOf: (id) => `key-${id}`, stateFile };
  const first = await hostWith(bridge, options);
  // three different renters (one stop each, so none of them is locked out on their own)
  for (const name of ['a', 'b', 'c']) await assert.rejects(first.client.runJob(r(name), job), (e) => e.message === GPU_STOPPED);
  await assert.rejects(first.client.runJob(r('d'), job), /resting after programs stopped it, so it will not run programs for 2 more minutes\./);
  assert.equal(bridge.jobs.length, 3);
  assert.equal((await first.client.run(r('d'), 'speedtest')).text, 'demo ok'); // demos still run

  // the app restarts: the rest is still on
  const second = await hostWith(bridge, options);
  await assert.rejects(second.client.runJob(r('d'), job), /resting/);
  now += 2 * 60 * 1000;
  await assert.rejects(second.client.runJob(r('d'), job), (e) => e.message === GPU_STOPPED); // 4th stop in 30 min
  now += 5 * 60 * 1000;
  await assert.rejects(second.client.runJob(r('e'), job), (e) => e.message === GPU_STOPPED); // 5th: 30 minutes
  await assert.rejects(second.client.runJob(r('f'), job), /will not run programs for 30 more minutes/);
  now += 30 * 60 * 1000;
  await assert.rejects(second.client.runJob(r('f'), job), (e) => e.message === GPU_STOPPED);
  assert.equal(bridge.jobs.length, 7); // the demo + 6 custom jobs that reached the graphics card

  // a broken or far-future file can't pause the GPU for longer than 30 minutes
  fs.writeFileSync(stateFile, JSON.stringify({ stops: ['x', null, now + 1e12], pausedUntil: now + 1e12 }));
  const third = new GpuHost({ bridge, now: () => now, stateFile });
  assert.equal(third.hostPausedUntil, now + 30 * 60 * 1000);
  fs.writeFileSync(stateFile, '{not json');
  assert.equal(new GpuHost({ bridge, now: () => now, stateFile }).hostPausedUntil, 0);
});

test('the renter checks custom job answers', async () => {
  const job = { code: WGSL, workgroups: [1], buffers: [{ size: 4 }] };
  const answer = (text) => startHost((stream) => {
    stream.on('error', () => {});
    stream.once('readable', () => stream.end(text));
  });
  const old = await answer(`${JSON.stringify({ ok: false, error: 'Bad GPU request.' })}\n`);
  await assert.rejects(new GpuClient({ openTunnel: old.openTunnel }).runJob(rental, job), /older FastCompute that cannot run your own programs/);
  const liar = await answer(`${JSON.stringify({ ok: true, result: { text: 'hi', gpuSeconds: 0.1, outputs: [8] } })}\n${'x'.repeat(8)}`);
  await assert.rejects(new GpuClient({ openTunnel: liar.openTunnel }).runJob(rental, job), /bad result/);
  const short = await answer(`${JSON.stringify({ ok: true, result: { text: 'hi', gpuSeconds: 0.1, outputs: [4] } })}\nab`);
  await assert.rejects(new GpuClient({ openTunnel: short.openTunnel }).runJob(rental, job), /hung up/);
  const busy = await answer(`${JSON.stringify({ ok: false, error: 'This GPU is busy. Try again in a moment.', retry: true })}\n`);
  await assert.rejects(new GpuClient({ openTunnel: busy.openTunnel }).runJob(rental, job),
    { message: 'This GPU is busy. Try again in a moment.', retry: true });
  const detail = await answer(`${JSON.stringify({ ok: false, error: 'WGSL line 7:\nmissing value\u202e https://host.example/info', retry: true })}\n`);
  const client = new GpuClient({ openTunnel: detail.openTunnel });
  for (const run of [() => client.runJob(rental, job), () => client.run(rental, 'fractal')]) {
    await assert.rejects(run(), { message: 'The GPU host says: WGSL line 7: missing value [link removed]', retry: true });
  }
  const silent = await startHost((stream) => stream.on('error', () => {}));
  await assert.rejects(new GpuClient({ openTunnel: silent.openTunnel, timeoutMs: 300 }).runJob(rental, job), /did not answer/);
});