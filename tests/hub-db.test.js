'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { HubDb } = require('../hub-local/db');

const CREDIT = 1_000_000;
// Calls from the tests say this app version (hub-local/db.js), like the real apps do.
const APP_VERSION = require('../package.json').version;
let db;

// A test person's PC code (v14: the free 200 credits come once per PC or phone): each name is its own PC.
const pcCode = (name) => crypto.createHash('sha256').update(`test-pc:${name}`).digest('hex');

// fresh: a new account (fewer than 7 days of use: what it earns by sharing waits 24 hours). Most tests use accounts
// that are not new any more, so credits count at once.
async function user(name, { terms = true, fresh = false, pc = name } = {}) {
  const uid = await db.upsertUser({ provider: 'dev', sub: name, email: `${name}@local.test`, meta: { full_name: name } });
  await db.call(uid, 'ensure_profile', pc === null ? {} : { p_pc_code: pcCode(pc) });
  if (!fresh) await db.query('update profiles set use_days = 7 where id = $1', [uid]);
  if (terms) await db.call(uid, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' });
  return uid;
}

async function device(uid, name) {
  const pubkey = crypto.randomBytes(32).toString('base64');
  const d = await db.call(uid, 'register_device', { p_pubkey: pubkey, p_name: name, p_info: { accel: 'tcg' } });
  await db.call(uid, 'device_sync', { p_device: d.id });
  return d.id;
}

async function share(uid, dev, cap = { cores: 8, ram_gb: 16, disk_gb: 100 }, prices = {}) {
  return db.call(uid, 'upsert_offer', { p_device: dev, p_kind: 'minipc', p_active: true, p_cap: cap, p_prices: prices, p_internet: true });
}

async function credits(uid) {
  const { rows } = await db.query('select credits_micro from profiles where id = $1', [uid]);
  return Number(rows[0].credits_micro);
}

async function rental(id) {
  const { rows } = await db.query('select * from rentals where id = $1', [id]);
  return rows[0];
}

async function offerUsed(offerId) {
  const { rows } = await db.query('select used from offers where id = $1', [offerId]);
  return rows[0].used;
}

// (v15: a mini-PC costs nothing before the renter's app says it is ready; the rewound time counts as ready time,
// like a running mini-PC)
async function rewind(rentalId, seconds) {
  await db.query(`update rentals set last_report = now() - make_interval(secs => $2),
                    ready_at = least(coalesce(ready_at, now()), now() - make_interval(secs => $2)) where id = $1`,
                 [rentalId, seconds]);
}

test.before(async () => {
  db = await HubDb.open();
  // Renters agree to the rules before each new mini-PC or storage rental, and hosts to the host rules when they turn
  // sharing on; the tests agree unless they test that.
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

test('new users get 200 credits exactly once', async () => {
  const uid = await user('newbie');
  await db.call(uid, 'ensure_profile');
  const p = await db.call(uid, 'ensure_profile');
  assert.equal(p.credits_micro, 200 * CREDIT);
  assert.equal(p.name, 'newbie');
  assert.match(p.alias, /^[0-9A-F]{4,6}$/);
  const { rows } = await db.query(`select count(*)::int as n from ledger where user_id = $1 and reason = 'signup_bonus'`, [uid]);
  assert.equal(rows[0].n, 1);
});

test('clients cannot touch tables or internal functions', async () => {
  const uid = await user('sneaky');
  const asClient = (sql) => db.db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [uid]);
    await tx.query('set local role authenticated');
    return tx.query(sql);
  });
  await assert.rejects(asClient('select * from rentals'), /permission denied/);
  await assert.rejects(asClient('update profiles set credits_micro = 1e12'), /permission denied/);
  await assert.rejects(asClient(`select public._end_rental(gen_random_uuid(), 'ended', 'x')`), /permission denied/);
  await assert.rejects(db.call(uid, '_failover', {}), /unknown function/);
  const own = await asClient('select id from profiles');
  assert.deepEqual(own.rows.map((r) => r.id), [uid]);
});

test('market hides my own and offline offers and respects free space', async () => {
  const host = await user('host-a');
  const hostDev = await device(host, 'pc-a');
  await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 });
  const offline = await user('host-offline');
  const offlineDev = await device(offline, 'pc-off');
  await share(offline, offlineDev);
  await db.query(`update devices set last_seen = now() - interval '5 minutes' where id = $1`, [offlineDev]);

  const looker = await user('looker');
  await device(looker, 'pc-l');
  const list = await db.call(looker, 'list_offers', { p_kind: 'minipc', p_need: { cores: 2, ram_gb: 4, disk_gb: 10 }, p_limit: 50 });
  const hosts = list.map((o) => o.offer_id);
  const [hostOffer] = (await db.query('select id from offers where device_id = $1', [hostDev])).rows;
  const [offlineOffer] = (await db.query('select id from offers where device_id = $1', [offlineDev])).rows;
  assert.ok(hosts.includes(hostOffer.id));
  assert.ok(!hosts.includes(offlineOffer.id));
  const tooBig = await db.call(looker, 'list_offers', { p_kind: 'minipc', p_need: { cores: 64, ram_gb: 4, disk_gb: 10 }, p_limit: 50 });
  assert.ok(!tooBig.some((o) => o.offer_id === hostOffer.id));
  const mine = await db.call(host, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 });
  assert.ok(!mine.some((o) => o.offer_id === hostOffer.id));
});

test('renting reserves space and usage moves credits from renter to host', async () => {
  const host = await user('host-b');
  const hostDev = await device(host, 'pc-b');
  const offer = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, { cpu_core_h: 2 * CREDIT });
  const renter = await user('renter-b');
  const renterDev = await device(renter, 'pc-rb');

  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 2, ram_gb: 4, disk_gb: 10 }, p_backup: false,
  });
  assert.equal(r.state, 'starting');
  assert.equal(r.host.alias.length >= 4, true);
  assert.deepEqual(await offerUsed(offer.id), { cores: 2, ram_gb: 4, disk_gb: 10 });
  await assert.rejects(
    db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 3, ram_gb: 1, disk_gb: 1 }, p_backup: false }),
    /enough free space/,
  );

  // 1 core busy and 4 GB used for 60 s:
  // 60/3600 * 2 credits + 240/3600 * 0.5 credits = 0.0333.. + 0.0333.. credits
  await rewind(r.rental_id, 60);
  const rep = await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 60, ram_gb_s: 240 } });
  assert.equal(rep.state, 'active');
  const expected = Math.floor(60 / 3600 * 2 * CREDIT + 240 / 3600 * 0.5 * CREDIT);
  assert.equal(await credits(renter), 200 * CREDIT - expected);
  assert.equal(await credits(host), 200 * CREDIT + Math.floor(expected / 2), 'the host gets half: 50% platform fee');

  // a lying host cannot charge more than the rented cores for the elapsed time
  await rewind(r.rental_id, 60);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 1e9 } });
  const capped = Math.floor(2 * 60 * 1.05 / 3600 * 2 * CREDIT);
  const charged = 200 * CREDIT - expected - (await credits(renter));
  assert.ok(Math.abs(charged - capped) <= 2000, `charged ${charged}, cap ${capped}`);

  // only the real host may report
  const stranger = await user('stranger-b');
  const strangerDev = await device(stranger, 'pc-sb');
  await assert.rejects(
    db.call(stranger, 'report_usage', { p_rental: r.rental_id, p_device: strangerDev, p_usage: { cpu_core_s: 1 } }),
    /not the host/,
  );

  await db.call(renter, 'end_rental', { p_rental: r.rental_id });
  assert.equal((await rental(r.rental_id)).state, 'ended');
  assert.deepEqual(await offerUsed(offer.id), { cores: 0, ram_gb: 0, disk_gb: 0 });
});

test('cannot rent from yourself or without credits', async () => {
  const u = await user('selfish');
  const dev = await device(u, 'pc-self');
  const offer = await share(u, dev);
  await assert.rejects(
    db.call(u, 'create_rental', { p_offer: offer.id, p_renter_device: dev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false }),
    /yourself/,
  );
  const poor = await user('poor');
  const poorDev = await device(poor, 'pc-poor');
  await db.query('update profiles set credits_micro = 10 where id = $1', [poor]);
  await assert.rejects(
    db.call(poor, 'create_rental', { p_offer: offer.id, p_renter_device: poorDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: false }),
    /not enough credits/,
  );
});

test('backup host earns 25% and takes over when the main host disappears', async () => {
  // Fresh hosts with very cheap prices so they are picked first.
  const cheap = { cpu_core_h: 1, ram_gb_h: 1, disk_gb_day: 1, net_gb: 1 };
  const main = await user('main-c');
  const mainDev = await device(main, 'pc-main');
  const mainOffer = await share(main, mainDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, cheap);
  const backup = await user('backup-c');
  const backupDev = await device(backup, 'pc-backup');
  const backupOffer = await share(backup, backupDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, cheap);
  const third = await user('third-c');
  const thirdDev = await device(third, 'pc-third');
  await share(third, thirdDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, cheap);
  // v15: backup hosts are picked by Trust Score and account age, not price
  await db.query('update profiles set trust_minipc = 90 where id = any($1)', [[backup, third]]);
  const renter = await user('renter-c');
  const renterDev = await device(renter, 'pc-rc');

  const r = await db.call(renter, 'create_rental', {
    p_offer: mainOffer.id, p_renter_device: renterDev, p_spec: { cores: 2, ram_gb: 2, disk_gb: 5 }, p_backup: true,
  });
  let row = await rental(r.rental_id);
  assert.ok(row.standby_device, 'a standby host was reserved');
  assert.notEqual(row.standby_device, mainDev);
  const standbyDev = row.standby_device;
  const standbyOwner = standbyDev === backupDev ? backup : third;
  // v15: the main host's app (V0.0.2.1+) says when its backup host saved the copy; the +25% starts only then
  await db.call(main, 'backup_received', { p_rental: r.rental_id });

  // usage: 3600 core-seconds at 1 micro per core-hour is tiny, so use prices from the rental snapshot
  await db.query(`update rentals set prices = '{"cpu_core_h": 1000000, "ram_gb_h": 0, "disk_gb_day": 0, "net_gb": 0}' where id = $1`, [r.rental_id]);
  await rewind(r.rental_id, 3600);
  const beforeMain = await credits(main);
  const beforeStandby = await credits(standbyOwner);
  await db.call(main, 'report_usage', { p_rental: r.rental_id, p_device: mainDev, p_usage: { cpu_core_s: 3600 } });
  assert.equal((await credits(main)) - beforeMain, 0.5 * CREDIT);
  assert.equal((await credits(standbyOwner)) - beforeStandby, 0.125 * CREDIT);
  assert.equal(await credits(renter), 200 * CREDIT - 1.25 * CREDIT);

  // the main host vanishes; the renter's app asks for a takeover
  await db.query(`update devices set last_seen = now() - interval '10 minutes' where id = $1`, [mainDev]);
  const after = await db.call(renter, 'check_failover', { p_rental: r.rental_id });
  assert.equal(after.state, 'failover');
  assert.equal(after.epoch, 2);
  row = await rental(r.rental_id);
  assert.equal(row.host_device, standbyDev);
  assert.notEqual(row.standby_device, mainDev, 'the vanished host is never the new standby');
  assert.deepEqual(await offerUsed(mainOffer.id), { cores: 0, ram_gb: 0, disk_gb: 0 });
  if (standbyDev === backupDev) assert.deepEqual(await offerUsed(backupOffer.id), { cores: 2, ram_gb: 2, disk_gb: 5 });

  const sync = await db.call(standbyOwner, 'device_sync', { p_device: standbyDev });
  const hosted = sync.hosting.find((h) => h.rental_id === r.rental_id);
  assert.equal(hosted.role, 'main');
  assert.ok(sync.inbox.some((i) => i.kind === 'promoted'));
});

test('standby host is swapped every 30 minutes', async () => {
  const mk = async (name) => {
    const u = await user(name);
    const d = await device(u, `pc-${name}`);
    const o = await share(u, d, { cores: 2, ram_gb: 4, disk_gb: 20 }, { cpu_core_h: 1, ram_gb_h: 1, disk_gb_day: 1 });
    return { u, d, o };
  };
  const a = await mk('rot-a');
  await mk('rot-b');
  await mk('rot-c');
  const renter = await user('rot-renter');
  const renterDev = await device(renter, 'pc-rot-r');
  const r = await db.call(renter, 'create_rental', {
    p_offer: a.o.id, p_renter_device: renterDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: true,
  });
  const first = (await rental(r.rental_id)).standby_device;
  assert.ok(first);

  await rewind(r.rental_id, 60);
  await db.call(a.u, 'report_usage', { p_rental: r.rental_id, p_device: a.d, p_usage: {} });
  assert.equal((await rental(r.rental_id)).standby_device, first, 'not rotated before 30 minutes');

  await db.query(`update rentals set standby_since = now() - interval '31 minutes' where id = $1`, [r.rental_id]);
  await rewind(r.rental_id, 60);
  await db.call(a.u, 'report_usage', { p_rental: r.rental_id, p_device: a.d, p_usage: {} });
  const second = (await rental(r.rental_id)).standby_device;
  assert.ok(second);
  assert.notEqual(second, first);
  assert.notEqual(second, a.d);
});

test('running out of credits ends the rental and frees the host', async () => {
  const host = await user('host-d');
  const hostDev = await device(host, 'pc-d');
  const offer = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, { cpu_core_h: 100 * CREDIT });
  const renter = await user('renter-d');
  const renterDev = await device(renter, 'pc-rd');
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 4, ram_gb: 1, disk_gb: 1 }, p_backup: false,
  });
  await db.query('update profiles set credits_micro = $2 where id = $1', [renter, 3 * CREDIT]);
  await rewind(r.rental_id, 600);
  const rep = await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 2400 } });
  assert.equal(rep.state, 'out_of_credit');
  assert.equal(await credits(renter), 0);
  assert.equal(await credits(host), 201.5 * CREDIT);
  assert.deepEqual(await offerUsed(offer.id), { cores: 0, ram_gb: 0, disk_gb: 0 });
});

test('a host that stops sharing hands the rental to its standby', async () => {
  const cheap = { cpu_core_h: 1, ram_gb_h: 1, disk_gb_day: 1, net_gb: 1 };
  const host = await user('host-e');
  const hostDev = await device(host, 'pc-e');
  const offer = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, cheap);
  const sb = await user('sb-e');
  const sbDev = await device(sb, 'pc-sb-e');
  await share(sb, sbDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, cheap);
  const renter = await user('renter-e');
  const renterDev = await device(renter, 'pc-re');
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_backup: true,
  });
  const before = await rental(r.rental_id);
  assert.ok(before.standby_device);
  const res = await db.call(host, 'end_rental', { p_rental: r.rental_id });
  assert.equal(res.state, 'failover');
  const after = await rental(r.rental_id);
  assert.equal(after.host_device, before.standby_device);
  const renterSync = await db.call(renter, 'device_sync', { p_device: renterDev });
  assert.ok(renterSync.inbox.some((i) => i.kind === 'failover' && i.payload.rental_id === r.rental_id));
});

// ---------------------------------------------------------------------------- v4: one currency (credits), trust

async function profile(uid) {
  const { rows } = await db.query('select * from profiles where id = $1', [uid]);
  return rows[0];
}

const spec = { cores: 1, ram_gb: 1, disk_gb: 1 };

test('credits: hosts keep half of what renters pay, and every 500 credits earned gives 1 Cash hour', async () => {
  const host = await user('one-host');
  const hostDev = await device(host, 'pc-one-host');
  // 100 credits per core-hour is the most a host may ask (v10)
  const offer = await share(host, hostDev, { cores: 10, ram_gb: 10, disk_gb: 50 }, { cpu_core_h: 100 * CREDIT, ram_gb_h: 40 * CREDIT, disk_gb_day: 0 });
  assert.deepEqual(Object.keys(offer).sort(), ['accept_cash_hours', 'active', 'cap', 'id', 'internet', 'kind', 'prices', 'share_as', 'slots', 'used']);
  assert.equal(offer.accept_cash_hours, false, 'Cash hours are off unless the host turns them on');
  const renter = await user('one-renter');
  const renterDev = await device(renter, 'pc-one-renter');
  await db.query('update profiles set credits_micro = $2 where id = $1', [renter, 5000 * CREDIT]);

  const listed = (await db.call(renter, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 })).find((o) => o.offer_id === offer.id);
  assert.equal(listed.prices.cpu_core_h, 100 * CREDIT);
  assert.equal(listed.est_per_hour, 140 * CREDIT);
  assert.equal(listed.accept_cash_hours, false);
  for (const k of ['accepts', 'cash_prices', 'est_cash_per_hour']) assert.ok(!(k in listed), k);

  await assert.rejects(db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: false, p_pay_with: 'cash',
  }), /bad payment type/, 'Cash credits are gone');
  await assert.rejects(db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: false, p_pay_with: 'cash_hours',
  }), /does not take Bonus hours/);
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 10, ram_gb: 10, disk_gb: 1 }, p_backup: false,
  });
  assert.equal(r.state, 'starting');
  assert.equal(r.pay_with, 'platform');
  await rewind(r.rental_id, 3600);
  // an hour of 10 cores (1000 credits) and 10 GB of RAM (400 credits)
  const paid = await db.call(host, 'report_usage', {
    p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 10 * 3600, ram_gb_s: 10 * 3600 },
  });
  assert.equal(paid.earned_micro, 700 * CREDIT);
  assert.equal(await credits(renter), 3600 * CREDIT);

  const p = await db.call(host, 'ensure_profile');
  assert.equal(p.credits_micro, 900 * CREDIT, '200 to start + 700 earned (half of 1400)');
  assert.equal(p.earned_today_micro, 700 * CREDIT);
  assert.deepEqual(p.fees, { platform: 0.5, gpu_pro: 0.4 }, 'v15: gpu_pro is the release value (Windows 11 Pro-class GPU hosts)');
  assert.equal(p.cash_hours, 1, '700 credits earned = 1 Cash hour ...');
  assert.equal(p.cash_progress_micro, 200 * CREDIT, '... and 200 toward the next one');
  assert.equal(p.cash_hour_micro, 500 * CREDIT);
  for (const k of ['cash_micro', 'cash_earned_micro']) assert.ok(!(k in p), k);
  const ledger = await db.call(renter, 'list_ledger', { p_limit: 10 });
  assert.deepEqual(ledger.map((l) => `${l.reason}/${l.currency}`), ['rent/platform', 'signup_bonus/platform']);
  await assert.rejects(db.call(renter, 'wallet_test_buy', {}), /unknown function/);
});

