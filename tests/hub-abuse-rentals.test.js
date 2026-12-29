'use strict';
// Hub v15 rental safety: a mini-PC costs nothing before the renter's app says it is ready (and ends for free after
// 45 minutes if it never is), backup hosts are picked by Trust Score and account age and paid only after the main host
// says their copy arrived, rentals per account are limited, Bonus-hours requests can't be repeated forever, and only
// people in a running rental can count relay bytes.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { HubDb } = require('../hub-local/db');

const CREDIT = 1_000_000;
let db;

const pcCode = (name) => crypto.createHash('sha256').update(`abuse-pc:${name}`).digest('hex');

// pc: the PC (code) the account uses; two accounts on one PC are linked (_linked)
async function user(name, pc = name, provider = 'dev') {
  const uid = await db.upsertUser({ provider, sub: `abuse-${name}`, email: `abuse-${name}@local.test`, meta: { full_name: name } });
  await db.call(uid, 'ensure_profile', { p_pc_code: pcCode(pc) });
  await db.query('update profiles set use_days = 7 where id = $1', [uid]);
  await db.call(uid, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' });
  return uid;
}

async function device(uid, name, info = { accel: 'tcg' }) {
  const pubkey = crypto.randomBytes(32).toString('base64');
  const d = await db.call(uid, 'register_device', { p_pubkey: pubkey, p_name: name, p_info: info });
  await db.call(uid, 'device_sync', { p_device: d.id });
  return d.id;
}

async function share(uid, dev, prices = { cpu_core_h: 2 * CREDIT }, extra = {}) {
  return db.call(uid, 'upsert_offer', {
    p_device: dev, p_kind: 'minipc', p_active: true, p_cap: { cores: 8, ram_gb: 16, disk_gb: 100 }, p_prices: prices,
    p_internet: true, ...extra,
  });
}

const credits = async (uid) => Number((await db.query('select credits_micro from profiles where id = $1', [uid])).rows[0].credits_micro);
const rental = async (id) => (await db.query('select * from rentals where id = $1', [id])).rows[0];
const rewind = (id, secs) => db.query(`update rentals set last_report = now() - make_interval(secs => $2) where id = $1`, [id, secs]);
const rent = (renter, dev, offer, extra = {}) => db.call(renter, 'create_rental', {
  p_offer: offer.id, p_renter_device: dev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 5 }, p_backup: false, ...extra,
});

test.before(async () => {
  db = await HubDb.open();
  // Exercise both sides of the v15 change: these fixtures include pre-v15 renters that still report usage.
  await db.query(`update hub_meta set active_min_app = '0.0.2.0'`);
  const call = db.call.bind(db);
  db.call = (uid, fn, args = {}, headers = null) => {
    let a = args;
    if (fn === 'create_rental' && !('p_agreed_rules' in a)) a = { ...a, p_agreed_rules: '1' };
    if (fn === 'upsert_offer' && a.p_active !== false && !('p_agreed_host' in a)) a = { ...a, p_agreed_host: '1' };
    return call(uid, fn, a, headers);
  };
});

test.after(async () => {
  await db.close();
});

test('a mini-PC costs nothing until the renter says it is ready; old apps say it with their use check', async () => {
  const host = await user('ready-host');
  const hostDev = await device(host, 'ready-pc');
  const offer = await share(host, hostDev);
  const renter = await user('ready-renter');
  const renterDev = await device(renter, 'ready-rpc');
  const r = await rent(renter, renterDev, offer);
  const before = await credits(renter);
  const canBackUp = async (id) => (await db.call(host, 'device_sync', { p_device: hostDev }))
    .hosting.find((h) => h.rental_id === id).renter_ready;

  // a changed host app reports full use for an hour of a mini-PC that never started: nothing is charged
  await rewind(r.rental_id, 3600);
  const rep = await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 3600 } });
  assert.equal(rep.earned_micro, 0);
  assert.equal(await credits(renter), before);
  assert.equal((await rental(r.rental_id)).ready_at, null);

  // only the renter can say it is ready, and only for the current host
  await assert.rejects(db.call(host, 'rental_ready', { p_rental: r.rental_id }), /not your rental/);
  await db.call(renter, 'rental_ready', { p_rental: r.rental_id, p_epoch: 2 });
  assert.equal((await rental(r.rental_id)).ready_at, null);
  assert.equal(await canBackUp(r.rental_id), false, 'the wrong epoch cannot start a backup');
  await db.call(renter, 'rental_ready', { p_rental: r.rental_id, p_epoch: 1 });
  assert.ok((await rental(r.rental_id)).ready_at);
  assert.equal(await canBackUp(r.rental_id), true);

  // from then on (and only for the time since then) it costs: 1 core for 60 s at 2 credits per core-hour
  await db.query(`update rentals set ready_at = now() - interval '60 seconds', last_report = now() - interval '600 seconds' where id = $1`,
                 [r.rental_id]);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 600 } });
  const charged = before - await credits(renter);
  assert.ok(charged > 0 && charged <= Math.ceil(62 * 1.05 / 3600 * 2 * CREDIT), `charged ${charged}`);

  // an app before V0.0.2.1: its first use check counts as "ready"
  const old = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 5 }, p_backup: false,
  }, { 'x-fastcompute-version': '0.0.2.0' });
  assert.equal(await canBackUp(old.rental_id), true, 'older apps do not send rental_ready');
  assert.equal((await rental(old.rental_id)).ready_at, null, 'backwards compatibility is not a billing signal');
  await db.call(renter, 'report_renter_usage', { p_rental: old.rental_id, p_usage: { period_s: 300, cpu_s: 10 } });
  assert.ok((await rental(old.rental_id)).ready_at);
});

test('a mini-PC that is never ready ends after 45 minutes, for free; after a move the 45 minutes start again', async () => {
  const host = await user('never-host');
  const hostDev = await device(host, 'never-pc');
  const offer = await share(host, hostDev);
  const renter = await user('never-renter');
  const renterDev = await device(renter, 'never-rpc');
  const r = await rent(renter, renterDev, offer);
  const fresh = await rent(renter, renterDev, offer);
  const moved = await rent(renter, renterDev, offer);
  const before = await credits(renter);
  await db.query(`update rentals set started_at = now() - interval '46 minutes' where id = any($1)`, [[r.rental_id, moved.rental_id]]);
  // moved to another host 10 minutes ago (after being ready once): a fresh clock
  await db.query(`update rentals set epoch = 2, ready_at = null, moved_at = now() - interval '10 minutes' where id = $1`, [moved.rental_id]);
  await db.call(host, 'device_sync', { p_device: hostDev });
  const ended = await rental(r.rental_id);
  assert.equal(ended.state, 'ended');
  assert.equal(ended.end_reason, 'never_ready');
  assert.equal(Number(ended.charged_micro), 0);
  assert.equal(await credits(renter), before);
  assert.notEqual((await rental(fresh.rental_id)).state, 'ended', 'not 45 minutes yet');
  assert.notEqual((await rental(moved.rental_id)).state, 'ended', 'not 45 minutes since the move yet');
  // ...but it is never ready on the new host either: it ends too, 45 minutes after the move (any epoch)
  await db.query(`update rentals set moved_at = now() - interval '46 minutes' where id = $1`, [moved.rental_id]);
  await db.call(host, 'device_sync', { p_device: hostDev });
  assert.equal((await rental(moved.rental_id)).end_reason, 'never_ready');
});

test('at most 3 rentals starting and 8 at once per account; Bonus-hours requests are limited per host', async () => {
  const host = await user('cap-host');
  const hostDev = await device(host, 'cap-pc');
  const offer = await share(host, hostDev, { cpu_core_h: 0 }, { p_accept_cash_hours: true });
  const renter = await user('cap-renter');
  const renterDev = await device(renter, 'cap-rpc');
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await rent(renter, renterDev, offer)).rental_id);
  await assert.rejects(rent(renter, renterDev, offer), /3 rentals that are still starting/);
  for (const id of ids) await db.call(renter, 'rental_ready', { p_rental: id });
  for (let i = 0; i < 5; i++) {
    const x = await rent(renter, renterDev, offer);
    await db.call(renter, 'rental_ready', { p_rental: x.rental_id });
  }
  await assert.rejects(rent(renter, renterDev, offer), /at most 8 rentals/);

  // Bonus hours: one waiting request per host, at most 3 a day that the host did not say yes to
  const host2 = await user('cap-host2');
  const host2Dev = await device(host2, 'cap-pc2');
  const offer2 = await share(host2, host2Dev, { cpu_core_h: 0 }, { p_accept_cash_hours: true });
  const asker = await user('cap-asker');
  const askerDev = await device(asker, 'cap-apc');
  await db.query('update profiles set cash_hours_milli = 10000 where id = $1', [asker]);
  const ask = () => rent(asker, askerDev, offer2, { p_pay_with: 'cash_hours' });
  const first = await ask();
  assert.equal(first.state, 'requested');
  await assert.rejects(ask(), /already asked this host/);
  await db.call(host2, 'answer_rental_request', { p_rental: first.rental_id, p_accept: false });
  await db.call(host2, 'answer_rental_request', { p_rental: (await ask()).rental_id, p_accept: false });
  await db.call(host2, 'answer_rental_request', { p_rental: (await ask()).rental_id, p_accept: false });
  await assert.rejects(ask(), /asked this host 3 times today/);
});

test('storage is paid when it starts: the rental limits never hold it back, and it does not count in them', async () => {
  const app = { 'x-fastcompute-version': '0.0.2.1' };
  const host = await user('cap-st-host');
  const hostDev = await device(host, 'cap-st-pc');
  const offer = await share(host, hostDev, { cpu_core_h: 0 });
  const stHost = await user('cap-st-holder');
  const stDev = await device(stHost, 'cap-st-holder-pc');
  const storage = await db.call(stHost, 'upsert_offer', {
    p_device: stDev, p_kind: 'storage', p_active: true, p_cap: { gb: 50 }, p_prices: { gb: CREDIT }, p_internet: true,
  }, app);
  const renter = await user('cap-st-renter');
  const renterDev = await device(renter, 'cap-st-rpc');
  const rentStorage = () => db.call(renter, 'create_rental', {
    p_offer: storage.id, p_renter_device: renterDev, p_spec: { gb: 1 }, p_backup: false,
  }, app);
  await rentStorage();
  await rentStorage();
  for (let i = 0; i < 3; i++) await rent(renter, renterDev, offer);
  await rentStorage();
  await assert.rejects(rent(renter, renterDev, offer), /3 rentals that are still starting/);
});

test('graphics cards come after their PC: the 3-starting limit never holds them back, and they do not count in it', async () => {
  const host = await user('cap-gpu-host');
  const hostDev = await device(host, 'cap-gpu-pc');
  const offer = await share(host, hostDev, { cpu_core_h: 0 });
  const cardHost = await user('cap-gpu-cards');
  const cardDev = await device(cardHost, 'cap-gpu-cards-pc');
  const card = await db.call(cardHost, 'upsert_offer', {
    p_device: cardDev, p_kind: 'gpu', p_active: true, p_cap: { slots: 8 }, p_prices: { gpu_min: 3 * CREDIT }, p_internet: true,
  });
  const renter = await user('cap-gpu-renter');
  const renterDev = await device(renter, 'cap-gpu-rpc');
  const rentCard = () => db.call(renter, 'create_rental', { p_offer: card.id, p_renter_device: renterDev, p_spec: {}, p_backup: false });
  // rent-many s186: one PC and 4 graphics cards built together (each card stays 'starting' until its host reports)
  await rent(renter, renterDev, offer);
  for (let i = 0; i < 4; i++) assert.equal((await rentCard()).state, 'starting');
  // the cards don't count: 2 more PCs still fit in the 3, and the 3rd PC's card is not held back
  await rent(renter, renterDev, offer);
  await rent(renter, renterDev, offer);
  await assert.rejects(rent(renter, renterDev, offer), /3 rentals that are still starting/);
  await rentCard();
  // ...but they do count in the 8 at once
  await assert.rejects(rentCard(), /at most 8 rentals/);
});

test('backup hosts: picked by Trust Score and age, not price; paid only after the main host says the copy arrived', async () => {
  const host = await user('bk-host');
  const hostDev = await device(host, 'bk-pc', { accel: 'tcg', app: '0.0.2.1' });
  const offer = await share(host, hostDev);
  const cheap = await user('bk-cheap');
  const cheapDev = await device(cheap, 'bk-cheap-pc');
  await share(cheap, cheapDev, { cpu_core_h: 0 });
  const trusted = await user('bk-trusted');
  const trustedDev = await device(trusted, 'bk-trusted-pc');
  await share(trusted, trustedDev, { cpu_core_h: 2.5 * CREDIT }); // (dearer, but inside the 25% of v17)
  await db.query(`update profiles set trust_minipc = 20, created_at = now() - interval '90 days' where id = $1`, [trusted]);
  await db.query(`update profiles set created_at = now() - interval '1 day' where id = $1`, [cheap]);
  const renter = await user('bk-renter');
  const renterDev = await device(renter, 'bk-rpc');
  // the main host has an app that can say when a copy arrived (V0.0.2.1+), and so has the backup PC (it can't say so itself)
  await db.query(`update devices set info = info || '{"app":"0.0.2.1"}'::jsonb where id = any($1)`, [[hostDev, trustedDev]]);
  const r = await rent(renter, renterDev, offer, { p_backup: true });
  let row = await rental(r.rental_id);
  assert.equal(row.standby_device, trustedDev, 'the trusted older host wins, not the one asking 0 credits');
  await db.call(renter, 'rental_ready', { p_rental: r.rental_id });

  // no copy confirmed yet: the renter pays no +15% and the backup host earns nothing, even if the main host says it is
  // an older app now (review 3: the version recorded when this backup host was picked counts)
  await db.query(`update devices set info = info || '{"app":"0.0.2.0"}'::jsonb where id = $1`, [hostDev]);
  const sbBefore = await credits(trusted);
  await db.query(`update rentals set ready_at = now() - interval '1 hour', last_report = now() - interval '60 seconds' where id = $1`,
                 [r.rental_id]);
  const renterBefore = await credits(renter);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 60 } });
  const noBackup = renterBefore - await credits(renter);
  assert.ok(noBackup > 0);
  assert.equal(await credits(trusted), sbBefore);
  await db.query(`update devices set info = info || '{"app":"0.0.2.1"}'::jsonb where id = $1`, [hostDev]);

  // only the main host can say so, and only for the backup host it really sent the copy to
  await assert.rejects(db.call(trusted, 'backup_received', { p_rental: r.rental_id }), /not the host/);
  assert.equal((await db.call(host, 'backup_received', { p_rental: r.rental_id, p_standby_key: 'someone-else' })).ok, false);
  const key = (await db.query('select pubkey from devices where id = $1', [trustedDev])).rows[0].pubkey;
  assert.equal((await db.call(host, 'backup_received', { p_rental: r.rental_id, p_standby_key: key })).ok, true);
  await rewind(r.rental_id, 60);
  const renterBefore2 = await credits(renter);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 60 } });
  assert.ok(renterBefore2 - await credits(renter) > noBackup, 'now with the +15%');
  assert.ok(await credits(trusted) > sbBefore, 'the backup host earns now');

  // a new backup host starts unconfirmed again
  await db.query(`update rentals set standby_since = now() - interval '31 minutes' where id = $1`, [r.rental_id]);
  await rewind(r.rental_id, 60);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 60 } });
  row = await rental(r.rental_id);
  assert.equal(row.standby_device, cheapDev);
  assert.equal(row.backup_ok_at, null);
});

