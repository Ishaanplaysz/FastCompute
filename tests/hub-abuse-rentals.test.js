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
async function user(name, pc = name) {
  const uid = await db.upsertUser({ provider: 'dev', sub: `abuse-${name}`, email: `abuse-${name}@local.test`, meta: { full_name: name } });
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
    p_device: cardDev, p_kind: 'gpu', p_active: true, p_cap: { slots: 8 }, p_prices: { gpu_min: 6 * CREDIT }, p_internet: true,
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
  await share(trusted, trustedDev, { cpu_core_h: 50 * CREDIT });
  await db.query(`update profiles set trust_minipc = 20, created_at = now() - interval '90 days' where id = $1`, [trusted]);
  await db.query(`update profiles set created_at = now() - interval '1 day' where id = $1`, [cheap]);
  const renter = await user('bk-renter');
  const renterDev = await device(renter, 'bk-rpc');
  // the main host has an app that can say when a copy arrived (V0.0.2.1+)
  await db.query(`update devices set info = info || '{"app":"0.0.2.1"}'::jsonb where id = $1`, [hostDev]);
  const r = await rent(renter, renterDev, offer, { p_backup: true });
  let row = await rental(r.rental_id);
  assert.equal(row.standby_device, trustedDev, 'the trusted older host wins, not the one asking 0 credits');
  await db.call(renter, 'rental_ready', { p_rental: r.rental_id });

  // no copy confirmed yet: the renter pays no +25% and the backup host earns nothing, even if the main host says it is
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
  assert.ok(renterBefore2 - await credits(renter) > noBackup, 'now with the +25%');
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
  // 60 credits per GPU minute: 1 credit per GPU second
  const offer = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'gpu', p_active: true, p_cap: { slots: 4 }, p_prices: { gpu_min: 60 * CREDIT }, p_internet: true,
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
  near(await hostSays(old.rental_id, 30), 30 * CREDIT);
  // ...and once its PC has been quiet for 3 minutes the rental ends (no jobs can come), with nothing more charged
  await db.query(`update devices set last_seen = now() - interval '10 minutes' where id = $1`, [renterDev]);
  assert.equal(await hostSays(old.rental_id, 30), 0);
  assert.equal((await rental(old.rental_id)).end_reason, 'renter_gone');
  await db.query(`update devices set last_seen = now() where id = $1`, [renterDev]);

  // rented with V0.0.2.1: only the renter says it, at most 300 seconds (the longest job) at a time
  const r = await gpuRent('0.0.2.1');
  await db.query(`update devices set info = info || '{"app":"0.0.2.0"}'::jsonb where id = $1`, [renterDev]);  // (no effect)
  await assert.rejects(db.call(host, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: 10 }), /not your rental/);
  await db.call(renter, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: 10 });
  // now at most what the renter saw, plus 5% and 2 seconds: 12.5 of the host's 30 seconds
  near(await hostSays(r.rental_id, 30), 12.5 * CREDIT);
  // the rest is charged once the renter's count comes (30 seconds seen: the host's 30 seconds in all)
  await db.call(renter, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: 20 });
  near(await hostSays(r.rental_id, 0), 17.5 * CREDIT);
  // a host that says more than the renter saw gets at most the little extra (30 x 1.05 + 2 = 33.5 in all)
  near(await hostSays(r.rental_id, 60), 3.5 * CREDIT);
  assert.equal(await hostSays(r.rental_id, 60), 0);
  await db.call(renter, 'report_gpu_use', { p_rental: r.rental_id, p_gpu_s: 1e9 });
  assert.equal(Number((await rental(r.rental_id)).gpu_renter_s), 330);

  // a V0.0.2.1+ renter app that ran no job yet: the host gets at most the 2 seconds for clocks
  const fresh = await gpuRent('0.0.2.1');
  near(await hostSays(fresh.rental_id, 30), 2 * CREDIT);
});

test('review fixes: a GPU whose host time runs 3 minutes ahead of what the renter confirmed ends; old renters keep the old rule', async () => {
  const host = await user('gap-host');
  const hostDev = await device(host, 'gap-pc');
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