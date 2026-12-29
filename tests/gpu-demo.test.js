'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { RenterRole } = require('../engine/roles/renter');
const { deviceId } = require('../engine/vm/gpu-api');

function card(id, changes = {}) {
  return {
    rental_id: id, epoch: 1, kind: 'gpu', state: 'active', gpu_name: 'Arc', renter_device: 'here',
    host: { alias: 'A7F3', online: true, address: { tcp: 1234 }, pubkey: 'test-host' },
    prices: { gpu_min: 600_000 }, pay_with: 'platform', ...changes,
  };
}

function renter(...renting) {
  const calls = [];
  const role = new RenterRole({
    identity: { deviceId: 'here' }, cart: { computerOf: () => null },
    hub: {
      mode: 'local', url: 'ws://127.0.0.1:8787',
      rpc: async (name, args) => { calls.push([name, args.p_rental, args.p_gpu_s]); return { ok: true }; },
    },
    rentGpu: async () => { calls.push(['rentGpu']); throw new Error('Unexpected rental'); },
  });
  role.started = true;
  role.gpuClient = {
    run: async (r, demo) => { calls.push(['run', r.rental_id, demo]); return { text: 'Done', gpuSeconds: 2 }; },
  };
  role.onSync({ renting });
  return { role, calls };
}

test('GPU demo: only ready cards rented on this device offer a choice with a price and payment method', () => {
  const a = card('a', { state: 'starting' });
  const b = card('b', { prices: { gpu_min: 1_500_000 }, pay_with: 'cash_hours' });
  const { role } = renter(a, b, card('elsewhere', { renter_device: 'other' }),
    card('offline', { host: { ...a.host, online: false } }), card('pending', { state: 'requested' }), card('ended', { state: 'ended' }));
  const [first, second, ...unavailable] = role.rentalsState(role.renting);
  assert.deepEqual(first.gpuDemo, { device: deviceId(a), price: 0.6, payWith: 'platform' });
  assert.deepEqual(second.gpuDemo, { device: deviceId(b), price: 1.5, payWith: 'cash_hours' });
  for (const row of unavailable) assert.equal(row.gpuDemo ?? null, null, row.id);
});

test('GPU demo: each standalone card can be selected even when the rentals change order', async () => {
  const a = card('a'), b = card('b', { pay_with: 'cash_hours' });
  const { role, calls } = renter(a, b);
  const [first, second] = role.rentalsState(role.renting);
  const hours = await role.runGpuDemo('fractal', second.gpuDemo);
  role.onSync({ renting: [b, a] });
  const credits = await role.runGpuDemo('speedtest', first.gpuDemo);
  assert.deepEqual([hours.payWith, hours.credits], ['cash_hours', 0]);
  assert.deepEqual([credits.payWith, credits.credits], ['platform', 0.02]);
  assert.deepEqual(calls, [
    ['run', 'b', 'fractal'], ['report_gpu_use', 'b', 2],
    ['run', 'a', 'speedtest'], ['report_gpu_use', 'a', 2],
  ]);
});

test('GPU demo: stale confirmations never run, bill or rent a replacement card', async () => {
  const other = card('other'), selected = card('selected');
  const { role, calls } = renter(other, selected);
  const choice = role.rentalsState(role.renting)[1].gpuDemo;
  for (const [reason, renting] of [
    ['price changed', [other, { ...selected, prices: { gpu_min: 600_001 } }]],
    ['payment changed', [other, { ...selected, pay_with: 'cash_hours' }]],
    ['new epoch', [other, { ...selected, epoch: 2 }]],
    ['different device', [other, { ...selected, renter_device: 'other' }]],
    ['only the other card remains', [other]],
    ['no cards left', []],
  ]) {
    role.onSync({ renting });
    await assert.rejects(role.runGpuDemo('speedtest', choice), { name: 'Error' }, reason);
    assert.deepEqual(calls, [], reason);
  }
});

test('GPU demo: callers without a selection can still use an existing rental', async () => {
  const { role, calls } = renter(card('existing'));
  await role.runGpuDemo('speedtest');
  assert.deepEqual(calls, [['run', 'existing', 'speedtest'], ['report_gpu_use', 'existing', 2]]);
});

test('GPU jobs: an in-PC request never starts work, charges a ready card or rents one automatically', async () => {
  const { role, calls } = renter(card('existing'));
  const quote = role.rentalsState(role.renting)[0].gpuDemo;
  for (const mode of [{ graphics: true }, { graphics: 'hyperv-gpu-pv' }, { graphics: 'venus-lab' }, { graphicsRentalId: 'old' }]) {
    await assert.rejects(role.runGpuDemo('speedtest', { ...quote, ...mode }), /graphics card inside it/);
    await assert.rejects(role.runGpuDemo('speedtest', mode), /graphics card inside it/);
    await assert.rejects(role.renderBlender(mode), /graphics card inside it/);
    await assert.rejects(role.renderFrames(mode), /graphics card inside it/);
  }
  role.onSync({ renting: [] });
  await assert.rejects(role.runGpuDemo('speedtest', { graphics: true }), /graphics card inside it/);
  assert.deepEqual(calls, []);
});