test('relay_report counts only for people in a running rental', async () => {
  const month = async () => Number((await db.query(
    `select coalesce(sum(bytes), 0) as b from relay_usage where month = date_trunc('month', now())::date`)).rows[0].b);
  const stranger = await user('relay-stranger');
  const strangerDev = await device(stranger, 'relay-spc');
  const start = await month();
  await db.call(stranger, 'relay_report', { p_device: strangerDev, p_bytes: 40e9 });
  assert.equal(await month(), start);

  const host = await user('relay-host');
  const hostDev = await device(host, 'relay-pc');
  const offer = await share(host, hostDev);
  const renter = await user('relay-renter');
  const renterDev = await device(renter, 'relay-rpc');
  await rent(renter, renterDev, offer);
  await db.call(renter, 'relay_report', { p_device: renterDev, p_bytes: 1000 });
  await db.call(host, 'relay_report', { p_device: hostDev, p_bytes: 1000 });
  assert.equal(await month(), start + 2000);
});

test('GPU time costs at most what the renter saw (plus a little); old renter apps pay only while their app is open', async () => {
  const host = await user('gpu-host');
  const hostDev = await device(host, 'gpu-pc');
  const perSecond = CREDIT / 20;
  const offer = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'gpu', p_active: true, p_cap: { slots: 4 }, p_prices: { gpu_min: 60 * perSecond }, p_internet: true,
  });
  const renter = await user('gpu-renter');
  const renterDev = await device(renter, 'gpu-rpc');
  const gpuRent = (app = null) => db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: {}, p_backup: false },
                                          app && { 'x-fastcompute-version': app });
  const old = await gpuRent('0.0.2.0');
  const hostSays = async (id, gpuS) => {
    await rewind(id, 60);
    const before = await credits(renter);
    await db.call(host, 'report_usage', { p_rental: id, p_device: hostDev, p_usage: { gpu_s: gpuS } });
    return before - await credits(renter);
  };
  // (micro-credits are rounded down after dividing by 60)
  const near = (got, want) => assert.ok(Math.abs(got - want) <= 1, `charged ${got}, expected ${want}`);

  // rented with an app before V0.0.2.1 (it never says its GPU time): the host's time counts while the renter's app is
  // open, even if its PC says a newer version later (review 3: the version it rented with counts)...
  await db.query(`update devices set info = info || '{"app":"0.0.2.1"}'::jsonb where id = $1`, [renterDev]);
  near(await hostSays(old.rental_id, 30), 30 * perSecond);
  // ...and once its PC has been quiet for 3 minutes the rental ends (no jobs can come), with nothing more charged
  // (not right after the hub was away: then nobody could reach it)
  await db.query(`update devices set last_seen = now() - interval '10 minutes' where id = $1`, [renterDev]);
  for (const [minutes, reason] of [[1, null], [1440, 'renter_gone']]) {
    await db.query(`update hub_beat set at = now(), up_since = now() - make_interval(mins => $1)`, [minutes]);
    assert.equal(await hostSays(old.rental_id, 30), 0);
    assert.equal((await rental(old.rental_id)).end_reason, reason);
  }
  await db.query(`update devices set last_seen = now() where id = $1`, [renterDev]);

  // rented with V0.0.2.1: only the renter says it, at most 300 seconds (the longest job) at a time
  const r = await gpuRent('0.0.2.1');
  await db.query(`update devices set info = info || '{"app":"0.0.2.0"}'::jsonb where id = $1`, [renterDev]);  // (no effect)
  await assert.rejects(db.call(host, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: 10 }), /not your rental/);
  await db.call(renter, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: 10 });
  // now at most what the renter saw, plus 5% and 2 seconds: 12.5 of the host's 30 seconds
  near(await hostSays(r.rental_id, 30), 12.5 * perSecond);
  // the rest is charged once the renter's count comes (30 seconds seen: the host's 30 seconds in all)
  await db.call(renter, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: 20 });
  near(await hostSays(r.rental_id, 0), 17.5 * perSecond);
  // a host that says more than the renter saw gets at most the little extra (30 x 1.05 + 2 = 33.5 in all)
  near(await hostSays(r.rental_id, 60), 3.5 * perSecond);
  assert.equal(await hostSays(r.rental_id, 60), 0);
  await db.call(renter, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: 1e9 });
  assert.equal(Number((await rental(r.rental_id)).gpu_renter_s), 330);

  // a V0.0.2.1+ renter app that ran no job yet: the host gets at most the 2 seconds for clocks
  const fresh = await gpuRent('0.0.2.1');
  near(await hostSays(fresh.rental_id, 30), 2 * perSecond);
});

test('review fixes: a GPU whose host time runs 3 minutes ahead of what the renter confirmed ends; old renters keep the old rule', async () => {
  const host = await user('gap-host');
  const hostDev = await device(host, 'gap-pc', { accel: 'tcg', gpu_name: 'NVIDIA GeForce RTX 4090' });
  const offer = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'gpu', p_active: true, p_cap: { slots: 4 }, p_prices: { gpu_min: 6 * CREDIT }, p_internet: true,
  }, { 'x-fastcompute-version': '0.0.2.1' });  // 0.1 credit per GPU second
  const renter = await user('gap-renter');
  const renterDev = await device(renter, 'gap-rpc', { accel: 'tcg', app: '0.0.2.1' });
  await db.query(`update devices set info = info || '{"app":"0.0.2.1"}'::jsonb where id = $1`, [renterDev]);
  const r = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: {}, p_backup: false },
                          { 'x-fastcompute-version': '0.0.2.1' });
  const hostSays = async (gpuS) => {
    await rewind(r.rental_id, 300);
    return db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { gpu_s: gpuS } });
  };
  await db.call(renter, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: 10 });
  const before = await credits(renter);
  // 300 s from the host, 10 s confirmed (12.5 s with the extra): far ahead, but it may still be a long job's count
  assert.equal((await hostSays(300)).state, 'active');
  assert.ok((await rental(r.rental_id)).gpu_gap_at);
  // the renter's count comes: the gap closes again
  await db.call(renter, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: 290 });
  assert.equal((await hostSays(0)).state, 'active');
  assert.equal((await rental(r.rental_id)).gpu_gap_at, null);
  // a gap of more than 3 minutes that lasts 2 minutes or more: the rental ends, the host is paid for the confirmed time
  await hostSays(300);
  await db.query(`update rentals set gpu_gap_at = now() - interval '3 minutes' where id = $1`, [r.rental_id]);
  assert.equal((await hostSays(10)).state, 'ended');
  const row = await rental(r.rental_id);
  assert.equal(row.end_reason, 'gpu_not_confirmed');
  const paid = before - await credits(renter);
  assert.ok(Math.abs(paid - (300 * 1.05 + 2) * CREDIT / 10) <= 2, `paid ${paid}`);

  // a renter app before V0.0.2.1 (no GPU counts at all): host time counts while its app is open, never ended for it
  const old = await user('gap-old');
  const oldDev = await device(old, 'gap-old-pc');
  const o = await db.call(old, 'create_rental', { p_offer: offer.id, p_renter_device: oldDev, p_spec: {}, p_backup: false },
                          { 'x-fastcompute-version': '0.0.2.0' });
  for (let i = 0; i < 3; i++) {
    await rewind(o.rental_id, 300);
    await db.query(`update rentals set gpu_gap_at = now() - interval '3 minutes' where id = $1`, [o.rental_id]);
    assert.equal((await db.call(host, 'report_usage', { p_rental: o.rental_id, p_device: hostDev, p_usage: { gpu_s: 300 } })).state, 'active');
  }
});

test('review fixes: after 2 never-ready mini-PCs in 24 hours no new mini-PC until 24 hours after the older one', async () => {
  const app = { 'x-fastcompute-version': '0.0.2.1' };
  const host = await user('nr-host');
  const hostDev = await device(host, 'nr-pc');
  const offer = await share(host, hostDev);
  const gpu = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'gpu', p_active: true, p_cap: { slots: 4 }, p_prices: {}, p_internet: true,
  }, app);
  const renter = await user('nr-renter');
  const renterDev = await device(renter, 'nr-rpc');
  const a = await rent(renter, renterDev, offer);
  const b = await rent(renter, renterDev, offer);
  // the host really ran both (it reports usage only while a mini-PC runs), but the renter's app never said ready
  for (const x of [a, b]) {
    await db.call(host, 'report_usage', { p_rental: x.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 60 } });
  }
  await db.query(`update rentals set started_at = now() - interval '46 minutes' where id = any($1)`, [[a.rental_id, b.rental_id]]);
  await db.call(host, 'device_sync', { p_device: hostDev });
  assert.equal((await rental(b.rental_id)).end_reason, 'never_ready');
  await db.query(`update rentals set ended_at = now() - interval '20 hours' where id = $1`, [a.rental_id]);
  await assert.rejects(rent(renter, renterDev, offer), /Your last 2 computers never started\. You can rent a new one in about 4 hours\./);
  await assert.rejects(rent(renter, renterDev, offer, { p_purpose: 'minipc' }), /never started/);
  // a graphics card is fine
  await db.call(renter, 'create_rental', { p_offer: gpu.id, p_renter_device: renterDev, p_spec: {}, p_backup: false }, app);
  // 24 hours after the older one: a new mini-PC is fine again
  await db.query(`update rentals set ended_at = now() - interval '25 hours' where id = $1`, [a.rental_id]);
  assert.equal((await rent(renter, renterDev, offer)).state, 'starting');
});

test('review fixes: never-ready mini-PCs the host never got running (slow prep, broken host) do not block the renter', async () => {
  const host = await user('nr2-host');
  const hostDev = await device(host, 'nr2-pc');
  const offer = await share(host, hostDev);
  const renter = await user('nr2-renter');
  const renterDev = await device(renter, 'nr2-rpc');
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await rent(renter, renterDev, offer)).rental_id);
  // a usage report from before a move does not count for the new host either (_failover clears host_up_at)
  await db.call(host, 'report_usage', { p_rental: ids[2], p_device: hostDev, p_usage: { cpu_core_s: 60 } });
  await db.query(`update rentals set epoch = 2, moved_at = now() - interval '46 minutes', host_up_at = null where id = $1`, [ids[2]]);
  await db.query(`update rentals set started_at = now() - interval '60 minutes' where id = any($1)`, [ids]);
  await db.call(host, 'device_sync', { p_device: hostDev });
  for (const id of ids) assert.equal((await rental(id)).end_reason, 'never_ready');
  assert.equal((await rent(renter, renterDev, offer)).state, 'starting');
});

test('review fixes: a moved mini-PC waits for the renter again on its new host (fresh 45-minute clock)', async () => {
  const main = await user('mv-main');
  const mainDev = await device(main, 'mv-main-pc');
  const offer = await share(main, mainDev);
  const backup = await user('mv-backup');
  const backupDev = await device(backup, 'mv-backup-pc');
  await share(backup, backupDev);
  await db.query('update profiles set trust_minipc = 99 where id = $1', [backup]);
  const renter = await user('mv-renter');
  const renterDev = await device(renter, 'mv-rpc');
  const r = await rent(renter, renterDev, offer, { p_backup: true });
  assert.equal((await rental(r.rental_id)).standby_device, backupDev);
  await db.call(renter, 'rental_ready', { p_rental: r.rental_id });
  await db.query(`update devices set last_seen = now() - interval '10 minutes' where id = $1`, [mainDev]);
  assert.equal((await db.call(renter, 'check_failover', { p_rental: r.rental_id })).epoch, 2);
  const row = await rental(r.rental_id);
  assert.equal(row.ready_at, null);
  assert.ok(row.moved_at);
  const promoted = await db.call(backup, 'device_sync', { p_device: backupDev });
  assert.equal(promoted.hosting.find((h) => h.rental_id === r.rental_id).renter_ready, false, 'wait for the new disk unlock');
  // the new host is not paid before the renter's app says it is ready there
  const before = await credits(renter);
  await rewind(r.rental_id, 600);
  await db.call(backup, 'report_usage', { p_rental: r.rental_id, p_device: backupDev, p_usage: { cpu_core_s: 600 } });
  assert.equal(await credits(renter), before);
  await db.call(renter, 'rental_ready', { p_rental: r.rental_id, p_epoch: 2 });
  assert.ok((await rental(r.rental_id)).ready_at);
});

