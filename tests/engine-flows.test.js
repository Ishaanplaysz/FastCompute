'use strict';
// The engine through the local test hub, the way the PC app uses it: the welcome credits, sharing with the host
// promise, the market, renting and ending a rental with the wallet adding up, Help tickets, bans, old apps and old
// hubs, safe links, sharing limits, the most accounts kept on one PC, the
// state the UI is promised (app/shared/contract.js) and the `fc status` command line.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// A fixed, made-up PC, so sharing limits are the same on every machine (and no PowerShell/QEMU probing).
const MACHINE = { cpuModel: 'Test CPU', cores: 8, ramGb: 16, gpuName: null, gpuSupported: false, accel: 'tcg', diskFreeGb: 200,
  windowsEdition: null, windowsBuild: null, win11Pro: false };
const machineModule = require.resolve('../engine/machine');
require.cache[machineModule] = { id: machineModule, filename: machineModule, loaded: true, exports: {
  detectMachine: async () => ({ ...MACHINE }),
  // A made-up code for each PC (profile), like engine/machine.js gives in local hub mode.
  pcCode: async ({ extra = '' } = {}) => crypto.createHash('sha256').update(`test-pc:${extra}`).digest('hex'),
} };

const { startHub } = require('../hub-local/server');
const { Engine } = require('../engine/engine');
const { createStandaloneBridge } = require('../engine/bridge');
const { startControlServer } = require('../engine/control');
const { defaultRoot } = require('../engine/profile');
const { APP_VERSION } = require('../engine/version');
const { hubError } = require('../engine/hub/errors');
const legal = require('../engine/legal');

const { termsVersion: TERMS, rulesVersion: RULES, hostVersion: HOST } = legal.load();
const AGREE = { version: TERMS, ageGroup: 'adult' };
const WELCOME = 'Welcome! You got 200 free credits.';
const UPDATING = 'FastCompute is being updated. Please try again in a few minutes.';
const FC = path.join(__dirname, '..', 'bin', 'fc.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ROOT;
let hub;
const engines = [];
let hank; // shares his PC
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
  const settings = path.join(dir, 'settings.json');
  if (!fs.existsSync(settings)) fs.writeFileSync(settings, JSON.stringify({ turbo: { folderEnabled: false } })); // no folders in the home folder
  const seen = { toasts: [], opened: [], mails: [], logs: [] };
  const bridge = {
    ...createStandaloneBridge({}),
    openExternal: async (url) => { seen.opened.push(url); },
    openMail: async (url) => { seen.mails.push(url); },
    installUpdate: async () => {},
  };
  const e = new Engine({
    profileName,
    config: { root: ROOT, hub: { mode: 'local', url: hub.url }, transport: 'tcp', fakeVm: true, resultsDir: path.join(ROOT, 'results') },
    bridge,
    log: (line) => seen.logs.push(line),
  });
  Object.assign(e, seen);
  e.on('toast', (t) => e.toasts.push(t));
  engines.push(e);
  await e.start();
  return e;
}

// Someone else on their own PC (their own PC code, so their own free 200 credits). They used FastCompute on 7 days,
// so what they earn is not held for 24 hours (that is tested in hub-db.test.js).
async function dbUser(name) {
  const uid = await hub.db.upsertUser({ provider: 'dev', sub: `db-${name}`, email: `${name}@db.test`, meta: { full_name: name } });
  await hub.db.call(uid, 'ensure_profile', { p_pc_code: crypto.createHash('sha256').update(`db-pc:${name}`).digest('hex') });
  await hub.db.query('update profiles set use_days = 7 where id = $1', [uid]);
  await hub.db.call(uid, 'accept_terms', { p_version: TERMS, p_age_group: 'adult' });
  return uid;
}

async function dbDevice(uid, name) {
  const d = await hub.db.call(uid, 'register_device', { p_pubkey: crypto.randomBytes(32).toString('base64'), p_name: name, p_info: { accel: 'tcg' } });
  await hub.db.call(uid, 'device_sync', { p_device: d.id });
  return d.id;
}

const micro = async (uid) => Number((await hub.db.query('select credits_micro from profiles where id = $1', [uid])).rows[0].credits_micro);
const ledgerSum = async (uid) => Number((await hub.db.query(
  "select coalesce(sum(delta_micro), 0) as s from ledger where user_id = $1 and coalesce(currency, 'platform') = 'platform'", [uid])).rows[0].s);
const offerOf = async (e) => (await hub.db.query(
  "select * from offers where device_id = $1 and kind = 'minipc' and coalesce(share_as, 'pc') = 'pc'", [e.identity.deviceId])).rows[0];

test.before(async () => {
  fs.mkdirSync(path.join(defaultRoot(), 'test'), { recursive: true });
  ROOT = fs.mkdtempSync(path.join(defaultRoot(), 'test', 'engine-flows-'));
  hub = await startHub({ port: 0, dataDir: null });
  hank = await mk('pc-host');
  rita = await mk('pc-renter');
  await hank.signInDev('hank', AGREE);
  await rita.signInDev('rita', AGREE);
});

