'use strict';
// "Give my rented PC more space" (engine/extra-space.js) from the cart to the rented PC, through the local test hub: a
// storage rental on the same PC becomes one more disk of the mini-PC. The host says no to everything else, the renter
// never pays for space the host can't give, and the mini-PC starts normally without it.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MACHINE = { cpuModel: 'Test CPU', cores: 8, ramGb: 16, gpuName: null, gpuSupported: false, accel: 'tcg', diskFreeGb: 200,
  windowsEdition: null, windowsBuild: null, win11Pro: false };
const machineModule = require.resolve('../engine/machine');
require.cache[machineModule] = { id: machineModule, filename: machineModule, loaded: true, exports: {
  detectMachine: async () => ({ ...MACHINE }),
  diskFreeGb: () => 100,
  pcCode: async ({ extra = '' } = {}) => crypto.createHash('sha256').update(`test-pc:${extra}`).digest('hex'),
} };

const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { defaultRoot } = require('../engine/profile');
const { SAY } = require('../engine/roles/host-space');
const legal = require('../engine/legal');

const { termsVersion: TERMS, rulesVersion: RULES, hostVersion: HOST } = legal.load();
const AGREE = { version: TERMS, ageGroup: 'adult' };
const PC = { cores: 1, ramGb: 1, diskGb: 1 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ROOT;
let hub;
const engines = [];
let hank; // shares a PC and storage
let hugo; // shares only storage
let rita; // rents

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
  const dir = path.join(ROOT, 'profiles', profileName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ turbo: { folderEnabled: false } }));
  const logs = [];
  const e = new Engine({
    profileName,
    config: { root: ROOT, hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: true, resultsDir: path.join(ROOT, 'results') },
    bridge: { ...createStandaloneBridge({}), installUpdate: async () => {} },
    log: (line) => logs.push(line),
  });
  e.extraSpace = true;
  e.logs = logs;
  e.toasts = [];
  e.on('toast', (t) => e.toasts.push(t.text));
  engines.push(e);
  await e.start();
  await e.signInDev(profileName, AGREE);
  return e;
}

const offer = async (kind, e) => (await rita.call('market.list', { kind })).find((o) => o.offerId === e.offerIds[kind]);
const rental = (id) => rita.state().rentals.find((r) => r.id === id);
const spaceIn = () => rita.state().cart.items.find((i) => i.use === 'os');
const disk = (id) => hank.hostRole.ensureStore().spaceDisk(id);
const row = async (id) => (await hub.db.query('select * from rentals where id = $1', [id])).rows[0];
const micro = async (e) => Number((await hub.db.query('select credits_micro from profiles where id = $1', [e.user.id])).rows[0].credits_micro);

async function cartWithSpace(gb = 3) {
  await rita.call('cart.clear');
  await rita.call('cart.add', { kind: 'pc', offerId: hank.offerIds.minipc, ...PC });
  return rita.call('cart.add', { kind: 'storage', use: 'os', gb });
}

async function assemble() {
  const { revision } = rita.state().cart;
  return rita.call('cart.assemble', { os: 'terminal', keepFiles: true, revision, agreeRules: RULES });
}

async function endAll() {
  for (const r of rita.state().rentals.filter((x) => !['ended', 'out_of_credit'].includes(x.state))) {
    await rita.call('rental.end', { rentalId: r.id }).catch(() => {});
  }
  await waitFor(() => !hank.hostRole.vms.size, 20000, 'the PCs to be gone');
}

test.before(async () => {
  fs.mkdirSync(path.join(defaultRoot(), 'test'), { recursive: true });
  ROOT = fs.mkdtempSync(path.join(defaultRoot(), 'test', 'extra-space-'));
  hub = await startHub({ port: 0, dataDir: null });
  hank = await mk('hank');
  hugo = await mk('hugo');
  rita = await mk('rita');
  await hub.db.query('update profiles set credits_micro = 5000 * 1000000::bigint where id = $1', [rita.user.id]);
  await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 6, ramGb: 10, diskGb: 20 });
  for (const e of [hank, hugo]) await e.call('sharing.update', { kind: 'storage', enabled: true, agreeHost: HOST, gb: 40 });
  for (const [e, kinds] of [[hank, 2], [hugo, 1]]) {
    const rows = await waitFor(async () => {
      const found = (await hub.db.query('select id, kind from offers where device_id = $1 and active', [e.identity.deviceId])).rows;
      return found.length >= kinds && found;
    }, 20000, 'the shares to be published');
    e.offerIds = Object.fromEntries(rows.map((o) => [o.kind, o.id]));
  }
  await waitFor(async () => (await offer('minipc', hank)) && (await offer('storage', hank)) && offer('storage', hugo), 20000, 'the offers');
  await rita.freshSync();
});

test.afterEach(endAll);