test('Cash hours: the host says yes or no, they pay for time, and the host earns Trust Score', async () => {
  const host = await user('ch-host');
  const hostDev = await device(host, 'pc-ch-host');
  const offer = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 },
    p_prices: { cpu_core_h: 10 * CREDIT }, p_internet: true, p_accept_cash_hours: true,
  });
  assert.equal(offer.accept_cash_hours, true);
  const renter = await user('ch-renter');
  const renterDev = await device(renter, 'pc-ch-renter');
  const ask = (s = spec) => db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: s, p_backup: true, p_pay_with: 'cash_hours',
  });
  await assert.rejects(ask(), /not enough Bonus hours/);
  await db.query('update profiles set cash_hours_milli = 2000 where id = $1', [renter]);

  // The host says yes.
  const r = await ask();
  assert.equal(r.state, 'requested');
  assert.equal(r.pay_with, 'cash_hours');
  assert.equal(r.backup, false, 'no backup host for Cash hours');
  assert.ok(new Date(r.request_expires_at) > new Date());
  assert.deepEqual(await offerUsed(offer.id), { cores: 1, ram_gb: 1, disk_gb: 1 }, 'the space is held while the host decides');
  const waiting = (await db.call(host, 'account_overview')).requests;
  assert.deepEqual(waiting.map((q) => [q.rental_id, q.cash_hours_available]), [[r.rental_id, 2]]);
  assert.equal((await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: {} })).earned_micro, 0);
  await assert.rejects(db.call(renter, 'answer_rental_request', { p_rental: r.rental_id, p_accept: true }), /not your rental/);
  assert.equal((await db.call(host, 'answer_rental_request', { p_rental: r.rental_id, p_accept: true })).state, 'starting');
  await assert.rejects(db.call(host, 'answer_rental_request', { p_rental: r.rental_id, p_accept: true }), /already answered/);

  // Half an hour of use costs half a Cash hour; no credits move.
  await rewind(r.rental_id, 1800);
  const used = await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 1800 } });
  assert.equal(used.earned_micro, 0);
  assert.equal(used.currency, 'cash_hours');
  const left = Number((await profile(renter)).cash_hours_milli);
  assert.ok(left >= 1499 && left <= 1500, `1.5 Cash hours left (got ${left / 1000})`);  // the report is a few ms past 30 min
  assert.equal(await credits(renter), 200 * CREDIT);
  assert.equal(await credits(host), 200 * CREDIT);
  const row = (await db.call(renter, 'list_ledger', { p_limit: 5 }))[0];
  assert.deepEqual([row.reason, row.currency, row.delta_micro], ['rent', 'cash_hours', left - 2000]);
  assert.equal((await db.call(renter, 'account_overview')).renting.find((x) => x.rental_id === r.rental_id).hours_used, (2000 - left) / 1000);

  // Time the mini-PC did not run (the renter's app was closed, a restart) is not charged: the host says how long
  // it really ran (run_s). 50 minutes since the last report, but only 1 minute of running: 1 minute is paid.
  await rewind(r.rental_id, 3000);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 60, run_s: 60 } });
  const after = Number((await profile(renter)).cash_hours_milli);
  assert.equal(left - after, 17, `1 minute = 17 thousandths of an hour (charged ${left - after})`);

  // Served for 10+ minutes: +1 for staying online, +2 more for serving Cash hours.
  // (v15: only from a renter account that is at least 7 days old)
  await db.query(`update profiles set created_at = now() - interval '8 days' where id = $1`, [renter]);
  await db.query(`update rentals set started_at = now() - interval '30 minutes' where id = $1`, [r.rental_id]);
  await db.call(renter, 'end_rental', { p_rental: r.rental_id });
  assert.equal((await profile(host)).trust_minipc, 3);

  // The host says no; a request nobody answers runs out after 10 minutes. Both give the space back.
  const no = await ask();
  assert.equal((await db.call(host, 'answer_rental_request', { p_rental: no.rental_id, p_accept: false })).state, 'denied');
  assert.equal((await rental(no.rental_id)).end_reason, 'host_denied');
  const late = await ask();
  await db.query(`update rentals set request_expires_at = now() - interval '1 second' where id = $1`, [late.rental_id]);
  await db.call(renter, 'device_sync', { p_device: renterDev });
  assert.deepEqual([(await rental(late.rental_id)).state, (await rental(late.rental_id)).end_reason], ['denied', 'request_expired']);
  assert.deepEqual(await offerUsed(offer.id), { cores: 0, ram_gb: 0, disk_gb: 0 });
  const kinds = (await db.call(renter, 'device_sync', { p_device: renterDev })).inbox.map((i) => i.kind);
  assert.ok(kinds.includes('request_accepted') && kinds.includes('request_denied'));
  const activity = await db.call(renter, 'market_activity', { p_limit: 50 });
  assert.ok(activity.history.some((x) => x.rental_id === no.rental_id && x.state === 'denied'));

  // A renter can cancel a request that is still waiting.
  const cancel = await ask();
  await db.call(renter, 'end_rental', { p_rental: cancel.rental_id });
  assert.equal((await rental(cancel.rental_id)).end_reason, 'renter_canceled');
});

test('upgrading a hub that had Cash credits (v2/v3) keeps accounts, credits and Cash hours', async () => {
  const old = await HubDb.open();
  try {
    const mk = async (name) => {
      const uid = await old.upsertUser({ provider: 'dev', sub: name, email: `${name}@local.test`, meta: { full_name: name } });
      await old.call(uid, 'ensure_profile', { p_pc_code: pcCode(name) });
      await old.call(uid, 'accept_terms', { p_version: '0.1.0', p_age_group: 'adult' });
      return uid;
    };
    const dev = async (uid, name) => {
      const d = await old.call(uid, 'register_device', { p_pubkey: crypto.randomBytes(32).toString('base64'), p_name: name, p_info: {} });
      await old.call(uid, 'device_sync', { p_device: d.id });
      return d.id;
    };
    const host = await mk('up-host');
    const renter = await mk('up-renter');
    const hostDev = await dev(host, 'up-host-pc');
    const renterDev = await dev(renter, 'up-renter-pc');
    const offer = await old.call(host, 'upsert_offer', {
      p_device: hostDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 8, ram_gb: 16, disk_gb: 100 }, p_prices: {},
      p_internet: true, p_accept_cash_hours: true, p_agreed_host: '1',
    });
    const cashOnly = await old.call(host, 'upsert_offer', {
      p_device: hostDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 2, ram_gb: 4, disk_gb: 10 }, p_prices: {},
      p_internet: true, p_share_as: 'ram',
    });
    const rent = (cores, pay = 'platform') => old.call(renter, 'create_rental', {
      p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores, ram_gb: 1, disk_gb: 1 }, p_backup: false, p_pay_with: pay,
      p_agreed_rules: '1',
    });
    await old.query('update profiles set cash_hours_milli = 2000 where id = $1', [renter]);
    // a host from before v6 who never agreed to the Terms
    const noTerms = await mk('up-noterms');
    const noTermsDev = await dev(noTerms, 'up-noterms-pc');
    const noTermsOffer = await old.call(noTerms, 'upsert_offer', {
      p_device: noTermsDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 2, ram_gb: 4, disk_gb: 10 }, p_prices: {}, p_internet: true,
      p_agreed_host: '1',
    });
    await old.query('update profiles set terms_version = null, terms_accepted_at = null where id = $1', [noTerms]);
    // a host from before v7 who never made the host promise
    const noPromise = await mk('up-nopromise');
    const noPromiseDev = await dev(noPromise, 'up-nopromise-pc');
    const noPromiseOffer = await old.call(noPromise, 'upsert_offer', {
      p_device: noPromiseDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 2, ram_gb: 4, disk_gb: 10 }, p_prices: {}, p_internet: true,
      p_agreed_host: '1',
    });
    await old.query(`delete from consents where user_id = $1 and kind = 'host'`, [noPromise]);
    const keep = await rent(1);                 // paid with credits: keeps running
    const cash = await rent(2);                 // paid with Cash credits (below): stopped
    const asked = await rent(3, 'cash_hours');  // a Cash-hours request waiting for the host: stays waiting

    // Turn the database back into what v2/v3 had: the Cash-credit columns and functions.
    await old.db.exec(`
      alter table profiles add column cash_micro bigint not null default 0, add column cash_earned_micro bigint not null default 0;
      alter table offers add column accepts text not null default 'platform', add column cash_prices jsonb;
      create function public.wallet_test_buy(p_amount_micro bigint) returns jsonb language sql as $$ select '{}'::jsonb $$;
      create function public._fee(p_currency text) returns numeric language sql as $$ select 0.15 $$;
      create function public.upsert_offer(p_device uuid, p_kind text, p_active boolean, p_cap jsonb, p_prices jsonb, p_internet boolean,
        p_accepts text default 'platform', p_cash_prices jsonb default null, p_accept_cash_hours boolean default false,
        p_share_as text default 'pc') returns jsonb language sql as $$ select '{}'::jsonb $$;
      grant execute on function public.wallet_test_buy(bigint) to authenticated;
      update rentals set pay_with = 'cash' where id = '${cash.rental_id}';
      update profiles set cash_micro = 100000000 where id = '${renter}';
      insert into ledger (user_id, delta_micro, reason, currency) values ('${renter}', 100000000, 'test_buy', 'cash');
      update offers set accepts = 'both', cash_prices = prices where id = '${offer.id}';
      update offers set accepts = 'cash', cash_prices = prices where id = '${cashOnly.id}';`);

    // The upgrade, then once more to prove running setup.sql again is safe.
    const setupSql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'setup.sql'), 'utf8');
    await old.db.exec(setupSql);
    await old.db.exec(setupSql);
    await old.loadApi();

    const { rows: cols } = await old.query(`
      select table_name || '.' || column_name as c from information_schema.columns
      where table_schema = 'public' and (column_name like '%cash%' or column_name in ('accepts', 'pay_with', 'currency'))
      order by 1`);
    assert.deepEqual(cols.map((c) => c.c), ['ledger.currency', 'offers.accept_cash_hours', 'profiles.cash_hours_milli',
      'profiles.cash_progress_micro', 'rentals.pay_with'], 'only the Cash-credit columns are gone');
    const { rows: fns } = await old.query(`
      select proname, pronargs from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and proname in ('wallet_test_buy', 'answer_rental_request', '_fee', 'upsert_offer', 'create_rental', '_pay')
      order by proname`);
    assert.deepEqual(fns.map((f) => `${f.proname}/${f.pronargs}`),
      ['_fee/0', '_pay/4', 'answer_rental_request/2', 'create_rental/10', 'upsert_offer/10']);

    const state = async (id) => (await old.query('select state, end_reason from rentals where id = $1', [id])).rows[0];
    assert.deepEqual(await state(keep.rental_id), { state: 'starting', end_reason: null });
    assert.deepEqual(await state(cash.rental_id), { state: 'ended', end_reason: 'cash_removed' });
    assert.deepEqual(await state(asked.rental_id), { state: 'requested', end_reason: null });
    assert.deepEqual((await old.query('select used from offers where id = $1', [offer.id])).rows[0].used,
      { cores: 4, ram_gb: 2, disk_gb: 2 }, 'the credits rental and the Cash-hours request still hold their space');
    assert.equal((await old.query('select active from offers where id = $1', [cashOnly.id])).rows[0].active, false,
      'a share that only took Cash credits is paused');
    const p = (await old.query('select credits_micro, cash_hours_milli from profiles where id = $1', [renter])).rows[0];
    assert.equal(Number(p.cash_hours_milli), 2000, 'Cash hours are kept');
    assert.equal(Number(p.credits_micro), 200 * CREDIT, 'credits are kept');
    const reasons = (await old.call(renter, 'list_ledger', { p_limit: 50 })).map((l) => l.reason);
    assert.ok(reasons.includes('signup_bonus') && !reasons.includes('test_buy'), 'Cash-credit rows left the credit history');
    const inbox = (await old.call(renter, 'device_sync', { p_device: renterDev })).inbox;
    assert.ok(inbox.some((i) => i.kind === 'rental_ended' && i.payload.reason === 'cash_removed'), 'the renter is told why');

    assert.equal((await old.query('select active from offers where id = $1', [noTermsOffer.id])).rows[0].active, false,
      'v6: a share whose owner never agreed to the Terms takes no new renters');
    assert.equal((await old.query('select active from offers where id = $1', [offer.id])).rows[0].active, true,
      'v6: shares of people who agreed keep going');
    assert.equal((await old.query('select active from offers where id = $1', [noPromiseOffer.id])).rows[0].active, false,
      'v7: a share whose owner never made the host promise takes no new renters');
    await assert.rejects(old.call(noPromise, 'upsert_offer', {
      p_device: noPromiseDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 2, ram_gb: 4, disk_gb: 10 }, p_prices: {}, p_internet: true,
    }), /agree to the host rules first/, 'an old app (no host promise) cannot turn it back on');
    assert.equal((await rent(2)).state, 'starting', 'renting with credits still works after the upgrade');
    assert.equal((await old.call(host, 'answer_rental_request', { p_rental: asked.rental_id, p_accept: true })).state, 'starting',
      'the waiting Cash-hours request can still be answered');
  } finally {
    await old.close();
  }
});
test('RAM parts get one free CPU core and the smallest disk', async () => {
  const host = await user('ram-host');
  const hostDev = await device(host, 'pc-ram-host');
  const offer = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 8, ram_gb: 32, disk_gb: 100 },
    p_prices: { cpu_core_h: 10 * CREDIT, ram_gb_h: CREDIT, disk_gb_day: 0 }, p_internet: true, p_share_as: 'ram',
  });
  const renter = await user('ram-renter');
  const renterDev = await device(renter, 'pc-ram-renter');
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 4, ram_gb: 8, disk_gb: 50 }, p_backup: true, p_purpose: 'ram',
  });
  assert.deepEqual(r.spec, { cores: 1, ram_gb: 8, disk_gb: 1 });
  assert.equal(r.purpose, 'ram');
  assert.equal(r.backup, false);
  await rewind(r.rental_id, 3600);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 3600, ram_gb_s: 8 * 3600 } });
  assert.equal(await credits(renter), 192 * CREDIT, 'only the 8 GB of RAM is charged');
  await assert.rejects(
    db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: false, p_purpose: 'gpu' }),
    /bad purpose/,
  );
});

test('Trust Score: going offline costs 5, gains are capped at 10 a day, trusted hosts come first', async () => {
  const host = await user('trust-host');
  const hostDev = await device(host, 'pc-trust-host');
  const offer = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, { cpu_core_h: 50 * CREDIT });
  const cheap = await user('trust-cheap');
  const cheapDev = await device(cheap, 'pc-trust-cheap');
  const cheapOffer = await share(cheap, cheapDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, { cpu_core_h: 1 });
  for (let i = 0; i < 12; i++) await db.query(`select public._trust($1, 'minipc', 1, 'test', null)`, [host]);
  assert.equal((await profile(host)).trust_minipc, 10, 'capped at +10 per day');

  const renter = await user('trust-renter');
  const renterDev = await device(renter, 'pc-trust-renter');
  const list = await db.call(renter, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 });
  const mine = list.filter((o) => [offer.id, cheapOffer.id].includes(o.offer_id));
  assert.equal(mine[0].offer_id, offer.id, 'more trusted first, even if pricier');
  assert.equal(mine[0].trust, 10);
  assert.equal(mine[1].trust, 0);

  const r = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: false });
  await db.query(`update devices set last_seen = now() - interval '20 minutes' where id = $1`, [hostDev]);
  assert.equal((await db.call(renter, 'check_failover', { p_rental: r.rental_id })).state, 'ended');
  assert.equal((await profile(host)).trust_minipc, 5);
  assert.equal((await rental(r.rental_id)).end_reason, 'host_lost');
});

test('phone app: ads every 5 minutes, market stats and account overview', async () => {
  const u = await user('phone-user');
  const dev = await device(u, 'pc-phone');
  await share(u, dev, { cores: 6, ram_gb: 12, disk_gb: 80 });
  const first = await db.call(u, 'claim_ad_reward');
  assert.equal(first.ok, true);
  assert.equal(first.reward_micro, 50 * CREDIT);
  assert.equal(first.credits_micro, 250 * CREDIT);
  const again = await db.call(u, 'claim_ad_reward');
  assert.equal(again.ok, false);
  assert.ok(new Date(again.next_ad_at) > new Date());
  assert.equal(await credits(u), 250 * CREDIT);
  await db.query(`update profiles set next_ad_at = now() - interval '1 second' where id = $1`, [u]);
  assert.equal((await db.call(u, 'claim_ad_reward')).ok, true);

  const stats = await db.call(u, 'market_stats');
  assert.ok(stats.hosts_online >= 1);
  assert.ok(stats.minipc.free_cores >= 6);
  assert.ok('renters_active' in stats && 'gpu' in stats && 'storage' in stats);
  const o = await db.call(u, 'account_overview');
  assert.equal(o.profile.credits_micro, 300 * CREDIT);
  assert.equal(o.profile.trust, 0);
  assert.ok(o.sharing.some((s) => s.kind === 'minipc' && s.cap.cores === 6));
  assert.deepEqual(o.requests, [], 'no Cash-hours requests waiting');
});

test('work packages are logged for monitoring by the renter only', async () => {
  const host = await user('pkg-host');
  const hostDev = await device(host, 'pc-pkg-host');
  const offer = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 8, ram_gb: 16, disk_gb: 100 }, p_prices: {}, p_internet: true, p_share_as: 'ram',
  });
  const renter = await user('pkg-renter');
  const renterDev = await device(renter, 'pc-pkg-renter');
  const r = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 1, ram_gb: 4, disk_gb: 1 }, p_backup: false, p_purpose: 'ram' });
  const entry = { p_rental: r.rental_id, p_package_id: 'pkg-1', p_tool: 'run', p_state: 'done', p_bytes: 1234, p_seconds: 5.5 };
  assert.equal((await db.call(renter, 'log_package', entry)).ok, true);
  await assert.rejects(db.call(host, 'log_package', entry), /not your rental/);
  await assert.rejects(db.call(renter, 'log_package', { ...entry, p_tool: '' }), /bad package/);
  const { rows } = await db.query('select tool, state, bytes from package_log where rental_id = $1', [r.rental_id]);
  assert.deepEqual(rows.map((x) => [x.tool, x.state, Number(x.bytes)]), [['run', 'done', 1234]]);
});

