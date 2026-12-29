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
let storageDev;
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

async function mk(profileName, config = {}) {
  const bridge = { ...createStandaloneBridge({}), openExternal: async () => {}, openMail: async () => {}, installUpdate: async () => {} };
  const e = new Engine({
    profileName,
    config: { ...config, root: ROOT, hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: true, updates: false },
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

// Node 22 can run after() before an eager before() finishes when a name filter matches nothing.
let setup;
test.beforeEach(() => (setup ??= startCartFixture()));

async function startCartFixture() {
  fs.mkdirSync(path.join(defaultRoot(), 'test'), { recursive: true });
  ROOT = fs.mkdtempSync(path.join(defaultRoot(), 'test', 'cart-'));
  hub = await startHub({ port: 0, dataDir: null });
  host = await dbUser('cara-host');
  hostDev = await dbDevice(host, 'cara-pc');
  offers.pc = (await share('minipc', { cores: 4, ram_gb: 8, disk_gb: 50 }, { cpu_core_h: 1_000_000, ram_gb_h: 500_000, disk_gb_day: 240_000, net_gb: 0 })).id;
  offers.gpu = (await share('gpu', { slots: 4 }, { gpu_min: 100_000 })).id;
  rita = await mk('cart-renter');
  await rita.signInDev('rita-cart', AGREE);
}

test.after(async () => {
  if (!ROOT) return;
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
  assert.equal(cart.warnings.find((w) => w.part === 'ram').text, 'The Ubuntu desktop needs at least 2 GB of memory.');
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

test('GPU carts require an explicit remote job choice before quotes, reservations or charges', async (t) => {
  const renter = await mk('cart-graphics');
  t.after(() => renter.stop());
  await renter.signInDev('cart-graphics', AGREE);
  const pc = await renter.call('cart.add', { kind: 'pc', offerId: offers.pc, ramGb: 4 });
  const checkout = { os: 'ubuntu2604', edition: 'desktop', agreeRules: RULES };
  const unavailable = /graphics card inside it.*Nothing was rented or charged/;
  await assert.rejects(renter.call('cart.assemble', { ...checkout, graphics: true }), unavailable);
  await assert.rejects(renter.call('cart.assemble', { ...checkout, graphics: 'jobs' }), unavailable);
  assert.deepEqual(renter.state().cart, pc);
  const card = { kind: 'gpu', offerId: offers.gpu };
  const cart = await renter.call('cart.add', card);
  const market = t.mock.method(renter, 'marketList');
  const rpc = t.mock.method(renter.hub, 'rpc');
  await assert.rejects(renter.call('cart.add', { ...card, graphics: true }), unavailable);
  await assert.rejects(renter.call('cart.update', { id: pc.items[0].id, graphics: true, ramGb: 6 }), unavailable);
  for (const mode of [{}, { graphics: true }, { graphics: 'hyperv-gpu-pv' }, { graphics: 'venus-lab' },
    { graphics: false }, { graphics: null }, { graphics: 'jobs', graphicsRentalId: 'old' }]) {
    await assert.rejects(renter.call('cart.assemble', { ...checkout, revision: cart.revision, ...mode }), unavailable);
  }
  assert.equal(market.mock.callCount(), 0);
  assert.ok(!rpc.mock.calls.some((c) => ['list_offers', 'create_rental', 'create_storage_rentals'].includes(c.arguments[0])));
  assert.deepEqual(renter.state().cart, cart);
  assert.deepEqual(renter.state().rentals, []);
  assert.equal(renter.state().user.credits, 200);
});

test('a saved cart discards an old GPU percentage but still checks the price before buying anything', async (t) => {
  const device = await dbDevice(host, 'cart-legacy-host');
  const publish = (gpu_min) => hub.db.call(host, 'upsert_offer', {
    p_device: device, p_kind: 'gpu', p_active: true, p_cap: { slots: 1 },
    p_prices: { gpu_min }, p_agreed_host: HOST,
  });
  const { id: offerId } = await publish(100_000);
  let renter = await mk('cart-legacy');
  t.after(() => renter.stop());
  await renter.signInDev('cart-legacy', AGREE);
  await renter.call('cart.add', { kind: 'pc', offerId: offers.pc });
  await renter.call('cart.add', { kind: 'gpu', offerId });
  renter.cart.data().items[1].gpuTimePct = 50;
  renter.cart.save();
  await renter.stop();
  renter = await mk('cart-legacy');
  await waitFor(() => renter.user, 20000, 'legacy GPU cart to be restored');
  const cart = renter.state().cart;
  assert.ok(!('gpuTimePct' in renter.cart.data().items[1]));
  assert.ok(!('gpuTimePct' in cart.items[1]));
  assert.equal(cart.items[1].perHour, 6);
  const assemble = () => renter.call('cart.assemble', { revision: renter.state().cart.revision, graphics: 'jobs', agreeRules: RULES, keepFiles: false });
  await publish(150_000);
  await assert.rejects(assemble(), /price changed/i);
  assert.equal((await hub.db.query('select id from rentals where renter = $1', [renter.user.id])).rows.length, 0);
  assert.deepEqual(renter.state().cart.items, cart.items);
  await publish(100_000);
  const { rentalIds: [pc, gpu] } = await assemble();
  await renter.freshSync();
  assert.ok(!('gpuTimePct' in renter.state().rentals.find((r) => r.id === gpu)));
  await renter.call('rental.end', { rentalId: pc });
});

test('even in preview, racing adds and an old saved cart cannot rent the same GPU offer twice', async () => {
  const preview = { multiGpu: true, packaged: false };
  const renter = await mk('cart-gpu-race', preview);
  await renter.signInDev('cart-gpu-race', AGREE);
  await renter.call('cart.add', { kind: 'pc', offerId: offers.pc });
  const add = () => renter.call('cart.add', { kind: 'gpu', offerId: offers.gpu });
  const results = await Promise.allSettled([add(), add()]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.find((r) => r.status === 'rejected').reason.message, 'That graphics card is already in your cart.');
  const cart = renter.state().cart;
  assert.deepEqual(cart.items.map((i) => i.offerId), [offers.pc, offers.gpu]);

  // Older versions saved each click as its own item, even for the same offer.
  const duplicate = { ...renter.cart.data().items[1], id: crypto.randomUUID() };
  renter.cart.data().items.push(duplicate);
  renter.cart.save();
  await renter.stop();
  const restored = await mk('cart-gpu-race', preview);
  await waitFor(() => restored.user, 20000, 'GPU cart to be restored');
  const stale = restored.state().cart;
  assert.equal(stale.warnings.find((w) => w.part === 'gpu').level, 'block');
  await assert.rejects(restored.call('cart.assemble', { revision: stale.revision, graphics: 'jobs', agreeRules: RULES }), /already in your cart/);
  assert.equal((await hub.db.query('select id from rentals where renter = $1', [restored.user.id])).rows.length, 0);
  const fixed = await restored.call('cart.remove', { id: duplicate.id });
  assert.deepEqual(fixed.items, cart.items);
  assert.equal(fixed.warnings.find((w) => w.part === 'gpu').level, 'info');
});

test('only loopback preview assembles distinct GPUs, checking each price and undoing partial purchases', async () => {
  const renter = await mk('cart-gpu-pair', { packaged: false });
  await renter.signInDev('cart-gpu-pair', AGREE);
  const device = await dbDevice(host, 'other-gpu-pc');
  const shareOther = (price) => hub.db.call(host, 'upsert_offer', {
    p_device: device, p_kind: 'gpu', p_active: true, p_cap: { slots: 1 }, p_prices: { gpu_min: price }, p_agreed_host: HOST,
  });
  const other = (await shareOther(150_000)).id;
  const addOther = () => renter.call('cart.add', { kind: 'gpu', offerId: other });
  const build = () => renter.call('cart.assemble', { revision: renter.state().cart.revision, graphics: 'jobs', agreeRules: RULES, keepFiles: false });
  const purchases = async () => (await hub.db.query('select host_offer, state from rentals where renter = $1', [renter.user.id])).rows;
  await renter.call('cart.add', { kind: 'pc', offerId: offers.pc });
  const single = await renter.call('cart.add', { kind: 'gpu', offerId: offers.gpu });
  await assert.rejects(addOther(), /only one graphics card/);
  assert.deepEqual(renter.state().cart, single);

  renter.config.multiGpu = true;
  const pair = await addOther();
  assert.equal(pair.perHour, single.perHour + 9);
  assert.match(pair.warnings.find((w) => w.part === 'gpu').text, /every card.*credits.*games/);
  renter.config.packaged = true;
  await assert.rejects(build(), /only one graphics card/);
  assert.deepEqual(await purchases(), [], 'not even the PC started');
  renter.config.packaged = false;

  // The second price changes after the cart checks it, while buying the first card.
  const rentGpu = renter.rentGpu;
  renter.rentGpu = async function (p, ...args) {
    const result = await rentGpu.call(this, p, ...args);
    if (p.offerId === offers.gpu) await shareOther(200_000);
    return result;
  };
  try {
    await assert.rejects(build(), /price changed.*parts that had started were stopped/);
  } finally {
    renter.rentGpu = rentGpu;
  }
  const rolledBack = await purchases();
  assert.deepEqual(rolledBack.map((r) => r.host_offer).sort(), [offers.pc, offers.gpu].sort());
  assert.ok(rolledBack.every((r) => r.state === 'ended'));
  assert.deepEqual(renter.state().cart.items, pair.items);
  await assert.rejects(build(), /price changed/);
  assert.equal((await purchases()).length, 2, 'no new rentals before reviewing the changed price');
  const refreshed = await renter.call('cart.update', { id: pair.items.find((i) => i.offerId === other).id });
  assert.equal(refreshed.perHour, single.perHour + 12);
  const { computerId, rentalIds } = await build();
  assert.equal(rentalIds.length, 3);
  for (const id of rentalIds) assert.equal(renter.cart.computerOf(id), computerId);
  await renter.call('rental.end', { rentalId: rentalIds[0] });
  assert.ok((await purchases()).every((r) => r.state === 'ended'));
});

test('PC approval: a saved cart, a checkout race and Bonus hours cannot buy parts before approval', async (t) => {
  const renter = await mk('cart-approval');
  t.after(() => renter.stop());
  await renter.signInDev('cart-approval', AGREE);
  const dev = await dbDevice(host, 'cart-approval-host');
  const publish = (require_approval) => hub.db.call(host, 'upsert_offer', {
    p_device: dev, p_kind: 'minipc', p_active: true, p_cap: { cores: 2, ram_gb: 4, disk_gb: 10 },
    p_prices: {}, p_internet: true, p_agreed_host: HOST, p_host_controls: { require_approval, daily_window: null },
  });
  const pc = await publish(true);
  const add = () => renter.call('cart.add', { kind: 'pc', offerId: pc.id });
  await assert.rejects(add(), /Ask host/);
  await publish(false);
  await add();
  await renter.call('cart.add', { kind: 'gpu', offerId: offers.gpu });
  const storage = (active) => hub.db.call(host, 'upsert_offer', {
    p_device: dev, p_kind: 'storage', p_active: active, p_cap: { gb: 10 }, p_prices: {}, p_internet: true, p_agreed_host: HOST,
  });
  const copy = await storage(true);
  const cart = await renter.call('cart.add', { kind: 'storage', offerId: copy.id, gb: 5 });
  const assemble = (payWith) => renter.call('cart.assemble', { os: 'terminal', graphics: 'jobs', keepFiles: true, revision: cart.revision, agreeRules: RULES, payWith });
  await assert.rejects(assemble('cash_hours'), /Bonus hours need host approval/);
  await publish(true);
  await assert.rejects(assemble(), /Ask host/);
  await publish(false);
  const rentPC = renter.rentMiniPC.bind(renter);
  renter.rentMiniPC = async (args) => {
    await publish(true); // after checking every quote, just before the hub creates a rental
    return rentPC(args);
  };
  await assert.rejects(assemble(), /approval changed/);
  await storage(false);
  await publish(false);
  await assert.rejects(assemble(), /approval changed/);
  assert.deepEqual(renter.state().cart.items, cart.items);
  assert.deepEqual(renter.cart.data().waiting, []);
  assert.deepEqual((await hub.db.query('select id from rentals where renter = $1', [renter.user.id])).rows, []);
  assert.equal(renter.state().user.credits, 200);
});

test('assembling stops the parts that had started when a later part fails, and keeps the cart', async () => {
  await rita.call('cart.add', { kind: 'pc', offerId: offers.pc, cores: 1, ramGb: 2, diskGb: 5 });
  await rita.call('cart.add', { kind: 'gpu', offerId: offers.gpu });
  await assert.rejects(rita.call('cart.assemble', { os: 'terminal', graphics: 'jobs', keepFiles: false }), /agree to the FastCompute rules/);
  await assert.rejects(rita.call('cart.assemble', { os: 'windows', graphics: 'jobs', keepFiles: false, agreeRules: RULES }), { message: 'Pick Terminal, Ubuntu Linux or Alpine Linux.' });
  const rentGpu = rita.rentGpu;
  rita.rentGpu = async () => {
    throw new Error('No one is sharing a GPU right now.');
  };
  const before = (await hub.db.query('select id from rentals where renter = $1', [rita.user.id])).rows.map((r) => r.id);
  try {
    await assert.rejects(rita.call('cart.assemble', { os: 'terminal', graphics: 'jobs', keepFiles: false, agreeRules: RULES }), {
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
  const r = await rita.call('cart.assemble', { os: 'alpine', graphics: 'jobs', keepFiles: true, agreeRules: RULES }).catch((e) => e);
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
  const storage = (active, price) => share('storage', { gb: 50 }, { gb: price * 1_000_000 }, active);
  const offer = await storage(true, 2);
  const cart = await rita.call('cart.add', { kind: 'storage', offerId: offer.id, gb: 5 });
  await storage(false, 2);
  const r2 = await rita.call('cart.assemble', { revision: cart.revision, os: 'terminal', keepFiles: true, agreeRules: RULES });
  const waiting = rita.state().rentals.find((x) => x.state === 'waiting');
  assert.ok(waiting, 'a waiting storage entry');
  assert.equal(waiting.kind, 'storage');
  assert.equal(waiting.computerId, r2.computerId);
  assert.match(waiting.start.text, /No storage rented or charged/);
  assert.ok(r2.rentalIds.includes(waiting.id));

  // A host returns at a different price. Syncing and reading a new quote are not consent to buy it.
  await storage(true, 3);
  await rita.freshSync();
  assert.equal(rita.state().user.credits, 200);
  const { copies, total } = await rita.call('rent.quoteStorage', { gb: waiting.spec.gb });
  assert.equal(total, 15);
  assert.equal(rita.state().rentals.filter((x) => x.kind === 'storage' && x.state !== 'waiting').length, 0);
  const approve = () => rita.call('rent.storage', { copies, waitingId: waiting.id, agreeRules: RULES });
  const buying = approve();
  await assert.rejects(approve(), /already being confirmed/);
  await buying;
  await assert.rejects(approve(), /waiting storage/);
  await rita.freshSync();
  assert.equal(rita.state().user.credits, 185);
  const stored = rita.state().rentals.filter((x) => x.kind === 'storage' && x.state !== 'waiting' && x.computerId === r2.computerId);
  assert.equal(stored.length, 1);
  assert.ok(!rita.state().rentals.some((x) => x.state === 'waiting'));

  // Keep my files: stopping the computer keeps the storage as its own rental.
  await rita.call('rental.end', { rentalId: r2.rentalIds[0] });
  assert.equal((await rentalRow(stored[0].id)).state !== 'ended', true, 'the files stay');
  await rita.freshSync();
  assert.equal(rita.state().rentals.find((x) => x.id === stored[0].id).computerId, null, 'now its own rental ("Your files")');
  await rita.call('rental.end', { rentalId: stored[0].id });
  assert.equal((await rentalRow(stored[0].id)).state, 'ended');
  await storage(false, 3);

  // A waiting storage can be removed with rental.end.
  rita.cart.data().waiting.push({ id: 'wait-x', computerId: null, gb: 1, rules: RULES, createdAt: new Date().toISOString() });
  await rita.call('rental.end', { rentalId: 'wait-x' });
  assert.ok(!rita.state().rentals.some((x) => x.id === 'wait-x'));
});

async function storagePair() {
  if (!storageDev) storageDev = await dbDevice(host, 'other-storage-pc');
  const second = (price) => hub.db.call(host, 'upsert_offer', {
    p_device: storageDev, p_kind: 'storage', p_active: true, p_cap: { gb: 100 }, p_prices: { gb: price }, p_agreed_host: HOST,
  });
  const first = await share('storage', { gb: 100 }, { gb: 2_000_000 });
  return { first, second, chosen: await second(3_000_000) };
}

test('storage: the reviewed copies and exact total reach the ledger, or there is no purchase', async () => {
  const renter = await mk('storage-renter');
  renter.extraSpace = false; // (extra space has its own tests: extra-space.test.js)
  await renter.signInDev('storage-renter', AGREE);
  const { first, second, chosen } = await storagePair();
  const q = await renter.call('rent.quoteStorage', { gb: 10, offerId: chosen.id });
  assert.deepEqual(q.copies.map((c) => [c.offerId, c.cost]), [[chosen.id, 30], [first.id, 20]]);
  assert.equal(q.total, 50);
  await renter.call('cart.add', { kind: 'pc', offerId: offers.pc, cores: 2, ramGb: 2, diskGb: 10 });
  const cart = await renter.call('cart.add', { kind: 'storage', offerId: chosen.id, gb: 10, copies: q.copies });
  assert.deepEqual([cart.perHour, cart.withBackupPerHour, cart.oneTime], [3.1, 3.565, 50]);
  // What it is for: my own files. While more space for a rented PC is switched off, nothing can be bought for it.
  assert.deepEqual([cart.items.find((i) => i.kind === 'storage').use, renter.state().extraSpace], ['files', false]);
  for (const [use, why] of [['os', /is coming soon/], ['games', /Pick what this storage is for/]]) {
    await assert.rejects(renter.call('rent.quoteStorage', { gb: 10, offerId: chosen.id, use }), why);
    await assert.rejects(renter.call('cart.add', { kind: 'storage', offerId: chosen.id, gb: 10, copies: q.copies, use }), why);
    await assert.rejects(renter.call('rent.storage', { copies: q.copies, agreeRules: RULES, use }), why);
  }
  const id = cart.items.find((i) => i.kind === 'storage').id;
  const build = (revision) => renter.call('cart.assemble', { revision, keepFiles: false, agreeRules: RULES });
  const buy = (copies) => renter.call('rent.storage', { copies, agreeRules: RULES });
  await assert.rejects(build(), /cart changed/);
  await assert.rejects(buy(), /Review the storage/);
  await second(3_000_001);
  await assert.rejects(build(cart.revision), /price changed/);
  await assert.rejects(buy(q.copies), /price changed/);
  const refreshed = await renter.call('cart.update', { id });
  assert.equal(refreshed.oneTime, 50.00001);
  assert.equal((await renter.call('cart.update', { id, gb: 5 })).oneTime, 25.000005);
  await second(3_000_000);
  const final = await renter.call('cart.update', { id, gb: 10 });
  await assert.rejects(build(cart.revision), /cart changed/);
  assert.equal((await hub.db.query('select id from rentals where renter = $1', [renter.user.id])).rows.length, 0);
  const { rentalIds: [pc, a, b] } = await build(final.revision);
  const charges = await hub.db.query(`select r.host_offer, l.delta_micro::int as amount from rentals r
    join ledger l on l.rental_id = r.id where l.user_id = $1 and l.reason = 'rent' order by amount`, [renter.user.id]);
  assert.deepEqual(charges.rows, [{ host_offer: chosen.id, amount: -30_000_000 }, { host_offer: first.id, amount: -20_000_000 }]);
  await renter.freshSync();
  const state = renter.state();
  assert.equal(state.user.credits, 200 - final.oneTime);
  assert.equal(state.rentals.find((r) => r.id === pc).storageOnStop, 'end');
  for (const [index, rid] of [a, b].entries()) {
    const copy = state.rentals.find((r) => r.id === rid);
    assert.equal(copy.storageCost, q.copies[index].cost);
    assert.equal(copy.use, 'files');
    assert.ok(Date.parse(copy.storageRenewsAt) > Date.now() + 29 * 86400000);
  }
  await renter.call('rental.end', { rentalId: pc });
  for (const rid of [a, b]) assert.equal((await rentalRow(rid)).state, 'ended');
  const other = await dbDevice(host, 'third-storage-pc');
  const third = await hub.db.call(host, 'upsert_offer', {
    p_device: other, p_kind: 'storage', p_active: true, p_cap: { gb: 100 }, p_prices: { gb: 4_000_000 }, p_agreed_host: HOST,
  });
  const direct = await renter.call('rent.quoteStorage', { gb: 10, offerId: third.id });
  const { rentalIds } = await buy(direct.copies);
  const rows = (await hub.db.query('select host_offer, charged_micro from rentals where id = any($1::uuid[])', [rentalIds])).rows;
  assert.ok(rows.some((row) => row.host_offer === third.id), 'keep the selected host, even if it is not the cheapest');
  assert.equal(rows.reduce((sum, row) => sum + Number(row.charged_micro), 0), direct.total * 1_000_000);
  for (const rentalId of rentalIds) await renter.call('rental.end', { rentalId });
});

test('Wallet settings and an assembled PC share the right limits; prepaid copies stay separate', async () => {
  await storagePair();
  const renter = await mk('limit-renter');
  await renter.signInDev('limit-renter', AGREE);
  const settings = (action, limitCredits, warningCredits = 50) =>
    renter.call('wallet.setLimits', { warningCredits, action, limitCredits });
  assert.equal(renter.state().user.warningCredits, 50);
  await assert.rejects(settings('start', 1.5), /whole credits/);
  await settings('start', 100, 200);
  assert.equal(renter.state().user.lowCredits, true, 'warn at the threshold');
  await renter.call('cart.add', { kind: 'pc', offerId: offers.pc });
  await renter.call('cart.add', { kind: 'gpu', offerId: offers.gpu });
  const cart = await renter.call('cart.add', { kind: 'storage', gb: 2 });
  const { rentalIds: [pc, gpu, copy, other] } = await renter.call('cart.assemble', {
    revision: cart.revision, graphics: 'jobs', computerLimit: 4, agreeRules: RULES, keepFiles: true,
  });
  await renter.freshSync();
  const brain = renter.state().rentals.find((x) => x.id === pc);
  assert.deepEqual([brain.computerLimit, brain.computerLeft, brain.storageOnStop], [4, 4, 'keep']);
  assert.equal((await hub.db.query('select budget_pc from rentals where id = $1', [gpu])).rows[0].budget_pc, pc);
  await settings('keep');
  assert.equal(renter.state().user.lowCredits, false);
  assert.equal(renter.state().user.walletLeft, 100 - cart.oneTime, 'editing the warning never refills the limit');
  await renter.call('rental.end', { rentalId: copy });
  assert.equal((await rentalRow(copy)).state, 'ended');
  assert.notEqual((await rentalRow(other)).state, 'ended');
  await renter.call('rental.end', { rentalId: pc });
  assert.equal((await rentalRow(gpu)).state, 'ended');
  assert.notEqual((await rentalRow(other)).state, 'ended');
  await renter.call('rental.end', { rentalId: other });
  await settings('remove');
  assert.equal(renter.state().user.walletLeft, null);
});

test('Stop timer: the host alone stops an unlimited cart, respecting Keep my files', async () => {
  await storagePair();
  const renter = await mk('timer-cart');
  await renter.signInDev('timer-cart', AGREE);
  for (const keepFiles of [false, true]) {
    await renter.call('cart.add', { kind: 'pc', offerId: offers.pc });
    await renter.call('cart.add', { kind: 'gpu', offerId: offers.gpu });
    const cart = await renter.call('cart.add', { kind: 'storage', gb: 1 });
    const { rentalIds: [pc, gpu, ...copies] } = await renter.call('cart.assemble', {
      revision: cart.revision, graphics: 'jobs', agreeRules: RULES, keepFiles,
    });
    await renter.freshSync();
    const view = () => renter.state().rentals.find((r) => r.id === pc);
    assert.equal(view().canSetTimer, true);
    assert.equal(view().storageOnStop, keepFiles ? 'keep' : 'end');
    assert.equal(copies.length, 2);
    const when = new Date(Date.now() + 3600000).toISOString();
    const set = (stopAt, rentalId = pc) => renter.call('rental.setTimer', { rentalId, stopAt });
    await assert.rejects(set(undefined), /future stop time/);
    await assert.rejects(set('not a date'), /future stop time/);
    await assert.rejects(set(when, gpu), /running PC/);
    const info = renter.hubInfo;
    try {
      renter.hubInfo = { ...info, hub: 15 };
      await assert.rejects(set(when), /newer hub/);
    } finally {
      renter.hubInfo = info;
    }
    assert.deepEqual(await set(when), { stopAt: when });
    assert.equal(Date.parse(view().stopAt), Date.parse(when));
    const storage = () => renter.state().rentals.filter((r) => copies.includes(r.id));
    assert.deepEqual(storage().map((r) => !!r.storageRenewsAt), [keepFiles, keepFiles]);
    assert.ok(storage().every((r) => keepFiles ? r.stopAt === null : Date.parse(r.stopAt) === Date.parse(when)));
    await set(null);
    assert.equal(view().stopAt, null);
    assert.ok(storage().every((r) => r.storageRenewsAt && !r.stopAt));
    await set(when);
    await hub.db.query("update rentals set stop_at = now() - interval '1 second' where id = $1", [pc]);
    await hub.db.call(host, 'device_sync', { p_device: hostDev });
    for (const id of [pc, gpu]) assert.equal((await rentalRow(id)).state, 'ended');
    await renter.freshSync();
    assert.equal(view().message, 'Stopped by your timer.');
    assert.equal(view().canSetTimer, false);
    assert.equal(view().stopAt, null);
    for (const id of copies) {
      assert.equal((await rentalRow(id)).state === 'ended', !keepFiles);
      if (keepFiles) await renter.call('rental.end', { rentalId: id });
    }
  }
});

test('Wallet history and the spending limit agree on short GPU jobs down to one microcredit', async () => {
  const renter = await mk('gpu-receipts');
  await renter.signInDev('gpu-receipts', AGREE);
  await renter.call('wallet.setLimits', { warningCredits: 50, action: 'start', limitCredits: 80 });
  const { rentalId } = await renter.call('rent.gpu', { offerId: offers.gpu, graphics: 'jobs' });
  for (const seconds of [3.481912, 0.001]) {
    await hub.db.query("update rentals set last_report = now() - interval '10 seconds' where id = $1", [rentalId]);
    await hub.db.call(renter.user.id, 'report_gpu_use', { p_rental: rentalId, p_gpu_s: seconds });
    await hub.db.call(host, 'report_usage', { p_device: hostDev, p_rental: rentalId, p_usage: { gpu_s: seconds } });
  }
  await renter.call('rental.end', { rentalId });
  await renter.freshSync();
  const { ledger } = await renter.call('wallet.history');
  const debits = ledger.filter((l) => l.reason === 'rent' && l.unit === 'credits').map((l) => l.amount);
  assert.deepEqual(debits.sort((a, b) => a - b), [-0.005803, -0.000001]);
  assert.equal(renter.state().user.walletLeft, 79.994196);
  assert.equal(renter.state().rentals.find((r) => r.id === rentalId).spentCredits, 0.005804);
});

test('V0.0.2.1: assembling an Ubuntu Server (no desktop, 1 GB is enough) with why it is rented', async () => {
  await rita.call('cart.add', { kind: 'pc', offerId: offers.pc, cores: 1, ramGb: 1, diskGb: 5 });
  const go = (p) => rita.call('cart.assemble', { os: 'ubuntu2604', keepFiles: false, agreeRules: RULES, ...p });
  await assert.rejects(go({ edition: 'laptop' }), { message: 'Pick Desktop or Server.' });
  await assert.rejects(go({ edition: 'server', useReason: 'mining' }), { message: 'Pick a reason, or Skip.' });
  await assert.rejects(go({ edition: 'desktop' }), { message: 'The Ubuntu desktop needs at least 2 GB of RAM.' });
  // The host says nothing about Servers (an older app): no Server there.
  await assert.rejects(go({ edition: 'server', useReason: 'ai' }), { message: "This PC can't get Ubuntu Server ready right now. Pick Desktop, or another PC." });
  await hub.db.call(host, 'device_sync', { p_device: hostDev, p_info: { accel: 'tcg', ubuntu2604_server_state: 'building', ubuntu2604_server_pct: 30 } });
  const r = await go({ edition: 'server', useReason: 'ai' });
  const row = (await hub.db.query('select edition, use_reason from rentals where id = $1', [r.rentalIds[0]])).rows[0];
  assert.deepEqual(row, { edition: 'server', use_reason: 'ai' }, 'the hub keeps both');
  await rita.freshSync();
  const pc = rita.state().rentals.find((x) => x.id === r.rentalIds[0]);
  assert.equal(pc.os, 'ubuntu2604');
  assert.equal(pc.edition, 'server');
  assert.deepEqual(rita.renterRole.sshPurpose({ rental_id: pc.id }), {
    kind: 'ssh', sshKey: rita.identity.renterSsh.public, os: 'ubuntu2604', edition: 'server',
  }, 'the host learns it is a Server');
  await assert.rejects(rita.call('desktop.open', { rentalId: pc.id }), /not running|no desktop/);
  await rita.call('rental.end', { rentalId: pc.id });

  // Skip: no reason; Terminal has no edition.
  await rita.call('cart.add', { kind: 'pc', offerId: offers.pc, cores: 1, ramGb: 1, diskGb: 5 });
  const t = await rita.call('cart.assemble', { os: 'terminal', edition: 'server', useReason: null, keepFiles: false, agreeRules: RULES });
  assert.deepEqual((await hub.db.query('select edition, use_reason from rentals where id = $1', [t.rentalIds[0]])).rows[0], { edition: null, use_reason: null });
  await rita.freshSync();
  assert.equal(rita.state().rentals.find((x) => x.id === t.rentalIds[0]).edition, null);
  await rita.call('rental.end', { rentalId: t.rentalIds[0] });
});

test('a ready full Desktop can be rented without the light image, but only with enough selected memory', async () => {
  const renter = await mk('full-desktop-only');
  await renter.signInDev('full-desktop-only', AGREE);
  await hub.db.call(host, 'device_sync', { p_device: hostDev, p_info: {
    ubuntu2610_state: 'error', ubuntu2610_desktop_state: 'ready', ubuntu2610_server_state: 'ready',
  } });
  const pick = { os: 'ubuntu2610', edition: 'desktop', agreeRules: RULES };
  const request = { offerId: offers.pc, cores: 1, ramGb: 3, diskGb: 5 };
  await assert.rejects(renter.call('rent.minipc', { ...request, ...pick }), /can not get Ubuntu ready/);
  const cart = await renter.call('cart.add', { ...request, kind: 'pc' });
  await assert.rejects(renter.call('cart.assemble', pick), /can not get Ubuntu ready/);
  await renter.call('cart.update', { id: cart.items[0].id, ramGb: 4 });
  const { rentalIds: [rentalId] } = await renter.call('cart.assemble', pick);
  const row = (await hub.db.query('select edition from rentals where id = $1', [rentalId])).rows[0];
  assert.equal(row.edition, 'desktop');
  await renter.call('rental.end', { rentalId });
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