test.after(async () => {
  for (const e of engines) await e.stop().catch(() => {});
  await hub?.close().catch(() => {});
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

test('a new account gets 200 free credits and one welcome, not a new welcome every time the app opens', async () => {
  const s = rita.state();
  assert.equal(s.user.name, 'rita');
  assert.equal(s.user.credits, 200);
  assert.equal(s.legal.termsNeeded, false);
  assert.equal(rita.toasts.filter((t) => t.text === WELCOME).length, 1);
  const wallet = await rita.call('wallet.history');
  assert.deepEqual(wallet.ledger.map((l) => [l.amount, l.unit, l.reason]), [[200, 'credits', 'signup_bonus']]);

  // The app is closed and opened again: it carries on as rita by itself.
  await rita.stop();
  rita = await mk('pc-renter');
  await waitFor(() => rita.user, 20000, 'rita to be signed in again');
  assert.equal(rita.state().user.credits, 200);
  await sleep(200);
  assert.deepEqual(rita.toasts.filter((t) => t.text === WELCOME), [], 'rita was already welcomed on this PC');
  const again = await rita.call('wallet.history');
  assert.equal(again.ledger.filter((l) => l.reason === 'signup_bonus').length, 1, 'the bonus is given once');
});

test('turning sharing on needs the host promise every time, and the share shows in the market', async () => {
  await assert.rejects(hank.call('sharing.update', { kind: 'minipc', enabled: true }), { message: 'Please agree to the host rules first.' });
  await assert.rejects(hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: `${HOST}x` }), /host rules first/);
  assert.equal(hank.state().sharing.minipc.enabled, false);

  const prices = { cpuCoreHour: 1.25, ramGbHour: 0.5, diskGbDay: 0.2 };
  const sharing = await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 4, diskGb: 20, prices });
  assert.equal(sharing.minipc.enabled, true);
  const offer = await waitFor(async () => {
    const o = await offerOf(hank);
    return o?.active ? o : null;
  }, 20000, "hank's share to be published");
  assert.deepEqual(offer.cap, { cores: 2, ram_gb: 4, disk_gb: 20 });
  assert.equal(Number(offer.prices.cpu_core_h), 1_250_000);
  const { rows: promises } = await hub.db.query("select version from consents where user_id = $1 and kind = 'host'", [hank.user.id]);
  assert.deepEqual(promises.map((p) => p.version), [HOST], "hank's host promise was recorded");

  const market = async (e) => (await e.call('market.list', { kind: 'minipc' })).find((o) => o.offerId === offer.id);
  const listed = await waitFor(() => market(rita), 20000, "hank's share in rita's market");
  assert.equal(listed.kind, 'minipc');
  assert.equal(listed.host, `Host #${hank.identity.deviceAlias}`);
  assert.deepEqual(listed.cap, { cores: 2, ramGb: 4, diskGb: 20 });
  assert.equal(listed.prices.cpuCoreHour, 1.25);
  assert.equal(listed.prices.ramGbHour, 0.5);
  assert.equal(listed.online, true);
  assert.equal(listed.internet, true, "a mini-PC uses the renter's own internet");
  assert.equal(await market(hank), undefined, 'nobody sees their own share in the market');
  const all = await rita.call('market.list', { kind: 'all' });
  assert.ok(all.some((o) => o.offerId === offer.id));

  await hank.call('sharing.update', { kind: 'minipc', prices: { cpuCoreHour: 2 } });
  await waitFor(async () => (await market(rita))?.prices.cpuCoreHour === 2, 20000, 'the new price in the market');

  // Turned off right after a change (before the next sync shows the offer): it must still be turned off at the hub.
  await hank.call('sharing.update', { kind: 'minipc', enabled: false }); // turning it off never needs the promise
  assert.equal((await offerOf(hank)).active, false, 'the hub was told at once');
  await waitFor(async () => !(await market(rita)), 20000, 'the share to leave the market');
  assert.equal((await offerOf(hank)).active, false);
  await assert.rejects(hank.call('sharing.update', { kind: 'minipc', enabled: true }), /host rules first/, 'asked again next time');
});

test('People at the same time: the PC is split into equal places at the hub (v11) and in the market', async () => {
  const { rows: [meta] } = await hub.db.query('select hub_version from hub_meta where id = 1');
  await hub.db.query('update hub_meta set hub_version = greatest(hub_version, 11) where id = 1');
  await hank.checkHub();
  try {
    await assert.rejects(hank.call('sharing.update', { kind: 'minipc', slots: 5 }), /between 1 and 4/);
    const sharing = await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 4, ramGb: 8, diskGb: 40, slots: 2 });
    assert.equal(sharing.minipc.slots, 2);
    const offer = await waitFor(async () => {
      const o = await offerOf(hank);
      return o?.active && o.slots === 2 ? o : null;
    }, 20000, 'the places at the hub');
    const listed = await waitFor(async () => (await rita.call('market.list', { kind: 'minipc' })).find((o) => o.offerId === offer.id),
      20000, 'the split PC in the market');
    assert.deepEqual([listed.slots, listed.slotsFree], [2, 2]);
    assert.deepEqual(listed.slotCap, { cores: 2, ramGb: 4, diskGb: 20 });
    assert.deepEqual(listed.cap, { cores: 2, ramGb: 4, diskGb: 20 }, 'one person never gets more than one place');

    // Sharing fewer cores than people lowers the people; picking more people than cores is refused.
    assert.equal((await hank.call('sharing.update', { kind: 'minipc', cores: 1 })).minipc.slots, 1);
    await assert.rejects(hank.call('sharing.update', { kind: 'minipc', slots: 2 }), { message: 'Each person needs at least 1 core and 1 GB of memory. Pick up to 1 person.' });
    await waitFor(async () => (await offerOf(hank))?.slots === 1, 20000, 'one place at the hub');
  } finally {
    await hank.call('sharing.update', { kind: 'minipc', enabled: false }).catch(() => {});
    await hub.db.query('update offers set slots = null where device_id = $1', [hank.identity.deviceId]);
    await hub.db.query('update hub_meta set hub_version = $1 where id = 1', [meta.hub_version]);
    await hank.checkHub();
  }
});

test('a share turned off right after it was first turned on is off at the hub too', async (t) => {
  // Until its next sync (and until the hub's answer to publishing it arrives) this PC has not seen its new offer;
  // turning it off must still reach the hub, or the market keeps showing a PC whose app says it is not sharing.
  const pc = await mk('pc-quick');
  await pc.signInDev('quinn', AGREE);
  let open;
  const gate = new Promise((resolve) => {
    open = resolve;
    setTimeout(resolve, 15000).unref(); // never hangs the run
  });
  t.after(() => open());
  const rpc = pc.hub.rpc.bind(pc.hub);
  pc.hub.rpc = async (fn, args) => {
    if (fn === 'device_sync') await gate; // no sync finishes during this test
    const answer = await rpc(fn, args);
    if (fn === 'upsert_offer' && args.p_active) await gate; // the hub's answer to publishing it arrives late
    return answer;
  };
  await pc.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 1, ramGb: 1, diskGb: 5 });
  await waitFor(async () => (await offerOf(pc))?.active, 10000, 'the share to be published');
  await pc.call('sharing.update', { kind: 'minipc', enabled: false });
  assert.equal((await offerOf(pc)).active, false);
  assert.equal(pc.state().sharing.minipc.enabled, false);
});

