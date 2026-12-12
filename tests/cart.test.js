'use strict';
// The cart (engine/cart.js) through the local test hub: adding parts (one PC only), amounts that must fit, warnings,
// keeping the cart across restarts, assembling one computer (one computerId for every part), stopping what had started
// when a part fails, "Keep my files" storage that waits for a storage host, and the username setting on old/new hubs.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MACHINE = { cpuModel: 'Test CPU', cores: 8, ramGb: 16, gpuName: null, gpuSupported: false, accel: 'tcg', diskFreeGb: 200 };
const machineModule = require.resolve('../engine/machine');
require.cache[machineModule] = { id: machineModule, filename: machineModule, loaded: true, exports: {
  detectMachine: async () => ({ ...MACHINE }),
  // A made-up code for each PC (profile), like engine/machine.js gives in local hub mode.
  pcCode: async ({ extra = '' } = {}) => crypto.createHash('sha256').update(`test-pc:${extra}`).digest('hex'),
} };

const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { defaultRoot } = require('../engine/profile');
const { startStep } = require('../engine/roles/renter');
const legal = require('../engine/legal');

const { termsVersion: TERMS, rulesVersion: RULES, hostVersion: HOST } = legal.load();
const AGREE = { version: TERMS, ageGroup: 'adult' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ROOT;
let hub;
const engines = [];
let rita;
let host;
let hostDev;
const offers = {};

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

async function mk(profileName) {
  const bridge = { ...createStandaloneBridge({}), openExternal: async () => {}, openMail: async () => {}, installUpdate: async () => {} };
  const e = new Engine({
    profileName,
    config: { root: ROOT, hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: true, updates: false },
    bridge,
    log: () => {},
  });
  e.toasts = [];
  e.on('toast', (t) => e.toasts.push(t));
  engines.push(e);
  await e.start();
  return e;
}

async function dbUser(name) {
  const uid = await hub.db.upsertUser({ provider: 'dev', sub: `cart-${name}`, email: `${name}@cart.test`, meta: { full_name: name } });
  await hub.db.call(uid, 'ensure_profile');
  await hub.db.call(uid, 'accept_terms', { p_version: TERMS, p_age_group: 'adult' });
  return uid;
}

async function dbDevice(uid, name) {
  const d = await hub.db.call(uid, 'register_device', { p_pubkey: crypto.randomBytes(32).toString('base64'), p_name: name, p_info: { accel: 'tcg' } });
  await hub.db.call(uid, 'device_sync', { p_device: d.id });
  return d.id;
}

const share = (kind, cap, prices, active = true) => hub.db.call(host, 'upsert_offer', {
  p_device: hostDev, p_kind: kind, p_active: active, p_cap: cap, p_prices: prices, p_internet: true, p_agreed_host: HOST,
});
const rentalRow = async (id) => (await hub.db.query('select state from rentals where id = $1', [id])).rows[0];

test.before(async () => {
  fs.mkdirSync(path.join(defaultRoot(), 'test'), { recursive: true });
  ROOT = fs.mkdtempSync(path.join(defaultRoot(), 'test', 'cart-'));
  hub = await startHub({ port: 0, dataDir: null });
  host = await dbUser('cara-host');
  hostDev = await dbDevice(host, 'cara-pc');
  offers.pc = (await share('minipc', { cores: 4, ram_gb: 8, disk_gb: 50 }, { cpu_core_h: 1_000_000, ram_gb_h: 500_000, disk_gb_day: 240_000, net_gb: 0 })).id;
  offers.gpu = (await share('gpu', { slots: 4 }, { gpu_min: 100_000 })).id;
  rita = await mk('cart-renter');
  await rita.signInDev('rita-cart', AGREE);
});

test.after(async () => {
  for (const e of engines) await e.stop().catch(() => {});
  await hub?.close().catch(() => {});
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

test('the cart: one PC only, amounts must fit the host, warnings, and it is kept across restarts', async () => {
  let cart = rita.state().cart;
  assert.deepEqual(cart.items, []);
  assert.deepEqual(cart.warnings.map((w) => [w.part, w.level]), [['pc', 'block'], ['gpu', 'info'], ['storage', 'info']]);
  assert.equal(cart.warnings[0].text, 'Add a PC first. It is the brain of your computer.');

  await assert.rejects(rita.call('cart.add', { kind: 'pc', offerId: offers.pc, cores: 5 }), { message: 'That PC has only 4 cores free.' });
  await assert.rejects(rita.call('cart.add', { kind: 'pc', offerId: offers.pc, ramGb: 9 }), { message: 'That PC has only 8 GB of memory free.' });
  await assert.rejects(rita.call('cart.add', { kind: 'pc', offerId: crypto.randomUUID() }), /That PC is not shared right now/);
  await assert.rejects(rita.call('cart.add', { kind: 'printer', offerId: offers.pc }), { message: 'Pick a PC, a graphics card or storage.' });

  cart = await rita.call('cart.add', { kind: 'pc', offerId: offers.pc, cores: 1, ramGb: 1, diskGb: 5 });
  assert.equal(cart.items.length, 1);
  assert.deepEqual(cart.warnings.map((w) => w.part), ['ram', 'cpu', 'disk', 'gpu', 'storage']);
  assert.equal(cart.warnings.find((w) => w.part === 'ram').text, 'Ubuntu needs at least 2 GB of memory.');
  assert.ok(cart.items[0].host.startsWith('Host #'));

  // A second PC replaces the first (the UI asks first).
  cart = await rita.call('cart.add', { kind: 'pc', offerId: offers.pc, cores: 2, ramGb: 2, diskGb: 10 });
  assert.equal(cart.items.filter((i) => i.kind === 'pc').length, 1);
  const pc = cart.items[0];
  assert.deepEqual([pc.cores, pc.ramGb, pc.diskGb, pc.perHour, pc.oneTime], [2, 2, 10, 3.1, 0]);
  cart = await rita.call('cart.add', { kind: 'gpu', offerId: offers.gpu });
  assert.equal(cart.items[1].perHour, 6);
  assert.equal(cart.perHour, 9.1);
  assert.deepEqual(cart.warnings.map((w) => [w.part, w.level]), [['gpu', 'info'], ['storage', 'info']]);
  assert.match(cart.warnings[0].text, /^Your computer can send GPU programs .* curl gpu\.fastcompute\.internal /);

  await assert.rejects(rita.call('cart.update', { id: pc.id, cores: 9 }), { message: 'That PC has only 4 cores free.' });
  cart = await rita.call('cart.update', { id: pc.id, cores: 3 });
  assert.equal(cart.items.find((i) => i.id === pc.id).cores, 3);
  assert.equal(cart.items.find((i) => i.id === pc.id).ramGb, 2, 'other amounts stay');

  // The app is closed and opened again: the cart is still there.
  await rita.stop();
  rita = await mk('cart-renter');
  await waitFor(() => rita.user, 20000, 'rita to be signed in again');
  assert.deepEqual(rita.state().cart.items.map((i) => i.kind), ['pc', 'gpu']);

  const gpuItem = rita.state().cart.items.find((i) => i.kind === 'gpu');
  cart = await rita.call('cart.remove', { id: gpuItem.id });
  assert.deepEqual(cart.items.map((i) => i.kind), ['pc']);
  cart = await rita.call('cart.clear');
  assert.deepEqual(cart.items, []);
});

test('assembling stops the parts that had started when a later part fails, and keeps the cart', async () => {
  await rita.call('cart.add', { kind: 'pc', offerId: offers.pc, cores: 1, ramGb: 2, diskGb: 5 });
  await rita.call('cart.add', { kind: 'gpu', offerId: offers.gpu });
  await assert.rejects(rita.call('cart.assemble', { os: 'terminal', keepFiles: false }), /agree to the FastCompute rules/);
  await assert.rejects(rita.call('cart.assemble', { os: 'windows', keepFiles: false, agreeRules: RULES }), { message: 'Pick Terminal, Ubuntu Linux or Alpine Linux.' });
  const rentGpu = rita.rentGpu;
  rita.rentGpu = async () => {
    throw new Error('No one is sharing a GPU right now.');
  };
  const before = (await hub.db.query('select id from rentals where renter = $1', [rita.user.id])).rows.map((r) => r.id);
  try {
    await assert.rejects(rita.call('cart.assemble', { os: 'terminal', keepFiles: false, agreeRules: RULES }), {
      message: 'The graphics card could not be rented: No one is sharing a GPU right now. The parts that had started were stopped. Your cart is still here.',
    });
  } finally {
    rita.rentGpu = rentGpu;
  }
  const started = (await hub.db.query('select id, state from rentals where renter = $1', [rita.user.id])).rows.filter((r) => !before.includes(r.id));
  assert.equal(started.length, 1, 'the PC had started');
  assert.equal(started[0].state, 'ended', 'and was stopped again');
  assert.deepEqual(rita.state().cart.items.map((i) => i.kind), ['pc', 'gpu']);
});

test('assembling rents every part as one computer, and "Keep my files" storage waits for a storage host', async () => {
  const r = await rita.call('cart.assemble', { os: 'alpine', keepFiles: true, agreeRules: RULES }).catch((e) => e);
  assert.ok(!(r instanceof Error), r.message);
  // (no storage in this cart yet)
  assert.equal(r.rentalIds.length, 2);
  assert.deepEqual(rita.state().cart.items, [], 'the cart is empty after assembling');
  await rita.freshSync();
  const mine = rita.state().rentals.filter((x) => r.rentalIds.includes(x.id));
  assert.deepEqual(mine.map((x) => x.kind).sort(), ['gpu', 'minipc']);
  for (const x of mine) assert.equal(x.computerId, r.computerId);
  const pc = mine.find((x) => x.kind === 'minipc');
  assert.equal(pc.os, 'alpine', 'remembered on this PC');
  assert.equal(pc.backup, true, 'Keep my files keeps a copy of the disk');
  assert.equal(pc.hostName, null);
  assert.equal(pc.start.step, 'asking', 'the host is not reachable in this test, so it is still asking');
  assert.equal(rita.renterRole.sshPurpose({ rental_id: pc.id }).os, 'terminal', 'hosts only ever hear terminal for alpine');

  // Stopping the PC part stops the rest of the computer.
  await rita.call('rental.end', { rentalId: pc.id });
  const gpu = mine.find((x) => x.kind === 'gpu');
  assert.equal((await rentalRow(gpu.id)).state, 'ended');

  // Storage while no storage host is online: the computer still starts, the storage waits on this PC.
  await rita.call('cart.add', { kind: 'pc', offerId: offers.pc, cores: 1, ramGb: 2, diskGb: 5 });
  const noStorage = await rita.call('cart.add', { kind: 'storage', offerId: null, gb: 5 }).catch((e) => e);
  assert.equal(noStorage.message, 'No one is sharing that much storage right now. Try fewer GB.');
  const cart = rita.cart.data();
  cart.items.push({ id: 'st1', kind: 'storage', offerId: null, host: null, gb: 5, perHour: 0, oneTime: 0 });
  const r2 = await rita.call('cart.assemble', { os: 'terminal', keepFiles: true, agreeRules: RULES });
  const waiting = rita.state().rentals.find((x) => x.state === 'waiting');
  assert.ok(waiting, 'a waiting storage entry');
  assert.equal(waiting.kind, 'storage');
  assert.equal(waiting.computerId, r2.computerId);
  assert.equal(waiting.start.text, 'Waiting for a storage host. Your files stay on this PC.');
  assert.ok(r2.rentalIds.includes(waiting.id));

  // A storage host comes online: the next try rents it, for the same computer.
  await share('storage', { gb: 50 }, { gb_day: 200_000, gb: 2_000_000 });
  assert.equal(await rita.cart.retryWaiting(), 1);
  await rita.freshSync();
  const stored = rita.state().rentals.filter((x) => x.kind === 'storage' && x.state !== 'waiting' && x.computerId === r2.computerId);
  assert.equal(stored.length, 1);
  assert.ok(!rita.state().rentals.some((x) => x.state === 'waiting'));

  // Keep my files: stopping the computer keeps the storage as its own rental.
  await rita.call('rental.end', { rentalId: r2.rentalIds[0] });
  assert.equal((await rentalRow(stored[0].id)).state !== 'ended', true, 'the files stay');
  await rita.freshSync();
  assert.equal(rita.state().rentals.find((x) => x.id === stored[0].id).computerId, null, 'now its own rental ("Your files")');

  // A waiting storage can be removed with rental.end.
  rita.cart.data().waiting.push({ id: 'wait-x', computerId: null, gb: 1, rules: RULES, createdAt: new Date().toISOString() });
  await rita.call('rental.end', { rentalId: 'wait-x' });
  assert.ok(!rita.state().rentals.some((x) => x.id === 'wait-x'));
});

test('the start progress bar follows what the host says', () => {
  assert.deepEqual(startStep('Getting the mini-PC ready…'), { pct: 20, step: 'disk', text: 'Making your disk' });
  assert.deepEqual(startStep('Getting the Ubuntu desktop ready (one time, 50%)…'), {
    pct: 40, step: 'image', text: 'Getting Ubuntu ready', prep: { what: 'ubuntu', pct: 50, label: 'Getting Ubuntu ready', detail: '' },
  });
  assert.deepEqual(startStep('Starting the mini-PC…'), { pct: 70, step: 'booting', text: 'Starting' });
  assert.deepEqual(startStep('The host is not online yet.'), { pct: 5, step: 'asking', text: 'Asking the host' });
});

test('the username needs hub v10: older hubs say so, the hub\'s own words are passed on', async () => {
  const rpc = rita.hub.rpc.bind(rita.hub);
  const info = rita.hubInfo;
  try {
    rita.hubInfo = { ...(info || {}), hub: 9 };
    await assert.rejects(rita.call('settings.update', { publicName: 'rita_1' }), { message: 'This needs a newer hub. Try again later.' });
    rita.hubInfo = { ...(info || {}), hub: 10 };
    rita.hub.rpc = async (fn, args) => {
      if (fn !== 'set_public_name') return rpc(fn, args);
      if (args.p_name === 'taken') throw new Error('That username is taken. Pick another one.');
      if (args.p_name === 'old') throw Object.assign(new Error('FastCompute is being updated. Please try again in a few minutes.'), { hubOld: true });
      return { id: rita.user.id, public_name: args.p_name };
    };
    await assert.rejects(rita.call('settings.update', { publicName: 'taken' }), { message: 'That username is taken. Pick another one.' });
    await assert.rejects(rita.call('settings.update', { publicName: 'old' }), { message: 'This needs a newer hub. Try again later.' });
    const s = await rita.call('settings.update', { publicName: ' rita_1 ' });
    assert.equal(s.publicName, 'rita_1');
    assert.equal((await rita.call('settings.update', { publicName: '' })).publicName, null, 'empty turns it off');
  } finally {
    rita.hub.rpc = rpc;
    rita.hubInfo = info;
  }
});