test('a PC shares its whole mini-PC and its parts as separate offers', async () => {
  const host = await user('parts-host');
  const hostDev = await device(host, 'pc-parts-host');
  const up = (who, dev, kind, shareAs, cap, prices = {}) => db.call(who, 'upsert_offer', {
    p_device: dev, p_kind: kind, p_active: true, p_cap: cap, p_prices: prices, p_internet: true, p_share_as: shareAs,
  });
  const pc = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 40 });
  const ram = await up(host, hostDev, 'minipc', 'ram', { cores: 1, ram_gb: 8, disk_gb: 1 }, { ram_gb_h: CREDIT });
  const cpu = await up(host, hostDev, 'minipc', 'cpu', { cores: 2, ram_gb: 4, disk_gb: 2 });
  const gpuPc = await up(host, hostDev, 'gpu', 'pc', { slots: 2 });
  const gpuPart = await up(host, hostDev, 'gpu', 'gpu', { slots: 2 });
  await up(host, hostDev, 'storage', 'storage', { gb: 10 });
  assert.equal(pc.share_as, 'pc');
  assert.equal(ram.share_as, 'ram');
  assert.equal(new Set([pc.id, ram.id, cpu.id]).size, 3, 'three separate mini-PC offers');
  assert.notEqual(gpuPc.id, gpuPart.id);
  assert.equal((await up(host, hostDev, 'minipc', 'ram', { cores: 2, ram_gb: 16, disk_gb: 2 })).id, ram.id, 'updates the same RAM share');
  await assert.rejects(up(host, hostDev, 'gpu', 'ram', { slots: 1 }), /bad share type/);
  await assert.rejects(up(host, hostDev, 'minipc', 'storage', { cores: 1, ram_gb: 1, disk_gb: 1 }), /bad share type/);

  const sync = await db.call(host, 'device_sync', { p_device: hostDev });
  assert.deepEqual(sync.offers.map((o) => `${o.kind}:${o.share_as}`).sort(),
    ['gpu:gpu', 'gpu:pc', 'minipc:cpu', 'minipc:pc', 'minipc:ram', 'storage:storage']);
  assert.ok((await db.call(host, 'account_overview')).sharing.some((s) => s.kind === 'minipc' && s.share_as === 'ram'));

  const renter = await user('parts-renter');
  const renterDev = await device(renter, 'pc-parts-renter');
  const mine = (list) => list.filter((o) => o.host === sync.device.alias);
  const pcList = mine(await db.call(renter, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 }));
  assert.deepEqual(pcList.map((o) => [o.offer_id, o.share_as]), [[pc.id, 'pc']], 'the Rent page only sees the whole PC');
  const ramList = mine(await db.call(renter, 'list_offers', {
    p_kind: 'minipc', p_need: { cores: 1, ram_gb: 16, disk_gb: 1 }, p_limit: 50, p_share_as: 'ram',
  }));
  assert.deepEqual(ramList.map((o) => o.offer_id), [ram.id]);
  await assert.rejects(db.call(renter, 'list_offers', { p_kind: 'storage', p_need: null, p_limit: 5, p_share_as: 'cpu' }), /bad share type/);

  const rent = (offer, spec, extra = {}) => db.call(renter, 'create_rental', {
    p_offer: offer, p_renter_device: renterDev, p_spec: spec, p_backup: false, ...extra,
  });
  await assert.rejects(rent(ram.id, { cores: 2, ram_gb: 4, disk_gb: 1 }, { p_purpose: 'minipc' }), /bad purpose/, 'a RAM share is not a whole PC');
  await assert.rejects(rent(cpu.id, { cores: 1, ram_gb: 2, disk_gb: 1 }, { p_purpose: 'ram' }), /bad purpose/);
  await assert.rejects(rent(pc.id, { cores: 1, ram_gb: 2, disk_gb: 1 }, { p_purpose: 'ram' }), /bad purpose/, 'RAM parts only come from RAM shares');
  const r = await rent(ram.id, { cores: 4, ram_gb: 8, disk_gb: 9 }, { p_backup: true });
  assert.equal(r.purpose, 'ram', 'a RAM share rents RAM parts');
  assert.deepEqual(r.spec, { cores: 1, ram_gb: 8, disk_gb: 1 });
  assert.equal(r.backup, false);
  assert.deepEqual(await offerUsed(pc.id), { cores: 0, ram_gb: 0, disk_gb: 0 }, 'the whole-PC share is untouched');
  const hosted = (await db.call(host, 'device_sync', { p_device: hostDev })).hosting.find((h) => h.rental_id === r.rental_id);
  assert.equal(hosted.offer_id, ram.id, 'the host can tell which share a rental uses');

  // Backups for whole mini-PCs come from other whole-PC shares only, never from part shares.
  const other = await user('parts-only');
  const otherDev = await device(other, 'pc-parts-only');
  await up(other, otherDev, 'minipc', 'cpu', { cores: 4, ram_gb: 16, disk_gb: 4 }, { cpu_core_h: 0, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 });
  await db.query(`update devices set last_seen = now() - interval '5 minutes' where id not in ($1, $2, $3)`, [hostDev, renterDev, otherDev]);
  const whole = await rent(pc.id, { cores: 1, ram_gb: 1, disk_gb: 1 }, { p_backup: true });
  assert.equal(whole.has_standby, false);
});
test('phone app: market activity shows who rents what from whom, then the last 7 days', async () => {
  const host = await user('activity-host');
  const renter = await user('activity-renter');
  const stranger = await user('activity-stranger');
  const hostDev = await device(host, 'activity-host-pc');
  const renterDev = await device(renter, 'activity-renter-pc');
  const offer = await share(host, hostDev);
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 2, ram_gb: 4, disk_gb: 10 }, p_backup: false,
  });
  const { rows: [{ alias: hostAlias }] } = await db.query('select alias from devices where id = $1', [hostDev]);
  const { rows: [{ a: renterAlias }] } = await db.query('select public._renter_alias($1) as a', [r.rental_id]);
  const mineIn = (list) => list.filter((x) => x.host === hostAlias);

  for (const who of [host, renter]) {
    const now = await db.call(who, 'market_activity', { p_limit: 30 });
    const [row] = mineIn(now.renting);
    assert.ok(row, 'the rental is in "renting"');
    assert.equal(row.renter, renterAlias);
    assert.equal(row.mine, true);
    assert.equal(row.rental_id, r.rental_id);
    assert.equal(row.kind, 'minipc');
    assert.deepEqual(row.spec, { cores: 2, ram_gb: 4, disk_gb: 10 });
    assert.equal(mineIn(now.history).length, 0);
  }

  await db.call(renter, 'end_rental', { p_rental: r.rental_id });
  const after = await db.call(renter, 'market_activity', { p_limit: 30 });
  assert.equal(mineIn(after.renting).length, 0, 'an ended rental leaves "renting"');
  const [done] = mineIn(after.history);
  assert.equal(done.end_reason, 'renter_stopped');
  assert.equal(done.mine, true);
  assert.ok(Number.isInteger(done.minutes) && done.minutes >= 0);

  const seen = await db.call(stranger, 'market_activity', { p_limit: 30 });
  const [theirs] = mineIn(seen.history);
  assert.equal(theirs.mine, false);
  assert.equal(theirs.rental_id, null, 'other people never get rental ids');
  assert.equal(theirs.renter, renterAlias);
  const text = JSON.stringify(seen);
  for (const secret of ['activity-host', 'activity-renter', hostDev, renterDev]) assert.ok(!text.includes(secret), `no ${secret}`);
  const one = await db.call(stranger, 'market_activity', { p_limit: 0 });
  assert.ok(one.history.length <= 1, 'the limit is at least 1');

  // "My rentals" on the phone: only rentals I rent or host, so a busy hub can't push them out of the list.
  const strangerMine = await db.call(stranger, 'market_activity', { p_limit: 30, p_mine: true });
  assert.equal(mineIn(strangerMine.history).length, 0, 'mine only: not other people\'s rentals');
  for (const who of [host, renter]) {
    const mine = await db.call(who, 'market_activity', { p_limit: 30, p_mine: true });
    assert.ok(mine.history.length > 0 && mine.history.every((x) => x.mine === true), 'mine only: every row is mine');
  }
});

// ---------------------------------------------------------------------------- v5: quit notice, backup bonus

async function trustOf(uid) {
  return (await profile(uid)).trust_minipc;
}

async function trustReasons(uid) {
  const { rows } = await db.query('select reason, delta from trust_events where user_id = $1 order by id', [uid]);
  return rows.map((t) => `${t.reason}:${t.delta}`);
}

// Pretends the notice was given p minutes ago and the time is up now.
async function timeIsUp(rentalId, minutes) {
  await db.query(`update rentals set quit_notice_at = now() - make_interval(mins => $2), quit_at = now() - interval '1 second'
                  where id = $1`, [rentalId, minutes]);
}

test('a host gives notice: the mini-PC moves to another PC by itself, Trust Score by how much notice', async () => {
  await db.query(`update devices set last_seen = now() - interval '10 minutes'`); // only this test's PCs are online
  const cheap = { cpu_core_h: CREDIT, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 };
  const host = await user('quit-host');
  const hostDev = await device(host, 'pc-quit-host');
  const offer = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, cheap);
  const mover = await user('quit-mover');
  const moverDev = await device(mover, 'pc-quit-mover');
  const moverOffer = await share(mover, moverDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, cheap);
  const renter = await user('quit-renter');
  const renterDev = await device(renter, 'pc-quit-renter');
  await db.query('update profiles set trust_minipc = 20 where id = $1', [host]);
  const r = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: false });
  assert.equal((await rental(r.rental_id)).standby_device, null, 'no backup was paid for');

  await assert.rejects(db.call(host, 'host_give_notice', { p_rental: r.rental_id, p_minutes: 5 }), /10, 30 or 60/);
  await assert.rejects(db.call(renter, 'host_give_notice', { p_rental: r.rental_id, p_minutes: 30 }), /not your rental/);
  const n = await db.call(host, 'host_give_notice', { p_rental: r.rental_id, p_minutes: 30 });
  assert.equal(n.moving, true);
  assert.equal(n.trust_change, -2, '30 minutes of notice costs 2');
  let row = await rental(r.rental_id);
  assert.equal(row.standby_device, moverDev, 'a PC to move to was found');
  await db.call(host, 'backup_received', { p_rental: r.rental_id }); // (V0.0.2.1+: the copy reached that PC)
  assert.deepEqual(await offerUsed(moverOffer.id), spec, 'that PC keeps room for it');
  const { rows: [o] } = await db.query('select active from offers where id = $1', [offer.id]);
  assert.equal(o.active, false, 'the share takes no new renters');
  const rs = await db.call(renter, 'device_sync', { p_device: renterDev });
  assert.ok(rs.inbox.some((i) => i.kind === 'host_leaving' && i.payload.moving === true), 'the renter is told');
  assert.ok(rs.renting.find((x) => x.rental_id === r.rental_id).quit_at, 'and sees when');
  const hs = await db.call(host, 'device_sync', { p_device: hostDev });
  assert.ok(hs.hosting.find((x) => x.rental_id === r.rental_id).quit_at);
  assert.ok((await db.call(host, 'account_overview')).hosting.find((x) => x.rental_id === r.rental_id).quit_at);

  // A PC that only holds room for a move is not a paid backup: no +25%, but it earns backup Bonus hours.
  await rewind(r.rental_id, 1800);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 1800 } });
  assert.equal(await credits(renter), 200 * CREDIT - 0.5 * CREDIT, 'no backup premium');
  assert.equal(Number((await profile(mover)).standby_progress_s), 1800);

  // Time is up: any sync moves it.
  await timeIsUp(r.rental_id, 30);
  await db.call(renter, 'device_sync', { p_device: renterDev });
  row = await rental(r.rental_id);
  assert.equal(row.host_device, moverDev, 'moved to the other PC');
  assert.equal(row.state, 'failover');
  assert.equal(row.epoch, 2);
  assert.equal(row.quit_at, null);
  assert.equal(row.standby_device, null, 'no new backup: none was paid for');
  assert.deepEqual(await offerUsed(offer.id), { cores: 0, ram_gb: 0, disk_gb: 0 });
  assert.deepEqual(await offerUsed(moverOffer.id), spec);
  assert.equal(await trustOf(host), 18);
  assert.deepEqual(await trustReasons(host), ['left_with_short_notice:-2']);
  const after = await db.call(renter, 'device_sync', { p_device: renterDev });
  assert.ok(after.inbox.some((i) => i.kind === 'failover' && i.payload.reason === 'host_moved'));
  const moved = await db.call(mover, 'device_sync', { p_device: moverDev });
  assert.equal(moved.hosting.find((h) => h.rental_id === r.rental_id).role, 'main');
  assert.ok(moved.inbox.some((i) => i.kind === 'promoted' && i.payload.reason === 'host_moved'));
});

test('quitting: 60 minutes of notice costs nothing, no notice costs 5, and a notice can be taken back', async () => {
  await db.query(`update devices set last_seen = now() - interval '10 minutes'`);
  const host = await user('quit2-host');
  const hostDev = await device(host, 'pc-quit2-host');
  const ramShare = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 2, ram_gb: 8, disk_gb: 2 }, p_prices: {},
    p_internet: true, p_share_as: 'ram',
  });
  const pcShare = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 });
  const mover = await user('quit2-mover');
  const moverDev = await device(mover, 'pc-quit2-mover');
  const moverOffer = await share(mover, moverDev, { cores: 4, ram_gb: 8, disk_gb: 50 });
  const renter = await user('quit2-renter');
  const renterDev = await device(renter, 'pc-quit2-renter');
  await db.query('update profiles set trust_minipc = 20 where id = $1', [host]);
  const rent = (offerId, extra = {}) => db.call(renter, 'create_rental', {
    p_offer: offerId, p_renter_device: renterDev, p_spec: { cores: 1, ram_gb: 2, disk_gb: 1 }, p_backup: false, ...extra,
  });

  // A RAM part can't move (it has nothing to copy): with 60 minutes of notice it just ends, with no loss.
  const part = await rent(ramShare.id);
  const n = await db.call(host, 'host_give_notice', { p_rental: part.rental_id, p_minutes: 60 });
  assert.equal(n.moving, false);
  assert.equal(n.trust_change, 0);
  await timeIsUp(part.rental_id, 60);
  await db.call(host, 'device_sync', { p_device: hostDev });
  const ended = await rental(part.rental_id);
  assert.equal(ended.state, 'ended');
  assert.equal(ended.end_reason, 'host_left');
  assert.equal(await trustOf(host), 20, '60 minutes of notice: no loss');

  // Notice taken back ("Keep sharing"): the rental stays and the PC that held room for the move is let go.
  const pc = await rent(pcShare.id);
  await db.call(host, 'host_give_notice', { p_rental: pc.rental_id, p_minutes: 10 });
  assert.equal((await rental(pc.rental_id)).standby_device, moverDev);
  await db.call(host, 'host_cancel_notice', { p_rental: pc.rental_id });
  let row = await rental(pc.rental_id);
  assert.equal(row.quit_at, null);
  assert.equal(row.quit_notice_at, null);
  assert.equal(row.standby_device, null);
  assert.deepEqual(await offerUsed(moverOffer.id), { cores: 0, ram_gb: 0, disk_gb: 0 });
  const rs = await db.call(renter, 'device_sync', { p_device: renterDev });
  assert.ok(rs.inbox.some((i) => i.kind === 'host_staying' && i.payload.rental_id === pc.rental_id));
  await db.call(host, 'device_sync', { p_device: hostDev });
  assert.equal((await rental(pc.rental_id)).state, 'starting', 'still running');

  // Stopping right now, with no notice: -5, and the rental ends (nowhere to move it).
  await db.call(host, 'end_rental', { p_rental: pc.rental_id });
  row = await rental(pc.rental_id);
  assert.equal(row.state, 'ended');
  assert.equal(row.end_reason, 'host_stopped');
  assert.equal(await trustOf(host), 15);
  assert.deepEqual(await trustReasons(host), ['quit_without_notice:-5']);
  assert.equal(await db.query('select public._quit_penalty(10) as p').then((x) => x.rows[0].p), -4);
  assert.equal(await db.query('select public._quit_penalty(44) as p').then((x) => x.rows[0].p), -1);
  assert.equal(await db.query('select public._quit_penalty(45) as p').then((x) => x.rows[0].p), 0);
});

test('backup hosts earn 0.25 Bonus hour for every full hour on standby', async () => {
  await db.query(`update devices set last_seen = now() - interval '10 minutes'`);
  const prices = { cpu_core_h: CREDIT, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 };
  const host = await user('bonus-host');
  const hostDev = await device(host, 'pc-bonus-host');
  const offer = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, prices);
  const sb = await user('bonus-standby');
  const sbDev = await device(sb, 'pc-bonus-standby');
  await share(sb, sbDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, prices);
  const renter = await user('bonus-renter');
  const renterDev = await device(renter, 'pc-bonus-renter');
  const r = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: true });
  assert.equal((await rental(r.rental_id)).standby_device, sbDev);
  await db.call(host, 'backup_received', { p_rental: r.rental_id }); // (V0.0.2.1+: the backup PC saved its copy)

  await rewind(r.rental_id, 2400);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 2400 } });
  assert.equal(Number((await profile(sb)).cash_hours_milli), 0, 'not a full hour yet');
  await db.call(sb, 'device_sync', { p_device: sbDev });
  await db.query(`update profiles set standby_counted_at = now() - interval '2400 seconds' where id = $1`, [sb]);
  await rewind(r.rental_id, 2400);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 2400 } });
  const p = await profile(sb);
  assert.equal(Number(p.cash_hours_milli), 250, '+0.25 Bonus hour');
  assert.equal(Number(p.standby_progress_s), 4800 - 3600);
  const { rows } = await db.query(`select delta_micro, currency from ledger where user_id = $1 and reason = 'backup_bonus'`, [sb]);
  assert.deepEqual(rows.map((x) => [Number(x.delta_micro), x.currency]), [[250, 'cash_hours']]);
  assert.ok(Number((await credits(sb))) > 200 * CREDIT, 'a paid backup still earns its +25% in credits');

  // Being the backup for two rentals at once counts the real time only once.
  const r2 = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: true });
  assert.equal((await rental(r2.rental_id)).standby_device, sbDev);
  await db.call(host, 'backup_received', { p_rental: r2.rental_id });
  await db.query(`update profiles set standby_counted_at = now() - interval '600 seconds' where id = $1`, [sb]);
  for (const id of [r.rental_id, r2.rental_id]) {
    await rewind(id, 3600);
    await db.call(host, 'report_usage', { p_rental: id, p_device: hostDev, p_usage: { cpu_core_s: 3600 } });
  }
  const after2 = Number((await profile(sb)).standby_progress_s);
  assert.ok(after2 >= 1800 && after2 <= 1802, `600 real seconds, not 7200 (got ${after2 - 1200})`);

  // An offline backup PC earns nothing.
  await db.query(`update devices set last_seen = now() - interval '10 minutes' where id = $1`, [sbDev]);
  await db.query(`update profiles set standby_counted_at = now() - interval '3600 seconds' where id = $1`, [sb]);
  await rewind(r.rental_id, 3600);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 3600 } });
  assert.equal(Number((await profile(sb)).standby_progress_s), after2);

  // A free rental (price 0) earns its backup nothing, so friends can't make Bonus hours out of nothing.
  await db.call(sb, 'device_sync', { p_device: sbDev });
  const freeHost = await user('bonus-free-host');
  const freeDev = await device(freeHost, 'pc-bonus-free');
  const freeOffer = await share(freeHost, freeDev, { cores: 4, ram_gb: 8, disk_gb: 50 },
    { cpu_core_h: 0, ram_gb_h: 0, disk_gb_day: 0, net_gb: 0 });
  const f = await db.call(renter, 'create_rental', { p_offer: freeOffer.id, p_renter_device: renterDev, p_spec: spec, p_backup: true });
  assert.ok((await rental(f.rental_id)).standby_device);
  const freeSb = (await rental(f.rental_id)).standby_device;
  const { rows: [{ owner: freeSbOwner }] } = await db.query('select owner from devices where id = $1', [freeSb]);
  const before = Number((await profile(freeSbOwner)).standby_progress_s);
  await db.query(`update profiles set standby_counted_at = now() - interval '3600 seconds' where id = $1`, [freeSbOwner]);
  await rewind(f.rental_id, 3600);
  await db.call(freeHost, 'report_usage', { p_rental: f.rental_id, p_device: freeDev, p_usage: { cpu_core_s: 3600 } });
  assert.equal(Number((await profile(freeSbOwner)).standby_progress_s), before);
});

test('a move keeps its new PC: Bonus-hours rentals only move to hosts that take them, no backup swap while moving', async () => {
  await db.query(`update devices set last_seen = now() - interval '10 minutes'`);
  const up = (u, d, accept, prices = {}) => db.call(u, 'upsert_offer', {
    p_device: d, p_kind: 'minipc', p_active: true, p_cap: { cores: 4, ram_gb: 8, disk_gb: 50 }, p_prices: prices,
    p_internet: true, p_accept_cash_hours: accept,
  });
  const host = await user('mv-host');
  const hostDev = await device(host, 'pc-mv-host');
  const offer = await up(host, hostDev, true);
  const no = await user('mv-no');
  const noDev = await device(no, 'pc-mv-no');
  await up(no, noDev, false, { cpu_core_h: 1, ram_gb_h: 1, disk_gb_day: 1 }); // the cheapest, but no Bonus hours
  const yes = await user('mv-yes');
  const yesDev = await device(yes, 'pc-mv-yes');
  await up(yes, yesDev, true);
  const renter = await user('mv-renter');
  const renterDev = await device(renter, 'pc-mv-renter');
  await db.query('update profiles set cash_hours_milli = 5000 where id = $1', [renter]);
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: false, p_pay_with: 'cash_hours',
  });
  await db.call(host, 'answer_rental_request', { p_rental: r.rental_id, p_accept: true });
  const b = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: true });
  const sb1 = (await rental(b.rental_id)).standby_device;
  assert.equal(sb1, noDev, 'a credits rental may use any host as its backup');

  await db.call(host, 'host_give_notice', { p_rental: r.rental_id, p_minutes: 60 });
  assert.equal((await rental(r.rental_id)).standby_device, yesDev, 'a Bonus-hours rental moves only to a host that takes them');

  await db.call(host, 'host_give_notice', { p_rental: b.rental_id, p_minutes: 30 });
  await db.query(`update rentals set standby_since = now() - interval '31 minutes' where id = $1`, [b.rental_id]);
  await rewind(b.rental_id, 60);
  await db.call(host, 'report_usage', { p_rental: b.rental_id, p_device: hostDev, p_usage: {} });
  assert.equal((await rental(b.rental_id)).standby_device, sb1, 'the PC it moves to is not swapped while the move waits');

  // the host's second notice can't hide the first one: a later, longer notice doesn't remove the loss
  const again = await db.call(host, 'host_give_notice', { p_rental: b.rental_id, p_minutes: 60 });
  assert.equal(again.trust_change, -2);
});

// ---------------------------------------------------------------------------- v6: Terms and the rules promise