test('renting, paying and ending: the wallet adds up and no credits appear or vanish', async () => {
  const host = await dbUser('dora');
  const hostDev = await dbDevice(host, 'dora-pc');
  const offer = await hub.db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 },
    p_prices: { cpu_core_h: 2_000_000, ram_gb_h: 500_000, disk_gb_day: 0, net_gb: 0 }, p_internet: true, p_agreed_host: HOST,
  });
  const before = { rita: await micro(rita.user.id), host: await micro(host) };

  const r = await rita.call('rent.minipc', { offerId: offer.id, cores: 2, ramGb: 2, diskGb: 5, backup: false, agreeRules: RULES });
  assert.equal(r.state, 'starting');
  assert.ok(rita.toasts.some((t) => /Your mini-PC is starting/.test(t.text)));
  await rita.freshSync();
  const rental = rita.state().rentals.find((x) => x.id === r.rentalId);
  assert.equal(rental.kind, 'minipc');
  assert.deepEqual(rental.spec, { cores: 2, ramGb: 2, diskGb: 5 });
  assert.equal(rental.payWith, 'platform');
  assert.equal(rental.spentCredits, 0);
  assert.equal(rita.state().user.credits, 200, 'nothing is paid up front');

  // Ten minutes of use: 2 cores and 2 GB (v15: the renter's app said the mini-PC is ready ten minutes ago).
  await hub.db.query("update rentals set last_report = now() - interval '600 seconds', ready_at = now() - interval '600 seconds' where id = $1", [r.rentalId]);
  await hub.db.call(host, 'report_usage', { p_rental: r.rentalId, p_device: hostDev, p_usage: { cpu_core_s: 1200, ram_gb_s: 1200 } });
  await rita.call('rental.end', { rentalId: r.rentalId });
  await rita.call('rental.end', { rentalId: r.rentalId }); // a double click is harmless
  await rita.freshSync();

  const { rows: [row] } = await hub.db.query('select state, charged_micro from rentals where id = $1', [r.rentalId]);
  const charged = Number(row.charged_micro);
  assert.equal(row.state, 'ended');
  assert.ok(Math.abs(charged - 833_333) <= 1, `charged ${charged} micro-credits`);
  const after = { rita: await micro(rita.user.id), host: await micro(host) };
  assert.equal(before.rita - after.rita, charged, 'the renter paid exactly what the rental cost');
  const earned = after.host - before.host;
  assert.equal(earned, Math.floor(charged / 2), 'the host got half (the platform fee is the other half)');
  assert.equal(after.rita + after.host + (charged - earned), before.rita + before.host, 'nothing appeared or vanished');
  assert.equal(await ledgerSum(rita.user.id), after.rita, "every change to rita's credits is in her ledger");
  assert.equal(await ledgerSum(host), after.host, "every change to the host's credits is in the host's ledger");

  const s = rita.state();
  assert.equal(s.user.credits, Math.round(after.rita / 1e4) / 100);
  const ended = s.rentals.find((x) => x.id === r.rentalId);
  assert.equal(ended.state, 'ended');
  assert.equal(ended.spentCredits, Math.round(charged / 1e4) / 100);
  const wallet = await rita.call('wallet.history');
  const total = wallet.ledger.reduce((sum, l) => sum + l.amount, 0);
  assert.equal(Math.round(total * 100) / 100, s.user.credits, 'the wallet page adds up to the balance');
  assert.ok(wallet.ledger.some((l) => l.reason === 'rent' && l.amount < 0 && l.unit === 'credits'));
});

test('a mini-PC that moves to its backup host: every credit the renter pays reaches a host or the platform fee', async () => {
  const offer = (uid, dev, prices) => hub.db.call(uid, 'upsert_offer', {
    p_device: dev, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 }, p_prices: prices, p_internet: true, p_agreed_host: HOST,
  });
  const mona = await dbUser('mona');
  const monaDev = await dbDevice(mona, 'mona-pc');
  const monaOffer = await offer(mona, monaDev, { cpu_core_h: 1_000_000, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 });
  const bart = await dbUser('bart'); // the most trusted PC online: picked as the backup host (v15: not by price)
  const bartDev = await dbDevice(bart, 'bart-pc');
  await offer(bart, bartDev, { cpu_core_h: 1, ram_gb_h: 1, disk_gb_day: 1, net_gb: 1 });
  await hub.db.query('update profiles set trust_minipc = 90 where id = $1', [bart]);
  const all = async () => new Map((await hub.db.query('select id, credits_micro from profiles')).rows.map((p) => [p.id, Number(p.credits_micro)]));
  const before = await all();
  const { rows: [{ last }] } = await hub.db.query('select coalesce(max(id), 0)::bigint as last from ledger');
  const row = async (id) => (await hub.db.query('select * from rentals where id = $1', [id])).rows[0];
  const ownerOf = async (dev) => (await hub.db.query('select owner from devices where id = $1', [dev])).rows[0].owner;
  const report = async (id, seconds) => {
    const r = await row(id);
    await hub.db.query(`update rentals set last_report = now() - make_interval(secs => $2),
                          ready_at = least(coalesce(ready_at, now()), now() - make_interval(secs => $2)) where id = $1`, [id, seconds]);
    return hub.db.call(await ownerOf(r.host_device), 'report_usage', { p_rental: id, p_device: r.host_device, p_usage: { cpu_core_s: seconds } });
  };

  const { rentalId } = await rita.call('rent.minipc', { offerId: monaOffer.id, cores: 1, ramGb: 1, diskGb: 1, backup: true, agreeRules: RULES });
  const first = await row(rentalId);
  assert.ok(first.standby_device, 'a backup host was reserved');
  const backupOwner = await ownerOf(first.standby_device);
  assert.equal(backupOwner, bart);
  // v15: mona's app (V0.0.2.1+) says when bart's PC saved its copy; the +25% starts only then
  await hub.db.call(mona, 'backup_received', { p_rental: rentalId });
  await report(rentalId, 3600); // 1 core for an hour at 1 credit: 1 credit + 25% for the backup host
  assert.equal(before.get(rita.user.id) - await micro(rita.user.id), 1_250_000);
  assert.equal(await micro(mona) - before.get(mona), 500_000, 'the host keeps half');
  assert.equal(await micro(bart) - before.get(bart), 125_000, 'the backup host keeps half of the 25%');

  // mona's PC disappears (bart's app is still online); rita's app notices and asks for the move (renter.js checkFailovers).
  await hub.db.query("update devices set last_seen = now() - interval '10 minutes' where id = $1", [monaDev]);
  await hub.db.call(bart, 'device_sync', { p_device: bartDev });
  await rita.freshSync();
  assert.equal(rita.renterRole.renting.find((r) => r.rental_id === rentalId).host.online, false);
  await rita.renterRole.checkFailovers();
  const moved = await row(rentalId);
  assert.equal(moved.host_device, first.standby_device, 'the backup host is the new host');
  assert.equal(moved.state, 'failover');
  assert.equal(moved.epoch, 2);
  await waitFor(async () => {
    await rita.freshSync();
    return rita.toasts.some((t) => t.text === 'Your host went offline. Moving your mini-PC to its backup host…');
  }, 10000, 'rita to be told');
  assert.equal(rita.state().rentals.find((r) => r.id === rentalId).state, 'failover');

  await report(rentalId, 1800); // half an hour more, now on bart's PC
  await rita.call('rental.end', { rentalId });
  const ended = await row(rentalId);
  assert.equal(ended.state, 'ended');
  const charged = Number(ended.charged_micro);
  assert.ok(charged >= 1_750_000 && charged <= 1_875_000, `charged ${charged}`);

  // Every account in the hub: credits changed only through ledger rows, and nobody but the renter paid.
  const after = await all();
  const { rows: moves } = await hub.db.query(
    "select user_id, sum(delta_micro)::bigint as delta from ledger where id > $1 and coalesce(currency, 'platform') = 'platform' group by user_id", [last]);
  const delta = new Map(moves.map((m) => [m.user_id, Number(m.delta)]));
  for (const [id, credits] of after) assert.equal(credits - (before.get(id) ?? 0), delta.get(id) ?? 0, `credits of ${id}`);
  const { rows: [sums] } = await hub.db.query(`select
      coalesce(sum(-delta_micro) filter (where reason = 'rent'), 0)::bigint as paid,
      coalesce(sum(delta_micro) filter (where reason in ('earn', 'earn_backup')), 0)::bigint as earned,
      count(*) filter (where reason not in ('rent', 'earn', 'earn_backup'))::int as other
    from ledger where rental_id = $1 and coalesce(currency, 'platform') = 'platform'`, [rentalId]);
  assert.equal(Number(sums.paid), charged, 'the renter paid exactly what the rental charged');
  assert.equal(sums.other, 0);
  const earned = Number(sums.earned);
  assert.ok(earned <= charged / 2 && earned >= charged / 2 - 4, `hosts earned ${earned} of ${charged}: half, the rest is the fee`);
  assert.equal(before.get(rita.user.id) - after.get(rita.user.id), charged);
  await rita.freshSync();
  const s = rita.state().rentals.find((r) => r.id === rentalId);
  assert.equal(s.state, 'ended');
  assert.equal(s.spentCredits, Math.round(charged / 1e4) / 100);
});