test.after(async () => {
  for (const e of engines) await e.stop().catch(() => {});
  await hub?.close().catch(() => {});
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

test('the cart: extra space comes from the PC in the cart, once, and leaves with that PC', async () => {
  assert.deepEqual(await rita.call('cart.space'), { offer: null, reason: 'Put a PC in your cart first. More space goes into a new PC.' });
  await assert.rejects(rita.call('cart.add', { kind: 'storage', use: 'os', gb: 3 }), /Put a PC in your cart first/);

  const cart = await cartWithSpace(3);
  const space = cart.items.find((i) => i.use === 'os');
  assert.equal(space.offerId, hank.offerIds.storage, 'not the storage of another PC');
  assert.equal(space.copies.length, 1, 'one disk, no second copy');
  assert.equal(space.gb, 3);
  const [note] = cart.warnings.filter((w) => w.part === 'storage');
  assert.equal(note.level, 'warn');
  assert.match(note.text, /gone when this PC or its storage ends\. Keep my data safe does not copy it\./);
  assert.match((await rita.call('cart.space')).reason, /already/);
  await assert.rejects(rita.call('cart.add', { kind: 'storage', use: 'os', gb: 3 }), /already/);

  // (the same PC with other numbers keeps it)
  await rita.call('cart.add', { kind: 'pc', offerId: hank.offerIds.minipc, ...PC, diskGb: 2 });
  assert.ok(spaceIn());
  await rita.call('cart.update', { id: spaceIn().id, gb: 4 });
  assert.equal(spaceIn().gb, 4);
  assert.equal(spaceIn().copies.length, 1);
  await rita.call('cart.remove', { id: rita.state().cart.items.find((i) => i.kind === 'pc').id });
  assert.deepEqual(rita.state().cart.items, []);
  assert.match(rita.toasts.at(-1), /only for that PC/);
  await assert.rejects(rita.call('rent.storage', { copies: space.copies, use: 'os', agreeRules: RULES }), /Put a PC in your cart first/);
});

test('from the cart to the rented PC: the extra space is there at the first start and the PC goes on without it', async () => {
  await cartWithSpace(3);
  const { rentalIds } = await assemble();
  assert.equal(rentalIds.length, 2);
  const [pc, space] = rentalIds;
  await waitFor(() => rental(pc)?.state === 'active', 30000, 'the PC');
  assert.deepEqual(rental(pc).space, { gb: 3, state: 'ready', text: 'In the folder extra-space on your PC.' });
  assert.equal(rental(pc).storageOnStop, null, 'nothing in it can be kept');
  assert.equal(rental(space).use, 'os');
  assert.equal(rental(space).message, 'More space for your PC');
  assert.equal(hank.hostRole.vms.get(pc).vm.extraDisk, disk(space));
  assert.ok(fs.existsSync(disk(space)));

  // Its key stays with the renter: not on the host's disk, not in the state.
  const { key } = rita.profile.readSecret(`rental-${space}`);
  assert.equal(key.length, 43);
  assert.ok(!hank.logs.join('\n').includes(key));
  assert.ok(!JSON.stringify(rita.state()).includes(key));

  // The connection breaks: the same space opens again, not a new one.
  rita.renterRole.sessions.get(pc).conn.end();
  await waitFor(() => rental(pc).space.state !== 'ready', 10000, 'the connection to end');
  await waitFor(() => rental(pc).space.state === 'ready', 30000, 'the extra space to open again');
  assert.equal(rental(pc).state, 'active', 'not shown as ready before it is open');
  assert.ok(!rita.toasts.some((t) => /new and empty/.test(t)));

  // It is not for files.
  await assert.rejects(rita.call('files.upload', { paths: [__filename] }), /storage/);

  // The storage ends: the PC goes on, and the disk is deleted when the PC lets go of it.
  await rita.call('rental.end', { rentalId: space });
  await waitFor(() => rental(pc).space === null, 10000, 'the extra space to be gone');
  assert.equal(rental(pc).state, 'active');
  await rita.call('rental.end', { rentalId: pc });
  await waitFor(() => !fs.existsSync(disk(space) || ''), 20000, 'the disk to be deleted');
});

test('the PC ends: the renter app ends its extra space too, although files would be kept', async () => {
  await cartWithSpace(3);
  const { rentalIds: [pc, space] } = await assemble();
  await waitFor(() => rental(pc)?.state === 'active', 30000, 'the PC');
  await hank.hub.rpc('end_rental', { p_rental: pc });
  await rita.freshSync();
  await waitFor(async () => (await row(space)).state === 'ended', 20000, 'the storage to end');
  await waitFor(() => rita.toasts.some((t) => /Your PC has ended, so its extra space ended too/.test(t)), 5000, 'the renter to be told');
});

test('a host that says no: nothing is paid and the PC starts normally', async () => {
  for (const [what, set, unset, text] of [
    ['an older FastCompute', () => { hank.extraSpace = false; }, () => { hank.extraSpace = true; }, /older FastCompute/],
    ['no room', () => { hank.hostRole.spaces.check = async () => { throw Object.assign(new Error('x'), { say: SAY.full }); }; },
      () => { delete hank.hostRole.spaces.check; }, /no room for that much extra space/],
  ]) {
    await cartWithSpace(3);
    const paid = rita.toasts.length;
    set();
    const { rentalIds } = await assemble().finally(unset);
    assert.equal(rentalIds.length, 1, `${what}: only the PC`);
    const said = rita.toasts.slice(paid).find((t) => /starts without the extra space/.test(t));
    assert.match(said, /You did not pay for it\./);
    assert.match(said, text);
    await waitFor(() => rental(rentalIds[0])?.state === 'active', 30000, 'the PC');
    assert.equal(rental(rentalIds[0]).space, null);
    assert.equal((await hub.db.query("select count(*)::int as n from rentals where renter = $1 and kind = 'storage' and state <> 'ended'",
      [rita.user.id])).rows[0].n, 0);
    await endAll();
  }
});

test('the host refuses storage with files, of somebody else, on another PC, a second one and a PC with a graphics card', async () => {
  await rita.call('cart.clear');
  await rita.call('cart.add', { kind: 'pc', offerId: hank.offerIds.minipc, ...PC });
  const [pcId] = (await assemble()).rentalIds;
  await waitFor(() => rental(pcId)?.state === 'active', 30000, 'the PC');
  const pc = rita.renterRole.renting.find((r) => r.rental_id === pcId);
  const ask = (question) => rita.renterRole.spaces.say(pc, question, 20000);
  const refused = (question, message) => assert.rejects(ask(question), { message });
  // Storage on hank's PC (and a copy on hugo's), rented for files.
  const rent = async (e, one = true) => {
    const { copies } = await e.call('rent.quoteStorage', { gb: 1, offerId: hank.offerIds.storage });
    const { rentalIds } = await e.call('rent.storage', { copies: one ? copies.slice(0, 1) : copies, use: 'files', agreeRules: RULES });
    await e.freshSync();
    const on = (host) => rentalIds.find((id) => e.renterRole.renting.find((r) => r.rental_id === id)?.host?.pubkey === host);
    return [on(pc.host.pubkey), rentalIds.find((id) => id !== on(pc.host.pubkey))];
  };

  await refused({ gb: 1e7 }, SAY.full);
  await refused({ gb: 0 }, SAY.no);
  await refused({ storage: 5 }, SAY.wrong);
  await refused({ storage: crypto.randomUUID() }, SAY.unknown);

  const [mine, elsewhere] = await rent(rita, false);
  await refused({ storage: elsewhere }, SAY.unknown);
  fs.writeFileSync(path.join(ROOT, 'hello.txt'), 'hello');
  await rita.call('files.upload', { paths: [path.join(ROOT, 'hello.txt')] });
  await waitFor(() => hank.hostRole.ensureStore().usedBytes(mine) > 0, 20000, 'the file to be stored');
  await refused({ storage: mine }, SAY.files);

  const rob = await mk('rob');
  const [robs] = await rent(rob);
  await refused({ storage: robs }, SAY.wrong);

  const [first] = await rent(rita);
  const [second] = await rent(rita);
  hank.hostRole.vms.get(pcId).graphics = true;
  await refused({ gb: 1 }, SAY.card);
  await refused({ storage: first }, SAY.card);
  hank.hostRole.vms.get(pcId).graphics = null;
  // An empty one is fine. The PC runs already, so it gets the disk at its next start.
  assert.equal((await ask({ storage: first })).later, true);
  assert.equal((await ask({ storage: first })).later, true, 'the same question again');
  await refused({ storage: second }, SAY.second);
  assert.ok(fs.existsSync(disk(first)));
  await rita.call('rental.end', { rentalId: first });
  await waitFor(() => !fs.existsSync(disk(first) || ''), 20000, 'the disk to be deleted');
  await assert.rejects(ask({ storage: first }), /can not be extra space|does not know that storage/);
  assert.equal((await ask({ storage: second })).later, true);
});

test('the disk can not be made: the host ends the storage, the renter gets every credit back and the PC starts', async () => {
  await cartWithSpace(3);
  const cost = spaceIn().oneTime;
  assert.ok(cost > 0);
  const tools = hank.hostRole.spaces.tools();
  hank.hostRole.spaces.tools = () => ({ ...tools, makeExtraDisk: async () => { throw new Error('the drive is broken'); } });
  const before = await micro(rita);
  const { rentalIds } = await assemble().finally(() => { delete hank.hostRole.spaces.tools; });
  assert.equal(rentalIds.length, 1);
  assert.ok(rita.toasts.some((t) => t.includes(SAY.failed)));
  await waitFor(() => rental(rentalIds[0])?.state === 'active', 30000, 'the PC');
  const storage = (await hub.db.query("select * from rentals where renter = $1 and kind = 'storage' order by created_at desc limit 1", [rita.user.id])).rows[0];
  assert.equal(storage.state, 'ended');
  assert.ok(before - await micro(rita) < cost * 1e6, 'the storage was paid back');
});