test('Terms: agreed before sharing, renting or ads; the rules promise before every mini-PC or storage rental', async () => {
  const host = await user('terms-host');
  const hostDev = await device(host, 'pc-terms-host');
  const offer = await share(host, hostDev);
  const gpu = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'gpu', p_active: true, p_cap: { slots: 2 }, p_prices: {}, p_internet: true,
  });
  const store = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'storage', p_active: true, p_cap: { gb: 10 }, p_prices: {}, p_internet: true,
  });
  const newbie = await user('terms-newbie', { terms: false });
  const newbieDev = await device(newbie, 'pc-terms-newbie');
  let p = await profile(newbie);
  assert.equal(p.terms_version, null, 'a new account has not agreed yet');

  // Without the Terms: no sharing, renting or ads. Turning a share off and syncing still work.
  await assert.rejects(share(newbie, newbieDev), /agree to the Terms first/);
  const off = await db.call(newbie, 'upsert_offer', {
    p_device: newbieDev, p_kind: 'minipc', p_active: false, p_cap: { cores: 1, ram_gb: 1, disk_gb: 1 }, p_prices: {}, p_internet: true,
  });
  assert.equal(off.active, false);
  await assert.rejects(db.call(newbie, 'create_rental', {
    p_offer: offer.id, p_renter_device: newbieDev, p_spec: spec, p_backup: false,
  }), /agree to the Terms first/);
  await assert.rejects(db.call(newbie, 'claim_ad_reward'), /agree to the Terms first/);
  assert.ok((await db.call(newbie, 'device_sync', { p_device: newbieDev })).profile);

  await assert.rejects(db.call(newbie, 'accept_terms', { p_version: '0.1.0', p_age_group: 'teen' }), /bad age group/);
  await assert.rejects(db.call(newbie, 'accept_terms', { p_version: '0.1.0', p_age_group: null }), /bad age group/);
  await assert.rejects(db.call(newbie, 'accept_terms', { p_version: '  ', p_age_group: 'adult' }), /bad terms version/);
  const json = await db.call(newbie, 'accept_terms', { p_version: '0.1.0', p_age_group: 'minor_with_parent', p_client: 'phone' });
  assert.equal(json.terms_version, '0.1.0');
  assert.equal(json.age_group, 'minor_with_parent');
  assert.ok(json.terms_accepted_at);
  assert.equal((await db.call(newbie, 'device_sync', { p_device: newbieDev })).profile.terms_version, '0.1.0');

  // The rules: needed for mini-PCs and storage, not for GPU jobs (only built-in jobs run there).
  await assert.rejects(db.call(newbie, 'create_rental', {
    p_offer: offer.id, p_renter_device: newbieDev, p_spec: spec, p_backup: false, p_agreed_rules: null,
  }), /agree to the FastCompute rules first/);
  await assert.rejects(db.call(newbie, 'create_rental', {
    p_offer: store.id, p_renter_device: newbieDev, p_spec: { gb: 1 }, p_backup: false, p_agreed_rules: ' ',
  }), /agree to the FastCompute rules first/);
  const r = await db.call(newbie, 'create_rental', {
    p_offer: offer.id, p_renter_device: newbieDev, p_spec: spec, p_backup: false, p_agreed_rules: '1',
  });
  const g = await db.call(newbie, 'create_rental', {
    p_offer: gpu.id, p_renter_device: newbieDev, p_spec: {}, p_backup: false, p_agreed_rules: null,
  });
  assert.equal((await rental(r.rental_id)).agreed_rules, '1');
  assert.equal((await rental(g.rental_id)).agreed_rules, null);
  assert.equal((await db.call(newbie, 'claim_ad_reward')).ok, true);

  // Proof of who agreed to what and when (people can't read or change these rows themselves).
  const { rows } = await db.query('select kind, version, age_group, client, rental_id from consents where user_id = $1 order by id', [newbie]);
  assert.deepEqual(rows.map((c) => [c.kind, c.version, c.age_group, c.client, c.rental_id]),
    [['terms', '0.1.0', 'minor_with_parent', 'phone', null], ['rules', '1', null, null, r.rental_id]]);
  await assert.rejects(db.call(newbie, '_require_terms', { p_user: newbie }));
  p = await profile(newbie);
  assert.equal(p.age_group, 'minor_with_parent');
});

// ---------------------------------------------------------------------------- v7: host promise, ad-farming bans

test('host promise: needed once to share, recorded every time sharing is turned on', async () => {
  const host = await user('promise-host');
  const dev = await device(host, 'pc-promise');
  const args = { p_device: dev, p_kind: 'minipc', p_cap: { cores: 2, ram_gb: 4, disk_gb: 10 }, p_prices: {}, p_internet: true };
  await assert.rejects(db.call(host, 'upsert_offer', { ...args, p_active: true, p_agreed_host: null }), /agree to the host rules first/);
  assert.equal((await db.call(host, 'upsert_offer', { ...args, p_active: false })).active, false, 'turning off always works');
  assert.equal((await db.call(host, 'upsert_offer', { ...args, p_active: true, p_agreed_host: '1' })).active, true);
  assert.equal((await db.call(host, 'upsert_offer', { ...args, p_active: true, p_agreed_host: null })).active, true,
    'after the promise, the app can share again by itself (restart, new amounts)');
  await db.call(host, 'upsert_offer', { ...args, p_active: true, p_agreed_host: '2' });
  const { rows } = await db.query(`select version, client from consents where user_id = $1 and kind = 'host' order by id`, [host]);
  assert.deepEqual(rows.map((c) => [c.version, c.client]), [['1', 'pc'], ['2', 'pc']]);
});

test('ad farming: claims keep the IP, a ban blocks the account, the 2nd banned account on an IP blocks the IP', async () => {
  const ads = async (uid, ip) => {
    await db.query(`update profiles set next_ad_at = null where id = $1`, [uid]);
    return db.call(uid, 'claim_ad_reward', {}, { 'x-forwarded-for': ip });
  };
  const farmA = await user('farm-a');
  const farmB = await user('farm-b');
  const farmC = await user('farm-c');
  const neighbour = await user('farm-neighbour');
  const host = await user('farm-host');
  const hostDev = await device(host, 'pc-farm-host');
  const farmDev = await device(farmA, 'pc-farm-a');
  const offer = await share(host, hostDev);
  const farmOffer = await share(farmA, farmDev, { cores: 2, ram_gb: 4, disk_gb: 10 });
  const r = await db.call(farmA, 'create_rental', { p_offer: offer.id, p_renter_device: farmDev, p_spec: spec, p_backup: false });

  // Only the last x-forwarded-for entry counts (the app can only add things before it); Cloudflare's header wins.
  await ads(farmA, '6.6.6.6, 10.0.0.7');
  await ads(farmB, '10.0.0.7');
  await ads(farmC, '10.0.0.7');
  await db.query(`update profiles set next_ad_at = null where id = $1`, [neighbour]);
  await db.call(neighbour, 'claim_ad_reward', {}, { 'x-forwarded-for': '10.0.0.9', 'cf-connecting-ip': '10.0.0.8' });
  const ip = async (uid) => (await db.query('select host(ip) as ip from ad_claims where user_id = $1', [uid])).rows.map((x) => x.ip);
  assert.deepEqual(await ip(farmA), ['10.0.0.7']);
  assert.deepEqual(await ip(neighbour), ['10.0.0.8']);
  const report = await db.query('select host(ip) as h, accounts, ip_blocked from admin_ad_farm_report(7)');
  const row = report.rows.find((x) => x.h === '10.0.0.7');
  assert.equal(Number(row.accounts), 3);
  assert.equal(row.ip_blocked, 'no');

  // Apps can't call the admin tools.
  await assert.rejects(db.call(host, 'admin_ban_account', { p_who: 'farm-a@local.test' }), /unknown function/);

  // 1st banned account: that account can't use anything; its rentals end and its shares stop. The IP still works.
  const ban1 = (await db.query(`select admin_ban_account('farm-a@local.test') as j`)).rows[0].j;
  assert.deepEqual([ban1.ips_counted, ban1.ips_blocked], [1, 0]);
  await assert.rejects(db.call(farmA, 'device_sync', { p_device: farmDev }), /This Google account is banned from FastCompute for ad farming.*Support\.FastCompute@gmail\.com/);
  assert.equal((await rental(r.rental_id)).end_reason, 'account_banned');
  assert.equal((await db.query('select active from offers where id = $1', [farmOffer.id])).rows[0].active, false);
  assert.ok(await db.call(neighbour, 'ensure_profile', {}, { 'x-forwarded-for': '10.0.0.7' }), 'one offence does not block the IP');
  const again = (await db.query(`select admin_ban_account('farm-a@local.test') as j`)).rows[0].j;
  assert.equal(again.ips_counted, 0, 'banning the same account twice counts nothing');

  // 2nd banned account on that IP: the IP is blocked for 90 days for everyone; other IPs still work.
  assert.equal((await db.query(`select admin_ban_account('farm-b@local.test') as j`)).rows[0].j.ips_blocked, 1);
  await assert.rejects(db.call(neighbour, 'ensure_profile', {}, { 'x-forwarded-for': '10.0.0.7' }),
    /FastCompute is blocked on this internet connection until \d\d \w{3} \d{4} because of ad farming/);
  assert.ok(await db.call(neighbour, 'ensure_profile', {}, { 'x-forwarded-for': '10.0.0.9' }));
  const b = (await db.query(`select offences, permanent, blocked_until > now() + interval '89 days' as long from ip_bans where ip = '10.0.0.7'`)).rows[0];
  assert.deepEqual([b.offences, b.permanent, b.long], [2, false, true]);

  // Doing it again from that IP: blocked for good.
  await db.query(`select admin_ban_account('farm-c@local.test')`);
  await assert.rejects(db.call(neighbour, 'ensure_profile', {}, { 'x-forwarded-for': '10.0.0.7' }),
    /blocked on this internet connection permanently because of ad farming/);

  // Undo (a mistake): the IP and the account work again.
  await db.query(`select admin_unban_ip('10.0.0.7')`);
  assert.ok(await db.call(neighbour, 'ensure_profile', {}, { 'x-forwarded-for': '10.0.0.7' }));
  await db.query(`select admin_unban_account('farm-a@local.test')`);
  assert.ok(await db.call(farmA, 'device_sync', { p_device: farmDev }));
  await db.query(`select admin_ban_account('farm-c@local.test', 'hosting illegal content')`);
  await assert.rejects(db.call(farmC, 'ensure_profile'), /banned from FastCompute for hosting illegal content/);
});

// ---------------------------------------------------------------------------- v8: app versions, Help

test('app versions (V0.0.2.1 release): V0.0.1.7 and newer can sign in, older apps are out of support', async () => {
  const info = await db.call(null, 'hub_info');
  assert.equal(info.hub, 15);
  assert.equal(info.latest, APP_VERSION);
  assert.equal(info.min, '0.0.1.7');
  assert.equal(info.active_min, '0.0.2.0', 'V0.0.1.7 to V0.0.1.9 are view only');
  assert.match(info.download, /^https:\/\/github\.com\/Ishaanplaysz\/FastCompute\/releases\/latest$/);
  assert.equal(info.support, 'Support.FastCompute@gmail.com');
  await assert.rejects(db.call(null, 'ensure_profile'), /not signed in/, 'only hub_info works signed out');

  const u = await user('versions');
  const as = (v) => db.call(u, 'ensure_profile', {}, { 'x-fastcompute-version': v === undefined ? null : v });
  for (const ok of ['0.0.1.7', '0.0.1.8', '0.0.1.9', '0.0.2.0', 'V0.0.2.0', '0.0.2', '0.0.2.1']) assert.ok(await as(ok), `${ok} works`);
  await assert.rejects(as('0.0.1.6'), /\(V0\.0\.1\.6\) is out of support\. Please update to the newest version \(V0\.0\.2\.1\)/);
  await assert.rejects(as('0.0.1.2'), /This version of FastCompute \(V0\.0\.1\.2\) is out of support\. Please update to the newest version \(V0\.0\.2\.1\)/);
  await assert.rejects(as('0.0.0.9'), /out of support/);
  // Apps that don't say their version (or say nonsense) count as 0.0.1.3: out of support since V0.0.1.6.
  await assert.rejects(as(undefined), /\(V0\.0\.1\.3\) is out of support.*releases\/latest/);
  await assert.rejects(as('0.0.1.3'), /out of support/);
  await assert.rejects(as('not-a-version'), /out of support/);

  // A hub that serves only one series (min_app 0.0.2.0) puts V0.0.1.9 out of support.
  const { rows: [m] } = await db.query('select min_app from hub_meta where id = 1');
  await db.query(`update hub_meta set min_app = '0.0.2.0'`);
  try {
    await assert.rejects(as('0.0.1.9'), /\(V0\.0\.1\.9\) is out of support\. Please update to the newest version \(V0\.0\.2\.1\)/);
    assert.ok(await as('0.0.2.0'));
    assert.ok(await as('0.0.2.1'));
  } finally {
    await db.query('update hub_meta set min_app = $1', [m.min_app]);
  }
});
test('Help: problem reports and user reports get a ticket number; the reporter never learns who it was', async () => {
  const host = await user('help-host');
  const hostDev = await device(host, 'pc-help-host');
  const offer = await share(host, hostDev);
  const renter = await user('help-renter');
  const renterDev = await device(renter, 'pc-help-renter');
  const r = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: false });
  const stranger = await user('help-stranger');

  await assert.rejects(db.call(renter, 'submit_ticket', { p_kind: 'problem', p_text: ' ' }), /a few words/);
  const t = await db.call(renter, 'submit_ticket', { p_kind: 'problem', p_text: 'My PC did not start', p_logs: 'line 1', p_platform: 'pc' },
    { 'x-fastcompute-version': '0.0.2.1' });
  assert.match(t.ticket, /^FC-\d{6}$/);
  const report = await db.call(renter, 'submit_ticket', { p_kind: 'report', p_text: '', p_rental: r.rental_id, p_reason: 'rude' });
  assert.deepEqual(Object.keys(report), ['ticket'], 'only the ticket number comes back');
  const back = await db.call(host, 'submit_ticket', { p_kind: 'report', p_text: 'mining', p_rental: r.rental_id, p_reason: 'mining' });
  await assert.rejects(db.call(stranger, 'submit_ticket', { p_kind: 'report', p_text: 'x', p_rental: r.rental_id, p_reason: 'rude' }), /unknown rental/);
  await assert.rejects(db.call(renter, 'submit_ticket', { p_kind: 'report', p_text: 'x', p_rental: r.rental_id, p_reason: 'boring' }), /bad report reason/);

  const rows = (await db.query('select code, kind, reason, reported_user, app_version, platform, logs from support_tickets where user_id in ($1, $2) order by id', [renter, host])).rows;
  assert.deepEqual(rows.map((x) => [x.code, x.kind, x.reason, x.reported_user, x.app_version, x.platform, x.logs]), [
    [t.ticket, 'problem', null, null, '0.0.2.1', 'pc', 'line 1'],
    [report.ticket, 'report', 'rude', host, APP_VERSION, '', null],
    [back.ticket, 'report', 'mining', renter, APP_VERSION, '', null],
  ]);
  for (let i = 0; i < 3; i++) await db.call(renter, 'submit_ticket', { p_kind: 'problem', p_text: `again ${i}` });
  await assert.rejects(db.call(renter, 'submit_ticket', { p_kind: 'problem', p_text: 'one more' }), /5 reports in the last hour/);
});

// ---------------------------------------------------------------------------- v9: rewarded-ad safety

// Earlier paid ads, given as seconds ago (the hub only counts them; the 5-minute wait is reset so the next claim runs).
async function pastAds(uid, secondsAgo, ip = null) {
  for (const s of secondsAgo) {
    await db.query(`insert into ad_claims (user_id, ip, created_at) values ($1, $2::inet, now() - make_interval(secs => $3))`, [uid, ip, s]);
  }
  await db.query('update profiles set next_ad_at = null where id = $1', [uid]);
}

// The v9 ad rules (at most 35 ads in 3 hours) stay for apps before V0.0.2.0; these tests are such an app (let in again
// for each test: V0.0.1.9 is out of support since V0.0.2.0). v14's
// rules for newer apps (no limit, "Still here?") are tested further down.
const V9_ADS_APP = { 'x-fastcompute-version': '0.0.1.9' };

// n earlier ads inside the last 3 hours with uneven gaps, like a person (290 s apart, give or take a minute).
const humanAds = (n) => Array.from({ length: n }, (_, i) => (i + 1) * 290 + (i % 7) * 13);

const claimAd = (uid, ip = '10.20.0.1') => db.call(uid, 'claim_ad_reward', {}, { ...V9_ADS_APP, 'x-forwarded-for': ip });

async function adProfile(uid) {
  const { rows } = await db.query(`select ad_strikes, ad_ban_until, ban_until, banned_at, ban_reason, next_ad_at, ip_offence_counted
                                   from profiles where id = $1`, [uid]);
  return rows[0];
}

const secondsUntil = (iso) => (new Date(iso) - Date.now()) / 1000;

test('ad safety: 5 minutes between ads, and every answer has a status (older apps still get their fields)', async (t) => {
  await allowOldApps(t); // (V0.0.1.9 is out of support since V0.0.2.0; the hub still has its ad rules)
  const u = await user('ads-basic');
  const first = await claimAd(u);
  assert.equal(first.status, 'allowed');
  assert.equal(first.ok, true);
  assert.equal(first.reward_micro, 50 * CREDIT);
  assert.equal(first.credits_micro, 250 * CREDIT);
  assert.ok(first.retry_after_seconds > 295 && first.retry_after_seconds <= 300);
  assert.deepEqual([first.window_limit, first.window_hours, first.cooldown_seconds, first.ads_in_window, first.strikes], [35, 3, 300, 1, 0]);

  const again = await claimAd(u);
  assert.equal(again.status, 'cooldown_active');
  assert.equal(again.ok, false, 'older apps read ok');
  assert.equal(again.reward_micro, 0);
  assert.ok(secondsUntil(again.next_ad_at) > 290, 'older apps count down to next_ad_at');
  assert.ok(again.retry_after_seconds > 290 && again.retry_after_seconds <= 300);
  assert.match(again.notice, /5 minutes/);
  assert.equal(await credits(u), 250 * CREDIT, 'waiting pays nothing');

  // ad_status: the same answer without claiming; the profile carries it too.
  const s = await db.call(u, 'ad_status', {}, V9_ADS_APP);
  assert.equal(s.status, 'cooldown_active');
  const p = await db.call(u, 'ensure_profile', {}, V9_ADS_APP);
  assert.equal(p.ad.status, 'cooldown_active');
  assert.ok(secondsUntil(p.next_ad_at) > 290);
  await db.query(`update profiles set next_ad_at = null where id = $1`, [u]);
  assert.equal((await db.call(u, 'ad_status', {}, V9_ADS_APP)).status, 'allowed');
  assert.equal((await db.call(u, 'ensure_profile', {}, V9_ADS_APP)).next_ad_at, null);
});

test('ad safety: people who really use FastCompute watch 35 ads in 3 hours, then wait (no strike)', async (t) => {
  await allowOldApps(t); // (V0.0.1.9 is out of support since V0.0.2.0; the hub still has its ad rules)
  const u = await user('ads-real');
  await device(u, 'pc-ads-real'); // the PC app is open: real use
  await pastAds(u, humanAds(34));
  const n35 = await claimAd(u);
  assert.equal(n35.status, 'allowed');
  assert.equal(n35.ads_in_window, 35);
  assert.equal(n35.notice, null, 'no warning for people who use FastCompute');

  await db.query(`update profiles set next_ad_at = null where id = $1`, [u]);
  const n36 = await claimAd(u);
  assert.equal(n36.status, 'limit_reached');
  assert.equal(n36.ok, false);
  assert.match(n36.notice, /35 ads in 3 hours/);
  // The oldest of the 35 is about 9925 s old: room again in about 875 s.
  assert.ok(n36.retry_after_seconds > 850 && n36.retry_after_seconds < 900, `retry ${n36.retry_after_seconds}`);
  assert.equal((await db.call(u, 'ad_status', {}, V9_ADS_APP)).status, 'limit_reached');
  assert.equal(await credits(u), 250 * CREDIT, 'only the 35th ad paid');
  assert.equal((await adProfile(u)).ad_strikes, 0);
});