test('the state has every field the UI contract documents (app/shared/contract.js)', async (t) => {
  // hank hosts someone's mini-PC so his "hosting" list has an entry; rita has her rental from the last test.
  await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 10 });
  const offer = await waitFor(async () => {
    const o = await offerOf(hank);
    return o?.active ? o : null;
  }, 20000, "hank's share");
  const guest = await dbUser('gus');
  const guestDev = await dbDevice(guest, 'gus-pc');
  const rental = await hub.db.call(guest, 'create_rental', {
    p_offer: offer.id, p_renter_device: guestDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false, p_agreed_rules: RULES,
  });
  t.after(async () => {
    await hub.db.call(guest, 'end_rental', { p_rental: rental.rental_id }).catch(() => {});
    await hank.call('sharing.update', { kind: 'minipc', enabled: false }).catch(() => {});
  });
  await waitFor(async () => {
    await hank.freshSync();
    return hank.state().hosting.length > 0;
  }, 20000, "hank's hosting list");

  const contract = path.join(__dirname, '..', 'app', 'shared', 'contract.js');
  const shape = contractShape(contract, 'State (pushed with');
  for (const [who, e] of [['hank', hank], ['rita', rita]]) {
    const s = e.state();
    assert.deepEqual(missing(shape, s, 'state'), [], `${who}: documented but missing`);
    const undocumented = Object.keys(s).filter((k) => !shape.keys.has(k));
    assert.deepEqual(undocumented, [], `${who}: state fields the contract does not mention`);
    assert.ok(s.accounts.length > 0 && s.user);
  }
  assert.ok(rita.state().rentals.length > 0, 'rentals were checked');
  assert.ok(hank.state().hosting.length > 0, 'hosting was checked');
  assert.equal(hank.state().hosting[0].renter.startsWith('Renter #'), true);
});

test('a new account\'s earnings from sharing wait 24 hours: "on hold" in the wallet, then added by themselves', async (t) => {
  // hank started using FastCompute today (a new account); hal rents a mini-PC from him.
  await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 10 });
  t.after(() => hank.call('sharing.update', { kind: 'minipc', enabled: false }).catch(() => {}));
  const offer = await waitFor(async () => {
    const o = await offerOf(hank);
    return o?.active ? o : null;
  }, 20000, "hank's share");
  const hal = await dbUser('hal');
  const halDev = await dbDevice(hal, 'hal-pc');
  const rental = await hub.db.call(hal, 'create_rental', {
    p_offer: offer.id, p_renter_device: halDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false, p_agreed_rules: RULES,
  });
  t.after(() => hub.db.call(hal, 'end_rental', { p_rental: rental.rental_id }).catch(() => {}));
  await hank.freshSync();
  const before = { state: hank.state().user, micro: await micro(hank.user.id) };
  assert.equal(before.state.newAccount, true);

  await hub.db.query("update rentals set last_report = now() - interval '600 seconds', ready_at = now() - interval '600 seconds' where id = $1", [rental.rental_id]);
  await hub.db.call(hank.user.id, 'report_usage', { p_rental: rental.rental_id, p_device: hank.identity.deviceId, p_usage: { cpu_core_s: 600 } });
  await hank.freshSync();
  const held = hank.state().user;
  assert.equal(await micro(hank.user.id), before.micro, 'nothing is added yet');
  assert.ok(held.heldCredits > before.state.heldCredits, `on hold: ${held.heldCredits}`);
  const until = Date.parse(held.heldUntil);
  assert.ok(until > Date.now() + 23.9 * 3600e3 && until <= Date.now() + 24 * 3600e3 + 60e3, held.heldUntil);
  const rows = (await hank.call('wallet.history')).ledger.filter((l) => l.hold === 'held');
  assert.ok(rows.length >= 1 && rows.every((l) => l.amount > 0 && l.holdUntil), JSON.stringify(rows));

  // 24 hours later (a made-up time): the next sync adds them by itself.
  const { rows: due } = await hub.db.query(
    "update ledger set hold_until = now() - interval '1 second' where user_id = $1 and hold_state = 'held' returning delta_micro", [hank.user.id]);
  await hank.freshSync();
  assert.equal(await micro(hank.user.id) - before.micro, due.reduce((sum, r) => sum + Number(r.delta_micro), 0), 'the held credits were added');
  assert.equal(hank.state().user.heldCredits, 0);
  assert.ok((await hank.call('wallet.history')).ledger.some((l) => l.hold === 'released'));
});