test('review fixes: relay_report counts at most 10 MB a second since the device last reported', async () => {
  const month = async () => Number((await db.query(
    `select coalesce(sum(bytes), 0) as b from relay_usage where month = date_trunc('month', now())::date`)).rows[0].b);
  const host = await user('rate-host');
  const hostDev = await device(host, 'rate-pc');
  const offer = await share(host, hostDev);
  const renter = await user('rate-renter');
  const renterDev = await device(renter, 'rate-rpc');
  await rent(renter, renterDev, offer);
  let start = await month();
  // first report: counts as 5 minutes (3 GB at most), not refused
  await db.call(renter, 'relay_report', { p_device: renterDev, p_bytes: 40e9 });
  assert.equal(await month(), start + 3e9);
  // right after it: next to nothing more
  start = await month();
  await db.call(renter, 'relay_report', { p_device: renterDev, p_bytes: 40e9 });
  assert.ok(await month() - start < 1e8);
  // an hour later: up to 36 GB
  await db.query(`update devices set relay_reported_at = now() - interval '1 hour' where id = $1`, [renterDev]);
  start = await month();
  await db.call(renter, 'relay_report', { p_device: renterDev, p_bytes: 1e9 });
  assert.equal(await month(), start + 1e9);
});

test('storage: one payment covers 30 days, the host is paid day by day, unpaid days go back to the renter', async () => {
  const app = { 'x-fastcompute-version': '0.0.2.1' };
  const host = await user('st30-host');
  const hostDev = await device(host, 'st30-pc');
  const offer = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'storage', p_active: true, p_cap: { gb: 100 }, p_prices: { gb: 3 * CREDIT }, p_internet: true,
  }, app);
  const renter = await user('st30-renter');
  const renterDev = await device(renter, 'st30-rpc');
  const rentStorage = (gb = 10) => db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { gb }, p_backup: false,
  }, app);
  const report = (id) => db.call(host, 'report_usage', { p_rental: id, p_device: hostDev, p_usage: { stored_gb_s: 1 } });
  const days = (id, n) => db.query(`update rentals set storage_period_at = now() - make_interval(days => $2) - interval '1 minute' where id = $1`, [id, n]);
  const H = 15 * CREDIT;  // the host's part of 30 credits (10 GB x 3 credits) after the 50% fee

  // paid at once by the renter, nothing to the host yet
  const h0 = await credits(host);
  const r0 = await credits(renter);
  const a = await rentStorage();
  assert.equal(r0 - await credits(renter), 30 * CREDIT);
  assert.equal(await credits(host), h0);
  // 3 days later the host reports: 3/30 of its part
  await days(a.rental_id, 3);
  await report(a.rental_id);
  assert.equal(await credits(host) - h0, H * 3 / 30);
  // the host stops sharing: the other 27 days go back to the renter
  const r1 = await credits(renter);
  await db.call(host, 'end_rental', { p_rental: a.rental_id });
  assert.equal((await rental(a.rental_id)).state, 'ended');
  assert.equal(await credits(renter) - r1, 27 * CREDIT);
  assert.equal(await credits(host) - h0, H * 3 / 30);

  // the renter stops it while the host is online: like before v15, the host gets the rest of the 30 days at once
  const b = await rentStorage();
  const h1 = await credits(host);
  const r2 = await credits(renter);
  await db.call(renter, 'end_rental', { p_rental: b.rental_id });
  assert.equal(await credits(host) - h1, H);
  assert.equal(await credits(renter), r2);

  // after 30 days the next 30 are paid from the renter's credits
  const c = await rentStorage();
  const h2 = await credits(host);
  await days(c.rental_id, 30);
  const r3 = await credits(renter);
  await report(c.rental_id);
  assert.equal(r3 - await credits(renter), 30 * CREDIT);
  assert.equal(await credits(host) - h2, H);
  let row = await rental(c.rental_id);
  assert.equal(row.storage_days_paid, 0);
  assert.equal(Number(row.charged_micro), 60 * CREDIT);

  // not enough credits: told once 3 days before, then it ends after the 30 days (nothing to give back)
  await db.query('update profiles set credits_micro = $2 where id = $1', [renter, 5 * CREDIT]);
  await db.query(`update rentals set storage_period_at = now() - interval '27 days 1 minute' where id = $1`, [c.rental_id]);
  await report(c.rental_id);
  await report(c.rental_id);
  const { rows } = await db.query(`select count(*)::int as n from inbox where user_id = $1 and kind = 'storage_renew_low'`, [renter]);
  assert.equal(rows[0].n, 1);
  await days(c.rental_id, 30);
  await report(c.rental_id);
  row = await rental(c.rental_id);
  assert.equal(row.end_reason, 'storage_unpaid');
  assert.equal(await credits(renter), 5 * CREDIT);

  // a host away for 7 days: it ends by itself and the days it was not paid for go back
  await db.query('update profiles set credits_micro = $2 where id = $1', [renter, 100 * CREDIT]);
  const d = await rentStorage();
  await days(d.rental_id, 10);
  await report(d.rental_id);  // paid for 10 days
  await db.query(`update devices set last_seen = now() - interval '8 days' where id = $1`, [hostDev]);
  await db.query(`update hub_beat set at = now(), up_since = now() - interval '1 day'`);  // (a slow test PC is not a hub that was away)
  const r4 = await credits(renter);
  await db.call(renter, 'device_sync', { p_device: renterDev });
  row = await rental(d.rental_id);
  assert.equal(row.end_reason, 'host_lost');
  assert.equal(await credits(renter) - r4, 20 * CREDIT);
  const refund = await db.query(`select count(*)::int as n from ledger where user_id = $1 and reason = 'refund' and rental_id = $2`, [renter, d.rental_id]);
  assert.equal(refund.rows[0].n, 1);
});

test('review 3: a mini-PC is billed from 15 minutes after the host says it runs, even when "ready" comes late or never', async () => {
  const host = await user('r3-host');
  const hostDev = await device(host, 'r3-pc');
  const offer = await share(host, hostDev);  // 2 credits per core-hour
  const renter = await user('r3-renter');
  const renterDev = await device(renter, 'r3-rpc');
  const r = await rent(renter, renterDev, offer);  // 1 core
  const report = (cpu) => db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: cpu } });
  // the host's first report says it runs: starting up is still free
  const before = await credits(renter);
  await report(0);
  assert.ok((await rental(r.rental_id)).host_up_at);
  assert.equal(await credits(renter), before);
  // 44 minutes later and never "ready": the 29 minutes after the 15 free ones are billed
  await db.query(`update rentals set host_up_at = now() - interval '44 minutes', last_report = now() - interval '44 minutes' where id = $1`,
                 [r.rental_id]);
  await report(1e9);
  const charged = before - await credits(renter);
  const want = Math.floor(29 * 60 * 1.05 / 3600 * 2 * CREDIT);
  assert.ok(Math.abs(charged - want) <= CREDIT / 100, `charged ${charged}, expected about ${want}`);
  // saying "ready" late changes nothing: billing goes on from there
  await db.call(renter, 'rental_ready', { p_rental: r.rental_id });
  await rewind(r.rental_id, 60);
  const b2 = await credits(renter);
  await report(1e9);
  const c2 = b2 - await credits(renter);
  assert.ok(Math.abs(c2 - Math.floor(60 * 1.05 / 3600 * 2 * CREDIT)) <= 2000, `charged ${c2}`);
});

test('review 3: any mini-PC ended before "ready" after the host ran it counts toward the 24-hour limit', async () => {
  const host = await user('r3b-host');
  const hostDev = await device(host, 'r3b-pc');
  const offer = await share(host, hostDev);
  const renter = await user('r3b-renter');
  const renterDev = await device(renter, 'r3b-rpc');
  // stopped before the host ever ran them (a slow or broken host): they don't count
  for (let i = 0; i < 2; i++) {
    const x = await rent(renter, renterDev, offer);
    await db.call(renter, 'end_rental', { p_rental: x.rental_id });
  }
  // the host ran these, but the renter's app stopped them without ever saying "ready": they count, whatever the reason
  for (let i = 0; i < 2; i++) {
    const x = await rent(renter, renterDev, offer);
    await db.call(host, 'report_usage', { p_rental: x.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 1 } });
    await db.call(renter, 'end_rental', { p_rental: x.rental_id });
    assert.equal((await rental(x.rental_id)).end_reason, 'renter_stopped');
  }
  await assert.rejects(rent(renter, renterDev, offer), /Your last 2 computers never started/);
});

test('review 3: after 2 graphics cards in 24 hours whose time the renter did not confirm, no new one for 24 hours', async () => {
  const app = { 'x-fastcompute-version': '0.0.2.1' };
  const host = await user('r3g-host');
  const hostDev = await device(host, 'r3g-pc');
  const gpu = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'gpu', p_active: true, p_cap: { slots: 4 }, p_prices: { gpu_min: 6 * CREDIT }, p_internet: true,
  }, app);
  const offer = await share(host, hostDev);
  const renter = await user('r3g-renter');
  const renterDev = await device(renter, 'r3g-rpc');
  const rentGpu = () => db.call(renter, 'create_rental', { p_offer: gpu.id, p_renter_device: renterDev, p_spec: {}, p_backup: false }, app);
  // one ended for gpu_not_confirmed
  const a = await rentGpu();
  await db.query(`update rentals set gpu_host_s = 400, gpu_gap_at = now() - interval '3 minutes' where id = $1`, [a.rental_id]);
  await rewind(a.rental_id, 60);
  await db.call(host, 'report_usage', { p_rental: a.rental_id, p_device: hostDev, p_usage: { gpu_s: 10 } });
  assert.equal((await rental(a.rental_id)).end_reason, 'gpu_not_confirmed');
  // stopped by the renter with less than 3 minutes open: does not count...
  const b = await rentGpu();
  await db.query(`update rentals set gpu_host_s = 100 where id = $1`, [b.rental_id]);
  await db.call(renter, 'end_rental', { p_rental: b.rental_id });
  // ...with more than 3 minutes open it does
  const c = await rentGpu();
  await db.query(`update rentals set gpu_host_s = 400 where id = $1`, [c.rental_id]);
  await db.call(renter, 'end_rental', { p_rental: c.rental_id });
  await assert.rejects(rentGpu(), /Your app did not say how long your last 2 graphics cards worked\. You can rent a new one in about 24 hours\./);
  assert.equal((await rent(renter, renterDev, offer)).state, 'starting', 'a mini-PC is fine');
  await db.query(`update rentals set ended_at = now() - interval '25 hours' where id = $1`, [a.rental_id]);
  assert.equal((await rentGpu()).state, 'starting', '24 hours after the older one');
});

test('review 3: a backup host never comes from an account linked to the main host', async () => {
  const main = await user('r3s-main');
  const mainDev = await device(main, 'r3s-main-pc');
  const offer = await share(main, mainDev);
  const sibling = await user('r3s-sibling', 'r3s-main');  // a second account on the main host's PC
  const siblingDev = await device(sibling, 'r3s-sibling-pc');
  await share(sibling, siblingDev);
  const other = await user('r3s-other');
  const otherDev = await device(other, 'r3s-other-pc');
  await share(other, otherDev);
  await db.query('update profiles set trust_minipc = $2 where id = $1', [sibling, 9999]);
  await db.query('update profiles set trust_minipc = $2 where id = $1', [other, 5000]);
  const renter = await user('r3s-renter');
  const renterDev = await device(renter, 'r3s-rpc');
  const r = await rent(renter, renterDev, offer, { p_backup: true });
  assert.equal((await rental(r.rental_id)).standby_device, otherDev);
});

// ---------------------------------------------------------------------------- v17 (V0.0.3.0): the backup PC's own price,
// leaving a backup job, and the "Rented" page

const only = (n) => ({ cpu_core_h: Math.round(n * CREDIT), ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 });  // 1 core: n credits an hour
const GAMER = { accel: 'tcg', cpu: 'Intel(R) Core(TM) i7-12700H', cores: 14, ram_gb: 32 };
const OLD_APP = { 'x-fastcompute-version': '0.0.2.1' };

// The PCs of earlier tests are off, and the hub has been up since yesterday.
async function quiet() {
  await db.query(`update devices set last_seen = now() - interval '2 hours'`);
  await db.query(`update hub_beat set at = now(), up_since = now() - interval '1 day'`);
  await db.query('delete from backup_leaves');
}

// A person with one PC, shared for `price` credits an hour (null: they only rent).
async function pc(name, price = 2, { info = GAMER, trust = 50, samePc = name, extra = {} } = {}) {
  const uid = await user(`v17-${name}`, `v17-${samePc}`);
  const dev = await device(uid, `v17-${name}`, info);
  await db.query('update profiles set trust_minipc = $2, trust_renter = $2 where id = $1', [uid, trust]);
  return { uid, dev, offer: price === null ? null : await share(uid, dev, typeof price === 'number' ? only(price) : price, extra) };
}

const sync = (p, headers) => db.call(p.uid, 'device_sync', { p_device: p.dev }, headers);
const silent = (p, secs = 600) => db.query('update devices set last_seen = now() - make_interval(secs => $2) where id = $1', [p.dev, secs]);
const hire = async (renter, main, extra = {}) => (await rent(renter.uid, renter.dev, main.offer, { p_backup: true, ...extra })).rental_id;
const report = (id, host, usage = {}) => db.call(host.uid, 'report_usage', { p_rental: id, p_device: host.dev, p_usage: usage });
const ready = (id, renter) => db.call(renter.uid, 'rental_ready', { p_rental: id });
const stop = (id, who) => db.call(who.uid, 'end_rental', { p_rental: id });
const off = (p) => db.call(p.uid, 'upsert_offer', { p_device: p.dev, p_kind: 'minipc', p_active: false, p_cap: p.offer.cap, p_prices: only(2) });
const standby = async (id) => (await rental(id)).standby_device;
const near = (got, want, what) => assert.ok(Math.abs(got - want) < 0.01, `${what}: ${got} instead of ${want}`);
// The main host goes silent, and the renter's app asks for the backup PC.
async function lost(id, host, renter, secs = 600) {
  await silent(host, secs);
  await db.call(renter.uid, 'check_failover', { p_rental: id });
  return rental(id);
}
// What the renter pays when the host reports one full hour.
async function bill(id, host, usage = { cpu_core_s: 3600 }) {
  await db.query(`update rentals set last_report = now() - interval '1 hour',
                         ready_at = case when ready_at is not null then now() - interval '1 hour' end where id = $1`, [id]);
  const { renter } = await rental(id);
  const had = await credits(renter);
  await report(id, host, usage);
  return (had - await credits(renter)) / CREDIT;
}
const notes = async (who, kind) => (await db.query('select payload from inbox where user_id = $1 and kind = $2 order by id',
  [who.uid, kind])).rows.map((x) => x.payload);