test('ad safety: 35 ads in 3 hours with no real use is strike 1: ads pause for 6 hours', async (t) => {
  await allowOldApps(t); // (V0.0.1.9 is out of support since V0.0.2.0; the hub still has its ad rules)
  const u = await user('ads-bot');
  await pastAds(u, humanAds(33));
  const n34 = await claimAd(u, '10.20.0.2');
  assert.equal(n34.status, 'allowed');
  assert.match(n34.notice, /take a break/, 'a warning before the limit for people who only watch ads');

  await db.query(`update profiles set next_ad_at = null where id = $1`, [u]);
  assert.match((await db.call(u, 'ad_status', {}, V9_ADS_APP)).notice, /take a break/);
  const hit = await claimAd(u, '10.20.0.2');
  assert.equal(hit.status, 'banned_6h');
  assert.equal(hit.ok, false);
  assert.match(hit.notice, /bot or auto-clicker/);
  assert.match(hit.notice, /6 hours/);
  const left = secondsUntil(hit.ban_expires_at);
  assert.ok(left > 6 * 3600 - 60 && left <= 6 * 3600, `ban ends in ${left} s`);
  assert.ok(Math.abs(hit.retry_after_seconds - left) < 5);
  assert.equal(hit.strikes, 1);
  assert.equal(await credits(u), 250 * CREDIT, 'the claim that hit the limit is not paid; earlier ones are kept');
  const { rows } = await db.query(`select kind, level, reason, ads_in_window, host(ip) as ip from ad_strikes where user_id = $1`, [u]);
  assert.deepEqual(rows, [{ kind: 'strike', level: 1, reason: 'volume', ads_in_window: 34, ip: '10.20.0.2' }]);

  // During the pause: ads answer banned_6h, everything else still works.
  assert.equal((await claimAd(u)).status, 'banned_6h');
  assert.equal((await db.call(u, 'ad_status', {}, V9_ADS_APP)).status, 'banned_6h');
  assert.ok(await db.call(u, 'ensure_profile', {}, V9_ADS_APP));
  assert.equal(await credits(u), 250 * CREDIT);
});

test('ad safety: strike 2 blocks the account for 90 days, strike 3 for good, and the IP rule counts them', async (t) => {
  await allowOldApps(t); // (V0.0.1.9 is out of support since V0.0.2.0; the hub still has its ad rules)
  const host = await user('ads-host');
  const hostDev = await device(host, 'pc-ads-host');
  const offer = await share(host, hostDev);
  const strikeOneEndedAnHourAgo = (uid) => db.query(`update profiles set ad_strikes = 1, ad_last_strike_at = now() - interval '7 hours',
      ad_strike_ends_at = now() - interval '1 hour', ad_ban_until = now() - interval '1 hour' where id = $1`, [uid]);

  // a renter who also farms ads (renting long ago does not count as real use any more)
  const a = await user('ads-repeat-a');
  const aDev = await device(a, 'pc-ads-a');
  const r = await db.call(a, 'create_rental', { p_offer: offer.id, p_renter_device: aDev, p_spec: spec, p_backup: false });
  await db.query(`update rentals set created_at = now() - interval '8 days' where id = $1`, [r.rental_id]);
  await db.query(`update devices set last_seen = now() - interval '8 days' where id = $1`, [aDev]);
  await db.query(`update ledger set created_at = now() - interval '8 days' where user_id = $1`, [a]);
  await strikeOneEndedAnHourAgo(a);
  await pastAds(a, humanAds(34), '10.9.9.9');
  const s2 = await claimAd(a, '10.9.9.9');
  assert.equal(s2.status, 'banned_90d');
  const left = secondsUntil(s2.ban_expires_at);
  assert.ok(left > 89.9 * 86400 && left <= 90 * 86400);
  assert.match(s2.notice, /blocked from FastCompute until \d\d \w{3} \d{4} because of using a bot or auto-clicker for ads/);
  await assert.rejects(db.call(a, 'ensure_profile', {}, V9_ADS_APP),
    /This Google account is banned from FastCompute until \d\d \w{3} \d{4} for using a bot or auto-clicker for ads\..*Support\.FastCompute@gmail\.com/);
  assert.equal((await db.call(a, 'ad_status', {}, V9_ADS_APP)).status, 'banned_90d', 'ad answers say so instead of failing');
  assert.equal((await rental(r.rental_id)).end_reason, 'account_banned', 'a blocked account stops renting');
  assert.equal((await adProfile(a)).ip_offence_counted, true);
  assert.equal((await db.query(`select offences from ip_bans where ip = '10.9.9.9'`)).rows[0].offences, 1);

  // A 2nd blocked account on that IP blocks the IP for 90 days (like an ad-farming ban).
  const b = await user('ads-repeat-b');
  await strikeOneEndedAnHourAgo(b);
  await pastAds(b, humanAds(34), '10.9.9.9');
  assert.equal((await claimAd(b, '10.9.9.9')).status, 'banned_90d');
  const neighbour = await user('ads-neighbour');
  await assert.rejects(db.call(neighbour, 'ensure_profile', {}, { ...V9_ADS_APP, 'x-forwarded-for': '10.9.9.9' }),
    /FastCompute is blocked on this internet connection until \d\d \w{3} \d{4} because of ad farming/);
  assert.ok(await db.call(neighbour, 'ensure_profile', {}, { ...V9_ADS_APP, 'x-forwarded-for': '10.9.9.10' }));

  // After the 90 days, doing it again within 24 hours: blocked for good. Credits already given stay.
  const before = await credits(a);
  await db.query(`update profiles set ban_until = now() - interval '1 hour', ad_strike_ends_at = now() - interval '1 hour' where id = $1`, [a]);
  await db.query(`delete from ad_claims where user_id = $1`, [a]);
  await pastAds(a, humanAds(34), '10.9.9.11');
  const s3 = await claimAd(a, '10.9.9.11');
  assert.equal(s3.status, 'banned_permanent');
  assert.equal(s3.ban_expires_at, null);
  assert.equal(s3.retry_after_seconds, null);
  assert.match(s3.notice, /blocked from FastCompute for good because of using a bot or auto-clicker for ads/);
  await assert.rejects(db.call(a, 'ensure_profile', {}, V9_ADS_APP), /banned from FastCompute for using a bot or auto-clicker for ads/);
  assert.equal(await credits(a), before);
  const levels = (await db.query(`select level from ad_strikes where user_id = $1 order by id`, [a])).rows.map((x) => x.level);
  assert.deepEqual(levels, [2, 3]);
  assert.equal((await db.query(`select offences from ip_bans where ip = '10.9.9.11'`)).rows.length, 0, 'an account counts toward IP blocks once');
});

test('ad safety: forgiven once more than 24 hours after a strike, and forgotten 30 days after it ended', async (t) => {
  await allowOldApps(t); // (V0.0.1.9 is out of support since V0.0.2.0; the hub still has its ad rules)
  const u = await user('ads-forgive');
  await db.query(`update profiles set ad_strikes = 1, ad_last_strike_at = now() - interval '2 days',
      ad_strike_ends_at = now() - interval '42 hours', ad_ban_until = now() - interval '42 hours' where id = $1`, [u]);
  await pastAds(u, humanAds(34));
  const warn = await claimAd(u);
  assert.equal(warn.status, 'warning');
  assert.match(warn.notice, /only a warning/);
  assert.ok(warn.retry_after_seconds >= 300, 'no ads until the 3 hours have room again');
  assert.equal((await adProfile(u)).ad_strikes, 1, 'a warning is not a strike');
  assert.equal(await credits(u), 200 * CREDIT);
  assert.equal((await claimAd(u)).status, 'cooldown_active', 'trying again right away just waits');

  // The one warning is used up: the next repeat is strike 2.
  await db.query(`update profiles set next_ad_at = null where id = $1`, [u]);
  assert.equal((await claimAd(u)).status, 'banned_90d');
  const kinds = (await db.query(`select kind || ':' || level as k from ad_strikes where user_id = $1 order by id`, [u])).rows.map((x) => x.k);
  assert.deepEqual(kinds, ['warning:0', 'strike:2']);

  // Strikes are forgotten 30 days after the last block ended: the next one is a 1st strike again.
  const v = await user('ads-forgotten');
  await db.query(`update profiles set ad_strikes = 2, ad_last_strike_at = now() - interval '130 days',
      ad_strike_ends_at = now() - interval '40 days', ban_until = now() - interval '40 days' where id = $1`, [v]);
  await pastAds(v, humanAds(34));
  const again = await claimAd(v);
  assert.equal(again.status, 'banned_6h');
  assert.equal((await adProfile(v)).ad_strikes, 1);
});

test('ad safety: 12 ads in a row with almost exactly the same gaps look like a script, even below the limit', async (t) => {
  await allowOldApps(t); // (V0.0.1.9 is out of support since V0.0.2.0; the hub still has its ad rules)
  const bot = await user('ads-script');
  await device(bot, 'pc-ads-script'); // even with real use
  await pastAds(bot, Array.from({ length: 11 }, (_, i) => 300.4 * (i + 1)));
  const flagged = await claimAd(bot);
  assert.equal(flagged.status, 'banned_6h');
  assert.equal((await db.query(`select reason from ad_strikes where user_id = $1`, [bot])).rows[0].reason, 'timing');

  // a script that waits 7 minutes each time
  const slow = await user('ads-script-slow');
  await pastAds(slow, Array.from({ length: 11 }, (_, i) => 421 * (i + 1)));
  assert.equal((await claimAd(slow)).status, 'banned_6h');

  const person = await user('ads-person');
  await pastAds(person, [313, 640, 951, 1290, 1601, 1934, 2240, 2575, 2890, 3222, 3540]);
  assert.equal((await claimAd(person)).status, 'allowed', 'real ads are never that even');
  // 11 even gaps are not enough: only 11 earlier ads since the last strike count
  const few = await user('ads-few');
  await pastAds(few, Array.from({ length: 10 }, (_, i) => 300 * (i + 1)));
  assert.equal((await claimAd(few)).status, 'allowed');
});

test('ad safety: AdMob verified rewards pay once each; with SSV on, the app claim only checks', async (t) => {
  await allowOldApps(t); // (V0.0.1.9 is out of support since V0.0.2.0; the hub still has its ad rules)
  const u = await user('ads-ssv');
  await db.call(u, 'ad_status', {}, { ...V9_ADS_APP, 'x-forwarded-for': '10.7.7.7' }); // remembers the app's IP
  const ssv = async (tx, who = u) => (await db.query(`select ssv_ad_reward($1, $2, 'unit-1') as j`, [tx, who])).rows[0].j;
  const paid = await ssv('tx-1');
  assert.equal(paid.status, 'allowed');
  assert.equal(await credits(u), 250 * CREDIT);
  assert.deepEqual((await db.query(`select source, host(ip) as ip from ad_claims where user_id = $1`, [u])).rows, [{ source: 'ssv', ip: '10.7.7.7' }]);
  assert.equal((await ssv('tx-1')).status, 'duplicate');
  assert.equal((await ssv('tx-2')).status, 'cooldown_active', 'the same rules apply');
  assert.equal(await credits(u), 250 * CREDIT);
  assert.equal((await ssv('tx-3', crypto.randomUUID())).status, 'unknown_user');
  await assert.rejects(db.call(u, 'ssv_ad_reward', { p_transaction: 'tx-4', p_user: u }), /unknown function/, 'apps cannot pay themselves');
  const { rows } = await db.query(`select transaction_id, status from ad_ssv_rewards where transaction_id like 'tx-%' order by transaction_id`);
  assert.deepEqual(rows.map((x) => `${x.transaction_id}:${x.status}`), ['tx-1:allowed', 'tx-2:cooldown_active', 'tx-3:unknown_user']);

  await db.query('update hub_meta set ads_ssv = true');
  try {
    const w = await user('ads-ssv-on');
    const pending = await claimAd(w);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.ok, false);
    assert.equal(pending.ssv, true);
    assert.equal(await credits(w), 200 * CREDIT, "the app's own claim pays nothing in SSV mode");
    assert.equal((await ssv('tx-5', w)).status, 'allowed');
    assert.equal(await credits(w), 250 * CREDIT);
  } finally {
    await db.query('update hub_meta set ads_ssv = false');
  }
});

test('ad safety: admin tools list strikes, clear them, and unbanning lifts a 90-day block', async (t) => {
  await allowOldApps(t); // (V0.0.1.9 is out of support since V0.0.2.0; the hub still has its ad rules)
  const u = await user('ads-admin');
  await pastAds(u, humanAds(34));
  assert.equal((await claimAd(u)).status, 'banned_6h');
  const list = (await db.query(`select account, kind, level, reason, strikes_now from admin_ad_strikes(30) where account = 'ads-admin@local.test'`)).rows;
  assert.deepEqual(list, [{ account: 'ads-admin@local.test', kind: 'strike', level: 1, reason: 'volume', strikes_now: 1 }]);
  await assert.rejects(db.call(u, 'admin_clear_ad_strikes', { p_who: 'ads-admin@local.test' }), /unknown function/);
  await db.query(`select admin_clear_ad_strikes('ads-admin@local.test')`);
  await db.query(`delete from ad_claims where user_id = $1`, [u]);
  assert.equal((await db.call(u, 'ad_status', {}, V9_ADS_APP)).status, 'allowed');
  assert.equal((await adProfile(u)).ad_strikes, 0);

  const v = await user('ads-admin-90');
  await db.query(`update profiles set ad_strikes = 1, ad_last_strike_at = now() - interval '7 hours',
      ad_strike_ends_at = now() - interval '1 hour', ad_ban_until = now() - interval '1 hour' where id = $1`, [v]);
  await pastAds(v, humanAds(34));
  assert.equal((await claimAd(v)).status, 'banned_90d');
  await db.query(`select admin_unban_account('ads-admin-90@local.test')`);
  assert.ok(await db.call(v, 'ensure_profile', {}, V9_ADS_APP));
  assert.equal((await adProfile(v)).ad_strikes, 0);
});

// ---------------------------------------------------------------------------- v10: price limits, storage paid once, usernames

// Apps from V0.0.1.7 know the price limits and storage paid per GB; older apps (friends' V0.0.1.6 test builds, V0.0.1.4)
// don't. (V0.0.2.0 knows them too.)
const NEW_APP = { 'x-fastcompute-version': APP_VERSION };
const OLD_APP = { 'x-fastcompute-version': '0.0.1.6' };

// Apps older than V0.0.1.7 are out of support since V0.0.1.8. The hub still has their rules, so these tests let them
// in again for the length of the test (v15: and let them rent, share and earn from ads: no active_min_app).
async function allowOldApps(t) {
  const { rows: [m] } = await db.query('select min_app, active_min_app from hub_meta where id = 1');
  await db.query(`update hub_meta set min_app = '0.0.1.4', active_min_app = null where id = 1`);
  t.after(() => db.query('update hub_meta set min_app = $1, active_min_app = $2 where id = 1', [m.min_app, m.active_min_app]));
}

test('v10 prices: 100 credits is the most; more is refused in plain words, older apps are lowered to it', async (t) => {
  await allowOldApps(t);
  const host = await user('cap-host');
  const hostDev = await device(host, 'pc-cap-host');
  const caps = { minipc: { cores: 2, ram_gb: 4, disk_gb: 10 }, gpu: { slots: 1 }, storage: { gb: 10 } };
  const up = (kind, prices, headers = NEW_APP) => db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: kind, p_active: true, p_cap: caps[kind], p_prices: prices, p_internet: true,
  }, headers);
  const most = 100 * CREDIT;
  for (const [kind, key] of [['minipc', 'cpu_core_h'], ['minipc', 'ram_gb_h'], ['minipc', 'disk_gb_day'], ['minipc', 'net_gb'],
    ['gpu', 'gpu_min'], ['storage', 'gb']]) {
    await assert.rejects(up(kind, { [key]: most + 1 }), /That price is too high\. The most is 100 credits\./, key);
    assert.equal((await up(kind, { [key]: most })).prices[key], most, `${key}: 100 credits is fine`);
  }
  for (const old of [OLD_APP, { 'x-fastcompute-version': '0.0.1.4' }]) {
    assert.equal((await up('minipc', { cpu_core_h: 500 * CREDIT }, old)).prices.cpu_core_h, most, 'an older app is lowered, not refused');
    assert.equal((await up('gpu', { gpu_min: 101 * CREDIT }, old)).prices.gpu_min, most);
  }
  await assert.rejects(up('minipc', { cpu_core_h: -1 }), /price cpu_core_h out of range/);
  const off = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'minipc', p_active: false, p_cap: caps.minipc, p_prices: { cpu_core_h: 500 * CREDIT }, p_internet: true,
  }, NEW_APP);
  assert.deepEqual([off.active, off.prices.cpu_core_h], [false, most], 'turning a share off always works (the price is lowered)');
});

test('v10 storage: priced per GB and paid once when it starts, never per day; older apps send and see gb_day', async (t) => {
  await allowOldApps(t);
  const host = await user('store-host');
  const hostDev = await device(host, 'pc-store-host');
  const store = (prices, headers = NEW_APP) => db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'storage', p_active: true, p_cap: { gb: 100 }, p_prices: prices, p_internet: true,
  }, headers);
  // Older apps send a price per GB-day: 10 days of it is the price per GB (at most 100 credits).
  assert.deepEqual((await store({ gb_day: 300000 }, OLD_APP)).prices, { gb: 3 * CREDIT, gb_day: 300000 });
  assert.deepEqual((await store({ gb_day: 50 * CREDIT }, { 'x-fastcompute-version': '0.0.1.4' })).prices,
    { gb: 100 * CREDIT, gb_day: 10 * CREDIT });
  assert.deepEqual((await store({})).prices, { gb: 2 * CREDIT, gb_day: 200000 }, '2 credits per GB unless the host says');
  const offer = await store({ gb: 3 * CREDIT, gb_day: 1 });
  assert.deepEqual(offer.prices, { gb: 3 * CREDIT, gb_day: 300000 }, 'gb wins; gb_day is always gb / 10');
  const synced = (await db.call(host, 'device_sync', { p_device: hostDev })).offers.find((o) => o.id === offer.id);
  assert.deepEqual(synced.prices, { gb: 3 * CREDIT, gb_day: 300000 });

  const renter = await user('store-renter');
  const renterDev = await device(renter, 'pc-store-renter');
  const listed = (await db.call(renter, 'list_offers', { p_kind: 'storage', p_need: { gb: 10 }, p_limit: 50 }))
    .find((o) => o.offer_id === offer.id);
  assert.deepEqual(listed.prices, { gb: 3 * CREDIT, gb_day: 300000 });
  const rent = (extra = {}) => db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { gb: 10 }, p_backup: false, ...extra,
  });
  await assert.rejects(rent({ p_pay_with: 'cash_hours' }), /Storage is paid with credits only/);
  await db.query('update profiles set credits_micro = $2 where id = $1', [renter, 29 * CREDIT]);
  await assert.rejects(rent(), /not enough credits \(storing 10 GB costs 30 credits\)/);
  assert.deepEqual(await offerUsed(offer.id), { gb: 0 }, 'nothing is held when it fails');

  // 10 GB at 3 credits per GB: 30 credits, paid right away. v15: that pays for 30 days and the host gets its half day
  // by day while it keeps the copy (tests/hub-abuse-rentals.test.js), so nothing yet.
  await db.query('update profiles set credits_micro = $2 where id = $1', [renter, 200 * CREDIT]);
  const r = await rent();
  assert.equal(r.charged_micro, 30 * CREDIT);
  assert.deepEqual(r.prices, { gb: 3 * CREDIT, gb_day: 300000 });
  assert.equal(await credits(renter), 170 * CREDIT);
  assert.equal(await credits(host), 200 * CREDIT);
  assert.deepEqual((await db.call(renter, 'list_ledger', { p_limit: 1 })).map((l) => [l.reason, l.delta_micro, l.rental_id]),
    [['rent', -30 * CREDIT, r.rental_id]]);
  const hosted = (await db.call(host, 'device_sync', { p_device: hostDev })).hosting.find((h) => h.rental_id === r.rental_id);
  assert.equal(hosted.earned_micro, 0);
  assert.deepEqual(hosted.prices, { gb: 3 * CREDIT, gb_day: 300000 });

  // Keeping the files costs nothing more, even with no credits left: the rental keeps going.
  await db.query('update profiles set credits_micro = 0 where id = $1', [renter]);
  for (let i = 0; i < 2; i++) {
    await rewind(r.rental_id, 3600);
    const rep = await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { stored_gb_s: 10 * 3600 } });
    assert.deepEqual([rep.state, rep.earned_micro], ['active', 0]);
  }
  assert.equal(await credits(renter), 0);
  assert.equal(await credits(host), 200 * CREDIT);
  assert.equal(Number((await rental(r.rental_id)).charged_micro), 30 * CREDIT);
});