test('a problem report with the app\'s notes leaves private things out and gets a ticket number', async () => {
  const logs = path.join(ROOT, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJyaXRhIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ';
  fs.writeFileSync(path.join(logs, 'pc-renter.log'), [
    '08:00:01 signed in as rita.smith@example.com',
    `08:00:02 session {"access_token":"${jwt}","refresh_token":"r3fr3sh"}`,
    '08:00:03 tunnel to 203.0.113.50:5000 failed',
    String.raw`08:00:04 folder C:\Users\Rita\Documents\FastCompute`,
    '08:00:05 version 0.0.1.4 is fine',
  ].join('\r\n'));

  const withNotes = await rita.call('support.reportProblem', { text: '  The terminal froze.  ', includeLogs: true });
  assert.match(withNotes.ticket, /^FC-\d{6}$/);
  const plain = await rita.call('support.reportProblem', { text: 'It is slow.', includeLogs: false });
  const { rows } = await hub.db.query('select code, kind, platform, app_version, text, logs from support_tickets where user_id = $1 order by id', [rita.user.id]);
  const sent = rows.find((x) => x.code === withNotes.ticket);
  assert.deepEqual([sent.kind, sent.platform, sent.app_version, sent.text], ['problem', 'pc', APP_VERSION, 'The terminal froze.']);
  assert.match(sent.logs, /^== pc-renter\.log\n/);
  for (const kept of ['[email]', '"access_token":"[hidden]"', '[ip]:5000', String.raw`C:\Users\[user]\Documents`, 'version 0.0.1.4 is fine']) {
    assert.ok(sent.logs.includes(kept), kept);
  }
  for (const secret of ['rita.smith', 'example.com', 'eyJ', 'r3fr3sh', '203.0.113.50', String.raw`\Rita\ `.trim()]) {
    assert.ok(!sent.logs.includes(secret), `leaked ${secret}`);
  }
  assert.equal(rows.find((x) => x.code === plain.ticket).logs, null, 'no notes unless the person ticks the box');

  const count = rows.length;
  await assert.rejects(rita.call('support.reportProblem', { text: 'hi' }), { message: 'Please write a few words about what went wrong.' });
  await assert.rejects(rita.call('support.reportProblem', { text: 'x'.repeat(4001) }), /too long/);
  assert.equal((await hub.db.query('select count(*)::int as n from support_tickets where user_id = $1', [rita.user.id])).rows[0].n, count,
    'nothing was sent');
});

test('Help limits reports to 5 an hour, and reporting a rental never tells who the other side was', async () => {
  for (let i = 0; i < 5; i++) await hank.call('support.reportProblem', { text: `Problem number ${i + 1}.` });
  await assert.rejects(hank.call('support.reportProblem', { text: 'One more problem.' }), /You sent 5 reports in the last hour/);

  const { rows: [r] } = await hub.db.query("select r.id, d.owner from rentals r join devices d on d.id = r.host_device where r.renter = $1 order by r.created_at limit 1",
    [rita.user.id]);
  const out = await rita.call('support.reportUser', { rentalId: r.id.toUpperCase(), reason: ' Mining ', text: 'It was mining.' });
  assert.deepEqual(Object.keys(out), ['ticket'], 'only the ticket number comes back');
  const { rows: [ticket] } = await hub.db.query('select kind, reason, rental_id, reported_user, text from support_tickets where code = $1', [out.ticket]);
  assert.deepEqual(ticket, { kind: 'report', reason: 'mining', rental_id: r.id, reported_user: r.owner, text: 'It was mining.' });

  const a = await dbUser('ann');
  const b = await dbUser('ben');
  const bDev = await dbDevice(b, 'ben-pc');
  const aDev = await dbDevice(a, 'ann-pc');
  const theirs = await hub.db.call(b, 'upsert_offer', {
    p_device: bDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 2, ram_gb: 2, disk_gb: 10 }, p_prices: {}, p_internet: true, p_agreed_host: HOST,
  });
  const other = await hub.db.call(a, 'create_rental', {
    p_offer: theirs.id, p_renter_device: aDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false, p_agreed_rules: RULES,
  });
  await assert.rejects(rita.call('support.reportUser', { rentalId: other.rental_id, reason: 'rude' }), /unknown rental/,
    "nobody can report (or learn about) other people's rentals");
  await assert.rejects(rita.call('support.reportUser', { rentalId: r.id, reason: 'spam' }), { message: 'Pick what happened.' });
  await assert.rejects(rita.call('support.reportUser', { rentalId: 'abc', reason: 'rude' }), { message: 'Pick the rental to report.' });
});

test('bans and blocked internet connections show the ban screen, which goes away when lifted', async (t) => {
  t.after(async () => {
    await hub.db.query('update profiles set banned_at = null, ban_reason = null where id = $1', [rita.user.id]);
    await hub.db.query("delete from ip_bans where ip = '127.0.0.1'");
  });
  await hub.db.query("update profiles set banned_at = now(), ban_reason = 'ad farming' where id = $1", [rita.user.id]);
  await assert.rejects(rita.call('market.list', { kind: 'minipc' }), /banned from FastCompute for ad farming/);
  assert.equal(rita.state().blocked.kind, 'account');
  assert.match(rita.state().blocked.message, /^This Google account is banned from FastCompute for ad farming\. If you think this is a mistake, write to Support\.FastCompute@gmail\.com\.$/);
  await hub.db.query('update profiles set banned_at = null, ban_reason = null where id = $1', [rita.user.id]);
  await rita.freshSync();
  assert.equal(rita.state().blocked, null, 'unbanned: the app works again');

  await hub.db.query("insert into ip_bans (ip, offences, blocked_until) values ('127.0.0.1', 2, now() + interval '90 days')");
  await assert.rejects(rita.call('wallet.history'), /blocked on this internet connection until/);
  assert.equal(rita.state().blocked.kind, 'ip');
  await hub.db.query("delete from ip_bans where ip = '127.0.0.1'");
  await rita.freshSync();
  assert.equal(rita.state().blocked, null);
});