const trustOf = async (who) => (await db.query('select reason, delta from trust_events where user_id = $1 order by id',
  [who.uid])).rows.map((x) => `${x.reason}:${x.delta}`);
const strikes = async (who) => (await db.query('select backup_strikes from profiles where id = $1', [who.uid])).rows[0].backup_strikes;
const leaves = async () => (await db.query('select state from backup_leaves order by id')).rows.map((x) => x.state);
const allCredits = async () => Number((await db.query('select sum(credits_micro + held_micro) as n from profiles')).rows[0].n);
// Time passes for the noted leaves / for the turn of the backup PC.
const later = (minutes) => db.query(`update backup_leaves set noticed_at = noticed_at - make_interval(mins => $1),
                                            due_at = due_at - make_interval(mins => $1)`, [minutes]);
const turn = (id, secs) => db.query(`update rentals set standby_since = now() - make_interval(secs => $2),
                                            standby_turn_at = now() - make_interval(secs => $2) where id = $1`, [id, secs]);

test('v17 backup: the PC most like the main host comes first, then Trust Score; faked specs and people who left jobs last', async () => {
  await quiet();
  const main = await pc('like-main');
  const spec = (cpu, cores, ramGb) => ({ accel: 'tcg', cpu, cores, ram_gb: ramGb });
  const pcs = {
    'alike, trusted': await pc('like-a', 2, { info: spec('Intel(R) Core(TM) i7-13700K', 16, 32), trust: 60 }),
    'alike, less trusted': await pc('like-b', 2, { trust: 10 }),
    'a bit alike': await pc('like-c', 2, { info: spec('Intel(R) Core(TM) i5-12600K', 12, 32), trust: 5 }),
    'different, most trusted': await pc('like-d', 2, { info: spec('Intel(R) Core(TM) i3-8100', 4, 8), trust: 900 }),
    'faked': await pc('like-e', 2, { info: spec(['Core i7'], '14', 1e9), trust: 800 }),
    'left a backup job': await pc('like-f', 2, { trust: 999 }),
    'reached another way': await pc('like-g', 2, { trust: 999 }),
  };
  await db.query('update profiles set backup_strikes = 1 where id = $1', [pcs['left a backup job'].uid]);
  await db.query(`update devices set address = '{"onion":"x.onion"}' where id = $1`, [pcs['reached another way'].dev]);
  const id = await hire(await pc('like-renter', null), main);
  const order = [];
  do {
    const at = await standby(id);
    const [name, p] = Object.entries(pcs).find(([, x]) => x.dev === at);
    order.push(name);
    await silent(p);
  } while ((await db.query('select _pick_standby($1) as ok', [id])).rows[0].ok);
  assert.deepEqual(order, Object.keys(pcs));
});

test('v17 backup: of two equal PCs the one with the Ubuntu 26.04 desktop ready comes first; V0.0.2.1 hosts still get the job', async () => {
  await quiet();
  const main = await pc('ubuntu-main');
  const older = await pc('ubuntu-older', 2, { info: { ...GAMER, ubuntu_ready: true, ubuntu_state: 'ready' } });  // 24.04 only
  const newer = await pc('ubuntu-newer', 2, { info: { ...GAMER, ubuntu_ready: false, ubuntu2604_state: 'ready' } });
  await db.query(`update profiles set created_at = now() - interval '40 days' where id = any($1)`, [[older.uid, newer.uid]]);
  await sync(older, OLD_APP);
  const id = await hire(await pc('ubuntu-renter', null), main);
  assert.equal(await standby(id), newer.dev);
  await silent(newer);
  assert.ok((await db.query('select _pick_standby($1) as ok', [id])).rows[0].ok);
  assert.equal(await standby(id), older.dev, 'no Ubuntu 26.04 is no reason to leave the renter without a backup PC');
});

test('v17 backup price: fixed when the PC is picked; raising it later changes nothing, and a second call moves nothing', async () => {
  await quiet();
  const main = await pc('fix-main', 2);
  const back = await pc('fix-back', 2.4);
  const renter = await pc('fix-renter', null);
  const id = await hire(renter, main);
  assert.equal(await standby(id), back.dev);
  // the backup host wants 50 now; prices nobody can ask for don't get in at all
  await share(back.uid, back.dev, only(50));
  await assert.rejects(share(back.uid, back.dev, only(-5)), /out of range/);
  await assert.rejects(share(back.uid, back.dev, only(1e6)), /too high|out of range/);
  await ready(id, renter);
  near(await bill(id, main), 2, 'the main host');

  await silent(main);
  await Promise.all([1, 2].map(() => db.call(renter.uid, 'check_failover', { p_rental: id })));
  const row = await rental(id);
  assert.deepEqual([row.host_device, row.epoch, row.price_ask_micro], [back.dev, 2, null]);
  assert.deepEqual(row.prices, only(2.4));
  near(await bill(id, back), 0, 'free until the computer is ready there');
  await ready(id, renter);
  near(await bill(id, back), 2.4, 'the price from when it became the backup');
  const told = await notes(renter, 'failover');
  assert.deepEqual(told.map((n) => [n.reason, n.price_before_micro, n.price_after_micro, n.ask]), [['host_lost', 2_000_000, 2_400_000, false]]);
});

test('v17 backup price: always compared with the price at the start, so it cannot creep up with every move', async () => {
  await quiet();
  const main = await pc('creep-main', 2);
  const first = await pc('creep-first', 2.4);
  const renter = await pc('creep-renter', null);
  const id = await hire(renter, main);
  const high = await pc('creep-high', 3, { trust: 900 });  // 25 % above 2.4, but 50 % above 2
  const fair = await pc('creep-fair', 2.5, { trust: 5 });
  assert.equal((await lost(id, main, renter)).host_device, first.dev);
  assert.equal(await standby(id), fair.dev);
  // the fair one goes away too: the one at 3 is all that is left, and it has to be asked about
  await silent(fair);
  await report(id, first);
  assert.equal(await standby(id), high.dev);
  const row = await lost(id, first, renter);
  assert.deepEqual([row.host_device, Number(row.price_ask_micro)], [high.dev, 3 * CREDIT]);
});

test('v17 backup price: an odd price mix cannot get around the limit; stop timer, computer and Wallet limit hold after a move', async () => {
  await quiet();
  const main = await pc('mix-main', 2);
  const odd = await pc('mix-odd', { cpu_core_h: 0, ram_gb_h: 2.5 * CREDIT, disk_gb_day: 0, net_gb: 0 });
  const renter = await pc('mix-renter', null);
  const full = { cpu_core_s: 3600, ram_gb_s: 3600 };
  const id = await hire(renter, main, { p_computer_limit_micro: 4 * CREDIT });
  await ready(id, renter);
  near(await bill(id, main, full), 2, 'the first hour');
  assert.equal((await lost(id, main, renter)).host_device, odd.dev);
  await ready(id, renter);
  near(await bill(id, odd, { ram_gb_s: 3600 }), 0, 'memory cost nothing at the start');
  near(await bill(id, odd, full), 2, 'what was left of the computer limit');
  assert.equal((await rental(id)).end_reason, 'computer_limit');

  await sync(main);
  const timed = await hire(renter, main);
  await db.query(`update rentals set stop_at = now() - interval '1 second' where id = $1`, [timed]);
  const ended = await lost(timed, main, renter);
  assert.deepEqual([ended.end_reason, ended.host_device], ['stop_timer', main.dev]);

  await sync(main);
  const wallet = await hire(renter, main);
  await ready(wallet, renter);
  await db.call(renter.uid, 'set_credit_limits', { p_action: 'start', p_limit_micro: 3 * CREDIT, p_warning_micro: 50 * CREDIT });
  near(await bill(wallet, main, full), 2, 'before the move');
  assert.equal((await lost(wallet, main, renter)).host_device, odd.dev);
  await ready(wallet, renter);
  near(await bill(wallet, odd, full), 1, 'what was left of the Wallet limit');
  assert.equal((await rental(wallet)).end_reason, 'wallet_limit');
});

test('v17 backup price: a free PC only moves to a free PC, and a Bonus-hours rental still costs one hour per hour', async () => {
  await quiet();
  const main = await pc('free-main', 0);
  await pc('free-paid', 0.1, { trust: 900 });
  const gift = await pc('free-gift', 0, { trust: 1, info: { accel: 'tcg' } });
  const renter = await pc('free-renter', null);
  const id = await hire(renter, main);
  assert.deepEqual([(await rental(id)).backup, await standby(id)], [false, null], 'no backup PC, whatever the app asks for');
  await db.call(main.uid, 'host_give_notice', { p_rental: id, p_minutes: 60 });
  assert.equal(await standby(id), gift.dev);
  assert.equal((await lost(id, main, renter)).host_device, gift.dev);
  await ready(id, renter);
  near(await bill(id, gift), 0, 'still free');
  assert.equal(await standby(id), null, 'the paid PC never becomes its backup');

  const takesHours = { extra: { p_accept_cash_hours: true } };
  const hoursMain = await pc('hours-main', 2, takesHours);
  const hoursNext = await pc('hours-next', 50, takesHours);
  await db.query('update profiles set cash_hours_milli = 5000 where id = $1', [renter.uid]);
  const paidWithHours = await hire(renter, hoursMain, { p_pay_with: 'cash_hours' });
  await db.call(hoursMain.uid, 'answer_rental_request', { p_rental: paidWithHours, p_accept: true });
  await db.call(hoursMain.uid, 'host_give_notice', { p_rental: paidWithHours, p_minutes: 60 });
  assert.equal(await standby(paidWithHours), hoursNext.dev);
  // (it costs no credits, so the next PC gets no Bonus hours for getting ready)
  await ready(paidWithHours, renter);
  for (const p of [hoursMain, hoursNext]) {
    await db.call(p.uid, 'backup_received', { p_rental: paidWithHours, p_copy: `${'a'.repeat(64)}:1000` });
  }
  near(await bill(paidWithHours, hoursMain, { cpu_core_s: 3600, run_s: 3600 }), 0, 'no credits');
  assert.equal(Number((await db.query('select standby_progress_s from profiles where id = $1', [hoursNext.uid])).rows[0].standby_progress_s), 0);
  await db.query(`update rentals set quit_notice_at = now() - interval '61 minutes', quit_at = now() - interval '1 minute' where id = $1`, [paidWithHours]);
  await sync(renter);
  const row = await rental(paidWithHours);
  assert.deepEqual([row.host_device, row.price_ask_micro], [hoursNext.dev, null]);
  const told = (await notes(renter, 'failover')).at(-1);
  assert.deepEqual([told.reason, told.price_before_micro, told.price_after_micro, told.ask], ['host_moved', null, null, false]);
  await ready(paidWithHours, renter);
  near(await bill(paidWithHours, hoursNext, { cpu_core_s: 3600, run_s: 3600 }), 0, 'no credits');
  const left = Number((await db.query('select cash_hours_milli from profiles where id = $1', [renter.uid])).rows[0].cash_hours_milli);
  assert.ok(left >= 2999 && left <= 3000, `3 Bonus hours left (got ${left / 1000})`);
});

test('v17 backup: made-up parts only count with a little Trust Score, and two friends are not each other\'s backup all day', async () => {
  await quiet();
  const main = await pc('pair-main');
  const friend = await pc('pair-friend', 2, { trust: 1 });  // says it has the same parts as the main PC
  const young = await pc('pair-young', 2, { trust: 3 });
  await db.query('update profiles set use_days = 0 where id = $1', [young.uid]);
  const other = await pc('pair-other', 2, { info: { accel: 'tcg', cpu: 'Intel(R) Core(TM) i3-8100', cores: 4, ram_gb: 8 }, trust: 5 });
  const renter = await pc('pair-renter', null);
  assert.equal(await standby(await hire(renter, main)), other.dev, 'the most trusted one, not the new ones with the same parts');

  await db.query('update profiles set trust_minipc = 2 where id = $1', [friend.uid]);  // 1 or 2 finished rentals
  const first = [];
  for (let i = 0; i < 4; i++) {
    const id = await hire(renter, main);
    first.push(await standby(id) === friend.dev);
    await stop(id, renter);
  }
  assert.deepEqual(first, [true, true, true, false], 'after 3 turns in 24 hours other people come first');
  const back = await hire(renter, friend);
  assert.notEqual(await standby(back), main.dev, 'the other way round too');
  await stop(back, renter);
  await silent(other);
  await silent(young);
  assert.equal(await standby(await hire(renter, main)), friend.dev, 'still better than no backup PC');
});