test('v10 Trust Score: a storage host loses at most 1 per rental for stopping right away, nothing with notice or offline', async () => {
  const host = await user('st-trust-host');
  const hostDev = await device(host, 'pc-st-trust-host');
  const shareStorage = () => db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'storage', p_active: true, p_cap: { gb: 50 }, p_prices: { gb: CREDIT }, p_internet: true,
  }, NEW_APP);
  const offer = await shareStorage();
  const renter = await user('st-trust-renter');
  const renterDev = await device(renter, 'pc-st-trust-renter');
  await db.query('update profiles set trust_storage = 20 where id = $1', [host]);
  const rent = () => db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: { gb: 1 }, p_backup: false });
  const storageTrust = async () => (await profile(host)).trust_storage;

  // Stopping right away: 1 per rental (a mini-PC loses 5).
  const a = await rent();
  const b = await rent();
  for (const x of [a, b]) await db.call(host, 'end_rental', { p_rental: x.rental_id });
  assert.equal((await rental(a.rental_id)).end_reason, 'host_stopped');
  assert.equal(await storageTrust(), 18);

  // Any notice, even 10 minutes: nothing.
  const c = await rent();
  const n = await db.call(host, 'host_give_notice', { p_rental: c.rental_id, p_minutes: 10 });
  assert.deepEqual([n.trust_change, n.moving], [0, false]);
  await timeIsUp(c.rental_id, 10);
  await db.call(host, 'device_sync', { p_device: hostDev });
  assert.equal((await rental(c.rental_id)).end_reason, 'host_left');
  assert.equal(await storageTrust(), 18);

  // Being offline: nothing, even when the rental ends because the host stayed away.
  await shareStorage(); // (the notice stopped the share taking new renters)
  const d = await rent();
  await db.query(`update devices set last_seen = now() - interval '20 minutes' where id = $1`, [hostDev]);
  await db.call(renter, 'check_failover', { p_rental: d.rental_id });
  assert.equal((await rental(d.rental_id)).end_reason, 'host_lost');
  assert.equal(await storageTrust(), 18);
  assert.deepEqual(await trustReasons(host), ['quit_without_notice:-1', 'quit_without_notice:-1']);
});

test('v10 usernames: set, change and clear; nobody else may have it in any capitals; plain-words errors', async () => {
  const ann = await user('name-ann');
  const bob = await user('name-bob');
  const set = (uid, name) => db.call(uid, 'set_public_name', { p_name: name });
  assert.equal((await db.call(ann, 'ensure_profile')).public_name, null, 'off until someone picks one');
  const p = await set(ann, ' Ann_42 ');
  assert.equal(p.public_name, 'Ann_42');
  assert.equal(p.alias, (await db.call(ann, 'ensure_profile')).alias, 'the answer is the profile, like ensure_profile');
  assert.equal((await db.call(ann, 'ensure_profile')).public_name, 'Ann_42');
  for (const taken of ['Ann_42', 'ann_42', 'ANN_42']) await assert.rejects(set(bob, taken), /That username is taken\. Try another one\./, taken);
  for (const bad of ['ab', 'a'.repeat(21), 'has space', 'dash-name', 'Ann.42', 'Zo\u00eb']) {
    await assert.rejects(set(bob, bad), /Use 3 to 20 letters, numbers or _ \(no spaces\)\./, bad);
  }
  for (const fake of ['Host_A7F3', 'host', 'RENTER9C2B', 'Renter_x', 'FastCompute_Help', 'xXfuckXx']) {
    await assert.rejects(set(bob, fake), /Please pick a different username\./, fake);
  }
  assert.equal((await set(ann, 'ann_42')).public_name, 'ann_42', 'other capitals of your own name are fine');
  assert.equal((await set(ann, '')).public_name, null, "'' turns it off");
  assert.equal((await set(bob, 'ANN_42')).public_name, 'ANN_42', 'a name someone let go is free again');
  assert.equal((await set(bob, null)).public_name, null, 'null turns it off too');

  // At most 5 new usernames an hour; sending the same one again or turning it off always works.
  const cy = await user('name-cy');
  for (let i = 1; i <= 5; i++) await set(cy, `cy_${i}`);
  assert.equal((await set(cy, 'cy_5')).public_name, 'cy_5');
  await assert.rejects(set(cy, 'cy_6'), /You changed your username 5 times in the last hour/);
  assert.equal((await set(cy, '')).public_name, null);
});

test('v10 usernames: others see host_name / renter_name next to the IDs (null until set), never accounts or e-mails', async () => {
  const host = await user('named-host');
  const renter = await user('named-renter');
  const stranger = await user('named-stranger');
  const hostDev = await device(host, 'pc-named-host');
  const renterDev = await device(renter, 'pc-named-renter');
  const offer = await share(host, hostDev, { cores: 2, ram_gb: 4, disk_gb: 10 });
  const r = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: false });
  assert.equal(r.host_name, null);
  const names = async () => {
    const market = (await db.call(stranger, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 })).find((o) => o.offer_id === offer.id);
    const feed = await db.call(stranger, 'market_activity', { p_limit: 100 });
    const act = feed.renting.find((x) => x.host === market.host);
    const renting = (await db.call(renter, 'device_sync', { p_device: renterDev })).renting.find((x) => x.rental_id === r.rental_id);
    const hosting = (await db.call(host, 'device_sync', { p_device: hostDev })).hosting.find((x) => x.rental_id === r.rental_id);
    const hostView = (await db.call(host, 'account_overview')).hosting.find((x) => x.rental_id === r.rental_id);
    const renterView = (await db.call(renter, 'account_overview')).renting.find((x) => x.rental_id === r.rental_id);
    assert.match(market.host, /^[0-9A-F]{4,6}$/, 'the IDs stay next to the names');
    assert.match(act.renter, /^[0-9A-F]{4}$/);
    return {
      text: JSON.stringify([market, feed]),
      hostNames: [market.host_name, act.host_name, renting.host_name, renterView.host_name],
      renterNames: [act.renter_name, hosting.renter_name, hostView.renter_name],
    };
  };
  const before = await names();
  assert.deepEqual([...before.hostNames, ...before.renterNames], [null, null, null, null, null, null, null]);

  await db.call(host, 'set_public_name', { p_name: 'Hana_Hosts' });
  await db.call(renter, 'set_public_name', { p_name: 'Rex_Rents' });
  const after = await names();
  assert.deepEqual(after.hostNames, ['Hana_Hosts', 'Hana_Hosts', 'Hana_Hosts', 'Hana_Hosts']);
  assert.deepEqual(after.renterNames, ['Rex_Rents', 'Rex_Rents', 'Rex_Rents']);
  for (const secret of ['named-host', 'named-renter', host, renter, hostDev]) assert.ok(!after.text.includes(secret), `no ${secret}`);

  await db.call(host, 'set_public_name', { p_name: null });
  assert.equal((await names()).hostNames[0], null, 'turned off: only the ID again');
});

test('admin_delete_account: ends the rentals, deletes the account and its data, keeps the other side\'s credits', async () => {
  const leaver = await user('leaver');
  const host = await user('leaver-host');
  const hostDev = await device(host, 'pc-leaver-host');
  const leaverDev = await device(leaver, 'pc-leaver');
  const offer = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, { cpu_core_h: 2 * CREDIT });
  const leaverOffer = await share(leaver, leaverDev, { cores: 2, ram_gb: 4, disk_gb: 10 });
  const r = await db.call(leaver, 'create_rental', { p_offer: offer.id, p_renter_device: leaverDev, p_spec: spec, p_backup: false });
  await rewind(r.rental_id, 60);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 60 } });
  await db.call(leaver, 'set_public_name', { p_name: 'Leaver_1' });
  await db.call(leaver, 'submit_ticket', { p_kind: 'problem', p_text: 'hello' });
  const hostCredits = await credits(host);
  const hostLedger = (await db.query('select count(*)::int as n from ledger where user_id = $1', [host])).rows[0].n;
  assert.ok(hostCredits > 200 * CREDIT, 'the host earned something');

  await assert.rejects(db.call(host, 'admin_delete_account', { p_who: 'leaver@local.test' }), /unknown function/,
    'apps cannot call it');
  const done = (await db.query(`select admin_delete_account('Leaver@local.test') as j`)).rows[0].j;
  assert.deepEqual([done.deleted, done.account, done.email, done.rentals_ended, done.sign_in_deleted],
    [true, leaver, 'leaver@local.test', 1, true]);

  const count = async (sql) => (await db.query(sql, [leaver])).rows[0].n;
  for (const [what, sql] of [
    ['sign-in account', 'select count(*)::int as n from auth.users where id = $1'],
    ['profile', 'select count(*)::int as n from profiles where id = $1'],
    ['devices', 'select count(*)::int as n from devices where owner = $1'],
    ['shares', `select count(*)::int as n from offers where id = '${leaverOffer.id}' or device_id in (select id from devices where owner = $1)`],
    ['rentals', 'select count(*)::int as n from rentals where renter = $1'],
    ['credit history', 'select count(*)::int as n from ledger where user_id = $1'],
    ['Terms agreements', 'select count(*)::int as n from consents where user_id = $1'],
    ['reports', 'select count(*)::int as n from support_tickets where user_id = $1'],
    ['username history', 'select count(*)::int as n from public_name_log where user_id = $1'],
  ]) assert.equal(await count(sql), 0, `${what} deleted`);
  assert.equal(await credits(host), hostCredits, 'the host keeps what it earned');
  assert.equal((await db.query('select count(*)::int as n from ledger where user_id = $1', [host])).rows[0].n, hostLedger,
    'and its credit history');
  assert.deepEqual(await offerUsed(offer.id), { cores: 0, ram_gb: 0, disk_gb: 0 }, 'the host\'s space is free again');
  await assert.rejects(db.query(`select admin_delete_account('leaver@local.test')`), /no account leaver@local.test/);

  // Signing in again later with the same Google account starts a new, empty account. v14: without a new free 200
  // (only a scrambled code of the Google account was kept, never the e-mail), even on a PC that never gave it.
  const { rows: kept14 } = await db.query('select id_hash from deleted_accounts');
  assert.ok(kept14.some((k) => /^[0-9a-f]{64}$/.test(k.id_hash)), 'a scrambled code is kept');
  assert.ok(!JSON.stringify(kept14).includes('leaver'), 'not the e-mail');
  const back = await user('leaver', { pc: 'leaver-new-pc' });
  assert.notEqual(back, leaver);
  assert.equal(await credits(back), 0);
  assert.deepEqual((await profile(back)).gift_note, 'rejoined');

  // Banned or blocked accounts stay until the ban ends (so a ban can't be dodged), unless the admin says so.
  const cheat = await user('leaver-cheat');
  await db.query(`select admin_ban_account('leaver-cheat@local.test', 'hosting illegal content')`);
  const kept = (await db.query(`select admin_delete_account('leaver-cheat@local.test') as j`)).rows[0].j;
  assert.deepEqual([kept.deleted, kept.reason], [false, 'banned for good: hosting illegal content']);
  assert.ok(await profile(cheat), 'still there');
  const blocked = await user('leaver-blocked');
  await db.query(`update profiles set ban_until = now() + interval '90 days' where id = $1`, [blocked]);
  assert.match((await db.query(`select admin_delete_account('leaver-blocked@local.test') as j`)).rows[0].j.reason,
    /^blocked until \d\d \w{3} \d{4}$/);
  const forced = (await db.query(`select admin_delete_account('leaver-cheat@local.test', true) as j`)).rows[0].j;
  assert.equal(forced.deleted, true);
  assert.equal(await profile(cheat), undefined);
});

test('old records are deleted when the Privacy page says: ad IPs and old usernames after 90 days, hub messages after 7', async () => {
  const u = await user('tidy');
  const other = await user('tidy-other');
  await db.query(`insert into ad_claims (user_id, ip, created_at)
                  values ($1, '10.9.9.1', now() - interval '91 days'), ($1, '10.9.9.2', now() - interval '89 days')`, [u]);
  await db.query(`insert into public_name_log (user_id, public_name, created_at)
                  values ($1, 'Old_Name', now() - interval '91 days'), ($1, 'New_Name', now() - interval '89 days')`, [u]);
  await db.query(`insert into inbox (user_id, kind, created_at)
                  values ($1, 'old', now() - interval '8 days'), ($2, 'old', now() - interval '8 days'),
                         ($1, 'new', now() - interval '6 days')`, [u, other]);
  await assert.rejects(db.call(u, '_delete_old_records', {}), /unknown function/, 'apps cannot call it');

  await db.query('select _delete_old_records()');
  assert.deepEqual((await db.query('select host(ip) as ip from ad_claims where user_id = $1', [u])).rows.map((r) => r.ip), ['10.9.9.2']);
  assert.deepEqual((await db.query('select public_name from public_name_log where user_id = $1', [u])).rows.map((r) => r.public_name),
    ['New_Name']);
  assert.deepEqual((await db.query('select kind from inbox where user_id in ($1, $2)', [u, other])).rows.map((r) => r.kind), ['new'],
    'for every account, not only the one whose app asked');
});

// v11 places ("People at the same time"): a whole PC split into equal parts.
const slotShare = (uid, dev, cap, slots, extra = {}) => db.call(uid, 'upsert_offer', {
  p_device: dev, p_kind: 'minipc', p_active: true, p_cap: cap, p_prices: {}, p_internet: true, ...extra,
  ...(slots === undefined ? {} : { p_slots: slots }),
});
const rentSpec = (uid, dev, offerId, s, extra = {}) => db.call(uid, 'create_rental', {
  p_offer: offerId, p_renter_device: dev, p_spec: s, p_backup: false, ...extra,
});
async function slotRenter(name) {
  const uid = await user(name);
  return { uid, dev: await device(uid, `pc-${name}`) };
}

test('slots: a PC split for 2 people takes 2 renters, refuses a 3rd and anything bigger than half', async () => {
  const host = await user('slot-host');
  const hostDev = await device(host, 'pc-slot-host');
  const offer = await slotShare(host, hostDev, { cores: 8, ram_gb: 16, disk_gb: 100 }, 2);
  assert.equal(offer.slots, 2);
  const [a, b, c] = [await slotRenter('slot-a'), await slotRenter('slot-b'), await slotRenter('slot-c')];

  const first = await rentSpec(a.uid, a.dev, offer.id, { cores: 4, ram_gb: 8, disk_gb: 50 });
  assert.equal(first.state, 'starting');
  await assert.rejects(rentSpec(b.uid, b.dev, offer.id, { cores: 5, ram_gb: 1, disk_gb: 1 }),
    /Each person can use at most 4 cores, 8 GB of memory and 50 GB of disk on this PC\./);
  await assert.rejects(rentSpec(b.uid, b.dev, offer.id, { cores: 1, ram_gb: 9, disk_gb: 1 }), /at most 4 cores, 8 GB of memory/);
  await rentSpec(b.uid, b.dev, offer.id, { cores: 4, ram_gb: 8, disk_gb: 50 });
  await assert.rejects(rentSpec(c.uid, c.dev, offer.id, { cores: 1, ram_gb: 1, disk_gb: 1 }),
    /All 2 places on this PC are being used right now\. Try again later or pick another PC\./);

  // A Bonus-hours request waiting for the host holds a place too; a finished rental gives its place back.
  await db.call(a.uid, 'end_rental', { p_rental: first.rental_id });
  await db.query('update profiles set cash_hours_milli = 2000 where id = $1', [c.uid]);
  await db.call(host, 'upsert_offer', { p_device: hostDev, p_kind: 'minipc', p_active: true, p_cap: { cores: 8, ram_gb: 16, disk_gb: 100 },
    p_prices: {}, p_internet: true, p_accept_cash_hours: true });
  assert.equal((await rentSpec(c.uid, c.dev, offer.id, spec, { p_pay_with: 'cash_hours' })).state, 'requested');
  await assert.rejects(rentSpec(a.uid, a.dev, offer.id, spec), /All 2 places/);

  // Split for 1 person: one renter at a time, who may use all of it.
  const solo = await user('slot-solo');
  const soloDev = await device(solo, 'pc-slot-solo');
  const one = await slotShare(solo, soloDev, { cores: 4, ram_gb: 8, disk_gb: 40 }, 1);
  await rentSpec(a.uid, a.dev, one.id, { cores: 4, ram_gb: 8, disk_gb: 40 });
  await assert.rejects(rentSpec(b.uid, b.dev, one.id, spec), /Someone is using this PC right now\. Try again later or pick another PC\./);
});

test('slots: list_offers shows the places and the most per person, and hides a PC whose places are all taken', async () => {
  const host = await user('slot-list-host');
  const hostDev = await device(host, 'pc-slot-list-host');
  const offer = await slotShare(host, hostDev, { cores: 8, ram_gb: 16, disk_gb: 100 }, 2);
  const plain = await user('slot-list-plain');
  const plainOffer = await slotShare(plain, await device(plain, 'pc-slot-list-plain'), { cores: 8, ram_gb: 16, disk_gb: 100 });
  const looker = await slotRenter('slot-list-looker');
  const list = async (need = null) => db.call(looker.uid, 'list_offers', { p_kind: 'minipc', p_need: need, p_limit: 50 });
  const find = async (id, need) => (await list(need)).find((o) => o.offer_id === id);

  const listed = await find(offer.id);
  assert.equal(listed.slots, 2);
  assert.equal(listed.slots_free, 2);
  assert.deepEqual(listed.slot_cap, { cores: 4, ram_gb: 8, disk_gb: 50 });
  assert.deepEqual(listed.available, { cores: 4, ram_gb: 8, disk_gb: 50 }, 'free space is never more than one place');
  assert.equal(await find(offer.id, { cores: 5, ram_gb: 1, disk_gb: 1 }), undefined, 'bigger than one place: not listed');
  assert.ok(await find(offer.id, { cores: 4, ram_gb: 8, disk_gb: 50 }));

  const unsplit = await find(plainOffer.id, { cores: 5, ram_gb: 1, disk_gb: 1 });
  assert.equal(unsplit.slots, null);
  assert.equal(unsplit.slots_free, null);
  assert.equal(unsplit.slot_cap, null);
  assert.deepEqual(unsplit.available, { cores: 8, ram_gb: 16, disk_gb: 100 }, 'not split: like before');

  const r1 = await slotRenter('slot-list-r1');
  await rentSpec(r1.uid, r1.dev, offer.id, { cores: 3, ram_gb: 4, disk_gb: 10 });
  const half = await find(offer.id);
  assert.equal(half.slots_free, 1);
  assert.deepEqual(half.available, { cores: 4, ram_gb: 8, disk_gb: 50 });
  const r2 = await slotRenter('slot-list-r2');
  await rentSpec(r2.uid, r2.dev, offer.id, spec);
  assert.equal(await find(offer.id), undefined, 'all places taken: not listed');
  assert.equal(await find(offer.id, spec), undefined);
});