test('an app the hub no longer serves is out of support; a hub older than the app shows "being updated"', async (t) => {
  const { rows: [meta] } = await hub.db.query('select hub_version, min_app, latest_app from hub_meta');
  const restore = () => hub.db.query('update hub_meta set hub_version = $1, min_app = $2, latest_app = $3', [meta.hub_version, meta.min_app, meta.latest_app]);
  t.after(restore);

  await hub.db.query("update hub_meta set min_app = '99.0.0.0', latest_app = '99.0.0.1'");
  await rita.checkHub();
  let s = rita.state();
  assert.equal(s.support.state, 'out_of_support');
  assert.equal(s.support.latest, '99.0.0.1');
  assert.equal(s.support.min, '99.0.0.0');
  assert.equal(s.support.message, `This version of FastCompute (V${APP_VERSION}) is out of support. Please update to the newest version (V99.0.0.1) to keep using FastCompute.`);
  await assert.rejects(rita.call('wallet.history'), (e) => e.outOfSupport === true);
  assert.equal(rita.state().support.state, 'out_of_support');
  // The hub's own words end with the download link: they never replace the app's sentence, whichever comes first.
  assert.equal(rita.state().support.message, s.support.message, 'the hub\'s answer after hub_info keeps the app\'s sentence');
  rita.outOfSupport = null;
  rita.noteHubError(hubError('42501', `This version of FastCompute (V${APP_VERSION}) is out of support. Please update to the newest `
    + 'version (V99.0.0.1) to keep using FastCompute: https://github.com/Ishaanplaysz/FastCompute/releases/latest', 'out_of_support'));
  assert.equal(rita.state().support.message, s.support.message, 'the hub\'s answer first: the same sentence, without the link');
  await restore();
  await rita.checkHub();
  assert.deepEqual(rita.state().support, { state: 'ok', latest: meta.latest_app, min: meta.min_app, message: null });

  await hub.db.query('update hub_meta set hub_version = 7');
  await rita.checkHub();
  s = rita.state();
  assert.equal(s.hub.status, 'old');
  assert.equal(s.hub.version, 7);
  await restore();
  await rita.checkHub();
  assert.equal(rita.state().hub.status, 'ok');

  // A hub missing a function the app calls (it is being updated): the same yellow light.
  await hub.db.query('alter function public.list_ledger(int) rename to list_ledger_gone');
  await hub.db.loadApi();
  try {
    await assert.rejects(rita.call('wallet.history'), { message: UPDATING });
    assert.equal(rita.state().hub.status, 'old');
  } finally {
    await hub.db.query('alter function public.list_ledger_gone(int) rename to list_ledger');
    await hub.db.loadApi();
  }
  await rita.checkHub();
  assert.equal(rita.state().hub.status, 'ok');
  assert.ok((await rita.call('wallet.history')).ledger.length >= 1);
});

test('an app older than the hub\'s active_min is view only: no new rentals or shares, the rest works and running rentals go on', async (t) => {
  const { rows: [meta] } = await hub.db.query('select active_min_app, latest_app from hub_meta where id = 1');
  const restore = async () => {
    await hub.db.query('update hub_meta set active_min_app = $1, latest_app = $2 where id = 1', [meta.active_min_app, meta.latest_app]);
    await Promise.all([hank.checkHub(), rita.checkHub()]);
  };
  t.after(async () => {
    await restore().catch(() => {});
    await hank.call('sharing.update', { kind: 'minipc', enabled: false }).catch(() => {});
  });
  const stateOf = async (id) => (await hub.db.query('select state from rentals where id = $1', [id])).rows[0].state;

  // Before: vic uses hank's shared PC, and rita rents a mini-PC from vic's PC.
  await hank.call('sharing.update', { kind: 'minipc', enabled: true, agreeHost: HOST, cores: 2, ramGb: 2, diskGb: 10 });
  const offer = await waitFor(async () => {
    const o = await offerOf(hank);
    return o?.active ? o : null;
  }, 20000, "hank's share");
  const vic = await dbUser('vic');
  const vicDev = await dbDevice(vic, 'vic-pc');
  const hosted = await hub.db.call(vic, 'create_rental', {
    p_offer: offer.id, p_renter_device: vicDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false, p_agreed_rules: RULES,
  });
  t.after(() => hub.db.call(vic, 'end_rental', { p_rental: hosted.rental_id }).catch(() => {}));
  const vicOffer = await hub.db.call(vic, 'upsert_offer', {
    p_device: vicDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 },
    p_prices: { cpu_core_h: 1_000_000, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 }, p_internet: true, p_agreed_host: HOST,
  });
  const rent = { offerId: vicOffer.id, cores: 1, ramGb: 1, diskGb: 1, backup: false, agreeRules: RULES };
  const { rentalId } = await rita.call('rent.minipc', rent);
  t.after(() => rita.call('rental.end', { rentalId }).catch(() => {}));

  // The hub now serves this version as view only (hub_info active_min).
  await hub.db.query("update hub_meta set active_min_app = '99.0.0.0', latest_app = '99.0.0.1' where id = 1");
  await Promise.all([hank.checkHub(), rita.checkHub()]);
  const words = `This version of FastCompute (V${APP_VERSION}) can't rent or share any more. Please update to V99.0.0.1 to rent and share again.`;
  for (const e of [hank, rita]) {
    assert.deepEqual(e.state().rentShareBlocked, { message: words, latest: '99.0.0.1' });
    assert.equal(e.state().support.state, 'ok', 'not out of support: no update popup, the app keeps working');
  }
  // hank's share takes nobody new at once; it stays on (so it shares again after the update) and says it is paused.
  await waitFor(async () => (await offerOf(hank)).active === false, 10000, "hank's share to stop taking renters");
  assert.equal(hank.state().sharing.minipc.enabled, true);
  const paused = { kind: 'warn', text: "Paused. This version can't share any more. Update to share again." };
  assert.deepEqual(hank.state().sharing.minipc.status, paused);

  // Nothing new can be rented or shared (the same words).
  const refused = { message: words };
  await assert.rejects(rita.call('rent.minipc', rent), refused);
  await assert.rejects(rita.call('rent.gpu', {}), refused);
  await assert.rejects(rita.call('rent.storage', { gb: 1, agreeRules: RULES }), refused);
  await assert.rejects(rita.call('cart.add', { kind: 'pc', offerId: vicOffer.id, cores: 1, ramGb: 1, diskGb: 1 }), refused);
  await assert.rejects(rita.call('cart.assemble', { os: 'terminal', agreeRules: RULES }), refused);
  await assert.rejects(hank.call('sharing.update', { kind: 'storage', enabled: true, agreeHost: HOST }), refused);
  await assert.rejects(hank.call('rental.answer', { rentalId: hosted.rental_id, accept: true }), refused);

  // The rest works: the market, the wallet, changing the paused share; the rentals that run go on.
  assert.ok(!(await rita.call('market.list', { kind: 'all' })).some((o) => o.offerId === offer.id), "hank's paused share is not in the market");
  assert.ok((await rita.call('wallet.history')).ledger.length >= 1);
  await hank.call('sharing.update', { kind: 'minipc', prices: { cpuCoreHour: 1.5 } });
  assert.equal((await offerOf(hank)).active, false, 'a change does not open it again');
  await Promise.all([hank.freshSync(), rita.freshSync()]);
  for (const id of [hosted.rental_id, rentalId]) assert.ok(!['ended', 'out_of_credit'].includes(await stateOf(id)), 'rentals that run go on');
  assert.ok(hank.state().hosting.some((h) => h.id === hosted.rental_id));
  assert.ok(rita.state().rentals.some((r) => r.id === rentalId));

  // A hub that changed since the last check: its own refusal turns view only on, with its words.
  rita.rentShareBlocked = null;
  await assert.rejects(rita.call('rent.minipc', rent), (e) => e.tooOldToRentShare === true && !e.outOfSupport && e.message === words);
  assert.deepEqual(rita.state().rentShareBlocked, { message: words, latest: '99.0.0.1' });
  await rita.call('rental.end', { rentalId });
  assert.equal(await stateOf(rentalId), 'ended', 'ending a rental still works');

  // The hub serves this version fully again: hank's share takes renters again.
  await restore();
  for (const e of [hank, rita]) assert.equal(e.state().rentShareBlocked, null);
  await waitFor(async () => (await offerOf(hank)).active === true, 10000, "hank's share to take renters again");
  assert.notDeepEqual(hank.state().sharing.minipc.status, paused);
});

