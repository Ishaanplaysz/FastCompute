'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const { renderFrames } = require('../engine/gpu/render-farm');

const cuda = { device: `g${'a'.repeat(24)}`, backend: 'CUDA', price: 100 };
const intel = { device: `g${'0'.repeat(24)}`, backend: 'ONEAPI', price: 0 };
const batch = {
  cards: [cuda, intel], first: 249997, last: 250000,
  load: async () => [1, 2, 3, 4].map((n) => Buffer.from([n])),
};
const picture = (n) => ({ image: `image ${n}`, gpuSeconds: n / 4, credits: n === 1 ? 0.1 : 0.000001 });

test('invalid cards and ranges fail before opening the file picker', async () => {
  let loads = 0;
  for (const invalid of [
    { first: 0, last: 2 }, { first: 1.5, last: 3 }, { last: 250001 }, { first: 250000 }, { first: 249992 },
    { cards: [] }, { cards: [cuda, { ...intel, device: cuda.device }] }, { cards: Array(2) },
    { first: 1, last: 2, cards: [cuda, intel, { ...cuda, device: `g${'f'.repeat(24)}` }] },
    ...[{ device: `g${'A'.repeat(24)}` }, { device: 'g0' }, { backend: 'CPU' },
      { price: -1 }, { price: 101 }, { price: NaN }, { price: '0' }].map((bad) => ({ cards: [{ ...cuda, ...bad }] })),
  ]) {
    await assert.rejects(renderFrames({ ...batch, ...invalid, load: async () => { loads++; return null; } }));
  }
  assert.equal(loads, 0);
});

test('a dismissed picker returns null; export errors and incomplete meshes reject before rendering', async () => {
  let jobs = 0;
  const run = (load) => renderFrames({ ...batch, first: 1, last: 2, load, render: async () => { jobs++; } });
  assert.equal(await run(async () => null), null);
  await assert.rejects(run(async () => { throw new Error('export failed'); }), /export failed/);
  const mesh = Buffer.from([1]);
  for (const bad of [undefined, [mesh], [mesh, mesh, mesh], [mesh, ''], [mesh, Buffer.alloc(0)], Array(2)]) {
    await assert.rejects(run(async () => bad), /export/);
  }
  assert.equal(jobs, 0);
});

test('one job per card, faster card takes the next frame, results stay ordered down to the microcredit', async () => {
  const { signal } = new AbortController();
  const jobs = [];
  const result = renderFrames({
    ...batch, signal,
    load: (s) => { assert.equal(s, signal); return batch.load(); },
    render: (card, mesh, s) => {
      assert.equal(s, signal);
      const job = Promise.withResolvers();
      jobs.push({ card, n: mesh[0], finish: () => job.resolve(picture(mesh[0])) });
      return job.promise;
    },
  });
  await tick();
  assert.equal(jobs.length, 2);
  for (let i = 1; i < 4; i++) {
    jobs[i].finish();
    await tick();
  }
  jobs[0].finish();
  const assigned = [cuda, intel, intel, intel];
  assert.deepEqual(jobs.map((j) => j.card), assigned);
  assert.deepEqual(jobs.map((j) => j.n), [1, 2, 3, 4]);
  assert.deepEqual(await result, {
    frames: assigned.map(({ device, backend }, i) => ({ frame: batch.first + i, device, backend, ...picture(i + 1) })),
    credits: 0.100003, gpuSeconds: 2.5, stopped: false, error: null,
  });
});

test('a failed job is not retried and a later in-flight success still counts', async () => {
  const started = [];
  const result = await renderFrames({ ...batch, render: async (card, mesh) => {
    started.push(mesh[0]);
    if (mesh[0] === 1) throw new Error('Card unavailable.');
    await tick();
    return picture(mesh[0]);
  } });
  assert.deepEqual(started, [1, 2]);
  assert.equal(result.error, 'Card unavailable.');
  assert.deepEqual(result.frames, [{ frame: batch.first + 1, device: intel.device, backend: intel.backend, ...picture(2) }]);
  assert.equal(result.credits, 0.000001);
  assert.equal(result.gpuSeconds, 0.5);
});

test('cancellation stops dispatch and keeps completed jobs, including a pending success', async () => {
  const controller = new AbortController();
  const started = [];
  const result = await renderFrames({ ...batch, signal: controller.signal, render: async (card, mesh) => {
    started.push(mesh[0]);
    if (mesh[0] === 1) await tick();
    if (mesh[0] === 3) {
      controller.abort();
      throw new Error('Cancelled.');
    }
    return picture(mesh[0]);
  } });
  assert.deepEqual(started, [1, 2, 3]);
  assert.equal(result.stopped, true);
  assert.equal(result.error, null);
  assert.deepEqual(result.frames.map((f) => f.frame), [batch.first, batch.first + 1]);
  assert.equal(result.credits, 0.100001);
  assert.deepEqual(await renderFrames({ ...batch, signal: controller.signal, load: assert.fail }),
    { frames: [], credits: 0, gpuSeconds: 0, stopped: true, error: null });
});