test('slots: old apps (no p_slots) work like before, and saving again without p_slots keeps the places', async () => {
  const host = await user('slot-old-host');
  const hostDev = await device(host, 'pc-slot-old-host');
  const cap = { cores: 8, ram_gb: 16, disk_gb: 100 };
  const offer = await share(host, hostDev, cap); // what apps before v11 send
  assert.equal(offer.slots, null);
  for (const name of ['slot-old-1', 'slot-old-2', 'slot-old-3']) {
    const r = await slotRenter(name);
    await rentSpec(r.uid, r.dev, offer.id, { cores: 2, ram_gb: 2, disk_gb: 10 }); // any number of people while it fits
  }
  const big = await slotRenter('slot-old-big');
  await rentSpec(big.uid, big.dev, offer.id, { cores: 2, ram_gb: 10, disk_gb: 10 }); // more than half: fine without places

  assert.equal((await slotShare(host, hostDev, cap, 3)).slots, 3);
  assert.equal((await share(host, hostDev, cap)).slots, 3, 'an old app saving again keeps the places');
  assert.equal((await slotShare(host, hostDev, cap, null, { p_active: false })).slots, 3, 'turning it off keeps them too');
  const { rows } = await db.query('select slots from offers where id = $1', [offer.id]);
  assert.equal(rows[0].slots, 3);
  await assert.rejects(slotShare(host, hostDev, cap, 5), /Pick 1, 2, 3 or 4 people\./);
  await assert.rejects(slotShare(host, hostDev, cap, 0), /Pick 1, 2, 3 or 4 people\./);
  const store = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'storage', p_active: true, p_cap: { gb: 20 }, p_prices: {}, p_internet: true, p_slots: 2,
  });
  assert.equal(store.slots, null, 'only whole PCs are split into places');
});

test('slots: a backup copy does not take a place, and a PC without a free place is never picked as the backup', async () => {
  // Big mini-PCs (250 cores) so no other test's share can be the backup. The PCs that must be skipped are the cheapest.
  const big = { cores: 250, ram_gb: 16, disk_gb: 100 };
  const mk = async (name, slots, cpu = CREDIT) => {
    const uid = await user(name);
    const dev = await device(uid, `pc-${name}`);
    return { uid, dev, offer: await slotShare(uid, dev, big, slots, { p_prices: { cpu_core_h: cpu } }) };
  };
  const main = await mk('slot-bk-main');
  const full = await mk('slot-bk-full', 1, 0);
  await mk('slot-bk-small', 2, 0); // one place is 125 cores: too small for this mini-PC
  const free = await mk('slot-bk-free', 1, 5 * CREDIT);
  const filler = await slotRenter('slot-bk-filler');
  await rentSpec(filler.uid, filler.dev, full.offer.id, spec);

  const renter = await slotRenter('slot-bk-renter');
  const r = await rentSpec(renter.uid, renter.dev, main.offer.id, { cores: 200, ram_gb: 1, disk_gb: 1 }, { p_backup: true });
  const row = await rental(r.rental_id);
  assert.equal(row.standby_device, free.dev, 'only the PC with a free place big enough is the backup');
  const looker = await slotRenter('slot-bk-looker');
  const listed = (await db.call(looker.uid, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 }))
    .find((o) => o.offer_id === free.offer.id);
  assert.equal(listed?.slots_free, 1, 'the backup copy does not take its place');
});

// Last: runs setup.sql (the hub update) on this database.
test('v10 upgrade: prices above the limits are lowered, storage gets a price per GB, and running it again changes nothing', async () => {
  const host = await user('v10up-host');
  const hostDev = await device(host, 'pc-v10up-host');
  const pc = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 20 });
  const store = await db.call(host, 'upsert_offer', {
    p_device: hostDev, p_kind: 'storage', p_active: true, p_cap: { gb: 50 }, p_prices: {}, p_internet: true,
  });
  const renter = await user('v10up-renter');
  const renterDev = await device(renter, 'pc-v10up-renter');
  const r = await db.call(renter, 'create_rental', { p_offer: pc.id, p_renter_device: renterDev, p_spec: spec, p_backup: false });
  const s = await db.call(renter, 'create_rental', { p_offer: store.id, p_renter_device: renterDev, p_spec: { gb: 5 }, p_backup: false });
  const done = await db.call(renter, 'create_rental', { p_offer: pc.id, p_renter_device: renterDev, p_spec: spec, p_backup: false });
  await db.call(renter, 'end_rental', { p_rental: done.rental_id });
  // What a v9 hub has: prices up to 1000 credits, and storage priced per GB-day.
  const v9pc = { cpu_core_h: 300 * CREDIT, ram_gb_h: 500000, disk_gb_day: 200000, net_gb: 900 * CREDIT };
  for (const [table, id, prices] of [['offers', pc.id, v9pc], ['rentals', r.rental_id, v9pc], ['rentals', done.rental_id, v9pc],
    ['offers', store.id, { gb_day: 250000 }], ['rentals', s.rental_id, { gb_day: 250000 }]]) {
    await db.query(`update ${table} set prices = $2::jsonb where id = $1`, [id, JSON.stringify(prices)]);
  }

  const setupSql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'setup.sql'), 'utf8');
  const prices = async (table, id) => (await db.query(`select prices from ${table} where id = $1`, [id])).rows[0].prices;
  const lowered = { cpu_core_h: 100 * CREDIT, ram_gb_h: 500000, disk_gb_day: 200000, net_gb: 100 * CREDIT };
  for (const run of [1, 2]) {
    await db.db.exec(setupSql);
    assert.deepEqual(await prices('offers', pc.id), lowered, `run ${run}: the share is lowered to the limits`);
    assert.deepEqual(await prices('rentals', r.rental_id), lowered, 'and so is its running rental');
    assert.deepEqual(await prices('rentals', done.rental_id), v9pc, 'finished rentals stay as they were');
    assert.deepEqual(await prices('offers', store.id), { gb: 2.5 * CREDIT, gb_day: 250000 }, 'storage: 10 days of the old price');
    assert.deepEqual(await prices('rentals', s.rental_id), { gb: 2.5 * CREDIT, gb_day: 250000 });
  }
  assert.equal((await db.call(null, 'hub_info')).hub, 15);
});
// ---------------------------------------------------------------------------- v12: Ubuntu getting ready

test('v12: list_offers says how far a PC is with getting Ubuntu ready (only known words and 0 to 100)', async () => {
  const host = await user('desk-host');
  const hostDev = await device(host, 'pc-desk');
  const offer = await share(host, hostDev);
  const looker = await user('desk-looker');
  await device(looker, 'pc-desk-l');
  const listed = async (info) => {
    await db.call(host, 'device_sync', { p_device: hostDev, p_info: info });
    const list = await db.call(looker, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 });
    const o = list.find((x) => x.offer_id === offer.id);
    return { ready: o.desktop_ready, state: o.desktop_state, pct: o.desktop_pct };
  };
  assert.deepEqual(await listed({ accel: 'tcg', ubuntu_ready: false, ubuntu_state: 'building', ubuntu_pct: 45 }),
    { ready: false, state: 'building', pct: 45 });
  assert.deepEqual(await listed({ accel: 'tcg', ubuntu_ready: true, ubuntu_state: 'ready', ubuntu_pct: 100 }),
    { ready: true, state: 'ready', pct: 100 });
  assert.deepEqual(await listed({ accel: 'tcg', ubuntu_state: 'hacked', ubuntu_pct: 'abc' }), { ready: false, state: null, pct: null },
    'anything else is not shown (and does not break the list)');
  assert.deepEqual(await listed({ accel: 'tcg', ubuntu_state: 'building', ubuntu_pct: 250 }), { ready: false, state: 'building', pct: 100 });
  assert.deepEqual(await listed({ accel: 'tcg', ubuntu_ready: true }), { ready: true, state: null, pct: null }, 'an older app says only ready');
});
test('v13: list_offers says how far a PC is with the newer Ubuntus (26.04, 26.10), only known names, words and 0 to 100', async () => {
  const host = await user('desk13-host');
  const hostDev = await device(host, 'pc-desk13');
  const offer = await share(host, hostDev);
  const looker = await user('desk13-looker');
  await device(looker, 'pc-desk13-l');
  const listed = async (info) => {
    await db.call(host, 'device_sync', { p_device: hostDev, p_info: info });
    const list = await db.call(looker, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 });
    return list.find((x) => x.offer_id === offer.id).desktops;
  };
  assert.deepEqual(await listed({
    accel: 'tcg', ubuntu_state: 'ready', ubuntu2604_state: 'building', ubuntu2604_pct: 42, ubuntu2610_state: 'idle', ubuntu2610_pct: 0,
  }), { ubuntu2604: { state: 'building', pct: 42 }, ubuntu2610: { state: 'idle', pct: 0 } });
  assert.deepEqual(await listed({ accel: 'tcg', ubuntu2604_state: 'ready', ubuntu2604_pct: 900, ubuntu2610_state: 'hacked', ubuntu99_state: 'ready' }),
    { ubuntu2604: { state: 'ready', pct: 100 } }, 'unknown words and names are left out, numbers stay 0 to 100');
  assert.deepEqual(await listed({ accel: 'tcg', ubuntu2604_state: 'ready', ubuntu2604_pct: 'abc' }), { ubuntu2604: { state: 'ready', pct: null } });
  assert.deepEqual(await listed({ accel: 'tcg', ubuntu_ready: true }), {}, 'an older app says nothing about them');
});
test('v12: a host before V0.0.1.9 rents out at most 15 cores (its mini-PCs crash with 16+), newer hosts any number', async (t) => {
  await allowOldApps(t); // V0.0.1.8 is out of support since V0.0.2.0
  const OLD = { 'x-fastcompute-version': '0.0.1.8' };
  const oldHost = await user('cores-old-host');
  const oldDev = await device(oldHost, 'pc-cores-old');
  await db.call(oldHost, 'device_sync', { p_device: oldDev, p_info: { accel: 'whpx' } }, OLD);
  const oldOffer = await share(oldHost, oldDev, { cores: 20, ram_gb: 16, disk_gb: 100 });
  const newHost = await user('cores-new-host');
  const newDev = await device(newHost, 'pc-cores-new'); // says this app's version (V0.0.1.9 or newer)
  const newOffer = await share(newHost, newDev, { cores: 20, ram_gb: 16, disk_gb: 100 });
  const renter = await user('cores-renter');
  const renterDev = await device(renter, 'pc-cores-renter');
  const listed = async (need) => db.call(renter, 'list_offers', { p_kind: 'minipc', p_need: need, p_limit: 50 });

  const all = await listed(null);
  assert.equal(all.find((o) => o.offer_id === oldOffer.id).available.cores, 15, 'the old host shows 15 cores');
  assert.equal(all.find((o) => o.offer_id === newOffer.id).available.cores, 20);
  const big = await listed({ cores: 18, ram_gb: 4, disk_gb: 10 });
  assert.ok(!big.some((o) => o.offer_id === oldOffer.id), 'the old host is not listed for 18 cores');
  assert.ok(big.some((o) => o.offer_id === newOffer.id));
  await assert.rejects(db.call(renter, 'create_rental', {
    p_offer: oldOffer.id, p_renter_device: renterDev, p_spec: { cores: 16, ram_gb: 4, disk_gb: 10 }, p_backup: false,
  }), /This PC has an older FastCompute, so it can start at most 15 cores\. Pick 15 cores or fewer, or another PC\./);
  const ok = await db.call(renter, 'create_rental', {
    p_offer: oldOffer.id, p_renter_device: renterDev, p_spec: { cores: 15, ram_gb: 4, disk_gb: 10 }, p_backup: false,
  });
  await db.call(renter, 'end_rental', { p_rental: ok.rental_id });
  const r = await db.call(renter, 'create_rental', {
    p_offer: newOffer.id, p_renter_device: renterDev, p_spec: { cores: 18, ram_gb: 4, disk_gb: 10 }, p_backup: false,
  });
  await db.call(renter, 'end_rental', { p_rental: r.rental_id });

  // The version is the hub's own record of what the app said, not something the app can put in its info.
  await db.call(oldHost, 'device_sync', { p_device: oldDev, p_info: { accel: 'whpx', app: '9.9.9.9' } }, OLD);
  assert.equal((await db.query('select info ->> $2 as app from devices where id = $1', [oldDev, 'app'])).rows[0].app, '0.0.1.8');
  // Updating the app lifts the limit at its next sync.
  await db.call(oldHost, 'device_sync', { p_device: oldDev, p_info: { accel: 'whpx' } });
  assert.equal((await listed(null)).find((o) => o.offer_id === oldOffer.id).available.cores, 20);
});

// ---------------------------------------------------------------------------
// v14: credit safety

const NEW_ADS_APP = { 'x-fastcompute-version': '0.0.2.1' };

test('v14 free credits: 200 once per PC or phone; more accounts on it get none; old apps get it after updating', async () => {
  const a = await user('gift-a', { pc: 'gift-pc' });
  const b = await user('gift-b', { pc: 'gift-pc' });
  assert.equal(await credits(a), 200 * CREDIT);
  assert.equal(await credits(b), 0, 'the 2nd account on that PC gets nothing');
  const { text, ...gift } = (await db.call(b, 'ensure_profile', { p_pc_code: pcCode('gift-pc') })).gift;
  assert.deepEqual(gift, { given: false, at: null, note: 'pc_used' });
  assert.match(text, /already gave its free 200 credits/, 'v15: why, in simple words');
  const pa = await db.call(a, 'ensure_profile', { p_pc_code: pcCode('gift-pc') });
  assert.equal(pa.gift.given, true);
  assert.equal(pa.credits_micro, 200 * CREDIT, 'exactly once');

  // An app before V0.0.2.0 sends no code: nothing yet ("needs_update"), then the 200 with the first new code.
  const old = await user('gift-old', { pc: null });
  assert.equal(await credits(old), 0);
  assert.equal((await db.call(old, 'ensure_profile')).gift.note, 'needs_update');
  await db.call(old, 'ensure_profile', { p_pc_code: 'not-a-code' });
  assert.equal(await credits(old), 0, 'something that is not a scrambled code counts as none');
  assert.equal((await db.call(old, 'ensure_profile', { p_pc_code: pcCode('gift-old-new-pc') })).credits_micro, 200 * CREDIT);
  // The same account on another new PC: no 2nd gift, and that PC's free 200 counts as used.
  assert.equal((await db.call(old, 'ensure_profile', { p_pc_code: pcCode('gift-pc-2') })).credits_micro, 200 * CREDIT);
  const c = await user('gift-c', { pc: 'gift-pc-2' });
  assert.equal(await credits(c), 0);
  const { rows } = await db.query("select count(*)::int as n from ledger where user_id = $1 and reason = 'signup_bonus'", [old]);
  assert.equal(rows[0].n, 1);
  // The hub keeps only scrambled codes, never a real PC or phone ID.
  assert.ok((await db.query('select code_hash from pc_codes')).rows.every((r) => /^[0-9a-f]{64}$/.test(r.code_hash)));
});

test('v14 linked accounts: two accounts on the same PC or phone cannot rent from each other, and are never the backup', async () => {
  const host = await user('link-host', { pc: 'link-pc' });
  const sib = await user('link-sib', { pc: 'link-pc' }); // a brother or sister on the same PC
  await db.query('update profiles set credits_micro = $2 where id = $1', [sib, 100 * CREDIT]);
  const hostDev = await device(host, 'link-host-pc');
  const sibDev = await device(sib, 'link-sib-pc');
  const offer = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 });
  const sees = async (uid) => (await db.call(uid, 'list_offers', { p_kind: 'minipc', p_need: null, p_limit: 50 }))
    .some((o) => o.offer_id === offer.id);
  assert.equal(await sees(sib), false, 'they do not see each other\'s shares');
  await assert.rejects(db.call(sib, 'create_rental', { p_offer: offer.id, p_renter_device: sibDev, p_spec: spec, p_backup: false }),
    /You cannot rent from an account that uses the same computer or phone as you\./);
  const other = await user('link-other');
  assert.equal(await sees(other), true, 'everyone else does');

  // The backup PC is never an account on the renter's own PC.
  const renter = await user('link-renter', { pc: 'link-pc-2' });
  const brother = await user('link-brother', { pc: 'link-pc-2' });
  const renterDev = await device(renter, 'link-renter-pc');
  const brotherDev = await device(brother, 'link-brother-pc');
  await share(brother, brotherDev, { cores: 4, ram_gb: 8, disk_gb: 50 });
  await db.query("update devices set last_seen = now() - interval '5 minutes' where id <> all($1::uuid[])", [[hostDev, renterDev, brotherDev]]);
  const r = await db.call(renter, 'create_rental', { p_offer: offer.id, p_renter_device: renterDev, p_spec: spec, p_backup: true });
  assert.equal((await rental(r.rental_id)).standby_device, null, 'the brother\'s PC is not the backup');
  const helper = await user('link-helper');
  const helperDev = await device(helper, 'link-helper-pc');
  await share(helper, helperDev, { cores: 4, ram_gb: 8, disk_gb: 50 });
  await rewind(r.rental_id, 60);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 30 } });
  assert.equal((await rental(r.rental_id)).standby_device, helperDev, 'someone else\'s PC is');
});

test('v14 new accounts: what they earn waits 24 hours, then counts; after 7 different days of use it counts at once', async () => {
  const host = await user('hold-host', { fresh: true });
  const renter = await user('hold-renter');
  const hostDev = await device(host, 'hold-host-pc');
  const renterDev = await device(renter, 'hold-renter-pc');
  const offer = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, { cpu_core_h: 10 * CREDIT });
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 2, ram_gb: 1, disk_gb: 1 }, p_backup: false,
  });
  await rewind(r.rental_id, 3600);
  const rep = await db.call(host, 'report_usage', {
    p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 2 * 3600, net_gb: 50 },
  });
  // 2 core-hours at 10 credits = 20; the host keeps half. Internet is never charged (a mini-PC uses the renter's own).
  assert.equal(rep.earned_micro, 10 * CREDIT);
  assert.equal(await credits(renter), 180 * CREDIT, '20 credits, nothing for 50 GB of internet');
  assert.equal(await credits(host), 200 * CREDIT, 'on hold, not counted yet');
  let p = await db.call(host, 'ensure_profile', { p_pc_code: pcCode('hold-host') });
  assert.deepEqual([p.held_micro, p.new_account, p.use_days, Number(p.cash_hours)], [10 * CREDIT, true, 1, 0]);
  assert.ok(secondsUntil(p.held_until) > 24 * 3600 - 120 && secondsUntil(p.held_until) <= 24 * 3600, 'counts in 24 hours');
  assert.equal((await db.call(host, 'list_ledger', { p_limit: 1 }))[0].hold_state, 'held');

  // 24 hours later it counts (at the next sign-in, sync or rental).
  await db.query("update ledger set hold_until = now() - interval '1 second' where user_id = $1 and hold_state = 'held'", [host]);
  await db.call(host, 'device_sync', { p_device: hostDev });
  assert.equal(await credits(host), 210 * CREDIT);
  p = await db.call(host, 'ensure_profile', { p_pc_code: pcCode('hold-host') });
  assert.deepEqual([p.held_micro, p.held_until], [0, null]);
  assert.equal((await db.call(host, 'list_ledger', { p_limit: 1 }))[0].hold_state, 'released');

  // Days of use count once a day, and (v15) only with real use: a sync or opening the app is not one, earning is.
  await db.call(host, 'device_sync', { p_device: hostDev });
  assert.equal((await profile(host)).use_days, 1, 'the same day counts once');
  await db.query('update profiles set last_use_day = current_date - 1 where id = $1', [host]);
  await db.call(host, 'device_sync', { p_device: hostDev });
  await db.call(host, 'ensure_profile', { p_pc_code: pcCode('hold-host') });
  await db.call(host, 'account_overview');
  assert.equal((await profile(host)).use_days, 1, 'v15: just opening the app is not a day of use');
  for (let i = 0; i < 6; i++) {
    await db.query('update profiles set last_use_day = current_date - 1 where id = $1', [host]);
    await rewind(r.rental_id, 60);
    await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 60 } });
  }
  p = await db.call(host, 'ensure_profile', { p_pc_code: pcCode('hold-host') });
  assert.deepEqual([p.use_days, p.new_account], [7, false]);
  await rewind(r.rental_id, 1800);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 2 * 1800 } });
  assert.equal(await credits(host), 215 * CREDIT, 'at once');
});