test('v17 backup: Bonus hours only for credits the renter really paid, and never for more than the real time', async () => {
  await quiet();
  const cheap = await pc('bonus-cheap', 0.1);
  const fair = await pc('bonus-fair', 0.9);  // with the 15 %: a little more than 1 credit an hour
  const back = await pc('bonus-back', 0.1, { trust: 900 });
  const renter = await pc('bonus-payer', null);
  const started = async (main) => {
    const id = await hire(renter, main);
    assert.equal(await standby(id), back.dev);
    await ready(id, renter);
    for (const p of [main, back]) await db.call(p.uid, 'backup_received', { p_rental: id, p_copy: `${'a'.repeat(64)}:1000` });
    return id;
  };
  const a = [await started(cheap), cheap];
  const b = [await started(fair), fair];
  const got = async () => {
    const { rows: [p] } = await db.query('select standby_progress_s, cash_hours_milli from profiles where id = $1', [back.uid]);
    return Number(p.standby_progress_s) + Number(p.cash_hours_milli) / 250 * 3600;
  };
  const hour = async (...reports) => {  // the seconds that count when one hour passes and these reports come in
    await db.query(`update profiles set standby_counted_at = now() - interval '1 hour' where id = $1`, [back.uid]);
    const had = await got();
    for (const [id, main] of reports) await bill(id, main);
    return await got() - had;
  };
  const full = (n) => assert.ok(n >= 3600 && n <= 3603, `${n} seconds`);
  assert.equal(await hour(a), 414, '0.115 credits an hour');
  full(await hour(b));
  full(await hour(a, b));
  full(await hour(b, a));
});

test('v17 Bonus hours: many small reports cost no more than the real time', async () => {
  await quiet();
  const main = await pc('tick-main', 2, { extra: { p_accept_cash_hours: true } });
  const renter = await pc('tick-renter', null);
  await db.query('update profiles set cash_hours_milli = 5000 where id = $1', [renter.uid]);
  const id = await hire(renter, main, { p_pay_with: 'cash_hours' });
  await db.call(main.uid, 'answer_rental_request', { p_rental: id, p_accept: true });
  for (let i = 0; i < 100; i++) {
    await db.query(`update rentals set ready_at = now() - interval '1 hour', last_report = now() - interval '0.9 seconds' where id = $1`, [id]);
    await report(id, main, { cpu_core_s: 0.9, run_s: 0.9 });
  }
  const left = Number((await db.query('select cash_hours_milli from profiles where id = $1', [renter.uid])).rows[0].cash_hours_milli);
  assert.equal(5000 - left, 25, '90 seconds');
});

test('v17: short graphics cards whose time the renter did not confirm count together, for all accounts of that person', async () => {
  await quiet();
  const app = { 'x-fastcompute-version': '0.0.2.1' };
  const host = await pc('many-host', null);
  const gpu = await db.call(host.uid, 'upsert_offer', {
    p_device: host.dev, p_kind: 'gpu', p_active: true, p_cap: { slots: 4 }, p_prices: { gpu_min: 6 * CREDIT }, p_internet: true,
  }, app);
  const card = async (who, seconds, reason) => {
    const { rental_id: id } = await db.call(who.uid, 'create_rental', { p_offer: gpu.id, p_renter_device: who.dev, p_spec: {}, p_backup: false }, app);
    await db.query('update rentals set gpu_host_s = $2 where id = $1', [id, seconds]);
    if (reason) await db.query('select _end_rental($1, $2, $3)', [id, 'ended', reason]);
    return id;
  };
  const honest = await pc('many-honest', null);  // a PC that crashed twice in the middle of a long job
  for (let i = 0; i < 2; i++) await card(honest, 300, 'renter_gone');
  assert.ok(await card(honest, 0, 'renter_stopped'));

  const cheat = await pc('many-cheat', null);
  const old = await card(cheat, 130, 'renter_stopped');
  await card(cheat, 130, 'host_lost');
  await card(cheat, 130);  // still running
  const refused = /Your app did not say how long your last graphics cards worked\. You can rent a new one in about 24 hours\./;
  await assert.rejects(card(cheat, 0), refused);
  await assert.rejects(card(await pc('many-second', null, { samePc: 'many-cheat' }), 0), refused, 'another account of the same person');
  await db.query(`update rentals set ended_at = now() - interval '25 hours' where id = $1`, [old]);
  assert.ok(await card(cheat, 0));
});

test('v17 after a move: nothing is billed before the computer is ready there, and no time is billed twice', async () => {
  await quiet();
  const main = await pc('late-main');
  const next = await pc('late-next');
  const renter = await pc('late-renter', null);
  const id = await hire(renter, main);
  await ready(id, renter);
  const paidAhead = async () => {  // the last bill came at the same moment
    await db.query(`update rentals set last_report = now() + interval '1 minute' where id = $1`, [id]);
    return (await rental(id)).last_report;
  };
  const paid = await paidAhead();
  const row = await lost(id, main, renter);
  assert.equal(row.host_device, next.dev);
  assert.deepEqual(row.last_report, paid, 'the move does not go back to a time that is paid');
  const use = () => db.call(renter.uid, 'report_renter_usage', { p_rental: id, p_usage: { period_s: 300, cpu_s: 300 } });
  await use();  // still about the time on the old PC
  assert.equal((await rental(id)).ready_at, null);
  near(await bill(id, next), 0, 'still starting there');
  await db.query(`update rentals set moved_at = now() - interval '6 minutes' where id = $1`, [id]);
  await use();
  assert.ok((await rental(id)).ready_at);

  // a report that comes in just after a newer one
  await db.query(`update rentals set ready_at = now() - interval '1 hour' where id = $1`, [id]);
  const at = await paidAhead();
  const had = await credits(renter.uid);
  await report(id, next, { cpu_core_s: 3600 });
  assert.deepEqual((await rental(id)).last_report, at);
  assert.equal(await credits(renter.uid), had);
});

test('v17 dear backup: only when there is no other, told at once, and free until the renter says yes to exactly that price', async () => {
  await quiet();
  const main = await pc('dear-main', 2);
  const forty = await pc('dear-forty', 40, { trust: 900 });
  const thirty = await pc('dear-thirty', 30, { trust: 5 });
  const renter = await pc('dear-renter', null);
  const stranger = await pc('dear-stranger', null);
  const total = await allCredits();
  const id = await hire(renter, main);
  assert.equal(await standby(id), thirty.dev, 'the cheapest of the dear ones');
  assert.deepEqual(await notes(renter, 'backup_price'), [{ rental_id: id, before_micro: 2 * CREDIT, after_micro: 30 * CREDIT }]);
  await turn(id, 1900);
  await report(id, main);
  assert.equal(await standby(id), thirty.dev, 'after its 30 minutes: never swapped for a dearer one');
  await ready(id, renter);
  near(await bill(id, main), 2, 'the main host');
  assert.equal((await lost(id, main, renter)).host_device, thirty.dev);
  assert.equal(await standby(id), forty.dev);

  // neither "ready" nor the renter's use check nor full hours from the new host start the costs
  const no = { ok: false, price_ok: false, price_before_micro: 2 * CREDIT, price_after_micro: 30 * CREDIT };
  assert.deepEqual(await db.call(renter.uid, 'rental_ready', { p_rental: id, p_epoch: 2 }), no);
  await db.call(renter.uid, 'report_renter_usage', { p_rental: id, p_usage: { period_s: 300, cpu_s: 300 } });
  await db.query(`update rentals set host_up_at = now() - interval '1 hour' where id = $1`, [id]);
  near(await bill(id, thirty), 0, 'before the yes');
  assert.equal((await rental(id)).state, 'failover', 'it still waits for the answer');
  const waits = async () => (await sync(thirty)).hosting.find((h) => h.rental_id === id).price_ok === false;
  assert.equal(await waits(), true, 'the host is told not to start it');

  const yes = (who, price, epoch = null) => db.call(who.uid, 'accept_price', { p_rental: id, p_price_micro: price, p_epoch: epoch });
  for (const who of [thirty, main, forty, stranger]) await assert.rejects(yes(who, 30 * CREDIT), /not your rental/);
  for (const wrong of [null, 0, -30 * CREDIT, 2 * CREDIT, 30 * CREDIT - 1, 30 * CREDIT + 1, 9e15]) {
    await assert.rejects(yes(renter, wrong), /The price is different now/);
  }
  await assert.rejects(yes(renter, 30 * CREDIT, 1), /The price is different now/);
  near(await bill(id, thirty), 0, 'no valid yes yet');
  await db.query(`update rentals set last_report = now() + interval '1 minute' where id = $1`, [id]);
  const { last_report: paid } = await rental(id);
  assert.deepEqual(await yes(renter, 30 * CREDIT, 2), { ok: true, price_ok: true });
  assert.deepEqual((await rental(id)).last_report, paid, 'the yes does not go back to a time that is paid');
  assert.deepEqual(await yes(renter, 30 * CREDIT, 2), { ok: true, price_ok: true }, 'a second tap');
  assert.equal(await waits(), false);
  near(await bill(id, thirty), 0, 'not ready yet');
  assert.equal((await ready(id, renter)).ok, true);
  near(await bill(id, thirty), 30, 'the price they said yes to');

  // the yes was only for that PC: 40 is more than 25 % above 30, so the next move asks again
  const row = await lost(id, thirty, renter);
  assert.deepEqual([row.host_device, Number(row.price_before_micro), Number(row.price_ask_micro)], [forty.dev, 30 * CREDIT, 40 * CREDIT]);
  await assert.rejects(yes(renter, 30 * CREDIT, 2), /The price is different now/);
  await assert.rejects(yes(renter, 30 * CREDIT), /The price is different now/);
  near(await bill(id, forty), 0, 'before the second yes');
  // no answer for 45 minutes: it ends without costing anything
  const had = await credits(renter.uid);
  await db.query(`update rentals set moved_at = now() - interval '46 minutes' where id = $1`, [id]);
  await sync(stranger);
  assert.equal((await rental(id)).end_reason, 'never_ready');
  await db.query(`update rentals set last_report = now() - interval '1 hour' where id = $1`, [id]);
  await report(id, forty, { cpu_core_s: 3600 });
  assert.equal(await credits(renter.uid), had, 'nor a late last report');
  await assert.rejects(yes(renter, 40 * CREDIT), /already ended/);
  assert.ok(await allCredits() <= total, 'no credits out of nothing');

  // the phone's History can say why it ended, also days later: only the renter hears about the question
  const history = async (who, mine) => (await db.call(who.uid, 'market_activity', { p_limit: 100, p_mine: mine })).history;
  const theirs = await history(stranger, false);
  assert.ok(theirs.some((x) => x.end_reason === 'never_ready') && !theirs.some((x) => 'price_ok' in x));
  await db.query(`update rentals set ended_at = now() - interval '3 days' where id = $1`, [id]);
  for (const [who, answer] of [[renter, false], [forty, undefined]]) {
    const mine = (await history(who, true)).find((x) => x.rental_id === id);
    assert.deepEqual([mine.end_reason, mine.price_ok], ['never_ready', answer]);
  }
});

test('v17 dear backup: a yes is the new price to compare with; a no is a normal stop that costs nobody anything', async () => {
  await quiet();
  const main = await pc('no-main', 2);
  const thirty = await pc('no-thirty', 30);
  const renter = await pc('no-renter', null);
  const id = await hire(renter, main);
  const next = await pc('no-next', 35);
  await lost(id, main, renter);
  await db.call(renter.uid, 'accept_price', { p_rental: id, p_price_micro: 30 * CREDIT, p_epoch: 2 });
  await ready(id, renter);
  assert.equal(await standby(id), next.dev);
  const row = await lost(id, thirty, renter);
  assert.deepEqual([row.host_device, row.price_ask_micro], [next.dev, null], '35 is less than 25 % above 30');
  await stop(id, renter);

  const had = await credits(renter.uid);
  await silent(next);
  for (let i = 0; i < 3; i++) {  // (stopping before it ever ran must not count as "never started" either)
    for (const p of [main, thirty]) await sync(p);
    const again = await hire(renter, main);
    assert.equal(Number((await lost(again, main, renter)).price_ask_micro), 30 * CREDIT);
    await stop(again, renter);
    assert.equal((await rental(again)).end_reason, 'renter_stopped');
  }
  assert.equal(await credits(renter.uid), had);
  assert.deepEqual(await trustOf(renter), []);
  assert.deepEqual(await trustOf(thirty), ['went_offline:-5'], 'only for the first rental, where it went offline as the main host');
  assert.deepEqual(await leaves(), []);

  // the dear PC goes too before there is an answer: the price before is still the one the renter really paid
  for (const p of [main, thirty, next]) await sync(p);
  const both = await hire(renter, main);
  await lost(both, main, renter);
  const moved = await lost(both, thirty, renter);
  assert.deepEqual([moved.host_device, Number(moved.price_before_micro), Number(moved.price_ask_micro)], [next.dev, 2 * CREDIT, 35 * CREDIT]);
  assert.deepEqual((await notes(renter, 'backup_price')).slice(-2).map((n) => [n.before_micro, n.after_micro]),
    [[2 * CREDIT, 30 * CREDIT], [2 * CREDIT, 35 * CREDIT]]);
});

test('v17 dear backup: an app that cannot ask never gets one', async () => {
  await quiet();
  const main = await pc('old-main', 2);
  const dear = await pc('old-dear', 30);
  const renter = await pc('old-renter', null);
  await sync(renter, OLD_APP);
  const old = await db.call(renter.uid, 'create_rental', {
    p_offer: main.offer.id, p_renter_device: renter.dev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 5 }, p_backup: true,
  }, OLD_APP);
  assert.equal(await standby(old.rental_id), null);
  assert.equal((await lost(old.rental_id, main, renter, 1000)).end_reason, 'host_lost', 'as before V0.0.3.0');

  // the renter goes back to an older version after the backup was picked
  await sync(main);
  await sync(renter);
  const id = await hire(renter, main);
  assert.equal(await standby(id), dear.dev);
  await sync(renter, OLD_APP);
  const row = await lost(id, main, renter);
  assert.deepEqual([row.host_device, row.price_ask_micro], [main.dev, null]);
  assert.equal((await lost(id, main, renter, 1000)).end_reason, 'host_lost');

  // the PC that would be the backup has an older version
  await sync(main);
  await sync(renter);
  await sync(dear, OLD_APP);
  assert.equal(await standby(await hire(renter, main)), null);
});