test('links: only https web pages open, and "Email us" only puts a real ticket number in the subject', async () => {
  await rita.call('app.openExternal', { url: 'https://github.com/Ishaanplaysz/FastCompute/releases/latest' });
  for (const url of ['http://example.com', 'javascript:alert(1)', 'file:///C:/Windows/win.ini', 'https://exa mple.com',
    ' https://example.com', 'ms-settings:privacy', '', undefined]) {
    await assert.rejects(rita.call('app.openExternal', { url }), { message: 'only https links can be opened' }, String(url));
  }
  assert.deepEqual(rita.opened, ['https://github.com/Ishaanplaysz/FastCompute/releases/latest']);

  const subject = (url) => decodeURIComponent(new URL(url).searchParams.get('subject'));
  await rita.call('support.emailUs', { ticket: 'FC-123456' });
  for (const ticket of ['FC-12345', 'FC-123456&cc=boss@example.com', 'fc-123456', 42, undefined]) await rita.call('support.emailUs', { ticket });
  assert.equal(rita.mails[0].split('?')[0], 'mailto:Support.FastCompute@gmail.com');
  assert.deepEqual(rita.mails.map(subject), [
    `FastCompute help FC-123456 (V${APP_VERSION})`,
    ...Array(5).fill(`FastCompute help (V${APP_VERSION})`),
  ]);
});

test('sharing amounts must fit this PC, and prices stay between 0 and 100 credits', async (t) => {
  t.after(async () => {
    for (const p of [{ kind: 'minipc' }, { kind: 'storage' }]) {
      await hank.call('sharing.update', { ...p, enabled: false }).catch(() => {});
    }
  });
  const on = (p) => hank.call('sharing.update', { enabled: true, agreeHost: HOST, ...p });
  // The test PC: 8 cores (7 can be shared), 16 GB (12 can be shared), 200 GB free (190 for mini-PCs, 195 for storage).
  await assert.rejects(on({ kind: 'minipc', cores: 8 }), { message: 'Cores must be between 1 and 7' });
  await assert.rejects(on({ kind: 'minipc', ramGb: 13 }), { message: 'RAM must be between 1 and 12' });
  await assert.rejects(on({ kind: 'minipc', diskGb: 191 }), { message: 'Disk must be between 1 and 190' });
  await assert.rejects(on({ kind: 'storage', gb: 0 }), { message: 'Storage must be between 1 and 195' });
  await assert.rejects(on({ kind: 'printer' }), { message: 'bad kind' });

  await on({ kind: 'minipc', cores: 7, ramGb: 8, diskGb: 20 });
  assert.equal(hank.state().sharing.max.minipc.cores, 7);

  const tooHigh = { message: 'That price is too high. The most is 100 credits.' };
  await assert.rejects(hank.call('sharing.update', { kind: 'minipc', prices: { ramGbHour: 100.01 } }), tooHigh);
  await assert.rejects(hank.call('sharing.update', { kind: 'gpu', prices: { gpuMinute: 5000 } }), tooHigh);
  await assert.rejects(hank.call('sharing.update', { kind: 'storage', prices: { storageGb: 101 } }), tooHigh);
  const sharing = await hank.call('sharing.update', { kind: 'minipc', prices: { cpuCoreHour: 1.234, ramGbHour: 100, diskGbDay: -1 } });
  assert.deepEqual([sharing.minipc.prices.cpuCoreHour, sharing.minipc.prices.ramGbHour, sharing.minipc.prices.diskGbDay], [1.23, 100, 0]);
  const storage = await on({ kind: 'storage', gb: 10, acceptCashHours: true, prices: { storageGb: 3 } });
  assert.notEqual(storage.storage.acceptCashHours, true, 'storage is paid with credits only');
  assert.deepEqual(storage.storage.prices, { storageGb: 3 }, 'storage: credits per GB, paid once');
  // the hub gets micro-credits per GB, and gb_day (a tenth) for hubs older than v10
  const { rows: [st] } = await hub.db.query("select prices from offers where device_id = $1 and kind = 'storage'", [hank.identity.deviceId]);
  assert.equal(Number(st.prices.gb_day ?? st.prices.gb / 10), 300_000);
});