test('v14 use check: a host that reports far more CPU than the renter measured goes on the cheat list, once', async () => {
  const host = await user('check-host');
  const renter = await user('check-renter');
  const hostDev = await device(host, 'check-host-pc');
  const renterDev = await device(renter, 'check-renter-pc');
  const offer = await share(host, hostDev, { cores: 8, ram_gb: 16, disk_gb: 100 });
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 4, ram_gb: 2, disk_gb: 5 }, p_backup: false,
  });
  await rewind(r.rental_id, 1800);
  // The host says all 4 cores were busy for 30 minutes; the renter's mini-PC saw almost nothing.
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 4 * 1800 } });
  const charged = await credits(renter);
  await assert.rejects(db.call(host, 'report_renter_usage', { p_rental: r.rental_id, p_usage: { period_s: 1800, cpu_s: 60 } }),
    /not your rental/);
  assert.deepEqual(await db.call(renter, 'report_renter_usage', { p_rental: r.rental_id, p_usage: { period_s: 1800, cpu_s: 60 } }),
    { ok: true });
  await db.call(renter, 'report_renter_usage', { p_rental: r.rental_id, p_usage: { period_s: 300, cpu_s: 10 } });
  const { rows } = await db.query('select user_id, kind, status, details from cheat_flags where rental_id = $1', [r.rental_id]);
  assert.equal(rows.length, 1, 'once per rental');
  assert.deepEqual([rows[0].user_id, rows[0].kind, rows[0].status, Number(rows[0].details.host_cores_busy)],
    [host, 'use_mismatch', 'open', 4]);
  assert.equal(await credits(renter), charged, 'it changes no credits by itself (a person decides)');
  const report = (await db.query('select * from admin_credit_cheat_report(7)')).rows;
  assert.ok(report.some((x) => x.kind === 'use_mismatch' && x.account === 'check-host@local.test'
    && x.other_account === 'check-renter@local.test'));

  // A fair host (about what the renter measured, plus a little for running the mini-PC) is never listed.
  const fair = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 2, ram_gb: 2, disk_gb: 5 }, p_backup: false,
  });
  await rewind(fair.rental_id, 1800);
  await db.call(host, 'report_usage', { p_rental: fair.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 1.2 * 1800 } });
  await db.call(renter, 'report_renter_usage', { p_rental: fair.rental_id, p_usage: { period_s: 1800, cpu_s: 1800 } });
  assert.equal((await db.query('select count(*)::int as n from cheat_flags where rental_id = $1', [fair.rental_id])).rows[0].n, 0);

  // The renter's measurements are kept 7 days (Privacy page).
  await db.query("update renter_reports set created_at = now() - interval '8 days' where rental_id = $1", [fair.rental_id]);
  await db.query('select _delete_old_records()');
  assert.equal((await db.query('select count(*)::int as n from renter_reports where rental_id = $1', [fair.rental_id])).rows[0].n, 0);
});

test('v14 take back: from credits on hold first; the first time a warning, the next time a ban', async () => {
  const host = await user('cheat-host', { fresh: true });
  const renter = await user('cheat-renter');
  const hostDev = await device(host, 'cheat-host-pc');
  const renterDev = await device(renter, 'cheat-renter-pc');
  const offer = await share(host, hostDev, { cores: 4, ram_gb: 8, disk_gb: 50 }, { cpu_core_h: 10 * CREDIT });
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 2, ram_gb: 1, disk_gb: 1 }, p_backup: false,
  });
  await rewind(r.rental_id, 3600);
  await db.call(host, 'report_usage', { p_rental: r.rental_id, p_device: hostDev, p_usage: { cpu_core_s: 7200 } }); // 10 on hold
  await assert.rejects(db.call(host, 'admin_take_back', { p_who: 'cheat-host@local.test', p_credits: 4 }), /unknown function/,
    'apps cannot call it');
  const first = (await db.query("select admin_take_back('cheat-host@local.test', 4) as j")).rows[0].j;
  assert.deepEqual([first.taken_back_micro, first.from_hold_micro, first.warned, first.banned], [4 * CREDIT, 4 * CREDIT, true, false]);
  const p = await db.call(host, 'ensure_profile', { p_pc_code: pcCode('cheat-host') });
  assert.deepEqual([p.held_micro, p.credits_micro], [6 * CREDIT, 200 * CREDIT], 'the rest stays on hold, credits untouched');
  assert.ok(Date.parse(p.cheat_warned_at) > Date.now() - 60e3, 'the phone app (no inbox) sees the warning in the profile');
  const inbox = (await db.call(host, 'device_sync', { p_device: hostDev })).inbox;
  assert.ok(inbox.some((i) => i.kind === 'cheat_warning' && /only warning/.test(i.payload.text)), 'told in the app');

  const second = (await db.query("select admin_take_back('cheat-host@local.test', 26, 'faking usage') as j")).rows[0].j;
  assert.deepEqual([second.taken_back_micro, second.from_hold_micro, second.warned, second.banned],
    [26 * CREDIT, 6 * CREDIT, false, true]);
  assert.equal(await credits(host), 180 * CREDIT, 'what was not on hold came from their credits');
  await assert.rejects(db.call(host, 'ensure_profile'), /banned from FastCompute for faking usage/);
});

test('v14 ads (apps V0.0.2.0+): no limit, still 5 minutes apart, and "Still here?" after 3 hours without a break', async () => {
  const u = await user('ads-new');
  const claim = () => db.call(u, 'claim_ad_reward', {}, NEW_ADS_APP);
  const first = await claim();
  assert.deepEqual([first.status, first.ok, first.window_limit], ['allowed', true, null]);
  assert.equal((await claim()).status, 'cooldown_active', 'still 5 minutes apart');
  // 40 more ads over 3 hours and 15 minutes (more than the old limit of 35), never a break of 20 minutes.
  await pastAds(u, Array.from({ length: 40 }, (_, i) => 300 + i * 290 + (i % 5) * 17));
  const asked = await db.call(u, 'ad_status', {}, NEW_ADS_APP);
  assert.equal(asked.status, 'still_here');
  assert.match(asked.notice, /Still here\?/);
  const notPaid = await claim();
  assert.deepEqual([notPaid.status, notPaid.ok], ['still_here', false], 'no ad pays until they tap Keep going');
  await db.query("update profiles set ad_still_asked_at = now() - interval '2 seconds' where id = $1", [u]);
  assert.equal((await db.call(u, 'ad_keep_going', {}, NEW_ADS_APP)).status, 'allowed');
  const paid = await claim();
  assert.deepEqual([paid.status, paid.ok], ['allowed', true]);
  // A 20-minute break starts a new 3 hours.
  const v = await user('ads-new-break');
  await pastAds(v, [60, ...Array.from({ length: 40 }, (_, i) => 1300 + i * 290)]);
  assert.equal((await db.call(v, 'ad_status', {}, NEW_ADS_APP)).status, 'allowed');
});

test('v14 ads: tapping "Keep going" faster than anyone can read the question is a bot strike', async () => {
  const u = await user('ads-new-bot');
  await pastAds(u, Array.from({ length: 40 }, (_, i) => 60 + i * 290 + (i % 5) * 17));
  assert.equal((await db.call(u, 'ad_status', {}, NEW_ADS_APP)).status, 'still_here');
  assert.equal((await db.call(u, 'ad_keep_going', {}, NEW_ADS_APP)).status, 'banned_6h');
  assert.equal((await adProfile(u)).ad_strikes, 1);
  assert.deepEqual((await db.query('select reason from ad_strikes where user_id = $1', [u])).rows.map((x) => x.reason), ['tap']);
});

test('v14 upgrade: accounts from before v14 keep their credits, count as having had the free 200, and are not new', async () => {
  const old = await HubDb.open();
  try {
    const uid = await old.upsertUser({ provider: 'dev', sub: 'pre14', email: 'pre14@local.test', meta: {} });
    // An account made by hub v13: the 200 in its credit history, no v14 fields.
    await old.query("insert into profiles (id, display_name, alias, credits_micro) values ($1, 'pre14', 'P14A', 200000000)", [uid]);
    await old.query("insert into ledger (user_id, delta_micro, reason) values ($1, 200000000, 'signup_bonus')", [uid]);
    await old.query('update hub_meta set hub_version = 13 where id = 1'); // (v15: that upgrade step runs only from before v14)
    const setupSql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'setup.sql'), 'utf8');
    await old.db.exec(setupSql);
    await old.db.exec(setupSql);
    const { rows } = await old.query('select gift_at is not null as gifted, use_days, credits_micro from profiles where id = $1', [uid]);
    assert.deepEqual([rows[0].gifted, rows[0].use_days, Number(rows[0].credits_micro)], [true, 7, 200 * CREDIT]);
    // Updating the app (it now sends a PC code): no 2nd 200, and that PC's free 200 counts as used.
    const p = await old.call(uid, 'ensure_profile', { p_pc_code: pcCode('pre14-pc') });
    assert.deepEqual([p.credits_micro, p.new_account], [200 * CREDIT, false]);
    assert.equal((await old.query('select gift_user from pc_codes where code_hash = $1', [pcCode('pre14-pc')])).rows[0].gift_user, uid);
  } finally {
    await old.close();
  }
});

// ---------------------------------------------------------------------------------------------------------------
// v14: the private relay (Cloudflare TURN). The hub hands relay passes only to the PCs of a running rental and passes
// their connection setup messages; Cloudflare is called with the http extension (a fake one here).

const pubkeyOf = async (dev) => (await db.query('select pubkey from devices where id = $1', [dev])).rows[0].pubkey;
const setRelay = async (...args) => (await db.query(
  'select admin_set_relay($1, $2, $3, $4::jsonb, $5) as j', [args[0], args[1] ?? null, args[2] ?? null,
    args[3] === undefined || args[3] === null ? null : JSON.stringify(args[3]), args.length > 4 ? args[4] : 900])).rows[0].j;

async function relayRental(name) {
  const host = await user(`${name}-host`);
  const hostDev = await device(host, `${name}-hpc`);
  const offer = await share(host, hostDev, { cores: 2, ram_gb: 2, disk_gb: 10 });
  const renter = await user(`${name}-renter`);
  const renterDev = await device(renter, `${name}-rpc`);
  const r = await db.call(renter, 'create_rental', {
    p_offer: offer.id, p_renter_device: renterDev, p_spec: { cores: 1, ram_gb: 1, disk_gb: 5 }, p_backup: false,
  });
  return { host, hostDev, renter, renterDev, rental: r.rental_id };
}

test('relay: off at first; then passes and setup messages only for the PCs of a running rental', async () => {
  const x = await relayRental('relay1');
  assert.equal((await db.call(null, 'hub_info')).relay, false, 'the relay is off until an admin saves a key');
  assert.deepEqual(await db.call(x.renter, 'relay_ticket', { p_rental: x.rental, p_device: x.renterDev }), { relay: false });
  assert.equal((await db.call(x.renter, 'device_sync', { p_device: x.renterDev })).relay.on, false);

  const servers = [{ urls: ['turn:127.0.0.1:3478?transport=udp'], username: 'u1', credential: 'p1' }];
  assert.equal((await setRelay('static', null, null, servers)).relay, 'static');
  assert.equal((await db.call(null, 'hub_info')).relay, true);
  const t = await db.call(x.renter, 'relay_ticket', { p_rental: x.rental, p_device: x.renterDev });
  assert.deepEqual([t.relay, t.ice_servers], [true, servers]);
  assert.ok(Date.parse(t.expires_at) > Date.now() + 11 * 3600e3, 'a pass works for 12 hours');
  assert.equal((await db.call(x.host, 'relay_ticket', { p_rental: x.rental, p_device: x.hostDev })).relay, true);
  const stranger = await user('relay1-stranger');
  const strangerDev = await device(stranger, 'relay1-spc');
  await assert.rejects(db.call(stranger, 'relay_ticket', { p_rental: x.rental, p_device: strangerDev }), /not your rental/);
  await assert.rejects(db.call(stranger, 'relay_ticket', { p_rental: x.rental, p_device: x.renterDev }), /unknown device/);

  // The renter's offer goes to the host's PC only (the hub knows it by its public key), and is gone once read.
  const hostKey = await pubkeyOf(x.hostDev);
  const renterKey = await pubkeyOf(x.renterDev);
  const offer = { t: 'offer', sdp: 'v=0 (relay candidates only)' };
  const sent = await db.call(x.renter, 'relay_send', { p_rental: x.rental, p_device: x.renterDev, p_to: hostKey, p_link: 'a1b2c3d4e5f60718', p_payload: offer });
  assert.ok(sent.id > 0);
  assert.equal((await db.call(x.host, 'device_sync', { p_device: x.hostDev })).relay.waiting, 1);
  const box = await db.call(x.host, 'relay_inbox', { p_device: x.hostDev, p_after: 0 });
  assert.deepEqual(box.map((m) => [m.rental_id, m.from, m.link, m.payload]), [[x.rental, renterKey, 'a1b2c3d4e5f60718', offer]]);
  assert.deepEqual(await db.call(x.renter, 'relay_inbox', { p_device: x.renterDev, p_after: 0 }), [], 'not for the sender');
  assert.deepEqual(await db.call(x.host, 'relay_inbox', { p_device: x.hostDev, p_after: box[0].id }), [], 'read ones are deleted');
  await db.call(x.host, 'relay_send', { p_rental: x.rental, p_device: x.hostDev, p_to: renterKey, p_link: 'a1b2c3d4e5f60718', p_payload: { t: 'answer', sdp: 'x' } });
  assert.equal((await db.call(x.renter, 'relay_inbox', { p_device: x.renterDev })).length, 1);

  await assert.rejects(db.call(stranger, 'relay_send', { p_rental: x.rental, p_device: strangerDev, p_to: hostKey, p_link: 'a1b2c3d4e5f60718', p_payload: offer }), /not your rental/);
  await assert.rejects(db.call(x.renter, 'relay_send', { p_rental: x.rental, p_device: x.renterDev, p_to: await pubkeyOf(strangerDev), p_link: 'a1b2c3d4e5f60718', p_payload: offer }), /not part of this rental/);
  await assert.rejects(db.call(x.renter, 'relay_send', { p_rental: x.rental, p_device: x.renterDev, p_to: hostKey, p_link: 'NOT-HEX!', p_payload: offer }), /bad link/);
  await assert.rejects(db.call(x.renter, 'relay_send', { p_rental: x.rental, p_device: x.renterDev, p_to: hostKey, p_link: 'a1b2c3d4e5f60718', p_payload: { t: 'x'.repeat(20001) } }), /bad relay message/);

  // Clients never see the relay key, the passes or other people's messages.
  const asClient = (sql) => db.db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [stranger]);
    await tx.query('set local role authenticated');
    return tx.query(sql);
  });
  await assert.rejects(asClient('select * from relay_config'), /permission denied/);
  await assert.rejects(asClient('select * from relay_tickets'), /permission denied/);
  assert.equal((await asClient('select * from relay_signals')).rows.length, 0, 'only messages to my own PCs');
  await assert.rejects(db.call(x.host, 'admin_set_relay', { p_provider: 'off' }), /unknown function/);

  // When the rental ends: no more passes or messages, and the waiting ones are gone.
  await db.call(x.renter, 'relay_send', { p_rental: x.rental, p_device: x.renterDev, p_to: hostKey, p_link: 'a1b2c3d4e5f60719', p_payload: offer });
  await db.call(x.renter, 'end_rental', { p_rental: x.rental });
  assert.equal((await db.query('select count(*)::int as n from relay_signals where rental_id = $1', [x.rental])).rows[0].n, 0);
  await assert.rejects(db.call(x.renter, 'relay_ticket', { p_rental: x.rental, p_device: x.renterDev }), /ended/);
  await assert.rejects(db.call(x.renter, 'relay_send', { p_rental: x.rental, p_device: x.renterDev, p_to: hostKey, p_link: 'a1b2c3d4e5f60718', p_payload: offer }), /ended/);
  await setRelay('off');
  assert.equal((await db.call(null, 'hub_info')).relay, false);
});

test('relay: Cloudflare passes from the hub, a key check, the monthly limit and cancelling passes of ended rentals', async () => {
  // A fake Cloudflare (the http extension is not in the test database): it logs calls and answers like Cloudflare.
  await db.query(`create table if not exists relay_http_log (n serial, method text, url text, token text, body text)`);
  await db.query(`create or replace function public._relay_http(p_method text, p_url text, p_token text, p_body text, p_timeout_ms int,
                                                               out status int, out content text)
    language plpgsql volatile as $f$
    begin
      insert into relay_http_log (method, url, token, body) values (p_method, p_url, p_token, p_body);
      status := coalesce(nullif(current_setting('fc.fake_cf_status', true), '')::int, 201);
      content := json_build_object('iceServers', json_build_array(
        json_build_object('urls', json_build_array('stun:stun.cloudflare.com:3478')),
        json_build_object('urls', json_build_array('turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'),
                          'username', 'cf-user-' || lpad((select count(*) from relay_http_log)::text, 6, '0'), 'credential', 'cfpass')))::text;
    end $f$`);
  const keyId = '2b9c5ee75e3a45f034f2a9d688661035';
  const secret = '1343cc60164de434e91fb662a6303594af2626442877167f2d84be7ba4fde842';

  await db.query(`select set_config('fc.fake_cf_status', '401', false)`);
  const bad = await setRelay('cloudflare', keyId, secret);
  assert.equal(bad.relay, 'off', 'a key that does not work leaves the relay off');
  assert.match(bad.problem, /said no \(401\)/);
  assert.equal((await db.call(null, 'hub_info')).relay, false);
  await db.query(`select set_config('fc.fake_cf_status', '', false)`);
  await assert.rejects(setRelay('cloudflare', 'not-a-key', secret), /Paste the TURN key id/);
  assert.deepEqual(await setRelay('cloudflare', keyId, secret, null, 2), { relay: 'cloudflare', works: true, month_gb_limit: 2 });

  const x = await relayRental('relay2');
  const t = await db.call(x.renter, 'relay_ticket', { p_rental: x.rental, p_device: x.renterDev });
  assert.equal(t.relay, true);
  assert.equal(t.ice_servers.length, 1, 'only the TURN servers (the app never uses STUN: no direct lines)');
  assert.equal(t.ice_servers[0].credential, 'cfpass');
  const log = (await db.query('select method, url, token, body from relay_http_log order by n')).rows;
  assert.deepEqual(log.at(-1), {
    method: 'POST', url: `https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`,
    token: secret, body: '{"ttl": 43200}',
  });

  // The monthly limit: 2 GB went through the relay, so no more passes (the apps use Tor).
  await db.call(x.renter, 'relay_report', { p_device: x.renterDev, p_bytes: 1.5e9 });
  await db.call(x.host, 'relay_report', { p_device: x.hostDev, p_bytes: 0.6e9 });
  assert.deepEqual(await db.call(x.renter, 'relay_ticket', { p_rental: x.rental, p_device: x.renterDev }), { relay: false, reason: 'month_limit' });
  await db.query('delete from relay_usage');

  // The rental ends: the next pass anyone gets also cancels its pass at Cloudflare.
  await db.call(x.renter, 'end_rental', { p_rental: x.rental });
  const y = await relayRental('relay3');
  await db.call(y.renter, 'relay_ticket', { p_rental: y.rental, p_device: y.renterDev });
  const revoke = (await db.query(`select url from relay_http_log where url like '%/revoke' order by n`)).rows.map((r) => r.url);
  assert.deepEqual(revoke, [`https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/${t.ice_servers[0].username}/revoke`]);
  assert.ok((await db.query('select revoked_at from relay_tickets where username = $1', [t.ice_servers[0].username])).rows[0].revoked_at);
  const status = (await db.query('select admin_relay_status() as j')).rows[0].j;
  assert.equal(status.relay, 'cloudflare');
  await setRelay('off');
});