test('v17 leaving a backup job: 3 points, 3 again, 10 from the 3rd time in a row; a full turn or taking over starts at 0', async () => {
  await quiet();
  const main = await pc('leave-main');
  const back = await pc('leave-back');
  const renter = await pc('leave-renter', null);
  const id = await hire(renter, main);
  const leave = async () => {
    await silent(back, 120);
    await report(id, main);  // the main host's next report notices it
    const early = await trustOf(back);
    await sync(main);
    assert.deepEqual(await trustOf(back), early, 'not in the first 5 minutes');
    await later(6);
    await sync(main);        // any PC that talks to the hub settles it
    await later(60);
    await sync(back);
    assert.equal(await standby(id), back.dev, 'nobody else is free, so it is the backup again');
  };
  for (let i = 0; i < 4; i++) await leave();
  assert.deepEqual(await trustOf(back), ['left_backup:-3', 'left_backup:-3', 'left_backup_again:-10', 'left_backup_again:-10']);
  assert.deepEqual((await notes(back, 'backup_left')).map((n) => [n.points, n.times, n.next]), [[3, 1, 3], [3, 2, 10], [10, 3, 10], [10, 4, 10]]);
  const again = 'Left backup jobs early several times in a row';
  const early = 'Left a backup job before the 30 minutes were over';
  assert.deepEqual((await db.call(back.uid, 'list_trust_events', { p_limit: 5 })).map((x) => x.text), [again, again, early, early]);

  await turn(id, 1900);
  await report(id, main);
  assert.equal(await strikes(back), 0, 'a full turn');
  await turn(id, 60);
  await leave();
  assert.deepEqual((await trustOf(back)).slice(4), ['left_backup:-3']);

  assert.equal((await lost(id, main, renter)).host_device, back.dev);
  assert.equal(await strikes(back), 0, 'it stepped in');
  assert.equal((await trustOf(back)).length, 5, 'taking over is not leaving');
});

test('v17 leaving a backup job: 5 minutes to come back, the renter gets the next PC at once, and giving it up counts at once', async () => {
  // (a and b run V0.0.2.1: that app switches its share off for a moment when it starts)
  await quiet();
  const main = await pc('grace-main');
  const a = await pc('grace-a', 2, { trust: 90 });
  const b = await pc('grace-b', 2, { trust: 10 });
  const renter = await pc('grace-renter', null);
  const id = await hire(renter, main);
  for (const p of [a, b]) await sync(p, OLD_APP);
  assert.equal(await standby(id), a.dev);
  await silent(a, 100);
  await report(id, main);
  assert.equal(await standby(id), b.dev, 'at once');
  await later(4);
  await sync(a, OLD_APP);
  await later(10);
  await sync(main);
  assert.deepEqual([await trustOf(a), await leaves()], [[], ['forgiven']], 'back after 4 minutes');

  // the app restarts: its share is off for a moment
  await off(b);
  await report(id, main);
  assert.equal(await standby(id), a.dev);
  await later(2);
  await share(b.uid, b.dev, only(2));
  await sync(b, OLD_APP);
  await later(10);
  await sync(main);
  assert.deepEqual(await trustOf(b), []);

  // the share stays off: only being online is not coming back
  await off(a);
  await report(id, main);
  assert.equal(await standby(id), b.dev);
  await sync(a, OLD_APP);
  await later(6);
  await sync(a, OLD_APP);
  assert.deepEqual(await trustOf(a), ['left_backup:-3']);

  await stop(id, b);
  assert.deepEqual(await trustOf(b), ['left_backup:-3'], 'gave the job up in the app');
  assert.equal((await rental(id)).state, 'active', 'the renter goes on');
});

test('v17 abuse: switching sharing off as the backup counts at once, also when it is on again a moment later', async () => {
  await quiet();
  const main = await pc('off-main');
  const a = await pc('off-a', 2, { trust: 90 });
  const b = await pc('off-b', 2, { trust: 10 });
  const renter = await pc('off-renter', null);
  const id = await hire(renter, main);
  // off and on again: the job is gone, but this PC could get the next one
  const flick = async (p) => {
    await off(p);
    await report(id, main);
    await later(1);
    await share(p.uid, p.dev, only(2));
  };
  assert.equal(await standby(id), a.dev);
  await flick(a);
  assert.deepEqual(await trustOf(a), ['left_backup:-3'], 'right when it is dropped');
  assert.equal((await rental(id)).state, 'active', 'the renter goes on');
  await sync(a);
  await later(10);
  await sync(main);
  assert.deepEqual(await trustOf(a), ['left_backup:-3'], 'once, and coming back does not undo it');

  // V0.0.2.1 switches its share off by itself when it starts. That stays free, but not all day long.
  await db.query('delete from backup_leaves');
  await db.query('update rentals set standby_device = null, standby_offer = null, standby_since = null, standby_turn_at = null, standby_prices = null where id = $1', [id]);
  await off(a);
  for (let i = 1; i <= 4; i++) {
    await sync(b, OLD_APP);
    await sync(main);
    await report(id, main);
    assert.equal(await standby(id), b.dev, `job ${i}`);
    await flick(b);
    await sync(b, OLD_APP);
    await later(10);
    await sync(main);
    assert.deepEqual(await trustOf(b), i < 4 ? [] : ['left_backup:-3'], `time ${i}`);
  }
});

test('v17 leaving a backup job: one incident costs once, however many rentals it hits', async () => {
  await quiet();
  const main = await pc('once-main');
  const back = await pc('once-back');
  const renter = await pc('once-renter', null);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(await hire(renter, main));
  for (const id of ids) assert.equal(await standby(id), back.dev);
  await silent(back);
  for (const id of ids) await report(id, main);
  await later(6);
  await sync(main);
  await sync(main);
  assert.deepEqual(await trustOf(back), ['left_backup:-3']);
  // it stays away: later reports don't count the same absence again
  await silent(back, 1800);
  for (const id of ids) await report(id, main);
  await later(6);
  await sync(main);
  assert.deepEqual(await trustOf(back), ['left_backup:-3']);
  // "Stop sharing" gives up one job after the other
  await later(60);
  await sync(back);
  for (const id of ids) await stop(id, back);
  assert.deepEqual(await trustOf(back), ['left_backup:-3', 'left_backup:-3']);
  for (const id of ids) assert.equal((await rental(id)).state, 'active');
});

test('v17 leaving a backup job: being away when the main host goes counts too', async () => {
  await quiet();
  const main = await pc('both-main');
  const back = await pc('both-back');
  const renter = await pc('both-renter', null);
  const id = await hire(renter, main);
  await silent(back, 200);
  assert.equal((await lost(id, main, renter, 200)).host_device, main.dev, 'nobody can take over');
  await later(6);
  await sync(renter);
  assert.equal((await lost(id, main, renter, 1000)).end_reason, 'host_lost');
  assert.deepEqual([await trustOf(main), await trustOf(back)], [['went_offline:-5'], ['left_backup:-3']]);
});

test('v17 leaving a backup job: going just before the 30 minutes are over counts too, every time; after them it does not', async () => {
  await quiet();
  const main = await pc('edge-main');
  const back = await pc('edge-back', 2, { trust: 90 });
  const renter = await pc('edge-renter', null);
  const id = await hire(renter, main);
  // nobody else was free after its 30 minutes, so it stayed longer, and then it went
  await turn(id, 2400);
  await silent(back, 100);
  await report(id, main);
  assert.deepEqual(await leaves(), []);

  await sync(back);
  const other = await pc('edge-other', 2, { trust: 10 });
  for (let i = 0; i < 3; i++) {
    assert.equal(await standby(id), back.dev);
    await turn(id, 1810);
    await silent(back, 60);  // 50 seconds before the end of its turn
    await report(id, main);
    assert.equal(await standby(id), other.dev);
    await later(6);
    await sync(main);
    await later(60);
    await sync(back);
    await sync(other);
    await turn(id, 1900);    // the other one stays to the end
    await report(id, main);
  }
  assert.deepEqual(await trustOf(back), ['left_backup:-3', 'left_backup:-3', 'left_backup_again:-10']);
  assert.deepEqual(await trustOf(other), []);
});

test('v17 not leaving: the normal change, a renter who stops and starts again, staff, and a hub that was away', async () => {
  await quiet();
  const main = await pc('stay-main');
  const a = await pc('stay-a', 2, { trust: 90 });
  const b = await pc('stay-b', 2, { trust: 10 });
  const renter = await pc('stay-renter', null);
  let id = await hire(renter, main);
  assert.equal(await standby(id), a.dev);
  await turn(id, 1860);
  await report(id, main);
  assert.equal(await standby(id), b.dev, 'the next one after 30 minutes');
  for (let i = 0; i < 5; i++) {
    await ready(id, renter);
    await report(id, main);
    await stop(id, renter);
    id = await hire(renter, main);
  }
  assert.deepEqual(await leaves(), []);

  // FastCompute's staff stopped its share
  assert.equal(await standby(id), a.dev);
  await db.query('update offers set active = false, mod_stop = gen_random_uuid() where id = $1', [a.offer.id]);
  await report(id, main);
  assert.deepEqual([await standby(id), await leaves()], [b.dev, []]);
  await db.query('update offers set active = true, mod_stop = null where id = $1', [a.offer.id]);
  await stop(id, renter);
  id = await hire(renter, main);

  // the hub was away for an hour: every PC looks offline at first
  await db.query(`update hub_beat set at = now() - interval '1 hour'`);
  await db.query(`update devices set last_seen = now() - interval '1 hour'`);
  await db.call(renter.uid, 'check_failover', { p_rental: id });
  assert.equal((await rental(id)).state, 'starting', 'the renter keeps the computer, and the main host its Trust Score');
  await sync(main);
  await report(id, main);
  assert.deepEqual([await standby(id), await leaves()], [a.dev, []]);
  // noticed just before the hub went away: the 5 minutes start again when the hub is back
  await db.query(`update hub_beat set at = now(), up_since = now() - interval '1 day'`);
  await report(id, main);
  assert.deepEqual(await leaves(), ['waiting']);
  await later(60);
  await db.query(`update hub_beat set at = now() - interval '55 minutes'`);
  await sync(main);
  assert.deepEqual(await leaves(), ['waiting']);
  await sync(a);
  await later(10);
  await sync(main);
  assert.deepEqual([await leaves(), await trustOf(a), await trustOf(b), await trustOf(main)], [['forgiven'], [], [], []]);
});

test('v17 abuse: a host that leaves on purpose never hands the rental to an account that turned out to be linked', async () => {
  await quiet();
  const main = await pc('link-main');
  const sibling = await pc('link-sibling', 2, { trust: 900 });
  const renter = await pc('link-renter', null);
  const id = await hire(renter, main);
  const alone = await hire(renter, main);
  assert.equal(await standby(id), sibling.dev);
  // only now the sibling signs in on the main host's PC
  await db.call(sibling.uid, 'ensure_profile', { p_pc_code: pcCode('v17-link-main') });
  await stop(alone, main);
  const ended = await rental(alone);
  assert.deepEqual([ended.end_reason, ended.host_device], ['host_stopped', main.dev], 'nobody else is free');
  const other = await pc('link-other', 2.5, { trust: 1 });
  await stop(id, main);
  assert.equal((await rental(id)).host_device, other.dev);
  assert.deepEqual(await trustOf(sibling), []);
});

test('v17 abuse: two accounts that keep swapping main and backup get no Trust Score and no Bonus hours', async () => {
  await quiet();
  const a = await pc('swap-a');
  const b = await pc('swap-b');
  const renter = await pc('swap-renter', null);
  const total = await allCredits();
  const id = await hire(renter, a);
  for (let i = 0; i < 4; i++) {
    const [now, next] = i % 2 ? [b, a] : [a, b];
    await stop(id, now);
    assert.equal((await rental(id)).host_device, next.dev);
    await report(id, next);
    assert.equal(await standby(id), now.dev);
  }
  for (const p of [a, b]) {
    assert.deepEqual(await trustOf(p), ['quit_without_notice:-5', 'quit_without_notice:-5']);
    const { rows: [row] } = await db.query('select cash_hours_milli, standby_progress_s from profiles where id = $1', [p.uid]);
    assert.deepEqual([Number(row.cash_hours_milli), Number(row.standby_progress_s)], [0, 0]);
  }
  assert.ok(await allCredits() <= total);
  // as soon as there are others, the one that just left this rental comes last, whatever its Trust Score
  const others = [await pc('swap-c', 2, { trust: 1 }), await pc('swap-d', 2, { trust: 1 })];
  await stop(id, a);
  const picked = [await standby(id)];
  await turn(id, 1900);
  await report(id, b);
  picked.push(await standby(id));
  assert.deepEqual(picked.sort(), others.map((p) => p.dev).sort());
});

test('v17 abuse: +15 % only for a copy that both sides name, and not while the backup PC is away', async () => {
  await quiet();
  const main = await pc('copy-main', 2);
  const back = await pc('copy-back', 2, { trust: 90 });
  const renter = await pc('copy-renter', null);
  const id = await hire(renter, main);
  const key = async (p) => (await db.query('select pubkey from devices where id = $1', [p.dev])).rows[0].pubkey;
  const say = async (who, p, name) => db.call(who.uid, 'backup_received',
    { p_rental: id, ...(p ? { p_standby_key: await key(p) } : {}), ...(name === undefined ? {} : { p_copy: name }) });
  const copy = async (...args) => (await say(...args)).counts;
  const named = (n) => `${String(n).repeat(64)}:${1000 + n}`;
  await ready(id, renter);
  await assert.rejects(copy(renter, back, named(1)), /not the host of this rental/);
  assert.equal((await say(main, main, named(1))).ok, false, 'not the key of the backup PC');
  near(await bill(id, main), 2, 'no copy yet');

  // the main host alone, with or without a name
  assert.equal(await copy(main, back), false);
  assert.equal(await copy(main, back, named(1)), false);
  near(await bill(id, main), 2, 'the backup PC says nothing: maybe nothing was sent');
  assert.equal(await copy(back, back, named(2)), false, 'another copy');
  await assert.rejects(copy(back, back), /not the host of this rental/, 'no name at all');
  near(await bill(id, main), 2, 'still nothing that both know');
  assert.equal(await copy(back, back, named(1)), true);
  near(await bill(id, main), 2.3, 'both named the same copy');
  const [{ copy_at: since }] = (await sync(renter)).rented.map((x) => x.backup);
  assert.equal(await copy(main, back, named(1)), false, 'saying it again is not a new copy');
  assert.equal(await copy(main, back, named(3)), false, 'sent, not there yet');
  near(await bill(id, main), 2.3, 'the first copy is still there');
  assert.equal((await sync(renter)).rented[0].backup.copy_at, since);

  await silent(back, 100);
  assert.equal((await say(main, back, named(4))).ok, false, 'the backup PC is away');
  near(await bill(id, main), 2, 'nobody pays for a backup PC that is away');

  const next = await pc('copy-next', 2, { trust: 10 });
  await report(id, main);
  assert.equal(await standby(id), next.dev);
  await sync(back);
  await assert.rejects(copy(back, back, named(5)), /not the host of this rental/, 'the one before is not the backup any more');
  assert.equal((await say(main, back, named(5))).ok, false);
  near(await bill(id, main), 2, 'the new one has no copy yet');
  assert.equal(await copy(next, next, named(1)), false, 'names from the one before count for nothing');
  near(await bill(id, main), 2);
});