test('renting checks what it can before asking the hub', async () => {
  const sent = [];
  const rpc = rita.hub.rpc.bind(rita.hub);
  rita.hub.rpc = (fn, args) => {
    sent.push([fn, args]);
    return rpc(fn, args);
  };
  try {
    const rent = (p) => rita.call('rent.minipc', { cores: 1, ramGb: 1, diskGb: 1, agreeRules: RULES, ...p });
    await assert.rejects(rent({ payWith: 'bitcoin' }), { message: 'Pick credits or Bonus hours.' });
    await assert.rejects(rent({ os: 'ubuntu', ramGb: 1 }), { message: 'The Ubuntu desktop needs at least 2 GB of RAM.' });
    await assert.rejects(rent({ os: 'windows' }), { message: 'Pick Terminal, Ubuntu Linux or Alpine Linux.' });
    await assert.rejects(rent({ cores: 0 }), { message: 'Cores must be between 1 and 64' });
    await assert.rejects(rent({ diskGb: 4096 }), { message: 'Disk must be between 1 and 2048' });
    await assert.rejects(rita.call('rent.storage', { gb: 1, payWith: 'cash_hours', agreeRules: RULES }), { message: 'Storage is paid with credits only.' });
    await assert.rejects(rita.call('rent.gpu', { payWith: 'gold' }), { message: 'Pick credits or Bonus hours.' });
    assert.deepEqual(sent.filter(([fn]) => fn !== 'device_sync'), [], 'nothing was sent to the hub');

    await assert.rejects(rita.call('market.list', { kind: 'boats' }), { message: 'bad kind' });
    for (const [limit, sentLimit] of [[500, 50], [-5, 1], [0, 10], ['7', 7], [undefined, 10]]) {
      sent.length = 0;
      await rita.call('market.list', { kind: 'gpu', limit });
      assert.equal(sent.find(([fn]) => fn === 'list_offers')[1].p_limit, sentLimit, String(limit));
    }
  } finally {
    rita.hub.rpc = rpc;
  }
});

test('at most 8 accounts are kept on one PC; the one used longest ago leaves first', async () => {
  const pc = await mk('pc-family');
  await assert.rejects(pc.call('support.reportProblem', { text: 'Nobody is signed in.' }), { message: 'Please sign in first, or press Email us.' });
  await assert.rejects(pc.call('market.list', { kind: 'all' }), /Please register first/);
  const ids = [];
  for (let i = 1; i <= 9; i++) {
    await pc.signInDev(`fam${i}`, AGREE);
    ids.push(pc.user.id);
  }
  const names = () => pc.state().accounts.map((a) => `${a.name}${a.current ? '*' : ''}`);
  assert.deepEqual(names(), ['fam9*', 'fam8', 'fam7', 'fam6', 'fam5', 'fam4', 'fam3', 'fam2']);
  await assert.rejects(pc.switchAccount({ id: ids[0] }), { message: 'That account is not on this PC any more.' });
  await pc.switchAccount({ id: ids[1] });
  assert.deepEqual(names(), ['fam2*', 'fam9', 'fam8', 'fam7', 'fam6', 'fam5', 'fam4', 'fam3']);
  assert.equal(pc.state().user.name, 'fam2');
  assert.equal(pc.state().user.credits, 0);
  assert.equal(pc.toasts.filter((t) => t.text === WELCOME).length, 1, 'the free 200 credits come once per PC');
  assert.equal(pc.toasts.filter((t) => t.text.startsWith('Welcome! This PC already gave its free 200 credits')).length, 8,
    'the other new accounts are told why they start with 0');
});

test('fc status shows the credits and rentals of the app running on this PC', async (t) => {
  const control = startControlServer({ engine: rita, file: rita.profile.path('control.json') });
  t.after(() => control.close());
  await control.ready;
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FC, 'status'], {
      env: { ...process.env, FASTCOMPUTE_ROOT: ROOT, FC_PROFILE: 'pc-renter' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  const s = rita.state();
  const live = s.rentals.filter((r) => !['ended', 'out_of_credit'].includes(r.state));
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(out.stdout.trim().split(/\r?\n/), [
    `rita: ${s.user.credits} credits`,
    ...(live.length ? live.map((r) => `  ${r.kind} from ${r.host}: ${r.state} (${r.message})`) : ['Renting nothing right now.']),
  ]);
});

// ---------------------------------------------------------------- the documented state shape

// Reads the shape a contract comment block documents ("// {" ... "// }"): objects with their keys (optional ones end
// with "?"), lists of objects, and plain values. Prose lines inside the block (with "->" or "e.g.") are skipped.
function contractShape(file, marker) {
  const src = fs.readFileSync(file, 'utf8');
  const from = src.indexOf('// {', src.indexOf(marker));
  const to = src.indexOf('\n// }', from) + '\n// }'.length;
  assert.ok(from >= 0 && to > from, `no state block after "${marker}" in ${file}`);
  const text = src.slice(from, to).split(/\r?\n/)
    .map((l) => l.replace(/^\/\//, '').replace(/\/\*.*?\*\//g, '').replace(/\/\/.*$/, ''))
    .filter((l) => !/->|e\.g\./.test(l))
    .join(' ');
  let i = 0;
  const space = () => {
    while (/\s/.test(text[i])) i++;
  };
  const plain = () => {
    let depth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === "'" || c === '"') {
        i = text.indexOf(c, i + 1) + 1;
        continue;
      }
      if (c === '[' || c === '(') depth++;
      else if ((c === ']' || c === ')') && depth) depth--;
      else if (!depth && /[,}\]|]/.test(c)) return;
      i++;
    }
  };
  let object;
  const list = () => {
    i++;
    space();
    const item = text[i] === '{' ? object() : null;
    while (text[i] !== ']') i++;
    i++;
    return { kind: 'list', item };
  };
  const value = () => {
    let shape = null;
    for (;;) {
      space();
      if (text[i] === '{') shape = object();
      else if (text[i] === '[') shape = list();
      else plain();
      space();
      if (text[i] !== '|') return shape;
      i++;
    }
  };
  object = () => {
    i++;
    const keys = new Map();
    for (;;) {
      space();
      if (text[i] === '}') {
        i++;
        return { kind: 'object', keys };
      }
      if (text[i] === ',') {
        i++;
        continue;
      }
      const m = /^(\w+)(\?)?\s*(:)?/.exec(text.slice(i));
      assert.ok(m, `can't read the contract at: ${text.slice(i, i + 60)}`);
      i += m[0].length;
      keys.set(m[1], { optional: !!m[2], shape: m[3] ? value() : null });
    }
  };
  space();
  return object();
}

// Documented keys the real value does not have ("state.user.credits"). Lists are checked item by item; null is
// allowed where the contract documents an object (e.g. user: null | {...}).
function missing(shape, value, where, out = []) {
  if (!shape || value === null || value === undefined) return out;
  if (shape.kind === 'list') {
    if (!Array.isArray(value)) out.push(`${where} (not a list)`);
    else value.forEach((item, n) => missing(shape.item, item, `${where}[${n}]`, out));
    return out;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    out.push(`${where} (not an object)`);
    return out;
  }
  for (const [key, { optional, shape: inner }] of shape.keys) {
    if (!(key in value)) {
      if (!optional) out.push(`${where}.${key}`);
    } else {
      missing(inner, value[key], `${where}.${key}`, out);
    }
  }
  return out;
}
