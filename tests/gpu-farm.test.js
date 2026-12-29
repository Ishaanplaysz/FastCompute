'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { RenterRole } = require('../engine/roles/renter');
const blender = require('../engine/gpu/blender');

const FILE = 'C:\\projects\\animation.blend';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAgAAAAIAAQAAAADcA+lXAAAANklEQVR4nO3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB8G4IAAAHSeInwAAAAAElFTkSuQmCC';

function farm(t) {
  const reported = [];
  const pickFiles = t.mock.fn(async () => [FILE]);
  const role = new RenterRole({
    config: { packaged: false, multiGpu: true, blenderPreview: true },
    identity: { deviceId: 'here' }, hubInfo: { hub: 16 }, bridge: { pickFiles },
    hub: {
      mode: 'local', url: 'ws://127.0.0.1:8787',
      rpc: async (name, args) => { reported.push([name, args.p_rental, args.p_gpu_s]); return { ok: true }; },
    },
  });
  const rental = (id, backend, price) => ({
    rental_id: id, epoch: 1, kind: 'gpu', state: 'active', renter_device: 'here', pay_with: 'platform',
    blender: backend, prices: { gpu_min: price }, host: { online: true, address: { tcp: 1234 }, pubkey: `host-${id}` },
  });
  const a = rental('gpu-A', 'CUDA', 500_000), b = rental('gpu-B', 'ONEAPI', 1_500_000);
  role.started = true;
  role.renting = [rental('unselected', 'CUDA', 100_000), b, a];
  const args = { cards: [role.blenderCard(a), role.blenderCard(b)], first: 7, last: 8, requestId: 'farm' };
  const scenes = [blender.sampleScene(), blender.sampleScene()];
  scenes[1].writeFloatLE(1, 0); // Different camera angle so a repeated mesh is detectable.
  const exportFrames = t.mock.method(blender, 'exportFrames', async () => scenes);
  const runBlender = t.mock.fn(async (r) => ({ image: PNG, gpuSeconds: r.rental_id === 'gpu-A' ? 1.75 : 2.5 }));
  role.gpuClient = { runBlender };
  return { role, args, a, b, scenes, pickFiles, exportFrames, runBlender, reported };
}

test('Blender farm: export the picked range once, render on the selected cards and report each rental', async (t) => {
  const { role, args, scenes, pickFiles, exportFrames, runBlender, reported } = farm(t);
  const result = await role.renderFrames(args);
  assert.equal(pickFiles.mock.callCount(), 1);
  assert.equal(pickFiles.mock.calls[0].arguments[0].blender, true);
  assert.equal(exportFrames.mock.callCount(), 1);
  const [file, first, last, signal] = exportFrames.mock.calls[0].arguments;
  assert.deepEqual([file, first, last], [FILE, 7, 8]);
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(runBlender.mock.calls.map(({ arguments: [r, backend, scene] }) => [r.rental_id, backend, scene]), [
    ['gpu-A', 'CUDA', scenes[0]], ['gpu-B', 'ONEAPI', scenes[1]],
  ]);
  assert.deepEqual(result, {
    frames: [
      { frame: 7, device: args.cards[0].device, backend: 'CUDA', image: PNG, gpuSeconds: 1.75, credits: 0.014583 },
      { frame: 8, device: args.cards[1].device, backend: 'ONEAPI', image: PNG, gpuSeconds: 2.5, credits: 0.0625 },
    ],
    credits: 0.077083, gpuSeconds: 4.25, stopped: false, error: null,
  });
  assert.deepEqual(reported.sort(), [['report_gpu_use', 'gpu-A', 1.75], ['report_gpu_use', 'gpu-B', 2.5]]);
});

test('Blender farm: validate the preview gates and every quote before opening the file picker', async (t) => {
  const { role, args, a, b, pickFiles, exportFrames, runBlender, reported } = farm(t);
  const { config, hub, hubInfo } = role.engine;
  for (const [obj, key, value, reason] of [
    [config, 'packaged', true, /local/], [config, 'multiGpu', false, /local/], [config, 'blenderPreview', false, /local/],
    [hubInfo, 'hub', 15, /local/], [hub, 'mode', 'supabase', /local/], [hub, 'url', 'ws://other.test:8787', /local/],
    [role, 'started', false, /not sharing/], [b, 'renter_device', 'elsewhere', /not sharing/],
    [b, 'pay_with', 'cash_hours', /not sharing/], [b.host, 'online', false, /not sharing/],
    [args.cards[1], 'backend', 'CUDA', /not sharing/], [args.cards[1], 'price', 0, /price changed/],
    [b.host, 'pubkey', a.host.pubkey, /per host/],
  ]) {
    const previous = obj[key];
    obj[key] = value;
    await assert.rejects(role.renderFrames(args), reason, key);
    obj[key] = previous;
  }
  assert.equal(pickFiles.mock.callCount(), 0);
  pickFiles.mock.mockImplementation(async () => []);
  assert.equal(await role.renderFrames(args), null);
  assert.equal(pickFiles.mock.callCount(), 1);
  assert.equal(exportFrames.mock.callCount(), 0);
  assert.equal(runBlender.mock.callCount(), 0);
  assert.deepEqual(reported, []);
});

for (const cause of ['cancellation', 'a changed lease']) {
  test(`Blender farm: ${cause} stops both cards and discards late results without billing`, { timeout: 5000 }, async (t) => {
    const { role, args, b, runBlender, reported } = farm(t);
    const busy = Promise.withResolvers(), finish = Promise.withResolvers();
    const signals = [];
    runBlender.mock.mockImplementation(async (_r, _backend, _scene, signal) => {
      signals.push(signal);
      if (signals.length === 2) busy.resolve();
      await finish.promise;
      return { image: PNG, gpuSeconds: 1 };
    });
    const pending = role.renderFrames(args);
    await busy.promise;
    assert.deepEqual(role.cancelBlender({ requestId: 'other' }), { stopped: false });
    assert.ok(signals.every((s) => !s.aborted));
    if (cause === 'cancellation') assert.deepEqual(role.cancelBlender(args), { stopped: true });
    else role.onSync({ renting: role.renting.map((r) => r === b ? { ...b, epoch: 2 } : r) });
    finish.resolve();
    assert.deepEqual(await pending, { frames: [], credits: 0, gpuSeconds: 0, stopped: true, error: null });
    assert.ok(signals.every((s) => s.aborted));
    assert.deepEqual(reported, []);
    assert.deepEqual(role.cancelBlender(args), { stopped: false });
  });
}