test('v17 copies between old and new apps: nobody is stuck without a backup, and only a new backup PC has the last word', async () => {
  await quiet();
  const main = await pc('apps-main', 2);
  const back = await pc('apps-back', 2);
  const renter = await pc('apps-renter', null);
  const id = await hire(renter, main);
  const { rows: [{ pubkey }] } = await db.query('select pubkey from devices where id = $1', [back.dev]);
  const say = async (who, name) => (await db.call(who.uid, 'backup_received', { p_rental: id, p_standby_key: pubkey, ...(name ? { p_copy: name } : {}) })).counts;
  const again = () => db.query('update rentals set backup_ok_at = null, backup_copy_at = null, backup_sent = null, backup_got = null where id = $1', [id]);
  const name = `${'a'.repeat(64)}:1000`;
  await ready(id, renter);

  await sync(main, OLD_APP);
  assert.equal(await say(main), false, 'V0.0.2.1 can not name the copy');
  near(await bill(id, main), 2);
  assert.equal(await say(back, name), true, 'then the word of the backup PC decides');
  near(await bill(id, main), 2.3);

  await again();
  assert.equal(await say(back, name), false, 'the backup PC alone is not enough either');
  near(await bill(id, main), 2);
  assert.equal(await say(main), true);
  near(await bill(id, main), 2.3);

  await again();
  await sync(back, OLD_APP);
  assert.equal(await say(main), true, 'a backup PC with V0.0.2.1 can not say anything: the main host counts, like today');
  near(await bill(id, main), 2.3);
  await again();
  await sync(main);
  assert.equal(await say(main, name), true, 'a new main host with an old backup PC');
  near(await bill(id, main), 2.3);
});

test('v17 rented: the price on the page is what an hour really costs, in every state', async () => {
  await quiet();
  const main = await pc('price-main', 2);
  const back = await pc('price-back', 2.4, { trust: 90 });
  const dear = await pc('price-dear', 40, { trust: 50 });
  const renter = await pc('price-renter', null);
  const id = await hire(renter, main);
  const { rows: [{ pubkey }] } = await db.query('select pubkey from devices where id = $1', [back.dev]);
  const seen = async (p) => (await sync(p)).rented.find((x) => x.id === id);
  // What the page says, and what an hour at full use takes from the wallet.
  const same = async (host, want, extra, what) => {
    const { price_micro: price, backup } = await seen(renter);
    near(price / CREDIT, want, `${what}: the page`);
    assert.equal(backup.extra_micro === undefined ? null : backup.extra_micro / CREDIT, extra, `${what}: for the copy`);
    near(await bill(id, host), want, `${what}: the bill`);
  };
  await ready(id, renter);
  await same(main, 2, 0, 'no copy yet');
  for (const [who, name] of [[main, 'b'], [back, 'b']]) {
    await db.call(who.uid, 'backup_received', { p_rental: id, p_standby_key: pubkey, p_copy: `${name.repeat(64)}:9` });
  }
  await same(main, 2.3, 0.3, 'with a copy');
  const [host, job] = [await seen(main), await seen(back)];
  assert.equal(host.price_micro, 1 * CREDIT, 'the host hears what it earns: its own price without the platform fee (half). The extra is for the backup PC');
  assert.ok(!('extra_micro' in host.backup) && !('price_micro' in job) && !('extra_micro' in job.backup));
  await silent(back, 100);
  await same(main, 2, 0, 'the backup PC is away');

  // after a move: the price of the new host, and 15 % of that as soon as the next backup PC has a copy
  await sync(back);
  await db.query('update offers set active = false where id = $1', [dear.offer.id]);
  await report(id, main);
  assert.equal(await standby(id), back.dev);
  await db.query('update offers set active = true where id = $1', [dear.offer.id]);
  await lost(id, main, renter);
  await ready(id, renter);
  assert.equal(await standby(id), dear.dev);
  await same(back, 2.4, 0, 'after a move');
  const { rows: [{ pubkey: next }] } = await db.query('select pubkey from devices where id = $1', [dear.dev]);
  for (const who of [back, dear]) await db.call(who.uid, 'backup_received', { p_rental: id, p_standby_key: next, p_copy: `${'c'.repeat(64)}:9` });
  await same(back, 2.76, 0.36, 'after a move, with a copy');

  // the next one costs much more: the number the renter says yes to is the PC's own price, exactly as the hub keeps it
  await lost(id, back, renter);
  const asked = await seen(renter);
  assert.deepEqual(asked.ask, { before_micro: 2.4 * CREDIT, after_micro: 40 * CREDIT });
  const row = await rental(id);
  await assert.rejects(db.call(renter.uid, 'accept_price', { p_rental: id, p_epoch: row.epoch, p_price_micro: 50 * CREDIT }), /different now/);
  await db.call(renter.uid, 'accept_price', { p_rental: id, p_epoch: row.epoch, p_price_micro: asked.ask.after_micro });
  await ready(id, renter);
  await same(dear, 40, null, 'after a yes, and nobody left to be the backup');
  await stop(id, renter);
});

test('v17 backup: a PC that lost its copy is not paid any more and another one gets the job, without losing Trust Score', async () => {
  await quiet();
  const main = await pc('gone-main', 2);
  const back = await pc('gone-back', 2, { trust: 90 });
  const renter = await pc('gone-renter', null);
  const id = await hire(renter, main);
  const say = async (who, p, name) => db.call(who.uid, 'backup_received', {
    p_rental: id, p_standby_key: (await db.query('select pubkey from devices where id = $1', [p.dev])).rows[0].pubkey, p_copy: name });
  const name = `${'a'.repeat(64)}:1000`;
  await ready(id, renter);
  for (const p of [main, back]) await say(p, back, name);
  near(await bill(id, main), 2.3, 'with a copy');
  await assert.rejects(say(renter, back, 'lost'), /not the host of this rental/);
  assert.equal((await say(back, back, 'lost')).ok, false, 'only the main host asks for it');

  // nobody else is there: it keeps the job without pay, until a later copy counts
  assert.deepEqual(await say(main, back, 'lost'), { ok: true, counts: false });
  assert.equal(await standby(id), back.dev);
  near(await bill(id, main), 2, 'no copy');
  for (const p of [main, back]) await say(p, back, name);
  near(await bill(id, main), 2.3, 'a new copy');

  const next = await pc('gone-next', 2, { trust: 10 });
  assert.equal((await say(main, next, 'lost')).ok, false, 'not the backup PC');
  await say(main, back, 'lost');
  assert.equal(await standby(id), next.dev);
  near(await bill(id, main), 2, 'the next one has no copy yet');
  assert.deepEqual([await trustOf(back), await leaves()], [[], []]);

  // V0.0.2.1 doesn't know the question: it keeps the job, but its copy does not count
  await sync(next, OLD_APP);
  assert.equal((await say(main, next, name)).counts, true);
  near(await bill(id, main), 2.3);
  await say(main, next, 'lost');
  assert.equal(await standby(id), next.dev);
  near(await bill(id, main), 2);

  // a main host can't send its backup PCs away all day
  await sync(next);
  const now = async () => (await standby(id) === next.dev ? next : back);
  for (let i = 0; i < 2; i++) await say(main, await now(), 'lost');
  const last = await now();
  await say(main, last, 'lost');
  assert.equal(await standby(id), last.dev);
});

test('v17 rented: free PCs and Bonus hours cost no credits, storage shows its 30-day price', async () => {
  await quiet();
  const main = await pc('zero-main', 0);
  const renter = await pc('zero-renter', null);
  const id = await hire(renter, main, { p_backup: false });
  await ready(id, renter);
  const seen = async (p, what = id) => (await sync(p)).rented.find((x) => x.id === what);
  assert.deepEqual([(await seen(renter)).free, (await seen(renter)).price_micro, (await seen(renter)).backup.why], [true, 0, 'free']);
  near(await bill(id, main), 0);
  await stop(id, renter);

  const hours = await pc('zero-hours', 2, { extra: { p_accept_cash_hours: true } });
  await db.query('update profiles set cash_hours_milli = 5000 where id = $1', [renter.uid]);
  const paid = await hire(renter, hours, { p_pay_with: 'cash_hours' });
  await db.call(hours.uid, 'answer_rental_request', { p_rental: paid, p_accept: true });
  await ready(paid, renter);
  const bonus = await seen(renter, paid);
  assert.deepEqual([bonus.pay_with, bonus.free, bonus.backup.why, 'extra_micro' in bonus.backup], ['cash_hours', false, 'off', false]);
  near(await bill(paid, hours), 0, 'credits');
  await stop(paid, renter);

  const store = await pc('zero-store', null);
  const offer = await db.call(store.uid, 'upsert_offer', {
    p_device: store.dev, p_kind: 'storage', p_active: true, p_cap: { gb: 100 }, p_prices: { gb: 3 * CREDIT / 10 }, p_internet: true,
  });
  const files = (await rent(renter.uid, renter.dev, offer, { p_spec: { gb: 20 } })).rental_id;
  const [mine, hers] = [await seen(renter, files), await seen(store, files)];
  assert.deepEqual([mine.price_micro, mine.storage.period_micro, mine.spec.disk_gb, mine.host.disk_gb], [null, 6 * CREDIT, 20, 100]);
  assert.ok(Date.parse(mine.storage.renews_at) > Date.now() + 29 * 86400e3);
  assert.deepEqual([hers.price_micro, hers.storage], [null, { period_micro: 6 * CREDIT, renews_at: null }]);
  assert.equal(mine.price_micro === null && !('storage' in hers.backup), true);
});

test('v17 rented: each person gets exactly what they may see, and only the people in the rental get it', async () => {
  await quiet();
  const main = await pc('view-main', 2);
  const back = await pc('view-back', 40);
  const next = await pc('view-next', 41);
  const renter = await pc('view-renter', null);
  const stranger = await pc('view-stranger', null);
  for (const [p, name] of [[main, 'V17Mona'], [back, 'V17Bart'], [renter, 'V17Rita']]) {
    await db.query('update profiles set public_name = $2 where id = $1', [p.uid, name]);
  }
  const first = await hire(renter, main);
  await db.query(`update rentals set started_at = now() - interval '30 minutes' where id = $1`, [first]);
  const second = await hire(renter, main);
  const of = async (p, id) => (await sync(p)).rented.filter((x) => !id || x.id === id);
  assert.deepEqual((await of(renter)).map((x) => [x.id, x.role]), [[second, 'renter'], [first, 'renter']], 'newest first');
  assert.deepEqual(await of(stranger), []);

  const [mine] = await of(renter, first);
  assert.deepEqual([mine.host.name, mine.host.cpu, mine.host.cores, mine.host.ram_gb, mine.host.disk_gb], ['V17Mona', GAMER.cpu, 14, 32, 100]);
  assert.deepEqual([mine.price_micro, mine.free, mine.pay_with, mine.switches], [2 * CREDIT, false, 'platform', []]);
  assert.deepEqual([mine.backup.name, mine.backup.price_micro, mine.backup.over, mine.backup.ready], ['V17Bart', 40 * CREDIT, true, false]);
  assert.equal(Date.parse(mine.backup.until) - Date.parse(mine.backup.since), 30 * 60_000);
  const [hers] = await of(main, first);
  assert.deepEqual([hers.role, hers.renter.name, hers.backup.name], ['host', 'V17Rita', 'V17Bart']);
  assert.ok(!('price_micro' in hers.backup) && !('over' in hers.backup), "the backup PC's price is not the host's business");
  const [job] = await of(back, first);
  assert.deepEqual(Object.keys(job).sort(), ['backup', 'epoch', 'host', 'id', 'kind', 'leaves_at', 'ready_at', 'renter', 'role', 'spec', 'started_at', 'state']);
  assert.deepEqual([job.host.name, Object.keys(job.host).sort()], ['V17Mona', ['alias', 'name']], 'the backup hears who it is the backup for');
  assert.deepEqual(Object.keys(job.backup).sort(), ['alias', 'copy_at', 'name', 'ready', 'since', 'until', 'why']);
  assert.deepEqual([job.role, job.renter.name], ['backup', 'V17Rita']);

  await lost(first, main, renter);
  const [moved] = await of(renter, first);
  assert.deepEqual(moved.switches.map((s) => [s.reason, s.from_name, s.to_name, s.before_micro, s.after_micro, s.copy_at]),
    [['host_lost', 'V17Mona', 'V17Bart', 2 * CREDIT, 40 * CREDIT, null]], 'no copy was ready');
  assert.deepEqual(moved.ask, { before_micro: 2 * CREDIT, after_micro: 40 * CREDIT });
  const [taken] = await of(back, first);
  assert.equal(taken.role, 'host');
  assert.deepEqual(taken.switches.map((s) => [s.before_micro, s.after_micro]), [[null, null]]);
  assert.deepEqual(taken.ask, { before_micro: null, after_micro: 40 * CREDIT });
  const [waiting] = await of(next, first);
  assert.deepEqual([waiting.role, waiting.state, Object.keys(waiting).sort()], ['backup', 'failover', Object.keys(job).sort()]);

  const everything = JSON.stringify([await of(renter), await of(main), await of(back), await of(next)]);
  for (const p of [main, back, next, renter]) {
    const { rows: [d] } = await db.query('select pubkey from devices where id = $1', [p.dev]);
    assert.ok(!everything.includes(d.pubkey) && !everything.includes(p.uid));
  }
  assert.doesNotMatch(everything, /@local\.test|"(address|email|edition|purpose|use_reason|pubkey)"/);
  await stop(first, renter);
  assert.deepEqual((await of(renter)).map((x) => x.id), [second], 'only running ones');
});

test('v17 rented: the time it is up goes on after a move, and the renter hears when a host is silent or leaves', async () => {
  await quiet();
  const main = await pc('up-main', 2);
  const back = await pc('up-back', 40, { trust: 90 });
  const renter = await pc('up-renter', null);
  const seen = async (p, id) => (await sync(p)).rented.find((x) => x.id === id);
  const phone = async (id) => (await db.call(renter.uid, 'account_overview')).renting.find((x) => x.rental_id === id);
  const id = await hire(renter, main);
  assert.equal((await seen(renter, id)).ready_at, null);
  await ready(id, renter);
  const { ready_at: up, host } = await seen(renter, id);
  assert.ok(up && host.gone_since === null);
  assert.deepEqual([(await phone(id)).has_standby, 'price_ok' in (await phone(id))], [true, false]);

  await db.call(main.uid, 'host_give_notice', { p_rental: id, p_minutes: 30 });
  for (const p of [renter, main, back]) assert.ok(Date.parse((await seen(p, id)).leaves_at) > Date.now() + 29 * 60_000);
  await db.call(main.uid, 'host_cancel_notice', { p_rental: id });
  assert.equal((await seen(renter, id)).leaves_at, null);
  await silent(main, 100);
  assert.ok(Date.parse((await seen(renter, id)).host.gone_since) < Date.now() - 90_000);
  assert.ok(!('gone_since' in (await seen(back, id)).host));

  await lost(id, main, renter);
  assert.equal((await seen(renter, id)).ready_at, null, 'nobody can use it while it moves');
  const asked = await phone(id);
  assert.deepEqual([asked.price_ok, asked.price_before_micro, asked.price_after_micro], [false, 2 * CREDIT, 40 * CREDIT], 'the phone knows the question too');
  await db.call(renter.uid, 'accept_price', { p_rental: id, p_price_micro: 40 * CREDIT });
  await ready(id, renter);
  assert.equal((await seen(renter, id)).ready_at, up, 'since it was ready for the first time');
  await stop(id, renter);
  const { history } = await db.call(renter.uid, 'market_activity', { p_limit: 100, p_mine: true });
  assert.ok(!('price_ok' in history.find((x) => x.rental_id === id)), 'they said yes: nothing to explain');
});

test('v17: a mini-PC whose host was silent for too long costs nothing for that time, also when the host comes back', async () => {
  await quiet();
  const main = await pc('back-main', 2);
  const renter = await pc('back-renter', null);
  const id = await hire(renter, main, { p_backup: false });
  await ready(id, renter);
  await db.query(`update rentals set ready_at = now() - interval '1 hour', last_report = now() - interval '16 minutes' where id = $1`, [id]);
  await silent(main, 16 * 60);
  await db.call(renter.uid, 'check_failover', { p_rental: id });
  assert.equal((await rental(id)).end_reason, 'host_lost');
  const before = await credits(renter.uid);
  await sync(main);
  const answer = await db.call(main.uid, 'report_usage', { p_rental: id, p_device: main.dev, p_usage: { cpu_core_s: 960 } });
  assert.deepEqual([answer.state, answer.earned_micro, await credits(renter.uid)], ['ended', 0, before]);
});

test('v17: the host hears if a new rental is free, so nobody tells it about earnings', async () => {
  await quiet();
  const renter = await pc('tell-renter', null);
  for (const [name, price] of [['tell-free', 0], ['tell-paid', 2]]) {
    const host = await pc(name, price);
    const id = await hire(renter, host, { p_backup: false });
    const { rows: [{ payload }] } = await db.query(`select payload from inbox where user_id = $1 and kind = 'rental_new'`, [host.uid]);
    assert.deepEqual([payload.rental_id, payload.free, payload.pay_with], [id, price === 0, 'platform']);
    await stop(id, renter);
  }
});

test('v17 rented: after a move only the renter hears how old the copy on the new PC is', async () => {
  await quiet();
  const main = await pc('age-main', 2);
  const back = await pc('age-back', 2.2, { trust: 90 });
  const renter = await pc('age-renter', null);
  const id = await hire(renter, main);
  await ready(id, renter);
  assert.equal(await standby(id), back.dev);
  const seen = async (p) => (await sync(p)).rented.find((x) => x.id === id);
  for (const p of [main, back]) await db.call(p.uid, 'backup_received', { p_rental: id, p_copy: `${'a'.repeat(64)}:1000` });
  const { copy_at: at } = (await seen(renter)).backup;
  assert.ok(at);
  await lost(id, main, renter);
  assert.deepEqual((await seen(renter)).switches.map((s) => s.copy_at), [at], 'the last copy both PCs named');
  assert.deepEqual((await seen(back)).switches.map((s) => s.copy_at), [null]);
  await stop(id, renter);
});

test('v17: a rental that was running during the hub update moves at the price it already had', async () => {
  await quiet();
  const main = await pc('before-main', 2);
  const back = await pc('before-back', 2.4);
  const renter = await pc('before-renter', null);
  const id = await hire(renter, main);
  await db.query('update rentals set agreed_prices = null, standby_prices = null, standby_turn_at = null where id = $1', [id]);
  const row = await lost(id, main, renter);
  assert.deepEqual([row.host_device, row.price_ask_micro, row.prices], [back.dev, null, only(2)]);
  await ready(id, renter);
  near(await bill(id, back), 2, 'as before the update');
});

const pointingAt = async (ids) => {
  const { rows } = await db.query(`select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`);
  const found = [];
  for (const { t } of rows) {
    const { rows: [{ n }] } = await db.query(`select count(*)::int as n from public.${t} x where x::text like any($1)`, [ids.map((i) => `%${i}%`)]);
    if (n) found.push(t);
  }
  return found;
};
// A host that stops itself, or whose account is deleted or banned (end: why its other rentals end).
for (const [how, reason, end] of [
  ['end_rental', 'host_stopped'],
  ['delete_my_account', 'host_stopped', 'account_deleted'],
  ['admin_delete_account', 'host_moved', 'account_deleted'],
  ['mod_act', 'host_stopped', 'account_banned'],
  ['admin_ban_account', 'host_moved', 'account_banned'],
  ['_ad_violation', 'host_stopped', 'account_banned'],
]) {
  test(`v17 host gone (${how}): a PC with a backup moves there as when its host stops, the others end; nobody pays twice`, async () => {
    await quiet();
    const main = await pc(`gone-main-${how}`, 2);
    const spare = await device(main.uid, `v17-gone-spare-${how}`, GAMER);
    await share(main.uid, spare, only(2));
    const back = await pc(`gone-back-${how}`, 2.4, { trust: 90 });
    const renter = await pc(`gone-renter-${how}`, null);
    const id = await hire(renter, main);
    assert.equal(await standby(id), back.dev);
    await ready(id, renter);
    for (const p of [main, back]) await db.call(p.uid, 'backup_received', { p_rental: id, p_copy: `${'a'.repeat(64)}:1000` });
    near(await bill(id, main), 2.3, 'one hour with a backup PC');
    const next = await pc(`gone-next-${how}`, 2.4, { trust: 5 });
    const alone = await hire(renter, main, { p_backup: false });
    const own = await hire(main, back);  // (what a deleted or banned account rents itself always ends, backup PC or not)
    if (reason === 'host_moved') await db.call(main.uid, 'host_give_notice', { p_rental: id, p_minutes: 60 });

    const had = await credits(renter.uid);
    const pay = async () => (await db.query('select id from ledger where user_id = $1 order by id', [main.uid])).rows;
    const before = [await pay(), await trustOf(main)];
    if (how === 'end_rental') await stop(id, main);
    else if (how === 'delete_my_account') assert.deepEqual(await db.call(main.uid, how), { ok: true });
    else if (how === 'admin_delete_account') {
      const { rows: [{ j }] } = await db.query('select admin_delete_account($1) as j', [main.uid]);
      assert.deepEqual([j.deleted, j.rentals_moved, j.rentals_ended], [true, 1, 2]);
    } else if (how === 'mod_act') {
      const [owner, mod] = [await user('v17-gone-owner', undefined, 'google'), await user('v17-gone-mod', undefined, 'google')];
      await db.query('select admin_set_owner($1)', [owner]);
      await db.call(owner, 'mod_set_rights', { p_user: mod, p_rights: ['ban'], p_request: crypto.randomUUID() });
      await db.call(mod, how, { p_action: 'ban', p_user: main.uid, p_request: crypto.randomUUID(), p_reason: 'spam' });
    } else if (how === 'admin_ban_account') await db.query(`select admin_ban_account($1, 'spam')`, [main.uid]);
    else {
      await db.query('update profiles set ad_strikes = 1, ad_last_strike_at = now(), ad_strike_ends_at = now() where id = $1', [main.uid]);
      await db.query(`select _ad_violation($1, 'volume', null)`, [main.uid]);
    }
    const row = await rental(id);
    assert.ok(row, `${how}: the renter still has the PC`);
    assert.deepEqual([row.state, row.host_device, row.epoch, row.standby_device], ['failover', back.dev, 2, next.dev], how);
    assert.deepEqual(await notes(renter, 'failover'),
      [{ rental_id: id, reason, price_before_micro: 2_000_000, price_after_micro: 2_400_000, ask: false }]);
    assert.equal(await credits(renter.uid), had, 'moving costs nothing');
    if (how === 'end_rental') return;

    assert.deepEqual((await notes(renter, 'rental_ended')).map((n) => [n.rental_id, n.reason]), [[alone, end]]);
    const { rented } = await sync(renter);
    assert.deepEqual(rented.map((r) => [r.id, r.switches.map((s) => [s.reason, s.from_name, Boolean(s.copy_at)])]), [[id, [[reason, null, true]]]]);
    for (const p of [back, next]) {
      const { rows: [{ used }] } = await db.query('select used from offers where id = $1', [p.offer.id]);
      assert.deepEqual(used, { cores: 1, ram_gb: 1, disk_gb: 5 }, 'only the place of the PC that moved');
    }
    near(await bill(id, back), 0, 'free until it is ready there');
    await ready(id, renter);
    near(await bill(id, back), 2.4, 'one hour on the new PC');
    if (end === 'account_deleted') {
      assert.deepEqual(await pointingAt([main.uid, main.dev, spare]), [], 'nothing is left of the deleted account');
      return;
    }
    await assert.rejects(report(id, main, { cpu_core_s: 3600 }), /banned from FastCompute/);
    assert.deepEqual([await pay(), await trustOf(main)], before, 'the banned host earns nothing more, and the move costs it no Trust Score');
    assert.deepEqual([(await rental(own)).state, (await rental(own)).end_reason], ['ended', 'account_banned']);
    const { rows: shares } = await db.query('select active, used from offers where device_id = any($1)', [[main.dev, spare]]);
    assert.deepEqual(shares.map((o) => [o.active, Object.values(o.used).filter(Number)]), [[false, []], [false, []]]);
  });
}

// (Postgres hands a loop its first ten rows at once: the part comes later, when the end of its PC already changed it.)
test('v17 ban with more than ten rentals: all of them end, also a part of a PC with a stop timer', async () => {
  await quiet();
  const main = await pc('many-main', 2, { extra: { p_cap: { cores: 12, ram_gb: 16, disk_gb: 100 } } });
  const ids = [];
  for (const n of [1, 2, 3, 4]) {
    const renter = await pc(`many-renter-${n}`, null);
    for (let i = 0; i < 3; i++) ids.push(await hire(renter, main, { p_backup: false }));
  }
  ids.sort();
  await db.query(`update rentals set stop_at = now() + interval '2 hours' where id = $1`, [ids[0]]);
  await db.query(`update rentals x set stop_with_pc = p.id, renter = p.renter, renter_device = p.renter_device from rentals p
                   where x.id = $1 and p.id = $2`, [ids[11], ids[0]]);
  await db.query(`select admin_ban_account($1, 'spam')`, [main.uid]);
  const { rows } = await db.query('select state, end_reason from rentals where id = any($1)', [ids]);
  assert.deepEqual(rows, ids.map(() => ({ state: 'ended', end_reason: 'account_banned' })));
});

test('v17 banned backup host: the PC runs on where it is, with the next backup PC or without one', async () => {
  await quiet();
  const main = await pc('bad-main', 2);
  const back = await pc('bad-back', 2, { trust: 90 });
  const next = await pc('bad-next', 2, { trust: 5 });
  const renter = await pc('bad-renter', null);
  const id = await hire(renter, main);
  await ready(id, renter);
  for (const [bad, then] of [[back, next.dev], [next, null]]) {
    for (const p of [main, bad]) await db.call(p.uid, 'backup_received', { p_rental: id, p_copy: `${'a'.repeat(64)}:1000` });
    near(await bill(id, main), 2.3, 'with a copy on the backup PC');
    const { state, epoch } = await rental(id);
    await db.query(`select admin_ban_account($1, 'spam')`, [bad.uid]);
    const row = await rental(id);
    assert.deepEqual([row.state, row.epoch, row.host_device, row.standby_device], [state, epoch, main.dev, then]);
    near(await bill(id, main), 2, 'without a copy');
  }
  assert.deepEqual([await notes(renter, 'failover'), await notes(renter, 'rental_ended')], [[], []]);
});
